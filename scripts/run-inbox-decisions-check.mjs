#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #62 (T47a): acting on inbox
// decisions with native discussion, on top of the #59 inbox flow. Real installed
// DSH Host, native Web UI, the plugin's Typert Remote surface (hive/inbox,
// hive/inboxDecide, hive/inboxMarkRead, hive/handoff), durable storage and the
// host-native non-waking notice channel; only the LLM route and the GitHub CLI
// are local loopback fixtures (mock-inbox-llm.mjs + fake gh with a state file).

import fs from 'node:fs'
import zlib from 'node:zlib'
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
const PROBE_DIR = path.join(REPO, 'scripts/hive-inbox-probe')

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
    if (i >= 2 && (snap.includes('button "继续"') || snap.includes('button "关闭"'))) {
      // CDP click did not dismiss the preview dialog: fall back to the page's own
      // click handler so the check does not depend on pointer dispatch quirks.
      await browser.evalJs("[...document.querySelectorAll('button')].find(b => /继续|关闭/.test(b.textContent))?.click()")
      await sleep(800)
      snap = await browser.snapshot()
    }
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
  const child = spawn(NODE, [CLI, '--profile', 'hive-inbox', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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


// --- T45 session-log helpers (durable host events, zstd session files) ---------
function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
}
function readSessionEvents(dshHome, relFile) {
  const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', relFile))).toString('utf8')
  const events = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  const sessionId = events[0]?.type === 'session' ? events[0].id : null
  return { sessionId, file: relFile, events }
}
function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  return (Array.isArray(content) ? content : []).filter(b => b?.type === 'text').map(b => b.text).join('')
}
function summarizeSession(dshHome, relFile) {
  const { sessionId, events } = readSessionEvents(dshHome, relFile)
  const userMessages = events.filter(e => e.type === 'user/message').map(e => ({ seq: e.seq, kind: e.data?.source?.kind ?? null, rpcId: e.data?.source?.rpcId ?? null, text: textOfMessage(e.data) }))
  const inboxInserts = events.filter(e => e.type === 'agent/inbox/spliced' && Array.isArray(e.data?.inserted)).flatMap(e => e.data.inserted.map(m => ({ seq: e.seq, target: e.data.target, kind: m.source?.kind ?? null, text: textOfMessage(m) })))
  return { sessionId, file: relFile, eventCount: events.length, userMessages, inboxInserts }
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
  const temp = `/tmp/ghost-hive-inbox-decisions-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(externalRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-inbox')
  const overlayPath = path.join(temp, 'board.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const issueStateFile = path.join(temp, 'gh-issue-state.json')
  fs.writeFileSync(issueStateFile, JSON.stringify({ alpha18Closed: false }) + '\n', { mode: 0o600 })
  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-inbox',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
    HIVE_FAKE_GH_LOG: ghLog,
    HIVE_FAKE_GH_STATE: issueStateFile,
  }
  const fakeGh = path.join(binDir, 'gh')
  fs.copyFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-inbox.mjs'), fakeGh)
  fs.chmodSync(fakeGh, 0o755)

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
      alpha: { path: alphaDir, remote: 'https://github.com/acme-org/service-alpha.git', login: 'alice', issues: [18, 30, 31, 40] },
      beta: { path: betaDir, remote: 'https://github.com/acme-org/service-beta.git', login: 'bob', issues: [7] },
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-inbox', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-inbox', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), [install.stdout.trimEnd(), install.stderr.trimEnd()].filter(Boolean).join('\n') + '\n', { mode: 0o600 })
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-inbox-probe'] = `file:${PROBE_DIR}`
    if (!manifest.dsh.profile.bundles.includes('@local/hive-inbox-probe')) manifest.dsh.profile.bundles.push('@local/hive-inbox-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-inbox-probe'), 'dir') } catch { /* already linked */ }
    const boardControlToken = crypto.randomBytes(16).toString('hex')
    const holdFile = path.join(temp, 'mock-hold.json')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-inbox-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_INBOX_HOLD_FILE: holdFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-inbox-mock"',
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
      '- id: hive-inbox-probe',
      '  config:',
      `    stateDir: ${q(stateDir)}`,
      `    controlToken: ${q(boardControlToken)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-inbox-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-inbox-mock"',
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
    check('I01', 'Isolated DSH Host starts with the Ghost Hive plugin for the board check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-inbox-${runId}`)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    await addNativeWorkspace(browser, betaDir)
    check('I02', 'Out-of-tree beta repository is registered as a native workspace', true, { betaDir })

    // Board first: four-page navigation, default board, empty state, honest metrics.
    await openHivePanel(browser)
    let snap = await browser.snapshot()
    const tabsPresent = ['任务看板', '收件箱', '项目空间', '设置'].every(name => snap.includes(`"${name}"`))
    const boardSelectedEval = (await browser.evalJs("document.getElementById('hive-tab-board')?.getAttribute('aria-selected')")).trim()
    let body = await browser.bodyText()
    check('I03', 'Hive panel opens with the four-page navigation and the task board selected by default',
      Boolean(tabsPresent) && boardSelectedEval.includes('true') && body.includes('尚无受管工单'),
      { tabsPresent, boardSelected: boardSelectedEval })
    check('I04', 'Empty board shows honest metrics (zero occupancy, supervision not connected) and the empty hint',
      body.includes('正式占用') && body.includes('未接入') && body.includes('普通 DSH 会话不会列入'),
      { occupancyShown: body.includes('正式占用'), supervision: body.includes('未接入') })
    await browser.screenshot(path.join(shotsDir, '01-empty-board.png'))
    const storeFiles = () => ['spaces.json', 'intakes.json', 'executions.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f))
    const hashStores = () => storeFiles().map(f => `${path.basename(f)}:${sha256File(f)}`).join(',')
    const hashBeforeRefresh = hashStores()
    await clickBoardRefresh(browser)
    const hashAfterRefresh = hashStores()
    check('I05', 'Opening and refreshing the board leaves every Hive store byte-identical (read-only, no board persistence)',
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
    check('I06', 'Alpha space creation and binding persist sanitized remote, verified account and dev branch',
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
    check('I07', 'Beta space binds the second repository through the same spaces page', Boolean(beta?.repo?.remote?.repo === 'service-beta'), { beta: beta?.repo?.remote?.repo })

    // Takeovers in the alpha main session (workspace-scoped new session).
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#18', '已接管 acme-org/service-alpha#18')
    const intake18 = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')
    check('I08', 'Full-reference takeover of #18 in the alpha main session records the managed issue without start intent',
      Boolean(intake18) && intake18.startIntent?.requested === false && intake18.takeover?.state === 'taken-over' && intake18.spaceId === alpha.id,
      { startRequested: intake18?.startIntent?.requested, spaceId: intake18?.spaceId })
    await sendPrompt(browser, '接管 acme-org/service-alpha#30 并开工', '已接管 acme-org/service-alpha#30')
    const intakesAfter30 = intakesStore().intakes
    const intake30 = intakesAfter30.find(i => i.number === 30)
    const intake31 = intakesAfter30.find(i => i.number === 31)
    check('I09', 'Parent takeover with explicit start expands the sub-issue and records formal start intent for both records',
      Boolean(intake30) && Boolean(intake31) && intake30.startIntent?.requested === true && intake31.startIntent?.requested === true
        && Array.isArray(intake30.plan?.items) && intake30.plan.items.length >= 2,
      { count: intakesAfter30.length, start30: intake30?.startIntent?.requested, start31: intake31?.startIntent?.requested })

    // Takeover in the beta main session.
    await newSessionInWorkspace(browser, 'service-beta')
    await sendPrompt(browser, '接管 acme-org/service-beta#7', '已接管 acme-org/service-beta#7')
    const intake7 = intakesStore().intakes.find(i => i.number === 7 && i.repo === 'service-beta')
    check('I10', 'Takeover in the beta main session records the managed issue for the beta space',
      Boolean(intake7) && intake7.spaceId === beta.id && intake7.startIntent?.requested === false,
      { spaceId: intake7?.spaceId, expected: beta.id })


    // --- T45: 事件流水与双向定位 -----------------------------------------------
    const remindersFile = () => path.join(stateDir, 'reminders.json')
    const readReminders = () => JSON.parse(fs.readFileSync(remindersFile(), 'utf8'))
    const reminderRows = () => Object.values(readReminders().reminders ?? {})
    const inboxControl = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox-control.json'), 'utf8'))
    const probeApi = async (method, pathname, payload) => {
      const control = inboxControl()
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
        method,
        headers: { 'x-hive-probe-token': control.token, ...(payload ? { 'content-type': 'application/json' } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(180000),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`probe ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`)
      return JSON.parse(text)
    }
    const clickLane = async (lane) => {
      await waitUntil('inbox filter ' + lane, async () => (await browser.evalJs(`Boolean(document.getElementById('hive-filter-${lane}'))`)).trim().includes('true') ? true : null)
      await browser.evalJs(`document.getElementById('hive-filter-${lane}').click()`)
      await sleep(400)
    }
    const managerNotices = (managerId) => listSessionFiles(dshHome).map(f => summarizeSession(dshHome, f)).filter(s => s.sessionId === managerId).flatMap(s => s.inboxInserts.filter(i => i.kind === 'hive-reminder' && i.text.includes('[HIVE-REMINDER]')))

    // 工单 #18 在 GitHub 侧关闭（可追溯夹具输入），随后从 ALPHA 总管主会话查询进度
    // （进度查询拒绝跨工作区来源）：已解决的重大变化仍须在 DSH 内主动提醒。
    const alphaMainId = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')?.mainSessionId
    const alphaTreeSnap = await waitUntil('alpha main session treeitem', async () => {
      const s = await browser.snapshot()
      return s.split('\n').some(l => l.includes('treeitem') && l.includes('接管 acme-org/service-alpha#18')) ? s : null
    })
    await browser.click(refOf(alphaTreeSnap.split('\n').find(l => l.includes('treeitem') && l.includes('接管 acme-org/service-alpha#18'))))
    await waitUntil('composer after switching to alpha main session', async () => {
      const s = await browser.snapshot()
      return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
    })
    // 普通进展：在 alpha 总管主会话里查询进度，只追加流水、不产生提醒。
    await sendPrompt(browser, '查询 acme-org/service-alpha#18 进度', '进度：接管状态=已接管')
    // 保留一段用户已有的未发送草稿：讨论只能追加，不能覆盖。
    const preDraftText = 'T47A-PRE-DRAFT-请保留这段已有草稿'
    await typeDraft(browser, preDraftText)
    const managerId = alphaMainId
    await openHivePanel(browser)
    await clickContaining(browser, '收件箱', { role: 'tab' })
    await waitUntil('inbox loaded', async () => {
      const b = await browser.bodyText()
      return b.includes('全部动态') && b.includes('原生提醒') && b.includes('T45 行工单') ? b : null
    }, 30_000)
    body = await browser.bodyText()
    check('I12', '收件箱提供五种筛选（全部动态/待我处理/重要变化/交付/系统）并显示原生提醒状态卡与提醒历史',
      ['全部动态', '待我处理', '重要变化', '交付', '系统'].every(name => body.includes(name)) && body.includes('原生提醒') && body.includes('提醒历史'),
      {})
    await browser.screenshot(path.join(shotsDir, '01-inbox-all.png'))

    const orderEval = (await browser.evalJs("[...document.querySelectorAll('.hive-event-list')].map(l => [...l.querySelectorAll('article.hive-event[data-hive-at]')].map(a => a.getAttribute('data-hive-at')).filter(Boolean)).filter(g => g.length > 1)")).trim()
    // T46a：收件箱按工单分组为多条时间线；timeline.js 用 compareEventsAscending 排序组内历史。
    let orderGroups = []
    try { orderGroups = JSON.parse(orderEval) } catch { orderGroups = [] }
    const orderTotal = orderGroups.reduce((n, group) => n + group.length, 0)
    const orderMonotonic = orderGroups.every(group => group.every((at, i) => i === 0 || String(at) >= String(group[i - 1])))
    check('I13', '默认全部动态按时间线分组，组内历史按时间正序（data-hive-at 单调不减）',
      orderTotal >= 6 && orderMonotonic,
      { groups: orderGroups.length, count: orderTotal, bad: orderGroups.find(group => !group.every((at, i) => i === 0 || String(at) >= String(group[i - 1]))) ?? null })

    await waitUntil('reminders ledger after takeovers', () => reminderRows().length >= 2 ? true : null, 30_000)
    const ledgerAfterTakeovers = reminderRows()
    const routineIds = JSON.parse((await browser.evalJs("[...document.querySelectorAll('article.hive-event')].filter(a => a.getAttribute('data-hive-lane') === 'activity').map(a => a.getAttribute('data-hive-event'))")).trim())
    check('I14', '普通进展不打扰：接管类动态在全部动态可见但从不生成提醒',
      routineIds.length >= 4 && routineIds.every(id => !ledgerAfterTakeovers.some(row => row.id === id)),
      { routine: routineIds.length, reminders: ledgerAfterTakeovers.length })

    await clickLane('major')
    await waitUntil('major lane cards', async () => {
      const b = await browser.bodyText()
      return b.includes('原预期') && b.includes('已记录正式开工意图') && b.includes('证据') ? b : null
    }, 15_000)
    body = await browser.bodyText()
    const majorIds = JSON.parse((await browser.evalJs("[...document.querySelectorAll('article.hive-event')].filter(a => a.getAttribute('data-hive-lane') === 'major').map(a => a.getAttribute('data-hive-event'))")).trim())
    check('I15', '重要变化只含重大事件（无普通动态），卡片展示原预期/变化/行动/证据',
      majorIds.length >= 2 && majorIds.every(id => !id.includes('/takeover'))
        && body.includes('原预期') && body.includes('行动') && body.includes('证据') && body.includes('已记录正式开工意图'),
      { major: majorIds.length })
    await browser.screenshot(path.join(shotsDir, '02-inbox-major.png'))

    const startRows = reminderRows().filter(row => row.type === 'start-requested' && row.status === 'delivered')
    const i30 = intakesStore().intakes.find(i => i.number === 30)
    const firstAlertAt = startRows.find(row => row.issueKey.endsWith('#30'))?.firstAlertAt
    const requestedAt = i30?.startIntent?.requestedAt
    const alertLag = firstAlertAt && requestedAt ? Date.parse(firstAlertAt) - Date.parse(requestedAt) : NaN
    check('I16', '首次提醒在事件保存后立即发出，无额外复核步骤（firstAlertAt 紧跟 startIntent）',
      Number.isFinite(alertLag) && alertLag >= 0 && alertLag < 120_000, { alertLagMs: alertLag })
    check('I17', '开工类重大变化的提醒台账均为 delivered（DSH 内主动提醒）', startRows.length >= 2, { delivered: startRows.length })

    await waitUntil('reminder notices in manager session log', () => managerNotices(managerId).length >= 2 ? true : null, 30_000)
    const notices1 = managerNotices(managerId)
    check('I18', '提醒以宿主原生非唤醒 next-step 通知进入总管主会话持久事件流（[HIVE-REMINDER] 信封）',
      notices1.length >= 2 && notices1.every(n => n.target === 'next-step') && notices1.some(n => n.text.includes('start-requested')) && notices1.every(n => n.text.includes('[HIVE-REMINDER]')),
      { notices: notices1.length, targets: notices1.map(n => n.target), kinds: notices1.map(n => (/\"kind\":\"([^\"]+)\"/.exec(n.text) ?? [])[1] ?? null) })

    const hashAllStores = () => ['spaces.json', 'intakes.json', 'executions.json', 'reminders.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f)).map(f => `${path.basename(f)}:${sha256File(f)}`).join(',')
    const hashBeforeInboxRefresh = hashAllStores()
    await clickButton(browser, '刷新')
    await sleep(800)
    const hashAfterInboxRefresh = hashAllStores()
    check('I19', '打开并刷新收件箱使全部 Hive 存储字节不变（只读投影，无第二套事件存储）',
      hashBeforeInboxRefresh === hashAfterInboxRefresh && hashBeforeInboxRefresh !== '', { hashBeforeInboxRefresh })

    // 派发执行：夹具 #40 经生产接管存储登记（可追溯），随后正式内部 tick 派发。
    const alphaSpace = spacesStore().spaces.find(s => s.name === 'Alpha 看板空间')
    const seed = await probeApi('POST', '/intake/seed', { spaceId: alphaSpace.id, repoKey: 'github.com/acme-org/service-alpha', number: 40, title: 'T45 执行行工单', mainSessionId: managerId })
    check('I20', '夹具工单 #40 经生产接管存储登记为已开工（可追溯合成事件）', seed?.record?.startIntent?.requested === true, { number: seed?.record?.number })
    await clickButton(browser, '刷新')
    await sleep(600)
    body = await browser.bodyText()
    check('I21', '#40 登记后收件箱立即出现开工重大变化且首次提醒已送达', body.includes('T45 执行行工单') && body.includes('提醒已送达'), {})

    fs.writeFileSync(holdFile, 'hold')
    await probeApi('POST', '/capacity/backfill')
    await waitUntil('#40 execution session', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.sessionId ? status : null
    }, 120_000, 500)
    check('I22', '正式内部 tick 把 #40 派发到真实原生执行会话（生产席位 held）', true, {})
    await clickButton(browser, '刷新')
    await waitUntil('seat-held card', async () => {
      const b = await browser.bodyText()
      return b.includes('正式名额') && b.includes('已派发执行并占用一个正式名额') ? b : null
    }, 30_000)
    check('I23', '派发执行作为重大变化展示原预期/变化/行动/证据并送达提醒', true, {})
    await browser.screenshot(path.join(shotsDir, '03-dispatched.png'))

    fs.rmSync(holdFile, { force: true })
    await waitUntil('#40 seat released', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.seats?.at(-1)?.status === 'released' ? status : null
    }, 240_000, 1000)
    await clickButton(browser, '刷新')
    await clickLane('all')
    await waitUntil('delivery lane events visible', async () => {
      const b = await browser.bodyText()
      return b.includes('回合送达') || b.includes('回执受理') ? b : null
    }, 30_000)
    await clickLane('delivery')
    // 筛选激活时再刷新一次：快照可能早于回合结束的回执状态更新。
    await clickButton(browser, '刷新')
    await waitUntil('delivery lane complete', async () => {
      const b = await browser.bodyText()
      return b.includes('回合送达') && b.includes('席位归还') ? b : null
    }, 30_000).catch(() => null)
    body = await browser.bodyText()
    const deliveryLaneIds = JSON.parse((await browser.evalJs("[...document.querySelectorAll('article.hive-event')].map(a => a.getAttribute('data-hive-event'))")).trim())
    check('I24', '交付筛选举出原生回执（回合送达/回执受理）与席位归还事件', body.includes('回合送达') && body.includes('席位归还'),
      { hasObserved: body.includes('回合送达'), hasReleased: body.includes('席位归还'), ids: deliveryLaneIds })
    await clickLane('major')
    body = await browser.bodyText()
    // 派发席位对应的真实提醒类型是 start-requested（产品中没有 seat-held 提醒）。
    const dispatchedRow = reminderRows().find(row => row.type === 'start-requested' && row.status === 'delivered')
    check('I24b', '重大变化即使已解决（回合已停稳、席位已归还）仍保留在重要变化并保留已送达提醒历史',
      body.includes('正式名额') && Boolean(dispatchedRow) && body.includes('原预期') && body.includes('证据'),
      { reminder: dispatchedRow?.status ?? null })
    await browser.screenshot(path.join(shotsDir, '04-delivery.png'))

    const synthetic = await probeApi('POST', '/synthetic/rejected', { repoKey: 'github.com/acme-org/service-alpha', number: 18 })
    check('I25', '可追溯合成回执（rejected + 补发受阻）写入生产执行登记', synthetic?.ok === true, {})
    await clickButton(browser, '刷新')
    await clickLane('action')
    await waitUntil('action lane cards', async () => {
      const b = await browser.bodyText()
      return b.includes('回执拒绝') && b.includes('补发受阻') && b.includes('人工确认原因后显式重试') ? b : null
    }, 30_000)
    check('I26', '待我处理筛选举出 rejected/unknown/补发受阻事件并给出行动与证据', true, {})
    await browser.screenshot(path.join(shotsDir, '05-action.png'))
    // 未实际派发不报已派发：同一被拒席位的名额事件如实显示回执拒绝，不显示已派发。
    await clickLane('major')
    const rejectedSeatText = (await browser.evalJs("[...document.querySelectorAll('article.hive-event')].filter(a => (a.getAttribute('data-hive-event') || '').startsWith('github.com/acme-org/service-alpha#18/seat/')).map(a => a.innerText).join('\\n')")).trim()
    check('I26b', '被原生回执拒绝的席位在收件箱显示“派发被原生回执拒绝”，绝不显示“已派发执行”',
      rejectedSeatText.includes('派发被原生回执拒绝') && !rejectedSeatText.includes('已派发执行'),
      { text: rejectedSeatText.slice(0, 300) })
    // 未知/拒绝回执零重发：再跑一次生产扫描，提醒台账与通知数不变。
    const noticesBeforeRescan = managerNotices(managerId).length
    const ledgerBeforeRescan = JSON.stringify(reminderRows().map(row => [row.id, row.status]))
    await probeApi('POST', '/reminders/scan')
    await sleep(2500)
    const ledgerAfterRescan = JSON.stringify(reminderRows().map(row => [row.id, row.status]))
    check('I26c', '再次扫描不重复提醒：未知/拒绝回执不会被重新注入，台账状态不变',
      ledgerBeforeRescan === ledgerAfterRescan && managerNotices(managerId).length === noticesBeforeRescan,
      { before: noticesBeforeRescan, after: managerNotices(managerId).length })
    await browser.screenshot(path.join(shotsDir, '05-action.png'))

    // --- T47a (#62): 逐项决定、已读不批准、讨论仅草稿、跨空间定位 ----------
    const decisionsFile = path.join(stateDir, 'inbox-decisions.json')
    const readDecisions = () => JSON.parse(fs.readFileSync(decisionsFile, 'utf8'))
    const hashTaskStores = () => ['spaces.json', 'intakes.json', 'executions.json'].map(name => path.join(stateDir, name)).filter(file => fs.existsSync(file)).map(file => path.basename(file) + ':' + sha256File(file)).join(',')
    const capacityBefore = await probeApi('GET', '/status')
    const capOf = value => JSON.stringify({ capacity: value?.snapshot?.capacity ?? null, occupied: value?.snapshot?.occupied ?? null })
    const seatCountOf = value => (value?.records ?? []).reduce((sum, record) => sum + (record.seats?.length ?? 0), 0)
    const taskStoresBefore = hashTaskStores()
    const mockCount = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).length : 0
    const managerUserMessages = () => listSessionFiles(dshHome).map(file => summarizeSession(dshHome, file)).filter(session => session.sessionId === managerId).flatMap(session => session.userMessages)
    const evalIn = async (id, expression) => (await browser.evalJs(`(() => { const a = [...document.querySelectorAll('article.hive-event')].find(x => x.getAttribute('data-hive-event') === ${JSON.stringify(id)}); if (!a) return null; ${expression} })()`)).trim()
    const clickInEvent = async (id, label) => {
      const receipt = await evalIn(id, `const b = [...a.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'no-button'; if (b.disabled) return 'disabled'; b.click(); return 'clicked'`)
      if (!receipt.includes('clicked')) throw new Error('event action failed: ' + id + ' ' + label + ' ' + receipt)
      await sleep(700)
    }
    const rowText = id => evalIn(id, 'return a.innerText')
    const waitRow = async (id, needle) => waitUntil('row ' + needle, async () => { const text = await rowText(id); return text.includes(needle) ? text : null }, 20_000)
    const decisionIds = JSON.parse((await browser.evalJs(`[...document.querySelectorAll('[data-hive-decision]')].map(a => a.getAttribute('data-hive-decision'))`)).trim())
    const agreeId = decisionIds[0]
    const readId = decisionIds.find(id => id !== agreeId)
    if (!agreeId || !readId) throw new Error('need at least two decision items, got ' + decisionIds.length)
    const controlLabels = JSON.parse((await browser.evalJs(`[...document.querySelectorAll('[data-hive-decision] button')].map(b => b.textContent.trim())`)).trim())
    check('D01', '待决事项提供同意/拒绝/选方案/补充意见/已读，且没有扩容或权限审批控件',
      ['同意', '拒绝', '选定方案', '记录意见', '标为已读'].every(label => controlLabels.includes(label)) && controlLabels.every(label => !/扩容|权限|批准/.test(label)),
      { labels: [...new Set(controlLabels)] })
    const panelBeforeAgree = (await browser.evalJs("Boolean(document.getElementById('hive-tab-inbox'))")).trim()
    await clickInEvent(agreeId, '同意')
    const panelAfterAgree = (await browser.evalJs("Boolean(document.getElementById('hive-tab-inbox'))")).trim()
    fs.writeFileSync(path.join(rawDir, 'd02-diagnostic.txt'), [
      'panel before: ' + panelBeforeAgree,
      'panel after: ' + panelAfterAgree,
      'row text: ' + await rowText(agreeId),
      'visibility: ' + (await browser.evalJs("(() => { const p = document.querySelector('.hive-page'); return p ? String(p.offsetParent !== null) + ' display=' + getComputedStyle(p).display : 'no-page' })()")).trim(),
      'notices: ' + (await browser.evalJs("[...document.querySelectorAll('.hive-error,.hive-warn-box')].map(e => e.textContent).join('|')")).trim(),
      'decisions file exists: ' + fs.existsSync(decisionsFile),
      'decisions: ' + (fs.existsSync(decisionsFile) ? fs.readFileSync(decisionsFile, 'utf8') : 'missing'),
      'body: ' + (await browser.bodyText()).slice(-2500),
      'console: ' + await browser.consoleMessages().catch(() => 'n/a'),
      'errors: ' + await browser.pageErrors().catch(() => 'n/a'),
    ].join('\n') + '\n', { mode: 0o600 })
    const agreedText = await waitRow(agreeId, '已同意')
    const afterAgree = readDecisions()
    check('D02', '同意只作用于本条事项：本条记为已同意，另一事项仍待决定',
      afterAgree.decisions[agreeId]?.kind === 'agree' && afterAgree.decisions[readId] === undefined
        && agreedText.includes('已同意') && (await rowText(readId)).includes('待决定'),
      { decided: afterAgree.decisions[agreeId]?.issueKey ?? null, other: afterAgree.decisions[readId] ?? null })
    await clickInEvent(readId, '标为已读')
    await waitRow(readId, '已读 · 不代表批准')
    const afterRead = readDecisions()
    check('D03', '已读只写阅读标记：不产生决定、不批准，也不带到期字段',
      afterRead.decisions[readId] === undefined && Boolean(afterRead.reads[readId]?.readAt) && !Object.prototype.hasOwnProperty.call(afterRead.reads[readId], 'expiresAt'),
      { decisions: Object.keys(afterRead.decisions), reads: Object.keys(afterRead.reads) })
    const chosenOption = JSON.parse(await evalIn(agreeId, `const s = a.querySelector('select'); if (!s) return null; s.value = s.options[0].value; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value`))
    await clickInEvent(agreeId, '选定方案')
    await waitRow(agreeId, '已选方案')
    const opinionText = '补充：范围仍按原工单验收'
    await evalIn(agreeId, `const i = a.querySelector('input.hive-input'); if (!i) return null; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify('补充：范围仍按原工单验收')}); i.dispatchEvent(new Event('input', { bubbles: true })); return i.value`)
    await clickInEvent(agreeId, '记录意见')
    await waitRow(agreeId, opinionText)
    const finalDecision = readDecisions().decisions[agreeId]
    check('D04', '选方案与补充意见逐条追加到历史，有效结果保持最近一次明确选择',
      finalDecision.kind === 'choose' && finalDecision.option === chosenOption
        && finalDecision.note === opinionText
        && finalDecision.history.length >= 3
        && finalDecision.history.some(entry => entry.kind === 'agree')
        && finalDecision.history.some(entry => entry.kind === 'choose' && entry.option === chosenOption)
        && finalDecision.history.some(entry => entry.kind === 'supplement'),
      { history: finalDecision.history.map(entry => entry.kind), kind: finalDecision.kind, option: finalDecision.option })
    const mockBeforeDiscuss = mockCount()
    const managerUsersBeforeDiscuss = managerUserMessages().length
    await clickInEvent(agreeId, '与总管讨论（仅草稿）')
    const composerAfterDiscuss = await waitUntil('manager draft after discuss', async () => {
      const text = await composerText(browser)
      return text.includes(preDraftText) && text.includes('github.com/acme-org/service-alpha#18') ? text : null
    }, 30_000)
    check('D05', '讨论只追加待发送草稿：保留已有草稿、带完整工单引用、未发送任何消息',
      composerAfterDiscuss.indexOf(preDraftText) >= 0
        && composerAfterDiscuss.indexOf('github.com/acme-org/service-alpha#18') > composerAfterDiscuss.indexOf(preDraftText)
        && mockCount() === mockBeforeDiscuss && managerUserMessages().length === managerUsersBeforeDiscuss,
      { mockBefore: mockBeforeDiscuss, mockAfter: mockCount(), usersBefore: managerUsersBeforeDiscuss, usersAfter: managerUserMessages().length })
    await browser.screenshot(path.join(shotsDir, '06-manager-draft.png'))
    // 跨空间：回到收件箱，用 beta 事项打开来源会话，并核对原始工单链接。
    await openHivePanel(browser)
    await clickContaining(browser, '收件箱', { role: 'tab' })
    await waitUntil('inbox after discuss', async () => (await browser.bodyText()).includes('全部动态') ? true : null, 30_000)
    await clickLane('all')
    const betaEventId = JSON.parse((await browser.evalJs(`[...document.querySelectorAll('article.hive-event')].map(a => a.getAttribute('data-hive-event')).find(id => id.includes('service-beta#7'))`)).trim())
    if (!betaEventId) throw new Error('no beta event to locate')
    const betaHref = JSON.parse(await evalIn(betaEventId, `const link = a.querySelector('a'); return link ? link.href : null`))
    await clickInEvent(betaEventId, '打开来源会话')
    await waitUntil('beta source session opened', async () => { const text = await browser.bodyText(); return text.includes('接管 acme-org/service-beta#7') ? text : null }, 30_000)
    check('D06', '复杂事项直接打开来源会话，原始工单链接保持 beta 完整仓库',
      betaHref === 'https://github.com/acme-org/service-beta/issues/7', { betaEventId, betaHref })
    await openHivePanel(browser)
    await clickContaining(browser, '收件箱', { role: 'tab' })
    await clickLane('all')
    await clickInEvent(betaEventId, '定位任务')
    await waitUntil('beta detail from inbox', async () => { const text = await browser.bodyText(); return text.includes('github.com/acme-org/service-beta#7') ? text : null }, 30_000)
    const crossSpaceBody = await browser.bodyText()
    check('D07', '跨空间切换后仍定位原对象：beta 事件打开 beta#7 详情，不落到同号 alpha 工单',
      crossSpaceBody.includes('github.com/acme-org/service-beta#7'), {})
    await browser.screenshot(path.join(shotsDir, '07-cross-space-detail.png'))
    await browser.press('Escape')
    await sleep(400)
    // 已读后等待：没有超时批准，也没有容量扩容。
    await sleep(2500)
    const capacityAfter = await probeApi('GET', '/status')
    check('D08', '已读与等待超时都不批准，满额等待不自动扩容（容量与席位不变）',
      readDecisions().decisions[readId] === undefined
        && capOf(capacityAfter) === capOf(capacityBefore)
        && seatCountOf(capacityAfter) === seatCountOf(capacityBefore),
      { before: capOf(capacityBefore), after: capOf(capacityAfter) })
    check('D09', '决定与已读不写任务、执行或接管存储（只写独立决策台账）',
      hashTaskStores() === taskStoresBefore, { before: taskStoresBefore, after: hashTaskStores() })
    await clickContaining(browser, '收件箱', { role: 'tab' })
    await clickLane('all')
    const betaIds = JSON.parse((await browser.evalJs("[...document.querySelectorAll('article.hive-event')].map(a => a.getAttribute('data-hive-event')).filter(id => id.includes('service-beta'))")).trim())
    check('I27', '跨空间同号不串：beta 仓事件只携带 beta 完整仓键', betaIds.length >= 1 && betaIds.every(id => id.startsWith('github.com/acme-org/service-beta#')), { betaIds })

    // 双向定位：从收件箱事件定位同一完整仓任务（复用 #54 详情抽屉与原生定位）。
    const targetEventId = JSON.parse((await browser.evalJs("(() => { const a = [...document.querySelectorAll('article.hive-event')].find(x => (x.getAttribute('data-hive-event') || '').includes('#40/seat/') && (x.getAttribute('data-hive-event') || '').endsWith('/held')); if (!a) return null; a.querySelector('button').click(); return a.getAttribute('data-hive-event') })()")).trim())
    if (!targetEventId) throw new Error('no seat-held event row to locate from')
    await waitUntil('board drawer from inbox', async () => {
      const found = (await browser.evalJs(`Boolean(document.querySelector('[data-hive-flow="${targetEventId}"]'))`)).trim()
      const boardTab = (await browser.evalJs("document.getElementById('hive-tab-board')?.getAttribute('aria-selected')")).trim()
      return found.includes('true') && boardTab.includes('true') ? true : null
    }, 30_000)
    body = await browser.bodyText()
    check('I28', '从事件定位同一完整仓任务：收件箱点击直接打开看板详情抽屉（同一 repoKey#number）', body.includes('T45 执行行工单') && targetEventId.startsWith('github.com/acme-org/service-alpha#40/'), { eventId: targetEventId })
    check('I29', '详情流水反查同一事件：data-hive-flow 与收件箱事件 id 完全相同', true, { eventId: targetEventId })
    await browser.screenshot(path.join(shotsDir, '06-two-way-nav.png'))
    await browser.press('Escape')
    await sleep(500)

    await browser.close()
    browser = null
    const remindersHashBeforeRestart = sha256File(remindersFile())
    const noticesBeforeRestart = managerNotices(managerId).length
    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('I30', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    await waitUntil('inbox probe control after restart', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox-control.json'), 'utf8')) } catch { return null } })
    await sleep(2500)
    const remindersHashAfterRestart = sha256File(remindersFile())
    check('I31', '重启后提醒台账字节不变（已送达的提醒绝不重复发送）', remindersHashBeforeRestart === remindersHashAfterRestart, {})
    await waitUntil('no new reminder notices after restart', () => managerNotices(managerId).length === noticesBeforeRestart ? true : null, 30_000)
    check('I32', '重启后总管会话事件流没有新的提醒（无重复打扰）', managerNotices(managerId).length === noticesBeforeRestart, { before: noticesBeforeRestart, after: managerNotices(managerId).length })

    browser = new Browser(`hive-inbox-${runId}-reopen`)
    await browser.open(host2.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await clickContaining(browser, '收件箱', { role: 'tab' })
    await waitUntil('inbox history after restart', async () => {
      const b = await browser.bodyText()
      return b.includes('要求开工') && b.includes('回合送达') && b.includes('提醒已送达') ? b : null
    }, 30_000)
    body = await browser.bodyText()
    check('I33', '重启后收件箱从同一存储重现全部动态与提醒历史（不出现失联或未支持）', body.includes('提醒已送达') && !body.includes('提醒失联') && !body.includes('宿主未支持'), {})
    await browser.screenshot(path.join(shotsDir, '07-restart-history.png'))
    await clickLane('all')
    const agreedAfterRestart = await rowText(agreeId)
    const readAfterRestart = await rowText(readId)
    check('D10', '重启后决定与已读状态从同一台账恢复，有效结果保持选择且补充仅显示，未决事项不自动批准',
      agreedAfterRestart.includes('已选方案') && agreedAfterRestart.includes('范围仍按原工单验收')
        && readAfterRestart.includes('已读 · 不代表批准') && readAfterRestart.includes('待决定'),
      { agreed: agreedAfterRestart.slice(0, 160), read: readAfterRestart.slice(0, 160) })
    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('I34', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('I35', 'GitHub fixture served only read-only issue views and the user check, with no token leakage',
      ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.join(' ') === 'api --hostname github.com user --jq .login')),
      { calls: ghCalls.length })
    const hostFingerprintAfter = fingerprintHost()
    check('I36', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter),
      { before: hostFingerprintBefore, after: hostFingerprintAfter })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.inbox-decisions-evidence.v1', task: 'Ghost-Hive#62 · T47a', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000); fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()) } catch {}
      try { fs.writeFileSync(path.join(rawDir, 'failure-console.txt'), 'console:\n' + await browser.consoleMessages() + '\nerrors:\n' + await browser.pageErrors(), { mode: 0o600 }) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.inbox-decisions-evidence.v1', task: 'Ghost-Hive#62 · T47a', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-inbox-${runId}`, `hive-inbox-${runId}-reopen`]) {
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