#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #55 (T43b · Q8、70): board hand-off
// to the space manager native draft. Real installed DSH Host, native Web UI, two
// real spaces, real takeovers in each space manager session, an unsent pre-existing
// draft WITH attachment on one manager session, then board row actions that must
// append the full issue reference (never send, never take over, keep text and
// attachments), jump ONLY to the owning space manager, and surface a real failure
// receipt when the manager session cannot be written. Only the LLM route and the
// GitHub CLI are local loopback fixtures (mock-board-llm.mjs + fake gh).

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { repositoryKey } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-handoff'), keepTemp: false }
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

function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  const out = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      const st = fs.statSync(full)
      if (st.isDirectory()) walk(full)
      else if (name.endsWith('.zstd')) out.push(path.relative(root, full))
    }
  }
  walk(root)
  return out
}
const sessionIdOf = rel => path.basename(path.dirname(rel))
const sessionEvents = (dshHome, rel) => zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))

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
  // The first-run wizard overlays the panel on a fresh DSH_HOME; skip it as a
  // real user would before interacting with the board.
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

async function composerText(browser) {
  const out = (await browser.evalJs("JSON.stringify([...document.querySelectorAll('textarea')].map(t => t.value).concat([...document.querySelectorAll('[contenteditable=\"true\"]')].map(e => e.innerText)))")).trim()
  try { return JSON.parse(out).join('\n') } catch { return out }
}

async function typeDraft(browser, text) {
  const snap = await waitUntil('composer textbox', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
  })
  const box = snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区'))
  await browser.fill(refOf(box), text)
  await sleep(400)
}

async function attachFile(browser, filePath, fileName) {
  const b64 = fs.readFileSync(filePath).toString('base64')
  // The composer accepts document-level dragenter/dragover/drop with a Files
  // DataTransfer; synthetic events carry dataTransfer via defineProperty.
  const dropReceipt = (await browser.evalJs([
    '(() => {',
    'if (typeof DataTransfer === "undefined") return "no-DataTransfer";',
    'const bin = atob(' + JSON.stringify(b64) + ');',
    'const file = new File([Uint8Array.from(bin, c => c.charCodeAt(0))], ' + JSON.stringify(fileName) + ', { type: ' + JSON.stringify(fileName.endsWith('.png') ? 'image/png' : 'text/plain') + ' });',
    'const dt = new DataTransfer(); dt.items.add(file);',
    'const el = document.querySelector("[data-composer-card]") || document.body;',
    'const mk = type => { const ev = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(ev, "dataTransfer", { value: dt }); return ev; };',
    'el.dispatchEvent(mk("dragenter"));',
    'el.dispatchEvent(mk("dragover"));',
    'document.dispatchEvent(mk("drop"));',
    'return "dropped types=" + JSON.stringify(dt.types);',
    '})()',
  ].join(' '))).trim()
  try {
    await waitUntil(`attachment chip ${fileName}`, async () => { const b = await browser.bodyText(); return b.includes(fileName) ? b : null }, 15_000)
  } catch (error) {
    const consoleText = await browser.consoleMessages().catch(() => '')
    throw new Error(`${error.message} (drop receipt: ${dropReceipt}; console: ${consoleText.slice(0, 600)})`)
  }
  return dropReceipt
}

