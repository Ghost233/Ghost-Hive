#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #54 (T43a).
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
  const out = { out: path.join(REPO, 'docs/evidence-details'), keepTemp: false }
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
    return s.split('\n').some(l => l.includes(`button "${name}"`) && !l.includes('disabled')) ? s : null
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
    return s.split('\n').some(l => /- (textbox|searchbox|combobox) "./.test(l) && l.includes(`"${label}"`)) ? s : null
  })
  const line = snap.split('\n').find(l => /- (textbox|searchbox|combobox) "./.test(l) && l.includes(`"${label}"`))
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
  // A persisted-open detail dialog auto-reopens on panel mount and inerts the
  // background, so close it inside the poll until the board tab is reachable.
  await waitUntil('hive board tab', async () => {
    if (await drawerVisible(browser)) {
      try { await clickButton(browser, '关闭详情 · 返回看板') } catch { /* retried on next poll */ }
    }
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
  // The first-run wizard overlays the panel on a fresh DSH_HOME; skip it as a
  // real user would before clicking board controls.
  const panel = await browser.snapshot()
  const skipLine = panel.split('\n').find(l => l.includes('button "跳过，稍后再补"') && !l.includes('disabled'))
  if (skipLine) {
    await browser.click(refOf(skipLine))
    await sleep(600)
  }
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

async function startHost(opts) {
  const { label, cwd, overlayPath, port, hostEnv, rawDir } = opts
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-details', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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

async function drawerText(browser) {
  const out = (await browser.evalJs("document.querySelector('.hive-drawer')?.innerText ?? ''")).trim()
  try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
}

async function clickRowDetail(browser, matcher) {
  if (await drawerVisible(browser)) await clickButton(browser, '关闭详情 · 返回看板')
  const snap = await waitUntil(`detail button ${matcher}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "查看详情') && l.includes(matcher)) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "查看详情') && l.includes(matcher))))
  await waitUntil('drawer body', async () => { const text = await drawerText(browser); return text.includes('流水') && text.includes('协作者') ? text : null })
  await sleep(300)
}

async function drawerVisible(browser) {
  const out = (await browser.evalJs("(() => { const d = document.querySelector('.hive-drawer-dialog'); return d ? String(d.open) : 'missing' })()")).trim()
  return out.includes('true')
}

async function clickSummaryByText(browser, title) {
  const script = [
    '(() => {',
    "  const summaries = [...document.querySelectorAll('.hive-drawer .hive-sec > summary')]",
    '  const target = summaries.find(s => s.textContent.trim() === ' + JSON.stringify(title) + ')',
    '  if (target) target.click()',
    '  return Boolean(target)',
    '})()',
  ].join('\n')
  await browser.evalJs(script)
  await sleep(250)
}

async function sectionOpenState(browser, title) {
  const script = [
    '(() => {',
    "  const secs = [...document.querySelectorAll('.hive-drawer .hive-sec')]",
    '  const target = secs.find(s => s.querySelector(\':scope > summary\')?.textContent.trim() === ' + JSON.stringify(title) + ')',
    "  return target ? String(target.open) : 'missing'",
    '})()',
  ].join('\n')
  const out = (await browser.evalJs(script)).trim()
  return out.includes('true')
}

async function clickButtonNamed(browser, prefix, includes) {
  const snap = await waitUntil(`button ${prefix} ${includes}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(`button "${prefix}`) && l.includes(includes)) ? s : null
  })
  const line = snap.split('\n').find(l => l.includes(`button "${prefix}`) && l.includes(includes))
  await browser.click(refOf(line))
  await sleep(400)
}

async function composerVisible(browser) {
  const snap = await browser.snapshot()
  return snap.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区'))
}

async function draftValues(browser) {
  const script = [
    '(() => {',
    "  const textareas = [...document.querySelectorAll('textarea')].map(t => t.value)",
    "  const editables = [...document.querySelectorAll('[contenteditable=true]')].map(e => e.textContent)",
    '  return JSON.stringify({ textareas, editables })',
    '})()',
  ].join('\n')
  const out = (await browser.evalJs(script)).trim()
  try { return JSON.parse(out.startsWith('"') ? JSON.parse(out) : out) } catch { return { textareas: [], editables: [] } }
}

async function boardUiState(browser) {
  const out = (await browser.evalJs("sessionStorage.getItem('ghost-hive/board-ui/v1') ?? 'null'")).trim()
  try { return JSON.parse(out.startsWith('"') ? JSON.parse(out) : out) } catch { return null }
}

async function closeDrawerIfOpen(browser) {
  if (await drawerVisible(browser)) await clickButton(browser, '关闭详情 · 返回看板')
  await sleep(250)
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
  const temp = `/tmp/ghost-hive-details-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(externalRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-details')
  const overlayPath = path.join(temp, 'details.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`
  }
  hostEnvBase.HOME = userHome
  hostEnvBase.TMPDIR = '/tmp'
  hostEnvBase.LANG = 'en_US.UTF-8'
  hostEnvBase.DSH_HOME = dshHome
  hostEnvBase.DSH_PROFILE = 'hive-details'
  hostEnvBase.DSH_PROFILE_DIR = profileDir
  hostEnvBase.DSH_INSTALL_DIR = INSTALL_DIR
  hostEnvBase.DSH_NODE_EXECUTABLE = NODE
  hostEnvBase.DSH_TELEMETRY_MODE = 'DISABLED'
  hostEnvBase.SSH_CONNECTION = '127.0.0.1 50000 127.0.0.1 22'
  const ALPHA_KEY = 'github.com/acme-org/service-alpha'
  const BETA_KEY = 'github.com/acme-org/service-beta'
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const ghLines = []
  ghLines.push('#!/usr/bin/env node')
  ghLines.push("const fs = require('node:fs')")
  ghLines.push('const log = ' + JSON.stringify(ghLog))
  ghLines.push('const args = process.argv.slice(2)')
  ghLines.push("const cfg = process.env.GH_CONFIG_DIR || ''")
  ghLines.push("fs.appendFileSync(log, JSON.stringify({ args: args.slice(0, 6), hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN), ghConfigDir: cfg }) + '\\n')")
  ghLines.push("if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write or token command forbidden'); process.exit(2) }")
  ghLines.push("if (args.join(' ') === 'api --hostname github.com user --jq .login') {")
  ghLines.push("  for (const login of ['alice', 'bob']) { if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) } }")
  ghLines.push('}')
  ghLines.push("const issue = (repoName) => (number, title, body, subIssues) => ({ number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' }, updatedAt: '2026-12-21T10:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: subIssues || [] } })")
  ghLines.push("if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {")
  ghLines.push("  const repoName = args[4].split('/').slice(1).join('/')")
  ghLines.push('  const mk = issue(repoName)')
  ghLines.push('  const n = Number(args[2])')
  ghLines.push("  if (args[4] === 'github.com/acme-org/service-alpha') {")
  ghLines.push('    const fixtures = {}')
  ghLines.push("    fixtures[18] = mk(18, 'T43a 详情行工单', ['## 要构建什么', '看板行内展示。', '', '## 验收标准', '- [ ] 真实证据展示'].join('\\n'))")
  ghLines.push("    fixtures[30] = mk(30, 'T43a 父单详情', '## 执行清单\\n- [ ] #31\\n\\n## 验收标准\\n- [ ] 核对联调结果', [{ number: 31, title: 'T43a 子单详情', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/31' }])")
  ghLines.push("    fixtures[31] = mk(31, 'T43a 子单详情', '子单正文')")
  ghLines.push("    fixtures[41] = mk(41, 'T43a 列表填充 41', '正文 41')")
  ghLines.push("    fixtures[42] = mk(42, 'T43a 列表填充 42', '正文 42')")
  ghLines.push("    fixtures[43] = mk(43, 'T43a 列表填充 43', '正文 43')")
  ghLines.push('    if (fixtures[n]) { process.stdout.write(JSON.stringify(fixtures[n])); process.exit(0) }')
  ghLines.push('  }')
  ghLines.push("  if (args[4] === 'github.com/acme-org/service-beta') {")
  ghLines.push("    if (n === 30) { process.stdout.write(JSON.stringify(mk(30, 'T43a Beta 同号工单', 'Beta 正文'))); process.exit(0) }")
  ghLines.push('  }')
  ghLines.push('}')
  ghLines.push("process.stderr.write('unexpected gh args: ' + args.join(' '))")
  ghLines.push('process.exit(3)')
  fs.writeFileSync(fakeGh, ghLines.join('\n') + '\n', { mode: 0o755 })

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
      alpha: { path: alphaDir, remote: 'https://github.com/acme-org/service-alpha.git', login: 'alice', issues: [18, 30, 31, 41, 42, 43] },
      beta: { path: betaDir, remote: 'https://github.com/acme-org/service-beta.git', login: 'bob', issues: [30] },
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-details', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-details', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin install failed: ' + install.stderr)
    const installProbe = await run(NODE, [CLI, 'plugin', '--profile', 'hive-details', 'add', PROBE_DIR], { cwd: temp, env: hostEnvBase })
    if (installProbe.code !== 0) throw new Error('probe install failed: ' + installProbe.stderr)
    const installDetailsProbe = await run(NODE, [CLI, 'plugin', '--profile', 'hive-details', 'add', path.join(REPO, 'scripts/hive-details-probe')], { cwd: temp, env: hostEnvBase })
    if (installDetailsProbe.code !== 0) throw new Error('details probe install failed: ' + installDetailsProbe.stderr)

    const detailsControlToken = crypto.randomBytes(16).toString('hex')
    const detailsProbeToken = crypto.randomBytes(16).toString('hex')
    const holdFile = path.join(temp, 'mock-hold.json')
    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-details-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_DETAILS_HOLD_FILE: holdFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const overlayLines = []
    overlayLines.push('- id: agent-default-model')
    overlayLines.push('  config:')
    overlayLines.push('    provider: "hive-details-mock"')
    overlayLines.push('    model: "mock-echo"')
    overlayLines.push('- id: session-title-llm')
    overlayLines.push('  disabled: true')
    overlayLines.push('- id: session-log-deepseek')
    overlayLines.push('  disabled: true')
    overlayLines.push('- id: workspace-controller')
    overlayLines.push('  config:')
    overlayLines.push('    documentsDirectory: ' + JSON.stringify(documents))
    overlayLines.push('- id: dsh-ghost-hive')
    overlayLines.push('  config:')
    overlayLines.push('    stateDir: ' + JSON.stringify(stateDir))
    overlayLines.push('- id: hive-board-probe')
    overlayLines.push('  config:')
    overlayLines.push('    stateDir: ' + JSON.stringify(stateDir))
    overlayLines.push('    controlToken: ' + JSON.stringify(detailsControlToken))
    overlayLines.push('- id: hive-details-probe')
    overlayLines.push('  config:')
    overlayLines.push('    stateDir: ' + JSON.stringify(stateDir))
    overlayLines.push('    controlToken: ' + JSON.stringify(detailsProbeToken))
    overlayLines.push('- insert:')
    overlayLines.push('    - id: llm-pi-ai-hive-details-mock')
    overlayLines.push('      name: "@deepseek-ai/dsh-llm-pi-ai/provider"')
    overlayLines.push('      config:')
    overlayLines.push('        provider: "hive-details-mock"')
    overlayLines.push('        displayName: "Hive Details Mock"')
    overlayLines.push('        apiKeyEnv: "HIVE_MOCK_KEY"')
    overlayLines.push('        api: "openai-completions"')
    overlayLines.push('        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockInfo.port + '/v1'))
    overlayLines.push('        models:')
    overlayLines.push('          - id: "mock-echo"')
    overlayLines.push('            name: "Mock Echo"')
    overlayLines.push('            contextWindow: 65536')
    overlayLines.push('            maxTokens: 1024')
    overlayLines.push('            input: ["text"]')
    overlayLines.push('            reasoningEfforts: false')
    overlayLines.push('')
    fs.writeFileSync(overlayPath, overlayLines.join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('D01', 'Isolated DSH Host starts with the Ghost Hive plugin for the detail check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser('hive-details-' + runId)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    await addNativeWorkspace(browser, betaDir)
    check('D02', 'Out-of-tree beta repository is registered as a native workspace', true, { betaDir })

    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 详情空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await fillField(browser, '仓库显示名', '详情 Alpha')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound', async () => { const b = await browser.bodyText(); return b.includes('详情 Alpha') ? b : null })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Beta 详情空间')
    await clickButton(browser, '创建空间')
    await waitUntil('beta space created', async () => (await browser.bodyText()).includes('Beta 详情空间'))
    await selectByOptionText(browser, '原生工作区', 'service-beta (')
    await waitUntil('beta inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-beta') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '详情 Beta')
    await clickButton(browser, '绑定工作区')
    await waitUntil('beta bound', async () => { const b = await browser.bodyText(); return b.includes('详情 Beta') ? b : null })
    const spacesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const intakesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const alpha = spacesStore().spaces.find(s => s.name === 'Alpha 详情空间')
    const beta = spacesStore().spaces.find(s => s.name === 'Beta 详情空间')
    check('D03', 'Alpha and Beta spaces bind their workspaces with verified accounts and dev branches',
      Boolean(alpha?.repo) && Boolean(beta?.repo) && alpha.repo.account?.status === 'verified' && beta.repo.account?.status === 'verified',
      { alpha: alpha?.repo?.remote?.repo, beta: beta?.repo?.remote?.repo })

    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#18', '已接管 acme-org/service-alpha#18')
    await sendPrompt(browser, '接管 acme-org/service-alpha#30 并开工', '已接管 acme-org/service-alpha#30')
    await sendPrompt(browser, '接管 acme-org/service-alpha#41', '已接管 acme-org/service-alpha#41')
    await sendPrompt(browser, '接管 acme-org/service-alpha#42', '已接管 acme-org/service-alpha#42')
    await sendPrompt(browser, '接管 acme-org/service-alpha#43', '已接管 acme-org/service-alpha#43')
    await sendPrompt(browser, '查询 acme-org/service-alpha#18 进度', '已更新关联流水')
    await newSessionInWorkspace(browser, 'service-beta')
    await sendPrompt(browser, '接管 acme-org/service-beta#30', '已接管 acme-org/service-beta#30')
    const intake18 = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')
    const intake30 = intakesStore().intakes.find(i => i.number === 30 && i.repo === 'service-alpha')
    const intake31 = intakesStore().intakes.find(i => i.number === 31)
    const intakeBeta30 = intakesStore().intakes.find(i => i.number === 30 && i.repo === 'service-beta')
    check('D04', 'Takeovers record requirement excerpts, the parent plan with start intent, the progress-query flow entry and the same-number beta issue',
      Boolean(intake18) && intake18.bodyExcerpt?.includes('看板行内展示')
        && intake18.activity.some(a => a.type === 'progress-query')
        && Boolean(intake30) && intake30.startIntent?.requested === true && Array.isArray(intake30.plan?.items) && intake30.plan.items.length >= 2
        && Boolean(intake31) && intake31.parentKey === ALPHA_KEY + '#30'
        && Boolean(intakeBeta30) && intakeBeta30.spaceId === beta.id && intakeBeta30.parentKey === null,
      { count: intakesStore().intakes.length })

    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await clickBoardRefresh(browser)
    let body = await browser.bodyText()
    check('D05', 'Board regression: grouped rows for both spaces, iteration group, queued parent pair and fillers all render',
      body.includes('T43a 详情行工单') && body.includes('T43a 父单详情') && body.includes('T43a Beta 同号工单')
        && body.includes('空间 · Alpha 详情空间') && body.includes('空间 · Beta 详情空间') && body.includes('迭代（主单）'),
      { t43aMentions: (body.match(/T43a /g) ?? []).length })

    const storeFiles = () => ['spaces.json', 'intakes.json', 'executions.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f))
    const hashStores = () => storeFiles().map(f => path.basename(f) + ':' + sha256File(f)).join(',')
    const hashBeforeDetails = hashStores()

    await clickRowDetail(browser, '#18 T43a 详情行工单')
    let drawer = await drawerText(browser)
    const issueHrefRaw = (await browser.evalJs("document.querySelector('.hive-drawer a.hive-btn-primary')?.href ?? ''")).trim()
    const issueHref = issueHrefRaw.replace(/^"|"$/g, '')
    check('D06', 'Detail of a plain issue shows requirement excerpt, the body acceptance checklist, plan unknown, no blockers, not-connected PR/tests/review, flow entries, original-issue link and owner consult entry',
      drawer.includes('看板行内展示') && drawer.includes('真实证据展示') && drawer.includes('未知（未展开执行计划）') && drawer.includes('无已知阻塞')
        && drawer.includes('PR') && drawer.includes('测试') && drawer.includes('审查') && drawer.includes('未接入')
        && drawer.includes('接管') && drawer.includes('进度查询') && drawer.includes('咨询负责人') && drawer.includes('总管主会话')
        && !drawer.includes('不伪造') && !drawer.includes('首版')
        && issueHref === 'https://github.com/acme-org/service-alpha/issues/18',
      { issueHref, drawerHead: drawer.slice(0, 300) })
    // D22: native dialog accessibility — focus enters and stays trapped, Escape
    // closes with focus restored to the row button, Enter reopens.
    const focusEnters = (await browser.evalJs("document.querySelector('.hive-drawer-dialog').contains(document.activeElement)")).trim()
    for (let i = 0; i < 8; i += 1) await browser.press('Tab')
    const focusTrapped = (await browser.evalJs("document.querySelector('.hive-drawer-dialog').contains(document.activeElement)")).trim()
    await browser.press('Escape')
    await sleep(400)
    const closedAfterEscape = !(await drawerVisible(browser))
    const focusBackRaw = (await browser.evalJs("document.activeElement?.getAttribute('aria-label') ?? ''")).trim()
    const focusBack = focusBackRaw.replace(/^"|"$/g, '')
    await browser.press('Enter')
    await waitUntil('dialog reopened by Enter', async () => (await drawerVisible(browser)) ? true : null)
    check('D22', 'The detail dialog traps Tab focus, Escape closes it with focus back on the row button, and Enter reopens it',
      focusEnters.includes('true') && focusTrapped.includes('true') && closedAfterEscape && focusBack.startsWith('查看详情 #18'),
      { focusEnters, focusTrapped, closedAfterEscape, focusBack })
    await browser.screenshot(path.join(shotsDir, '01-detail-plain.png'))

    await selectField(browser, '事件', 'progress-query')
    await sleep(400)
    const flowRowCount = Number((await browser.evalJs("document.querySelectorAll('.hive-drawer .hive-flow-row').length")).trim())
    drawer = await drawerText(browser)
    const flowFiltered = flowRowCount === 1 && drawer.includes('进度查询') && !drawer.includes('要求开工')
    await selectField(browser, '事件', '')
    await sleep(400)
    const flowRowCountAll = Number((await browser.evalJs("document.querySelectorAll('.hive-drawer .hive-flow-row').length")).trim())
    check('D07', 'The activity flow filter narrows to progress-query only, and All restores every entry',
      flowFiltered && flowRowCountAll >= 2, { flowRowCount, flowRowCountAll })

    await clickRowDetail(browser, '#30 T43a 父单详情')
    drawer = await drawerText(browser)
    const parentChecklist = await browser.evalJs("Array.from(document.querySelectorAll('dialog.hive-drawer-dialog[open] details')).find(section => section.querySelector('summary')?.textContent === '验收清单')?.innerText ?? ''")
    check('D08', 'Parent detail renders the body checklist and the execution plan with absolute scope labels plus the registered child relation',
      parentChecklist.includes('核对联调结果') && !parentChecklist.includes('#31') && drawer.includes('执行计划') && drawer.includes('可开工') && drawer.includes('#31 T43a 子单详情') && drawer.includes('子单') && drawer.includes('要求开工'),
      { drawerHead: drawer.slice(0, 400) })
    await browser.screenshot(path.join(shotsDir, '02-detail-parent.png'))

    await clickRowDetail(browser, '#30 T43a Beta 同号工单')
    drawer = await drawerText(browser)
    const betaOk = drawer.includes('#30 T43a Beta 同号工单') && drawer.includes('Beta 正文') && drawer.includes('无父单') && drawer.includes('无登记子单') && !drawer.includes('执行子会话')
    await browser.screenshot(path.join(shotsDir, '03-detail-beta-same-number.png'))
    await clickButton(browser, '咨询负责人')
    await waitUntil('consult draft', async () => {
      const drafts = await draftValues(browser)
      const all = [...drafts.textareas, ...drafts.editables]
      return all.some(v => v.includes('hive_consult_owner') && v.includes('详情 Beta')) ? drafts : null
    }, 15_000)
    const consultDraft = await draftValues(browser)
    const draftText = [...consultDraft.textareas, ...consultDraft.editables].find(v => v.includes('hive_consult_owner')) ?? ''
    const ownerSessionStillNull = spacesStore().spaces.find(s => s.id === beta.id)?.repo?.owner?.sessionId == null
    check('D09', 'Same-number beta issue stays isolated and board consult prefills an unsent hive_consult_owner draft without creating an owner session',
      betaOk && draftText.includes('详情 Beta') && ownerSessionStillNull,
      { betaOk, draftHead: draftText.slice(0, 120), ownerSessionStillNull })
    await browser.screenshot(path.join(shotsDir, '04-consult-draft.png'))

    await openHivePanel(browser)
    await closeDrawerIfOpen(browser)
    await ensureBoardTab(browser)
    await clickBoardRefresh(browser)
    await selectField(browser, '仓库', ALPHA_KEY)
    await sleep(400)
    await browser.raw(['set', 'viewport', '1440', '620'])
    await browser.evalJs("document.querySelector('.hive-page').scrollTop = 120")
    await sleep(300)
    const scrollBefore = Number((await browser.evalJs("document.querySelector('.hive-page').scrollTop")).trim())
    await clickRowDetail(browser, '#18 T43a 详情行工单')
    await clickSummaryByText(browser, '需求')
    const requirementClosed = !(await sectionOpenState(browser, '需求'))
    const managerSessionId = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')?.mainSessionId ?? ''
    await clickButtonNamed(browser, '打开会话', managerSessionId)
    await waitUntil('native session opened', async () => (await composerVisible(browser)) ? true : null)
    const inSession = await composerVisible(browser)
    await openHivePanel(browser)
    await waitUntil('board rows back', async () => { const b = await browser.bodyText(); return b.includes('T43a 详情行工单') ? b : null })
    body = await browser.bodyText()
    const filterKept = !body.includes('T43a Beta 同号工单') && body.includes('T43a 详情行工单')
    const uiState = await boardUiState(browser)
    let scrollBack = -1
    try {
      scrollBack = await waitUntil('scroll position restored', async () => {
        const top = Number((await browser.evalJs("document.querySelector('.hive-page') ? document.querySelector('.hive-page').scrollTop : -1")).trim())
        return top >= 100 ? top : null
      }, 10_000)
    } catch { scrollBack = -1 }
    // Reopening the same issue after the round-trip must restore the collapsed section.
    await clickRowDetail(browser, '#18 T43a 详情行工单')
    const requirementStillClosed = !(await sectionOpenState(browser, '需求'))
    check('D10', 'Locating the manager native session works and returning keeps the repository filter, the collapsed requirement section and the list scroll position',
      inSession && filterKept && requirementClosed && requirementStillClosed && scrollBefore >= 100 && scrollBack >= 100
        && uiState?.filterRepo === ALPHA_KEY && Array.isArray(uiState?.closedSections) && uiState.closedSections.includes('requirement'),
      { inSession, filterKept, requirementClosed, requirementStillClosed, scrollBefore, scrollBack, uiState: uiState ? { filterRepo: uiState.filterRepo, closedSections: uiState.closedSections } : null })
    await browser.screenshot(path.join(shotsDir, '05-return-preserved.png'))
    await browser.raw(['set', 'viewport', '1440', '900'])
    await closeDrawerIfOpen(browser)
    await selectField(browser, '仓库', '')
    await sleep(300)

    const hashAfterDetails = hashStores()
    check('D11', 'Opening, filtering and closing details leaves every Hive store byte-identical (read-only detail projection)',
      hashBeforeDetails === hashAfterDetails && hashBeforeDetails !== '', { hashBeforeDetails, hashAfterDetails })

    await clickContaining(browser, '项目空间', { role: 'tab' })
    await waitUntil('alpha repo on spaces tab', async () => { const b = await browser.bodyText(); return b.includes('详情 Alpha') ? b : null })
    const spacesBody = await browser.bodyText()
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await sleep(400)
    await clickRowDetail(browser, '#18 T43a 详情行工单')
    await browser.raw(['set', 'media', 'dark'])
    await sleep(500)
    const darkBody = await drawerText(browser)
    await browser.screenshot(path.join(shotsDir, '06-dark-detail.png'))
    await closeDrawerIfOpen(browser)
    await browser.raw(['set', 'media', 'light'])
    const consoleText = await browser.consoleMessages()
    const errorText = await browser.pageErrors()
    const consoleBad = consoleText.split('\n').filter(l => /\berror\b/i.test(l) && !l.includes('favicon'))
    check('D12', 'Spaces tab regression passes and the detail drawer renders in dark theme without console errors or uncaught exceptions',
      spacesBody.includes('详情 Alpha') && spacesBody.includes('新建空间') && darkBody.includes('流水') && consoleBad.length === 0 && !errorText.trim(),
      { spacesOk: spacesBody.includes('详情 Alpha'), darkOk: darkBody.includes('流水'), consoleBad: consoleBad.slice(0, 5), errors: errorText.slice(0, 500) })

    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('D13', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    const alphaSpace = spacesStore().spaces.find(s => s.name === 'Alpha 详情空间')
    const mainSessionId = intake18?.mainSessionId
    if (!alphaSpace?.repo || typeof mainSessionId !== 'string') throw new Error('alpha binding or main session missing before the execution phase')
    const seedRef = { repoKey: ALPHA_KEY, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 50 }
    openIntakeStore(path.join(stateDir, 'intakes.json')).takeOver({
      space: alphaSpace,
      ref: seedRef,
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/50', title: 'T43a 执行详情单', state: 'OPEN', labels: [], bodyExcerpt: '执行详情验证', bodyTruncated: false, updatedAt: new Date().toISOString() },
      sessionId: mainSessionId,
      startRequested: true,
      queue: { ready: true },
    })
    fs.writeFileSync(path.join(rawDir, 'execution-fixture.json'), JSON.stringify({ number: 50, repoKey: ALPHA_KEY, spaceId: alphaSpace.id, mainSessionId, seededAt: new Date().toISOString() }, null, 2) + '\n')

    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    const control = await waitUntil('board probe control', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'board-control.json'), 'utf8')) } catch { return null } })
    const probeApi = async (method, pathname) => {
      const response = await fetch('http://127.0.0.1:' + control.port + pathname, { method, headers: { 'x-hive-probe-token': control.token }, signal: AbortSignal.timeout(180000) })
      const text = await response.text()
      if (!response.ok) throw new Error('probe ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800))
      return JSON.parse(text)
    }
    const detailsControl = await waitUntil('details probe control', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'details-control.json'), 'utf8')) } catch { return null } })
    const detailsProbeApi = async (method, pathname, body) => {
      const response = await fetch('http://127.0.0.1:' + detailsControl.port + pathname, {
        method,
        headers: { 'x-hive-probe-token': detailsControl.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(180000),
      })
      const text = await response.text()
      if (!response.ok) throw new Error('details probe ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800))
      return JSON.parse(text)
    }

    browser = new Browser('hive-details-' + runId + '-reopen')
    await browser.open(host2.url)
    // 2026-12-22 起重启后生命周期门禁需先核对停用窗口、再由主会话人工继续。
    const lifecycleFile = () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'lifecycle.json'), 'utf8')) } catch { return {} } }
    await detailsProbeApi('POST', '/manager-prompt', { text: '核对 Hive 停用窗口' })
    await waitUntil('lifecycle reconciled', () => (lifecycleFile().reconciliations ?? []).length > 0, 120_000)
    await detailsProbeApi('POST', '/manager-prompt', { text: '继续 Hive 调度' })
    await waitUntil('lifecycle resumed', () => lifecycleFile().phase === 'active', 120_000)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    body = await waitUntil('board after restart', async () => {
      const b = await browser.bodyText()
      return b.includes('T43a 执行详情单') && b.includes('空间 · Beta 详情空间') ? b : null
    })
    check('D14', 'After a Host restart the board and the detail inputs re-derive from durable stores', Boolean(body), {})

    fs.writeFileSync(holdFile, 'hold')
    await probeApi('POST', '/capacity/backfill')
    const running = await waitUntil('execution session running', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 50)
      return record?.sessionId ? status : null
    }, 120_000, 500)
    const runningRecord = running.records.find(r => r.number === 50)
    check('D15', 'The production capacity tick grants a formal seat and starts one real native execution session',
      runningRecord?.seats?.at(-1)?.status === 'held' && typeof runningRecord?.sessionId === 'string',
      { seat: runningRecord?.seats?.at(-1)?.status, sessionId: runningRecord?.sessionId })
    await clickBoardRefresh(browser)
    await waitUntil('running row on board', async () => {
      const b = await browser.bodyText()
      return b.includes('T43a 执行详情单') && b.includes('执行中') ? b : null
    }, 40_000)
    // executions.json legitimately moves with the production round (turn receipts
    // from the running session); the read-only claim for the detail window is that
    // space and intake records stay byte-identical while details are opened.
    const hashStoresDetail = () => ['spaces.json', 'intakes.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f)).map(f => path.basename(f) + ':' + sha256File(f)).join(',')
    const hashBeforeExecDetail = hashStoresDetail()
    await clickRowDetail(browser, '#50 T43a 执行详情单')
    drawer = await drawerText(browser)
    const execDetailOk = drawer.includes('分支与工作树') && drawer.includes('.worktree') && drawer.includes('执行会话') && drawer.includes('运行中') && drawer.includes('mock-echo')
    await browser.screenshot(path.join(shotsDir, '07-detail-execution-running.png'))
    await clickButtonNamed(browser, '打开会话', runningRecord.sessionId)
    await waitUntil('execution session opened', async () => (await composerVisible(browser)) ? true : null)
    const execSessionOpened = await composerVisible(browser)
    await openHivePanel(browser)
    const hashAfterExecDetail = hashStoresDetail()
    check('D16', 'Execution detail shows the real branch, worktree, running execution lineage and model, and open-session locates the native execution session',
      execDetailOk && execSessionOpened, { execDetailOk, execSessionOpened, drawerHead: drawer.slice(0, 400) })
    // D23: fork one real native side child session under the running execution
    // session and verify the detail lists it as a genuine member with native
    // parentSessionId ownership (not the shared manager bookkeeping).
    const forked = await waitUntil('native child fork', async () => {
      try { return await detailsProbeApi('POST', '/session/child', { parentSessionId: runningRecord.sessionId }) } catch { return null }
    }, 150_000, 2000)
    const rawList = await detailsProbeApi('GET', '/sessions')
    const rawChild = (rawList.items ?? []).find(item => item.sessionId === forked.childSessionId)
    check('D23a', 'A real native side child session is forked under the execution session and reads back with parentSessionId ownership',
      forked.ok === true && rawChild?.parentSessionId === runningRecord.sessionId,
      { childSessionId: forked?.childSessionId, rawParentSessionId: rawChild?.parentSessionId })
    await clickRowDetail(browser, '#50 T43a 执行详情单')
    drawer = await drawerText(browser)
    const childListed = drawer.includes('执行子会话') && drawer.includes(forked.childSessionId.slice(0, 8))
    await clickButtonNamed(browser, '打开会话', forked.childSessionId)
    await waitUntil('native child session opened', async () => (await composerVisible(browser)) ? true : null)
    const childOpened = await composerVisible(browser)
    await openHivePanel(browser)
    check('D23b', 'The execution detail lists the native child session as a real member and 打开会话 locates it',
      childListed && childOpened, { childListed, childOpened, drawerHead: drawer.slice(0, 400) })
    check('D17', 'Opening the execution detail is read-only (space and intake stores byte-identical across the detail window; execution receipts move only with the production round)',
      hashBeforeExecDetail === hashAfterExecDetail, { hashBeforeExecDetail, hashAfterExecDetail })

    fs.rmSync(holdFile, { force: true })
    await closeDrawerIfOpen(browser)
    await waitUntil('execution seat released', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 50)
      return record?.seats?.at(-1)?.status === 'released' ? status : null
    }, 240_000, 1000)
    await clickBoardRefresh(browser)
    body = await waitUntil('settled row on board', async () => {
      const b = await browser.bodyText()
      return b.includes('T43a 执行详情单') && b.includes('本轮完成') ? b : null
    }, 40_000)
    check('D18', 'After the round settles the board row shows round delivered while the detail keeps the registered branch and worktree', Boolean(body), {})

    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('D19', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const ghReadOnly = ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.slice(0, 5).join(' ') === 'api --hostname github.com user --jq'))
    check('D20', 'GitHub fixture served only read-only issue views and the user check, with no token leakage', ghReadOnly, { calls: ghCalls.length })
    const hostFingerprintAfter = fingerprintHost()
    check('D21', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.details-evidence.v1', task: 'Ghost-Hive#54 · T43a', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000); fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.details-evidence.v1', task: 'Ghost-Hive#54 · T43a', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    const sessions = ['hive-details-' + runId, 'hive-details-' + runId + '-reopen']
    for (const session of sessions) {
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
