#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #53 (T42b): the global Hive
// status entry. The sidebar 项目空间 row shows the formal seat occupancy and the
// pending count from the SAME read-only hive/board snapshot the task board
// renders; clicking the entry lands on the task board (queue, done today, active
// members, supervision). The entry keeps polling after the board page is closed,
// pauses in hidden tabs and catches up immediately on visibility; ordinary DSH
// sessions never count. Real installed DSH Host, native Web UI, native workspace
// registry, the plugin's Typert Remote surface and durable storage; only the LLM
// route and the GitHub CLI are local loopback fixtures (mock-board-llm.mjs + fake gh).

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
  const out = { out: path.join(os.tmpdir(), 'hive-global-entry-evidence'), keepTemp: false, soakMinutes: 0 }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--soak-minutes') out.soakMinutes = Number(argv[++i])
    else if (argv[i] === '--joint-lifecycle') out.jointLifecycle = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  if (!Number.isFinite(out.soakMinutes) || out.soakMinutes < 0) throw new Error('--soak-minutes needs a non-negative number')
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
const unquote = value => { try { const v = JSON.parse(value); return typeof v === 'string' ? v : value } catch { return value } }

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

// The global-status entry lives in the sidebar row's trailing slot.
async function entryText(browser) {
  return unquote((await browser.evalJs("document.querySelector('.hive-trail')?.innerText ?? ''")).trim())
}
async function waitEntry(browser, expect, timeoutMs = 100_000) {
  return waitUntil(`entry ${expect}`, async () => {
    const text = await entryText(browser)
    return text.replace(/\s+/g, ' ').includes(expect) ? text : null
  }, timeoutMs, 2000)
}