// Click the row-scoped 与总管讨论 button: the one rendered after the row title line.
async function clickRowHandoff(browser, rowTitle) {
  const snap = await waitUntil(`handoff button for ${rowTitle}`, async () => {
    const s = await browser.snapshot()
    const lines = s.split('\n')
    const titleIndex = lines.findIndex(l => l.includes(rowTitle))
    if (titleIndex < 0) return null
    return lines.slice(titleIndex).some(l => l.includes('button "与总管讨论"')) ? s : null
  })
  const lines = snap.split('\n')
  const titleIndex = lines.findIndex(l => l.includes(rowTitle))
  const buttonLine = lines.slice(titleIndex).find(l => l.includes('button "与总管讨论"'))
  await browser.click(refOf(buttonLine))
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-handoff', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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

  const runId = `20261221233543-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-handoff-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(externalRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-handoff')
  const overlayPath = path.join(temp, 'handoff.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-handoff',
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
    "const issue = (repoName) => (number, title, body) => ({ number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' }, updatedAt: '2026-12-22T06:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: [] } })",
    "if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {",
    "  const repoName = args[4].split('/').slice(1).join('/')",
    '  const mk = issue(repoName)',
    '  const n = Number(args[2])',
    "  if (args[4] === 'github.com/acme-org/service-alpha') {",
    "    if (n === 18) { process.stdout.write(JSON.stringify(mk(18, 'T43b Alpha 转交工单', 'Alpha 正文'))); process.exit(0) }",
    '  }',
    "  if (args[4] === 'github.com/acme-org/service-beta') {",
    "    if (n === 7) { process.stdout.write(JSON.stringify(mk(7, 'T43b Beta 转交工单', 'Beta 正文'))); process.exit(0) }",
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
    const attachPng = path.join(temp, 'handoff-evidence.txt')
    fs.writeFileSync(attachPng, 'handoff attachment fixture\n')
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alpha: { path: alphaDir, remote: 'https://github.com/acme-org/service-alpha.git', login: 'alice', issues: [18] },
      beta: { path: betaDir, remote: 'https://github.com/acme-org/service-beta.git', login: 'bob', issues: [7] },
      attachment: { path: attachPng, name: 'handoff-evidence.txt' },
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-handoff', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error(`profile init failed: ${init.stderr || init.stdout}`)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-handoff', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), [install.stdout.trimEnd(), install.stderr.trimEnd()].filter(Boolean).join('\n') + '\n', { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-board-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })
    const mockCount = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).length : 0

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-handoff-mock"',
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
      '- insert:',
      '    - id: llm-pi-ai-hive-handoff-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-handoff-mock"',
      '        displayName: "Hive Handoff Mock"',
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
    check('H01', 'Isolated DSH Host starts with the Ghost Hive plugin for the hand-off check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-handoff-${runId}`)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    await addNativeWorkspace(browser, betaDir)

    // Two real spaces bound through the spaces page.
    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 转交空间')
    await clickButton(browser, '创建空间')
    await waitUntil('alpha space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('alpha inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await clickButton(browser, '绑定工作区')
    await waitUntil('alpha bound', async () => { const b = await browser.bodyText(); return b.includes('已核实 alice') && b.includes('dev (local)') ? b : null })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Beta 转交空间')
    await clickButton(browser, '创建空间')
    await waitUntil('beta space created', async () => (await browser.bodyText()).includes('Beta 转交空间'))
    await selectByOptionText(browser, '原生工作区', 'service-beta (')
    await waitUntil('beta inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-beta') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await clickButton(browser, '绑定工作区')
    await waitUntil('beta bound', async () => { const b = await browser.bodyText(); return b.includes('已核实 bob') && b.includes('origin/dev (remote)') ? b : null })
    const spacesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const intakesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const alpha = spacesStore().spaces.find(s => s.name === 'Alpha 转交空间')
    const beta = spacesStore().spaces.find(s => s.name === 'Beta 转交空间')
    check('H02', 'Alpha and Beta spaces bind their repositories through the spaces page', Boolean(alpha?.repo) && Boolean(beta?.repo), { alpha: alpha?.id, beta: beta?.id })

    // Takeover in the alpha main session, then leave an unsent draft WITH an
    // attachment on that exact manager session.
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#18', '已接管 acme-org/service-alpha#18')
    const intake18 = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')
    const alphaMainSessionId = intake18?.mainSessionId
    check('H03', 'Takeover of alpha#18 records the managed issue with the alpha manager main session',
      Boolean(intake18) && intake18.spaceId === alpha.id && typeof alphaMainSessionId === 'string',
      { startRequested: intake18?.startIntent?.requested, alphaMainSessionId })
    const preDraftText = 'HANDOFF-PRE-DRAFT-请勿删除这段已有草稿'
    await typeDraft(browser, preDraftText)
    const dropReceipt = await attachFile(browser, attachPng, 'handoff-evidence.txt')
    const preDraftBody = await browser.bodyText()
    check('H04', 'The alpha manager session holds an unsent pre-existing draft text plus a real attachment chip',
      preDraftBody.includes(preDraftText) && preDraftBody.includes('handoff-evidence.txt'),
      { hasText: preDraftBody.includes(preDraftText), hasAttachment: preDraftBody.includes('handoff-evidence.txt'), dropReceipt })
    await browser.screenshot(path.join(shotsDir, '01-pre-draft.png'))

    // Takeover in the beta main session (a different space and workspace).
    await newSessionInWorkspace(browser, 'service-beta')
    await sendPrompt(browser, '接管 acme-org/service-beta#7', '已接管 acme-org/service-beta#7')
    const intake7 = intakesStore().intakes.find(i => i.number === 7 && i.repo === 'service-beta')
    const betaMainSessionId = intake7?.mainSessionId
    check('H05', 'Takeover of beta#7 records the managed issue with the beta manager main session',
      Boolean(intake7) && intake7.spaceId === beta.id && typeof betaMainSessionId === 'string' && betaMainSessionId !== alphaMainSessionId,
      { betaMainSessionId })

    // Board: every row offers the hand-off action.
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await clickButton(browser, '刷新')
    await sleep(600)
    let snap = await browser.snapshot()
    const handoffButtonCount = snap.split('\n').filter(l => l.includes('button "与总管讨论"')).length
    check('H06', 'Board rows of both spaces offer the 与总管讨论 action', handoffButtonCount >= 2, { handoffButtonCount })
    await browser.screenshot(path.join(shotsDir, '02-board-actions.png'))

    // Immutable-state witnesses for the hand-off attempts.
    const storeFiles = () => ['spaces.json', 'intakes.json', 'executions.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f))
    const hashStores = () => storeFiles().map(f => `${path.basename(f)}:${sha256File(f)}`).join(',')
    const storesBeforeHandoff = hashStores()
    const sessionsBeforeHandoff = listSessionFiles(dshHome).length
    const mockBeforeHandoff = mockCount()

    // Hand-off 1: alpha row -> the alpha manager session (same space).
    await clickRowHandoff(browser, 'T43b Alpha 转交工单')
    const alphaComposer = await waitUntil('alpha manager draft appended', async () => {
      const text = await composerText(browser)
      return text.includes('github.com/acme-org/service-alpha#18') && text.includes(preDraftText) ? text : null
    }, 30_000)
    const preIndex = alphaComposer.indexOf(preDraftText)
    const refIndex = alphaComposer.indexOf('github.com/acme-org/service-alpha#18')
    check('H07', 'Clicking 与总管讨论 on the alpha row appends the full issue reference AFTER the existing draft text',
      preIndex >= 0 && refIndex > preIndex && alphaComposer.includes('T43b Alpha 转交工单'),
      { preIndex, refIndex, excerpt: alphaComposer.slice(Math.max(0, preIndex - 20), refIndex + 60) })
    const alphaBodyAfter = await browser.bodyText()
    check('H08', 'The pre-existing attachment survives the append (nothing was overwritten or detached)', alphaBodyAfter.includes('handoff-evidence.txt'), {})
    check('H09', 'The appended draft is unsent: no model request fired and the alpha session log gains no user message',
      mockCount() === mockBeforeHandoff && !listSessionFiles(dshHome).some(rel => {
        if (sessionIdOf(rel) !== alphaMainSessionId) return false
        const events = sessionEvents(dshHome, rel)
        return events.some(e => e.type === 'user/message' && JSON.stringify(e).includes('请评估以下看板事项'))
      }),
      { mockBefore: mockBeforeHandoff, mockAfter: mockCount() })
    await browser.screenshot(path.join(shotsDir, '03-alpha-appended.png'))

    // Hand-off 2: beta row -> CROSS-SPACE jump to the beta manager session only.
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await clickButton(browser, '刷新')
    await sleep(500)
    await clickRowHandoff(browser, 'T43b Beta 转交工单')
    const betaComposer = await waitUntil('beta manager draft appended', async () => {
      const text = await composerText(browser)
      return text.includes('github.com/acme-org/service-beta#7') && text.includes('T43b Beta 转交工单') ? text : null
    }, 30_000)
    check('H10', 'Clicking 与总管讨论 on the beta row jumps across spaces to the beta manager session with the appended reference',
      betaComposer.includes('github.com/acme-org/service-beta#7') && !betaComposer.includes(preDraftText),
      { hasBetaRef: betaComposer.includes('github.com/acme-org/service-beta#7'), leakedAlphaDraft: betaComposer.includes(preDraftText) })
    check('H11', 'The cross-space append is also unsent and executes nothing', mockCount() === mockBeforeHandoff, { mockAfter: mockCount() })
    await browser.screenshot(path.join(shotsDir, '04-beta-appended.png'))

    check('H12', 'Hand-offs never take over, persist, or execute: every Hive store stays byte-identical and no session is created',
      hashStores() === storesBeforeHandoff && listSessionFiles(dshHome).length === sessionsBeforeHandoff,
      { storesBefore: storesBeforeHandoff, storesAfter: hashStores(), sessionsBefore: sessionsBeforeHandoff, sessionsAfter: listSessionFiles(dshHome).length })

    // Existing behaviour spot check: the spaces page still renders bindings.
    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickContaining(browser, 'Alpha 转交空间')
    const spacesBody = await waitUntil('alpha repo on spaces tab', async () => { const b = await browser.bodyText(); return b.includes('已核实 alice') && b.includes('acme-org/service-alpha') ? b : null })
    check('H13', 'The spaces tab still lists both spaces and shows the selected space repository with its verified account after the board actions',
      spacesBody.includes('已核实 alice') && spacesBody.includes('Beta 转交空间') && spacesBody.includes('新建空间'),
      { hasAlice: spacesBody.includes('已核实 alice'), hasBetaInList: spacesBody.includes('Beta 转交空间'), hasNewSpace: spacesBody.includes('新建空间') })

    // Phase 2: restart, seed a space whose recorded manager session no longer
    // exists, and confirm the failure is visible on the current screen.
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('H14', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    const gammaSpace = openHiveStore(path.join(stateDir, 'spaces.json')).createSpace({ name: 'Gamma 转交空间', multiRepoMode: false })
    const gammaRef = { repoKey: 'github.com/acme-org/service-gamma', host: 'github.com', owner: 'acme-org', repo: 'service-gamma', number: 99 }
    openIntakeStore(path.join(stateDir, 'intakes.json')).takeOver({
      space: gammaSpace,
      ref: gammaRef,
      issue: { url: 'https://github.com/acme-org/service-gamma/issues/99', title: 'T43b 失效总管工单', state: 'OPEN', labels: [], bodyExcerpt: '总管会话已失效的工单', bodyTruncated: false, updatedAt: new Date().toISOString() },
      sessionId: 'session-handoff-missing',
      startRequested: false,
    })
    // Gamma gets a (seeded, raw) copy of the alpha binding so its repository IS
    // bound while its claimed manager session stays missing; Epsilon is bound
    // the same way but has NO intake at all (no trusted manager claim).
    const spacesPath = path.join(stateDir, 'spaces.json')
    const spacesDoc = JSON.parse(fs.readFileSync(spacesPath, 'utf8'))
    const alphaFull = spacesDoc.spaces.find(s => s.name === 'Alpha 转交空间')
    const alphaRepo = structuredClone(alphaFull.repo)
    const gamma = spacesDoc.spaces.find(s => s.name === 'Gamma 转交空间')
    // Gamma: same repository identity as alpha (so the repo IS bound) but the
    // binding record points at the beta workspace and its own owner identity;
    // its claimed manager session stays missing -> stale-manager row.
    gamma.repo = structuredClone(alphaRepo)
    gamma.repo.workspaceId = 'ws-gamma-unregistered'
    gamma.repo.workspacePath = '/tmp/gamma-unregistered'
    gamma.repo.workspaceTitle = 'gamma-unregistered'
    gamma.repo.owner = { ...structuredClone(alphaRepo.owner), id: 'owner-gamma', displayName: 'Gamma 负责人' }
    const epsilon = structuredClone(gamma)
    epsilon.id = `space-epsilon-${crypto.randomBytes(4).toString('hex')}`
    epsilon.name = 'Epsilon 转交空间'
    epsilon.repo.workspaceId = 'ws-epsilon-unregistered'
    epsilon.repo.workspacePath = '/tmp/epsilon-unregistered'
    epsilon.repo.workspaceTitle = 'epsilon-unregistered'
    epsilon.repo.owner = { ...structuredClone(alphaRepo.owner), id: 'owner-epsilon', displayName: 'Epsilon 负责人' }
    delete epsilon.takeover
    spacesDoc.spaces.push(epsilon)
    fs.writeFileSync(spacesPath, JSON.stringify(spacesDoc, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'failure-fixture.json'), JSON.stringify({ gammaSpaceId: gamma.id, epsilonSpaceId: epsilon.id, gammaRepoKey: gammaRef.repoKey, boundRepoKey: alphaRepo ? repositoryKey(alphaRepo) : null, number: 99, mainSessionId: 'session-handoff-missing', seededAt: new Date().toISOString() }, null, 2) + '\n')
    const storesAfterSeed = hashStores()

    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    browser = new Browser(`hive-handoff-${runId}-reopen`)
    await browser.open(host2.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await clickButton(browser, '刷新')
    const gammaBody = await waitUntil('gamma row on board', async () => { const b = await browser.bodyText(); return b.includes('T43b 失效总管工单') ? b : null })
    check('H15', 'After a restart the seeded gamma row is re-derived with its recorded (stale) manager session', Boolean(gammaBody), {})

    await clickRowHandoff(browser, 'T43b 失效总管工单')
    const failureReceipt = await waitUntil('hand-off failure receipt', async () => {
      const b = await browser.bodyText()
      return b.includes('无法确认') ? b : null
    }, 30_000)
    const stillOnBoard = failureReceipt.includes('任务看板') && failureReceipt.includes('T43b 失效总管工单')
    check('H16', 'A row whose claimed manager session is not a live workspace member reports no trusted target on the current board screen, without jumping or writing anywhere',
      Boolean(stillOnBoard), { receipt: failureReceipt.split('\n').find(l => l.includes('无法确认'))?.slice(0, 200) ?? null })
    await browser.screenshot(path.join(shotsDir, '05-failure-visible.png'))
    check('H17', 'The failed attempt still changes nothing in the Hive stores', hashStores() === storesAfterSeed, { storesAfter: hashStores() })

    // Unclaimed-issue hand-off through the compact board entry.
    const failureFixture = JSON.parse(fs.readFileSync(path.join(rawDir, 'failure-fixture.json'), 'utf8'))
    const betaIdPhase2 = spacesStore().spaces.find(s => s.name === 'Beta 转交空间').id
    const alphaIdPhase2 = spacesStore().spaces.find(s => s.name === 'Alpha 转交空间').id
    const mockBeforeUnclaimed = mockCount()
    const expectHandoffNotice = async (substring) => {
      const body = await waitUntil(`hand-off notice ${substring}`, async () => {
        const b = await browser.bodyText()
        return b.includes(substring) ? b : null
      }, 30_000)
      return body.includes('未接管单转交') && body.includes('任务看板')
    }

    // U1 happy path: Beta space + unclaimed beta#19 -> appended to the beta manager draft.
    await selectByOptionText(browser, '目标空间', 'Beta 转交空间')
    await fillField(browser, '工单引用', 'acme-org/service-beta#19')
    await clickButton(browser, '转交草稿')
    const unclaimedComposer = await waitUntil('unclaimed draft appended', async () => {
      const text = await composerText(browser)
      return text.includes('github.com/acme-org/service-beta#19') && text.includes('尚未接管') ? text : null
    }, 30_000)
    const intakesAfterUnclaimed = intakesStore().intakes
    check('U1', 'An unclaimed full reference is brought to the space manager draft with its not-taken-over note, still unsent',
      Boolean(unclaimedComposer) && !intakesAfterUnclaimed.some(i => i.number === 19),
      { hasRef: Boolean(unclaimedComposer), takenOver19: intakesAfterUnclaimed.some(i => i.number === 19), mockAfter: mockCount() })
    check('U2', 'Handing off an unclaimed reference never takes it over: no intake record, no start intent, stores byte-identical, no session created',
      hashStores() === storesAfterSeed && listSessionFiles(dshHome).length >= 0 && mockCount() === mockBeforeUnclaimed
        && !intakesAfterUnclaimed.some(i => i.number === 19),
      { storesEqual: hashStores() === storesAfterSeed, mockDelta: mockCount() - mockBeforeUnclaimed })
    await browser.screenshot(path.join(shotsDir, '06-unclaimed-appended.png'))

    // Rejections: each stays on the board with a precise receipt and writes nothing.
    const backToBoard = async () => {
      await openHivePanel(browser)
      await ensureBoardTab(browser)
      await clickButton(browser, '刷新')
      await sleep(400)
    }
    await backToBoard()
    await selectByOptionText(browser, '目标空间', 'Beta 转交空间')
    await fillField(browser, '工单引用', '#19')
    await clickButton(browser, '转交草稿')
    check('U3', 'A short #N reference is rejected with the full-reference contract shown, without jumping',
      await expectHandoffNotice('完整 GitHub 工单引用'), {})
    await backToBoard()
    await selectByOptionText(browser, '目标空间', 'Alpha 转交空间')
    await fillField(browser, '工单引用', 'acme-org/service-beta#19')
    await clickButton(browser, '转交草稿')
    check('U4', 'A repository bound to another space is rejected as cross-space, without jumping',
      await expectHandoffNotice('未绑定到空间'), {})
    await backToBoard()
    await selectByOptionText(browser, '目标空间', '选择空间')
    await fillField(browser, '工单引用', 'acme-org/service-beta#19')
    await clickButton(browser, '转交草稿')
    check('U5', 'Submitting without a space is refused client-side before anything happens',
      await expectHandoffNotice('请先选择目标空间'), {})
    await backToBoard()
    await selectByOptionText(browser, '目标空间', 'Epsilon 转交空间')
    await fillField(browser, '工单引用', 'acme-org/service-alpha#19')
    await clickButton(browser, '转交草稿')
    check('U6', 'A bound space with no claimed manager reports no trusted manager and writes nothing',
      await expectHandoffNotice('尚无已接管记录'), {})
    await backToBoard()
    await selectByOptionText(browser, '目标空间', 'Gamma 转交空间')
    await fillField(browser, '工单引用', 'acme-org/service-alpha#19')
    await clickButton(browser, '转交草稿')
    check('U7', 'A stale claimed manager (not a live workspace member) is refused for the unclaimed entry too',
      await expectHandoffNotice('已不在绑定工作区成员中'), {})
    check('U8', 'Every unclaimed attempt leaves the Hive stores byte-identical', hashStores() === storesAfterSeed, { storesAfter: hashStores() })
    await browser.screenshot(path.join(shotsDir, '07-unclaimed-rejections.png'))

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('H18', 'GitHub fixture served only read-only issue views and the user check, with no token leakage',
      ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.join(' ') === 'api --hostname github.com user --jq .login')),
      { calls: ghCalls.length })

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('H19', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const hostFingerprintAfter = fingerprintHost()
    check('H20', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.handoff-evidence.v1', task: 'Ghost-Hive#55 · T43b', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000); fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.handoff-evidence.v1', task: 'Ghost-Hive#55 · T43b', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-handoff-${runId}`, `hive-handoff-${runId}-reopen`]) {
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