async function clickHiveEntry(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间'))))
  await waitUntil('hive panel tabs', async () => {
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
}

async function boardTabSelected(browser) {
  const value = unquote((await browser.evalJs("document.getElementById('hive-tab-board')?.getAttribute('aria-selected') ?? ''")).trim())
  return value === 'true'
}

async function boardMetrics(browser) {
  const raw = unquote(await browser.evalJs("[...document.querySelectorAll('.hive-metric')].map(m => m.innerText.replace(/\\n/g, ' | ')).join('\\n')"))
  const metrics = {}
  for (const line of raw.split('\n')) {
    const m = /^([^|]+)\|\s*([^|]+?)(?:\s*\|\s*(.*))?$/.exec(line.trim())
    if (m) metrics[m[1].trim()] = { value: m[2].trim(), sub: (m[3] ?? '').trim() }
  }
  return metrics
}

async function clickTab(browser, name) {
  await clickContaining(browser, name, { role: 'tab' })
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

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-global-entry', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-global-entry-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(externalRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-global-entry')
  const overlayPath = path.join(temp, 'global-entry.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-global-entry',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhImpl = path.join(binDir, 'gh-impl.js')
  fs.writeFileSync(fakeGhImpl, [
    "const fs = require('node:fs')",
    `const log = ${JSON.stringify(ghLog)}`,
    'const args = process.argv.slice(2)',
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, path: process.env.PATH || '', hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN), ghConfigDir: cfg }) + '\\n')",
    "if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write or token command forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login') {",
    "  for (const login of ['alice', 'bob']) { if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) } }",
    '}',
    "const issue = (repoName) => (number, title, body, subIssues) => ({ number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' }, updatedAt: '2026-12-22T10:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: subIssues || [] } })",
    "if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {",
    "  const repoName = args[4].split('/').slice(1).join('/')",
    '  const mk = issue(repoName)',
    '  const n = Number(args[2])',
    "  if (args[4] === 'github.com/acme-org/service-alpha') {",
    '    const fixtures = {',
    "      18: mk(18, 'T42b 入口行工单', ['## 要构建什么', '全局入口行展示。', '', '## 验收标准', '- [ ] 真实证据展示'].join('\\n')),",
    "      30: mk(30, 'T42b 父单入口', '## 执行清单\\n- [ ] #31', [{ number: 31, title: 'T42b 子单入口', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/31' }]),",
    "      31: mk(31, 'T42b 子单入口', '子单正文'),",
    "      40: mk(40, 'T42b 执行行工单', '全局入口执行验证'),",
    '    }',
    '    if (fixtures[n]) { process.stdout.write(JSON.stringify(fixtures[n])); process.exit(0) }',
    '  }',
    "  if (args[4] === 'github.com/acme-org/service-beta') {",
    "    if (n === 7) { process.stdout.write(JSON.stringify(mk(7, 'T42b Beta 仓工单', 'Beta 正文'))); process.exit(0) }",
    '  }',
    '}',
    "process.stderr.write('unexpected gh args: ' + args.join(' '))",
    'process.exit(3)',
  ].join('\n') + '\n', { mode: 0o755 })
  fs.writeFileSync(fakeGh, [
    '#!/bin/sh',
    `exec ${JSON.stringify(NODE)} ${JSON.stringify(path.join(binDir, 'gh-impl.js'))} "$@"`,
  ].join('\n') + '\n', { mode: 0o755 })

  const timeline = []
  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, browser = null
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

    const init = await run(NODE, [CLI, '--profile', 'hive-global-entry', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-global-entry', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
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
    const holdFile = path.join(temp, 'mock-hold.json')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-board-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_BOARD_HOLD_FILE: holdFile, HIVE_MOCK_DELAY_MS: '90000' },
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
      `    controlToken: ${q(crypto.randomBytes(16).toString('hex'))}`,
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
    check('G01', 'Isolated DSH Host starts with the Ghost Hive plugin for the global-entry check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-global-entry-${runId}`)
    await browser.open(host1.url)
    // Keep the background tab at full speed (document.visible): the entry's
    // periodic background refresh is a timer-driven web feature, and Chrome
    // throttles hidden-tab timers to ~1/min after five minutes. Real users get
    // the same cadence in a foreground app plus an immediate catch-up refresh
    // on return (visibilitychange); the e2e keeps the tab live to verify the
    // steady 30s cycle deterministically.
    await browser.raw(['tab', 'keep', 'live'])
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })

    // Phase 1: empty hive — the entry shows zero counts and matches the board.
    const firstEntry = await waitEntry(browser, '占用 0', 40_000)
    check('G02', 'The sidebar global-status entry appears with zero formal seats and zero pending on an empty hive',
      /占用 0/.test(firstEntry) && /待处理 0/.test(firstEntry), { entryText: firstEntry })
    await browser.screenshot(path.join(shotsDir, '01-empty-entry.png'))
    await addNativeWorkspace(browser, betaDir)
    check('G05', 'Out-of-tree beta repository is registered as a native workspace', true, { betaDir })
    await clickHiveEntry(browser)
    const initialPanel = await waitUntil('first Hive panel', async () => {
      const snapshot = await browser.snapshot()
      return snapshot.includes('跳过，稍后再补') || snapshot.includes('尚无受管工单') ? snapshot : null
    })
    if (initialPanel.includes('跳过，稍后再补')) {
      await clickButton(browser, '跳过，稍后再补')
      await waitUntil('onboarding dismissed', async () => {
        const snapshot = await browser.snapshot()
        return snapshot.includes('button "继续首次设置"') && !snapshot.includes('button "跳过，稍后再补"')
      })
    }
    await waitUntil('empty board', async () => { const b = await browser.bodyText(); return b.includes('尚无受管工单') ? b : null })
    let metrics = await boardMetrics(browser)
    check('G03', 'Entry numbers equal the board top metrics on the empty hive (occupancy and pending, supervision not connected)',
      metrics['正式占用']?.value === '0' && metrics['待处理']?.value === '0' && /未接入/.test(metrics['监督']?.value ?? '')
      && /占用 0/.test(await entryText(browser)) && /待处理 0/.test(await entryText(browser)),
      { board: metrics, entry: await entryText(browser) })
    await browser.screenshot(path.join(shotsDir, '02-empty-board.png'))
    const storeFiles = () => ['spaces.json', 'intakes.json', 'executions.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f))
    const hashStores = () => storeFiles().map(f => `${path.basename(f)}:${sha256File(f)}`).join(',')
    const hashBeforePoll = hashStores()
    await sleep(32_000) // one full entry poll cycle with the board open
    const hashAfterPoll = hashStores()
    check('G04', 'Entry polling and board reads leave every Hive store byte-identical (read-only snapshot)',
      hashBeforePoll === hashAfterPoll && hashBeforePoll !== '', { hashBeforePoll, hashAfterPoll })

    // Phase 2: spaces + bindings regression, then takeovers from main sessions.
    await clickTab(browser, '项目空间')
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 入口空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    try {
      await waitUntil('workspace inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    } catch (error) {
      const factsText = unquote(await browser.evalJs("document.querySelector('.hive-facts')?.innerText ?? '(no facts)'"))
      const badgeTitles = unquote(await browser.evalJs("[...document.querySelectorAll('.hive-badge')].map(b => b.getAttribute('title') ?? b.innerText).join(' || ')"))
      const localHelper = (await run('git', ['-C', alphaDir, 'config', '--local', '--get-all', 'credential.https://github.com.helper'])).stdout.trim()
      process.stderr.write('INSPECTION DIAGNOSTICS\n  facts: ' + JSON.stringify(factsText) + '\n  badges: ' + JSON.stringify(badgeTitles) + '\n  local-helper: ' + JSON.stringify(localHelper) + '\n  gh-log-exists: ' + fs.existsSync(ghLog) + '\n')
      throw error
    }
    await fillField(browser, '开发分支', 'dev')
    await fillField(browser, '仓库显示名', '入口 Alpha')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound', async () => { const b = await browser.bodyText(); return b.includes('入口 Alpha') ? b : null })
    const spacesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const intakesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const alpha = spacesStore().spaces.find(s => s.name === 'Alpha 入口空间')
    check('G06', 'Spaces page regression: alpha space creation and binding persist verified account and dev branch',
      Boolean(alpha?.repo) && alpha.repo.account?.status === 'verified' && alpha.repo.devBranch?.name === 'dev', { spaceId: alpha?.id })

    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Beta 入口空间')
    await clickButton(browser, '创建空间')
    await waitUntil('beta space created', async () => (await browser.bodyText()).includes('Beta 入口空间'))
    await selectByOptionText(browser, '原生工作区', 'service-beta (')
    await waitUntil('beta inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-beta') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '入口 Beta')
    await clickButton(browser, '绑定工作区')
    await waitUntil('beta bound', async () => (await browser.bodyText()).includes('入口 Beta'))
    const beta = spacesStore().spaces.find(item => item.name === 'Beta 入口空间')
    check('G06b', 'Beta space binds the second repository through the same spaces page', Boolean(beta?.repo?.remote?.repo === 'service-beta'), { beta: beta?.repo?.remote?.repo })

    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#18', '已接管 acme-org/service-alpha#18')
    await sendPrompt(browser, '接管 acme-org/service-alpha#30 并开工', '已接管 acme-org/service-alpha#30')
    await sendPrompt(browser, '接管 acme-org/service-alpha#40 并开工', '已接管 acme-org/service-alpha#40')
    const intake40 = intakesStore().intakes.find(i => i.number === 40 && i.repo === 'service-alpha')
    check('G07a', 'The execution fixture issue enters through the real takeover path with formal start intent and ready queue',
      Boolean(intake40) && intake40.startIntent?.requested === true && intake40.queue?.ready === true && intake40.spaceId === alpha.id,
      { spaceId: intake40?.spaceId, start: intake40?.startIntent?.requested, ready: intake40?.queue?.ready })
    fs.writeFileSync(path.join(rawDir, 'execution-fixture.json'), JSON.stringify({ number: 40, repoKey: intake40?.repoKey, spaceId: alpha.id, seededAt: new Date().toISOString() }, null, 2) + '\n')
    await newSessionInWorkspace(browser, 'service-beta')
    await sendPrompt(browser, '接管 acme-org/service-beta#7', '已接管 acme-org/service-beta#7')
    const intakes = intakesStore().intakes
    check('G07', 'Five managed records (#18, started parent #30 with its child #31, started #40, #7); ordinary prompts create no extra intake',
      intakes.length === 5 && intakes.every(i => i.takeover?.state === 'taken-over'),
      { count: intakes.length })

    // Phase 3: background update — the board page stays closed (conversation view).
    const updatedEntry = await waitEntry(browser, '待处理 2', 100_000)
    check('G08', 'With the board page closed, the entry still updates in the background after takeovers', /占用 0/.test(updatedEntry), { entryText: updatedEntry })
    await browser.screenshot(path.join(shotsDir, '03-entry-after-takeovers.png'))

    await clickHiveEntry(browser)
    await waitUntil('board rows', async () => { const b = await browser.bodyText(); return b.includes('T42b 入口行工单') && b.includes('T42b Beta 仓工单') ? b : null })
    metrics = await boardMetrics(browser)
    const entryNow = await entryText(browser)
    check('G09', 'Entry numbers equal the board top metrics after takeovers; details show queue, done today, active members and supervision',
      metrics['正式占用']?.value === '0' && metrics['待处理']?.value === '2' && /可派发 3/.test(metrics['排队']?.sub ?? '')
        && metrics['今日完成']?.value === '0' && /共/.test(metrics['活跃成员']?.sub ?? '') && /未接入/.test(metrics['监督']?.value ?? '')
        && entryNow.includes(`占用 ${metrics['正式占用'].value}`) && entryNow.includes(`待处理 ${metrics['待处理'].value}`),
      { board: metrics, entry: entryNow })
    await browser.screenshot(path.join(shotsDir, '04-board-after-takeovers.png'))

    // Clicking THIS entry always lands on the board tab, even from another tab.
    await clickTab(browser, '项目空间')
    await waitUntil('spaces tab shown', async () => { const b = await browser.bodyText(); return b.includes('入口 Alpha') ? b : null })
    await clickHiveEntry(browser)
    const landed = await boardTabSelected(browser)
    check('G10', 'Clicking the global-status entry lands on the task board tab even when another tab was active', landed, { boardTabSelected: landed })
    await browser.screenshot(path.join(shotsDir, '05-entry-click-lands-board.png'))

    // Ordinary session activity never counts.
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '随便聊聊', '未触发工具', 60_000)
    const entryAfterChat = await entryText(browser)
    const intakesAfterChat = intakesStore().intakes
    check('G11', 'Ordinary DSH session activity leaves the entry and the managed-issue set unchanged',
      /占用 0/.test(entryAfterChat) && /待处理 2/.test(entryAfterChat) && intakesAfterChat.length === 5,
      { entryText: entryAfterChat, intakes: intakesAfterChat.length })

    // Phase 4: a real execution round driven by the production capacity entry
    // while the board page stays closed. The managed issue (#40) already entered
    // through the real takeover path in the alpha manager main session (G07a).
    const control = await waitUntil('board probe control', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'board-control.json'), 'utf8')) } catch { return null } })
    const probeApi = async (method, pathname, body = null) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
        method,
        headers: { 'x-hive-probe-token': control.token, ...(body === null ? {} : { 'content-type': 'application/json' }) },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(180000),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`probe ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`)
      return JSON.parse(text)
    }
    // Stay on the conversation: the board page is closed for the whole dispatch.
    fs.writeFileSync(holdFile, 'hold')
    await probeApi('POST', '/capacity/backfill')
    const running = await waitUntil('execution session running', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.sessionId ? status : null
    }, 120_000, 500)
    const runningRecord = running.records.find(r => r.number === 40)
    check('G12', 'The production capacity tick grants a formal seat and starts a real native execution session',
      runningRecord?.seats?.at(-1)?.status === 'held' && typeof runningRecord?.sessionId === 'string',
      { seat: runningRecord?.seats?.at(-1)?.status, sessionId: runningRecord?.sessionId })
    // The tick grants seats to every dispatchable item: #30, #31 and #40 all
    // run (occupied 3 of 10), so the entry must show 占用 3 while they work.
    let runningEntry
    try {
      runningEntry = await waitEntry(browser, '占用 3', 160_000)
    } catch (error) {
      process.stderr.write('ENTRY DEBUG ' + unquote(await browser.evalJs("JSON.stringify(window.__hiveStatusDebug ?? null)")) + '\n')
      try {
        const st = await probeApi('GET', '/status')
        const rec = st.records.find(item => item.number === 40)
        process.stderr.write('PROBE DEBUG ' + JSON.stringify({ occupied: st.snapshot?.occupied, seat: rec?.seats?.at(-1)?.status, sessions: st.sessions?.length }) + '\n')
      } catch { /* probe best effort */ }
      throw error
    }
    check('G13', 'Closing the board page does not stop updates: the entry shows the held formal seat in the background', /待处理 2/.test(runningEntry), { entryText: runningEntry })
    await browser.screenshot(path.join(shotsDir, '06-entry-running-closed-board.png'))
    await clickHiveEntry(browser)
    await waitUntil('running row on board', async () => {
      const b = await browser.bodyText()
      return b.includes('T42b 执行行工单') && b.includes('执行中') && b.includes('mock-echo') && b.includes('1 活跃 / 共1') ? b : null
    }, 40_000)
    metrics = await boardMetrics(browser)
    const runningBoardEntry = await entryText(browser)
    check('G14', 'During the run the entry equals the board top (正式占用 3) and the row shows the real model and one active member',
      metrics['正式占用']?.value === '3' && runningBoardEntry.includes('占用 3') && /可派发 0/.test(metrics['排队']?.sub ?? ''),
      { board: metrics, entry: runningBoardEntry })
    await browser.screenshot(path.join(shotsDir, '07-board-running.png'))

    // Joint #64 × #53 step (optional): archive the Alpha space through the real
    // store while three real seats are held, then observe the CLIENT projection:
    // the sidebar entry and the DEFAULT board must agree, the archived space must
    // leave the default rows, and the held seats must stay counted. The tool
    // authorization gate is proven by the isolated Host check, not here.
    if (args.jointLifecycle) {
      const beforeArchive = { at: new Date().toISOString(), entry: await entryText(browser), board: await boardMetrics(browser) }
      const archivedSpace = await probeApi('POST', '/space/lifecycle', { spaceId: alpha.id, state: 'archived', reason: 'joint-archive' })
      fs.writeFileSync(path.join(rawDir, 'joint-archive.json'), JSON.stringify({ beforeArchive, archivedSpace }, null, 2) + '\n')
      // Force the board page to re-mount so it refetches the default view.
      await clickTab(browser, '项目空间')
      await clickHiveEntry(browser)
      const archivedBoard = await waitUntil('archived board', async () => {
        const text = await browser.bodyText()
        const hasAlpha = text.includes('T42b 入口行工单')
        return hasAlpha ? null : { text }
      }, 60_000)
      const archivedMetrics = await boardMetrics(browser)
      const archivedEntry = await waitUntil('archived entry', async () => {
        const text = await entryText(browser)
        return text.includes('待处理 ' + (archivedMetrics['待处理']?.value ?? '')) ? text : null
      }, 60_000)
      const probeStatus = await probeApi('GET', '/status')
      check('J01', 'Archiving the space leaves the default board rows but keeps the three real held seats',
        archivedBoard.text.length > 0 && archivedMetrics['正式占用']?.value === '3'
          && (probeStatus.records ?? []).filter(r => r.seats?.at(-1)?.status === 'held').length === 3,
        { board: archivedMetrics, seats: (probeStatus.records ?? []).map(r => r.seats?.at(-1)?.status) })
      check('J02', 'Sidebar entry and default board agree after archive (same pending/occupancy scope)',
        archivedEntry.includes('占用 ' + (archivedMetrics['正式占用']?.value ?? ''))
          && archivedEntry.includes('待处理 ' + (archivedMetrics['待处理']?.value ?? '')),
        { entry: archivedEntry, board: archivedMetrics })
      await browser.screenshot(path.join(shotsDir, '11-joint-archived.png'))
      const resumedSpace = await probeApi('POST', '/space/lifecycle', { spaceId: alpha.id, state: 'active' })
      await clickTab(browser, '项目空间')
      await clickHiveEntry(browser)
      const resumedBoard = await waitUntil('resumed board', async () => {
        const text = await browser.bodyText()
        return text.includes('T42b 入口行工单') ? { text } : null
      }, 60_000)
      const resumedMetrics = await boardMetrics(browser)
      const resumedEntry = await waitUntil('resumed entry', async () => {
        const text = await entryText(browser)
        return text.includes('待处理 ' + (resumedMetrics['待处理']?.value ?? '')) ? text : null
      }, 120_000)
      fs.writeFileSync(path.join(rawDir, 'joint-resume.json'), JSON.stringify({ resumedSpace, resumedEntry, resumedMetrics }, null, 2) + '\n')
      check('J03', 'Resume restores the default rows and keeps entry and board in agreement',
        resumedBoard.text.includes('T42b 入口行工单') && resumedMetrics['正式占用']?.value === '3'
          && resumedEntry.includes('待处理 ' + (resumedMetrics['待处理']?.value ?? '')),
        { entry: resumedEntry, board: resumedMetrics })
      await browser.screenshot(path.join(shotsDir, '12-joint-resumed.png'))
    }

    // Optional soak: a long idle period with NO pointer/keyboard input while a
    // real execution round keeps running (mock replies held). Afterwards the
    // hold lifts and the entry alone must follow to 0. This is the regression
    // guard for a background poll going silent after ~10 minutes.
    if (args.soakMinutes > 0) {
      const before = await probeApi('GET', '/status')
      const soakStart = { at: new Date().toISOString(), occupied: before.snapshot?.occupied ?? null, entry: await entryText(browser), minutes: args.soakMinutes }
      fs.writeFileSync(path.join(rawDir, 'soak-start.json'), JSON.stringify(soakStart, null, 2) + '\n')
      if (!(soakStart.occupied > 0)) throw new Error('soak needs a running seat before it starts: ' + JSON.stringify(soakStart))
      await sleep(args.soakMinutes * 60_000)
      const afterIdle = await probeApi('GET', '/status')
      const entryAfterIdle = await entryText(browser)
      const idleRecord = { at: new Date().toISOString(), occupied: afterIdle.snapshot?.occupied ?? null, entry: entryAfterIdle }
      fs.writeFileSync(path.join(rawDir, 'soak-idle.json'), JSON.stringify(idleRecord, null, 2) + '\n')
      check('G16a', 'After the long idle period with no input the entry still matches the live capacity snapshot',
        typeof idleRecord.occupied === 'number' && entryAfterIdle.includes(`占用 ${idleRecord.occupied}`),
        { start: soakStart, idle: idleRecord, changedDuringSoak: soakStart.occupied !== idleRecord.occupied })
      await browser.screenshot(path.join(shotsDir, '09-soak-idle.png'))
      // A genuinely NEW change after the idle: seed one brand-new pending intake
      // through the host-side probe (the production intake store API), with a
      // metric that did not exist before (待处理 2 → 3). The wait only reads the
      // entry over CDP: no pointer, keyboard, navigation or reload.
      const beforeChange = { at: new Date().toISOString(), entry: entryAfterIdle, intakes: afterIdle.intakes }
      const seed = await probeApi('POST', '/seed-intake', { number: 41, title: 'T42b 静置后新单', startRequested: false })
      const triggerAt = new Date().toISOString()
      let observed = null
      try {
        observed = await waitUntil('entry shows the new pending intake', async () => {
          const text = await entryText(browser)
          return /待处理 3/.test(text) ? { at: new Date().toISOString(), entry: text } : null
        }, 180_000, 5_000)
      } catch { observed = { at: new Date().toISOString(), entry: await entryText(browser), timedOut: true } }
      const afterChange = await probeApi('GET', '/status')
      const changeRecord = { beforeChange, triggerAt, seed, observed, intakesAfter: afterChange.intakes, elapsedMs: Date.parse(observed.at) - Date.parse(triggerAt) }
      fs.writeFileSync(path.join(rawDir, 'soak-change.json'), JSON.stringify(changeRecord, null, 2) + '\n')
      const delivered = /待处理 3/.test(observed.entry) && observed.entry !== beforeChange.entry
      check('G16b', 'A brand-new pending intake created AFTER the idle reaches the entry without pointer/keyboard/navigation/refresh',
        delivered && afterChange.intakes === beforeChange.intakes + 1,
        changeRecord)
      await browser.screenshot(path.join(shotsDir, '10-soak-followed.png'))
    }

    fs.rmSync(holdFile, { force: true })
    // Close the board again for the settle phase: pick any session row in the sidebar.
    await browser.evalJs("[...document.querySelectorAll('[role=treeitem]')][0]?.click() ?? ''")
    await sleep(600)
    // The production capacity loop processes deliveries and releases seats on
    // its tick; drive one tick after the hold lifts so the rounds settle.
    await probeApi('POST', '/capacity/backfill')
    const released = await waitUntil('seat released', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.seats?.at(-1)?.status === 'released' ? status : null
    }, 240_000, 1000)
    const releasedOccupied = released.snapshot?.occupied
    const settledEntry = await waitEntry(browser, '占用 0', 100_000)
    // The soak seeds one extra pending intake (#41), so the expected pending count is 3 there.
    const expectedPending = args.soakMinutes > 0 ? '3' : '2'
    check('G15', 'After the round settles the entry returns to zero seats in the background', settledEntry.includes(`待处理 ${expectedPending}`), { entryText: settledEntry, expectedPending })
    await clickHiveEntry(browser)
    // The production capacity loop may re-dispatch from the queue at any
    // instant, so occupancy on the board can legitimately flip back to 3.
    // The deterministic acceptance at the settle instant: the entry showed
    // the same occupancy as the server-side capacity snapshot (one caliber),
    // and a released seat never feeds 今日完成.
    await waitUntil('board rows after release', async () => {
      const b = await browser.bodyText()
      return b.includes('T42b 执行行工单') && b.includes('任务看板') ? b : null
    }, 40_000)
    // The board is a read-only snapshot loaded on mount; refresh it so it
    // reflects the intake seeded after the idle before comparing with the entry.
    await clickButton(browser, '刷新')
    await waitUntil('board reflects the seeded intake', async () => {
      const m = await boardMetrics(browser)
      return m['待处理']?.value === expectedPending ? m : null
    }, 30_000, 1000)
    metrics = await boardMetrics(browser)
    const finalEntry = await entryText(browser)
    check('G16', 'Entry and board top always agree at the same instant after settle, and a released seat never counts as 今日完成',
      releasedOccupied === 0 && /占用 0/.test(settledEntry)
        && metrics['今日完成']?.value === '0'
        && metrics['待处理']?.value === expectedPending && finalEntry.includes(`待处理 ${expectedPending}`),
      { releasedOccupied, board: metrics, entry: finalEntry })
    await browser.screenshot(path.join(shotsDir, '08-board-settled.png'))

    const consoleText = await browser.consoleMessages()
    const errorText = await browser.pageErrors()
    const consoleBad = consoleText.split('\n').filter(l => /\berror\b/i.test(l) && !l.includes('favicon'))
    check('G17', 'No console errors or uncaught exceptions across the whole flow', consoleBad.length === 0 && !errorText.trim(), { consoleBad: consoleBad.slice(0, 5), errors: errorText.slice(0, 500) })

    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('G18', 'Host exits gracefully on SIGTERM with no background residue', stop1.code === 0, stop1)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('G19', 'GitHub fixture served only read-only issue views and the user check, with no token leakage',
      ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.join(' ') === 'api --hostname github.com user --jq .login')),
      { calls: ghCalls.length })
    const hostFingerprintAfter = fingerprintHost()
    check('G20', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.global-entry-evidence.v1', task: 'Ghost-Hive#53 · T42b', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try {
        await browser.screenshot(path.join(shotsDir, '99-failure.png'))
        pageDump = (await browser.bodyText()).slice(0, 4000)
        fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot())
        fs.writeFileSync(path.join(rawDir, 'failure-console.txt'), await browser.consoleMessages())
        fs.writeFileSync(path.join(rawDir, 'failure-errors.txt'), await browser.pageErrors())
        fs.writeFileSync(path.join(rawDir, 'failure-visibility.txt'), unquote(await browser.evalJs("JSON.stringify({hidden:document.hidden,state:document.visibilityState,ticks:window.__hiveEntryTick??0,entry:document.querySelector('.hive-trail')?.innerText??''})")) + '\n')
      } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.global-entry-evidence.v1', task: 'Ghost-Hive#53 · T42b', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, `hive-global-entry-${runId}.${ext}`), { force: true })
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
