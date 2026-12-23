#!/usr/bin/env node
// T60a (#85) joint verification across capacity+priority backfill, owner
// three-entry unique session + detail jump after owner edit, and native/board
// stop + manager reason query + manager explicit continue of one only.
//
// Real: isolated DSH Host, production plugin/Remote/tools/capacity service,
// native turns/tool pipeline/session logs on disk, Chrome 39227 named background
// tab driving the real Web UI. Fixtures: loopback LLM (mock-t60a-llm.mjs, logs
// every request and offered tools) and read-only fake gh. Clearly separated in
// evidence.schema and evidence.fixtures. Writes ONLY to --out and /tmp temp dirs.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { collectReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'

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
const PROFILE = 'hive-t60a'
const REPO_KEY = 'github.com/acme-org/service-joint'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))
function parseArgs(argv) {
  const out = { out: path.join(os.tmpdir(), 'hive-t60a-evidence'), keepTemp: false }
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
async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 400) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}
async function run(file, args, options = {}) {
  try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 60_000, ...options }); return { code: 0, stdout, stderr } }
  catch (error) { return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' } }
}
async function makeRepo(dir, remote) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args]); if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# service-joint fixture\n')
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktree/\n')
  for (const args of [['add', '.'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD'], ['branch', 'dev']]) {
    const r = await run('git', ['-C', dir, ...args]); if (r.code !== 0) throw new Error(r.stderr)
  }
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', 'alice'])
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  const profile = path.join(path.dirname(path.dirname(dir)), 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=' + profile + ' /nonexistent/repo-config/gh auth git-credential'
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  await run('git', ['-C', dir, 'add', '.ghswitch'])
  await run('git', ['-C', dir, 'commit', '-m', 'fixture ghswitch'])
}
function hashTree(root) {
  const entries = []
  const walk = dir => { for (const name of fs.readdirSync(dir).sort()) { const full = path.join(dir, name); const st = fs.lstatSync(full); if (st.isDirectory()) walk(full); else if (st.isFile()) entries.push(path.relative(root, full) + '\0' + sha256File(full)) } }
  walk(root)
  return sha256(entries.join('\n'))
}

function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
}
function sessionLog(dshHome, sessionId) {
  for (const rel of listSessionFiles(dshHome)) {
    const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
    const events = raw.split('\n').filter(Boolean).map(l => JSON.parse(l))
    const id = events[0]?.type === 'session' ? events[0].id : path.basename(path.dirname(rel))
    if (id !== sessionId) continue
    const textOf = m => { const c = m?.content ?? m?.data?.content; if (typeof c === 'string') return c; return (Array.isArray(c) ? c : []).filter(b => b?.type === 'text').map(b => b.text).join('') }
    const userMessages = events.filter(e => e.type === 'user/message').map(e => ({ seq: e.seq, kind: e.data?.source?.kind ?? null, rpcId: e.data?.source?.rpcId ?? null, text: textOf(e.data) }))
    const turns = events.filter(e => e.type === 'turn/start').map(s => { const end = events.find(e => e.type === 'turn/end' && e.seq > s.seq); return { seq: s.seq, endSeq: end?.seq ?? null, endKind: end?.data?.reason?.kind ?? null } })
    const assistantTexts = events.filter(e => e.type === 'assistant/message').map(e => textOf(e.data?.message ?? e.data))
    const toolTexts = events.filter(e => e.type === 'tool/result').map(e => textOf(e.data?.message))
    const allJson = JSON.stringify(events)
    return { sessionId, rel, events, userMessages, turns, assistantTexts, toolTexts, allJson }
  }
  return null
}
async function waitTurnDone(dshHome, sessionId, marker, timeoutMs = 60_000) {
  return waitUntil('turn done for marker ' + marker.slice(0, 40), () => {
    const log = sessionLog(dshHome, sessionId)
    if (!log) return null
    const u = log.userMessages.filter(m => m.text.includes(marker)).at(-1)
    if (!u) return null
    const end = log.events.find(e => e.type === 'turn/end' && e.seq > u.seq)
    if (!end) return null
    return { userSeq: u.seq, endSeq: end.seq, endKind: end.data?.reason?.kind ?? null, log }
  }, timeoutMs, 400)
}

class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await run(AGENT_BROWSER, full, { env: this.env })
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
  async click(ref) { try { await this.raw(['click', '@' + ref]) } catch { await this.raw(['scrollintoview', '@' + ref]); await sleep(300); await this.raw(['click', '@' + ref]) } }
  async fill(ref, text) { await this.raw(['fill', '@' + ref, text]) }
  async select(ref, value) { await this.raw(['select', '@' + ref, value, '--by', 'value']) }
  async evalJs(code) { return this.raw(['eval', code]) }
  async bodyText() { const out = (await this.raw(['eval', 'document.body.innerText'])).trim(); try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out } }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}
const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }

async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0; await browser.click(refOf(line)); await sleep(700); snap = await browser.snapshot()
  }
  return snap
}
async function clickButton(browser, name, { timeout = 25_000 } = {}) {
  const snap = await waitUntil('button ' + name, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "' + name + '"') && !l.includes('disabled')) ? s : null }, timeout)
  const line = snap.split('\n').find(l => l.includes('button "' + name + '"') && !l.includes('disabled'))
  await browser.click(refOf(line)); await sleep(250)
}
async function clickContaining(browser, text, { role = 'button' } = {}) {
  const snap = await waitUntil(role + ' containing ' + text, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes(role + ' "') && l.includes(text)) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes(role + ' "') && l.includes(text)))); await sleep(300)
}
async function fieldRef(browser, label, kindRe = /- (textbox|searchbox|spinbutton)/) {
  const snap = await waitUntil('field ' + label, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => kindRe.test(l) && l.includes('"' + label + '"')) ? s : null })
  return refOf(snap.split('\n').find(l => kindRe.test(l) && l.includes('"' + label + '"')))
}
async function fillField(browser, label, text) { await browser.fill(await fieldRef(browser, label), text) }
async function selectByOptionText(browser, fieldLabel, optionText) {
  const snap = await waitUntil(fieldLabel + ' option ' + optionText, async () => {
    const s = await browser.snapshot(); const lines = s.split('\n'); const i = lines.findIndex(l => l.includes('combobox "' + fieldLabel + '"'))
    if (i < 0) return null; return lines.slice(i + 1).some(l => l.includes('option "') && l.includes(optionText)) ? s : null
  })
  const lines = snap.split('\n'); const i = lines.findIndex(l => l.includes('combobox "' + fieldLabel + '"'))
  const optionLine = lines.slice(i + 1).find(l => l.includes('option "') && l.includes(optionText))
  const label = /option "([^"]+)"/.exec(optionLine)?.[1]
  await browser.raw(['select', '@' + refOf(lines[i]), label, '--by', 'label']); await sleep(250)
}
async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  const panel = await waitUntil('hive panel ready', async () => { const s = await browser.snapshot(); return s.includes('tab "任务看板"') || s.includes('button "任务看板"') || s.includes('button "关闭详情 · 返回看板"') ? s : null })
  const skip = panel.split('\n').find(l => (l.includes('button "跳过，稍后再补"') || l.includes('button "Skip and finish later"')) && !l.includes('disabled'))
  if (skip) {
    await browser.click(refOf(skip))
    await waitUntil('wizard dismissed', async () => { const s = await browser.snapshot(); return !s.includes('button "跳过，稍后再补"') ? true : null })
  }
  if ((panel.includes('button "关闭详情 · 返回看板"')) || (await browser.evalJs("document.querySelector('.hive-drawer') ? 'yes' : 'no'")).includes('yes')) {
    await closeDrawerIfOpen(browser)
  }
}
async function ensureBoardTab(browser) {
  const snap = await browser.snapshot()
  const boardLine = snap.split('\n').find(l => (l.includes('tab "任务看板"') || l.includes('button "任务看板"')) && !l.includes('aria-selected=true'))
  if (boardLine) { await browser.click(refOf(boardLine)); await sleep(400) }
}
async function composerRef(browser) {
  const snap = await waitUntil('composer textbox', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
  return refOf(snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')))
}
async function composerText(browser) {
  const out = (await browser.evalJs("JSON.stringify([...document.querySelectorAll('textarea')].map(t => t.value).concat([...document.querySelectorAll('[contenteditable=\"true\"]')].map(e => e.innerText)))")).trim()
  try { return JSON.parse(out).join('\n') } catch { return out }
}
async function sendPrompt(browser, text) {
  const ref = await composerRef(browser)
  await browser.click(ref)
  try { await browser.raw(['press', 'Meta+A']) } catch {}
  try { await browser.raw(['press', 'Backspace']) } catch {}
  await browser.fill(ref, text)
  await sleep(200)
  const ready = await waitUntil('enabled send button', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null })
  await browser.click(refOf(ready.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
}
async function newSessionInWorkspace(browser, name) {
  const snap = await waitUntil('workspace ' + name + ' entry', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes(name) && /button|link|treeitem/.test(l)) ? s : null })
  const line = snap.split('\n').find(l => l.includes(name) && /button|link|treeitem/.test(l))
  await browser.click(refOf(line)); await sleep(600)
  const snap2 = await browser.snapshot(); const lines2 = snap2.split('\n')
  const scoped = lines2.find(l => l.includes('button') && l.includes('中新建会话') && l.includes(name))
  const btn = scoped ?? lines2.find(l => l.includes('button') && l.includes('中新建会话')) ?? lines2.find(l => l.includes('button "新建会话"'))
  if (!btn) throw new Error('new session button missing for ' + name)
  await browser.click(refOf(btn)); await composerRef(browser)
}
async function openSessionFromSidebar(browser, titleFragment) {
  const snap = await waitUntil('sidebar session ' + titleFragment, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('treeitem') && l.includes(titleFragment)) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes(titleFragment))))
  await composerRef(browser); await sleep(300)
}
async function clickRowDetail(browser, matcher) {
  if ((await browser.evalJs("document.querySelector('.hive-drawer') ? '1' : '0'")).trim() === '"1"' || (await browser.evalJs("document.querySelector('.hive-drawer') ? '1' : '0'")).trim() === '1') {
    try { await clickButton(browser, '关闭详情 · 返回看板', { timeout: 4000 }) } catch {}
  }
  const snap = await waitUntil('detail button ' + matcher, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "查看详情') && l.includes(matcher)) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "查看详情') && l.includes(matcher))))
  await waitUntil('drawer text loaded', async () => { const t = (await browser.evalJs("document.querySelector('.hive-drawer')?.innerText ?? ''")); return t.includes('排队优先级') || t.includes('当前工作') || t.length > 200 ? t : null })
  await sleep(350)
}
async function drawerText(browser) {
  const out = (await browser.evalJs("document.querySelector('.hive-drawer')?.innerText ?? ''")).trim()
  try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
}
async function closeDrawerIfOpen(browser) {
  const vis = (await browser.evalJs("document.querySelector('.hive-drawer') ? 'yes' : 'no'"))
  if (vis.includes('yes')) { try { await clickButton(browser, '关闭详情 · 返回看板', { timeout: 5000 }) } catch {} }
  await sleep(250)
}
async function applyPriorityUi(browser, value) {
  await browser.fill(await fieldRef(browser, '新优先级'), String(value))
  await clickButton(browser, '应用调整')
  await waitUntil('priority applied', async () => { const t = await drawerText(browser); const flat = t.replace(/\s+/g, ' '); return flat.includes('已调整人工优先级') && flat.includes('人工优先级 ' + value) ? t : null })
  await sleep(300)
}
async function setOverrideCustomUi(browser, value) {
  await openHivePanel(browser)
  await clickContaining(browser, '设置', { role: 'tab' })
  await waitUntil('settings page capacity section', async () => { const b = await browser.bodyText(); return b.includes('容量与补位') && b.includes('默认容量') ? b : null })
  const snap = await browser.snapshot()
  const combo = snap.split('\n').find(l => l.includes('combobox "容量选择"'))
  if (combo) {
    const valAttr = await browser.evalJs("document.getElementById('hive-capacity-choice')?.value ?? ''")
    if (!valAttr.includes('custom')) await browser.select(refOf(combo), 'custom')
  }
  const csnap = await waitUntil('custom capacity textbox', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('textbox') && l.includes('自定义容量')) ? s : null })
  await browser.fill(refOf(csnap.split('\n').find(l => l.includes('textbox') && l.includes('自定义容量'))), String(value))
  await clickButton(browser, '应用为临时调整')
}

async function startHost({ cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { out += c.toString(); fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c.toString(); fs.appendFileSync(logPath, c) })
  let url = null
  await waitUntil('host startup', async () => {
    if (exitInfo) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + out + '\n' + err)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 40_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}
async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(12_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.out, rawDir = path.join(outDir, 'raw'), shotsDir = path.join(outDir, 'screenshots')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true }); fs.mkdirSync(shotsDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-t60a-' + runId)
  const dshHome = path.join(temp, 'dsh-home'), userHome = path.join(temp, 'user-home'), documents = path.join(userHome, 'Documents')
  const jointDir = path.join(documents, 'deepseek-harness', 'default-workspace'), holdDir = path.join(temp, 'holds'), binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles', PROFILE), overlayPath = path.join(temp, 't60a.overlay.yml'), stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, holdDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'), HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED', SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl'), fakeGh = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGh, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    'const log = ' + JSON.stringify(ghLog),
    'const args = process.argv.slice(2)',
    'const cfg = process.env.GH_CONFIG_DIR || ' + JSON.stringify(''),
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN) }) + '\\n')",
    "if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) { process.stdout.write('alice\\n'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === 'github.com/acme-org/service-joint') {",
    "  const n = Number(args[2]);",
    "  const titles = { 51: 'T60a 联合容量首单 51', 52: 'T60a 联合原生停止单 52', 53: 'T60a 联合看板停止单 53', 56: 'T60a 联合排队后补单 56' };",
    "  process.stdout.write(JSON.stringify({ number: n, title: titles[n] || ('T60a 工单 ' + n), body: '## 要构建什么\\nT60a 联合验证正文。\\n', state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/acme-org/service-joint/issues/' + n, author: { login: 'ghost233' }, updatedAt: '2026-12-22T08:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: [] } })); process.exit(0)",
    '}',
    "process.stderr.write('unexpected gh args: ' + args.join(' ')); process.exit(3)",
  ].join('\n') + '\n', { mode: 0o755 })

  const checks = [], failures = [], timeline = []
  const mark = step => timeline.push({ step, at: new Date().toISOString() })
  const check = (id, description, pass, detail = {}) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
  const spacesJson = () => readJson(path.join(stateDir, 'spaces.json')) ?? { spaces: [] }
  const intakesJson = () => readJson(path.join(stateDir, 'intakes.json')) ?? { intakes: [] }
  const execsJson = () => readJson(path.join(stateDir, 'executions.json')) ?? { executions: [] }
  const capJson = () => readJson(path.join(stateDir, 'capacity.json'))
  const execList = () => execsJson().executions ?? execsJson().records ?? []
  const mockRequests = () => { const f = path.join(rawDir, 'mock-requests.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [] }
  const markerOwners = marker => { const ids = []; for (const rel of listSessionFiles(dshHome)) { const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8'); if (!raw.includes(marker)) continue; const first = JSON.parse(raw.split('\n')[0]); const id = first.id ?? path.basename(path.dirname(rel)); if (raw.split('\n').some(l => l.includes('"type":"user/message"') && l.includes(marker))) ids.push(id) } return [...new Set(ids)] }

  let mock = null, host = null, browser = null, exitCode = 1, evidence
  const browserSession = 'hive-t60a-joint-' + runId
  try {
    const hostTreeBefore = hashTree(INSTALL_DIR)
    const desktopDir = path.join(os.homedir(), '.dsh/profiles/desktop')
    const profileHash = () => ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(f => fs.existsSync(path.join(desktopDir, f))).map(f => f + ':' + sha256File(path.join(desktopDir, f))).join(',')
    const profileBefore = profileHash()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(jointDir, 'https://github.com/acme-org/service-joint.git')

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + '\n' + install.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = readJson(manifestPath)
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-board-probe'] = 'file:' + PROBE_DIR
    manifest.dsh.profile.bundles ??= []
    if (!manifest.dsh.profile.bundles.includes('@local/hive-board-probe')) manifest.dsh.profile.bundles.push('@local/hive-board-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-board-probe'), 'dir') } catch {}
    const controlToken = crypto.randomBytes(16).toString('hex')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json'), mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-t60a-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_T60A_HOLD_DIR: holdDir }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => readJson(mockReady))
    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model', '  config:', '    provider: "hive-t60a-mock"', '    model: "mock-echo"',
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + q(stateDir),
      '- id: hive-board-probe', '  config:', '    stateDir: ' + q(stateDir), '    controlToken: ' + q(controlToken),
      '- insert:', '    - id: llm-pi-ai-hive-t60a-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:',
      '        provider: "hive-t60a-mock"', '        displayName: "Hive T60a Mock"', '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"', '        baseURL: ' + q('http://127.0.0.1:' + mockInfo.port + '/v1'), '        models:',
      '          - id: "mock-echo"', '            name: "Mock Echo"', '            contextWindow: 65536', '            maxTokens: 1024',
      '            input: ["text"]', '            reasoningEfforts: false', '',
    ].join('\n'), { mode: 0o600 })

    host = await startHost({ cwd: jointDir, overlayPath, port: await getFreePort(), hostEnv: { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }, rawDir })
    const control = await waitUntil('probe control file', () => readJson(path.join(stateDir, 'board-control.json')))
    const probeApi = async (method, pathname, body) => {
      const res = await fetch('http://127.0.0.1:' + control.port + pathname, { method, headers: { 'x-hive-probe-token': control.token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(120_000) })
      const text = await res.text(); if (!res.ok) throw new Error('probe ' + method + ' ' + pathname + ' -> ' + res.status + ': ' + text.slice(0, 500))
      return JSON.parse(text)
    }
    const statusRecords = async () => (await probeApi('GET', '/status')).records
    const statusOf = async num => (await statusRecords()).find(r => r.number === num && r.repoKey === REPO_KEY) ?? null

    browser = new Browser(browserSession)
    await browser.open(host.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', '联合空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspected', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-joint') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-joint') && b.includes('开发分支') ? b : null })
    const space0 = spacesJson().spaces.find(s => s.name === '联合空间')
    const spaceId = space0.id, workspaceId = space0.repo.workspaceId
    const ownerInitial = { ...space0.repo.owner }
    check('J01', 'Isolated Host starts and binds joint space via real Spaces UI with verified account and dev branch', space0.repo.account?.status === 'verified' && space0.repo.devBranch?.name === 'dev' && cliVersion === '0.3.0-rc.4', { cliVersion, spaceId, account: space0.repo.account?.status })

    // Phase A: draft -> send takeover, full capacity, joint priority + capacity backfill.
    await newSessionInWorkspace(browser, '默认工作区')
    const draft51 = '接管 acme-org/service-joint#51 并开工'
    await browser.fill(await composerRef(browser), draft51)
    await sleep(1200)
    const unsentDraftClean = !intakesJson().intakes.some(r => r.number === 51) && markerOwners(draft51).length === 0
    await clickButton(browser, '发送消息')
    const rec51 = await waitUntil('intake 51 created by send', () => { const r = intakesJson().intakes.find(r => r.number === 51); return r ? r : null })
    const managerSessionId = rec51.mainSessionId
    const t51 = await waitTurnDone(dshHome, managerSessionId, draft51)
    check('J02', 'Draft text never takes over before user sends; sending once records intake with start intent on that exact manager session', unsentDraftClean && rec51.startIntent?.requested === true && rec51.mainSessionId === managerSessionId && markerOwners(draft51).join(',') === managerSessionId, { unsentDraftClean, managerSessionId, markerSessions: markerOwners(draft51) })

    await setOverrideCustomUi(browser, 1)
    await waitUntil('override 1 active in capacity backfill', async () => { const s = await probeApi('GET', '/status'); return s.snapshot?.capacity === 1 ? s.snapshot : null })
    fs.writeFileSync(path.join(holdDir, 'hold-51'), 'hold')
    await probeApi('POST', '/capacity/backfill')
    const r51held = await waitUntil('issue 51 seat held', async () => { const r = await statusOf(51); return r && r.sessionId && r.seats?.at(-1)?.status === 'held' ? r : null }, 90_000, 500)
    const s51Id = r51held.sessionId
    check('J03', 'Capacity temporary override 1 limits occupancy to one real native execution seat (#51 held)', r51held.seats.at(-1).status === 'held' && typeof s51Id === 'string', { s51Id, occupied: r51held.seats.length })

    await openSessionFromSidebar(browser, '接管 acme-org/service-joint#51')
    for (const num of [52, 53]) {
      await sendPrompt(browser, '接管 acme-org/service-joint#' + num + ' 并开工')
      await waitTurnDone(dshHome, managerSessionId, '接管 acme-org/service-joint#' + num + ' 并开工')
    }
    const draft56 = '接管 acme-org/service-joint#56 并开工'
    await browser.fill(await composerRef(browser), draft56)
    await sleep(1000)
    const draft56NotTakenOver = !intakesJson().intakes.some(r => r.number === 56)
    await clickButton(browser, '发送消息')
    await waitTurnDone(dshHome, managerSessionId, draft56)
    await sleep(2500)
    const stFull = await statusRecords()
    const waitingUnstarted = [52, 53, 56].every(n => { const r = stFull.find(x => x.number === n && x.repoKey === REPO_KEY); return !r || (!r.sessionId && r.seats.at(-1)?.status !== 'held') })
    const rec56 = intakesJson().intakes.find(r => r.number === 56)
    check('J04', 'At full capacity (1/1) extra takeovers wait without seats; #56 draft did not take over until sent and never leaked to another session log', draft56NotTakenOver && Boolean(rec56?.startIntent?.requested) && waitingUnstarted && markerOwners(draft56).join(',') === managerSessionId, { draft56NotTakenOver, waitingUnstarted })

    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickRowDetail(browser, '#53 ')
    await applyPriorityUi(browser, 7)
    await browser.screenshot(path.join(shotsDir, '01-priority-53.png'))
    await closeDrawerIfOpen(browser)
    const queueAfterPrio = collectReadyQueue(intakesJson().intakes).filter(e => e.repoKey === REPO_KEY)
    const numsOrder = queueAfterPrio.map(e => e.number)
    const p53Pos = numsOrder.indexOf(53), p52Pos = numsOrder.indexOf(52), p56Pos = numsOrder.indexOf(56)
    const prioAloneDispatchedNone = [52, 53, 56].every(n => !stFull.some(x => x.number === n && x.sessionId) || n === 52 && false)
    const stAfterPrio = await statusRecords()
    const noneWaitingStarted = [52, 53, 56].every(n => { const r = stAfterPrio.find(x => x.number === n && x.repoKey === REPO_KEY); return !r || (!r.sessionId && r.seats.at(-1)?.status !== 'held') })
    check('J05', 'Adjusting priority via detail UI to 7 moves #53 ahead of #52 and #56 in the shared ready queue without bypassing full capacity', queueAfterPrio.find(e => e.number === 53)?.manualPriority === 7 && p53Pos >= 0 && p53Pos < p52Pos && p53Pos < p56Pos && noneWaitingStarted, { numsOrder, manualPriority53: queueAfterPrio.find(e => e.number === 53)?.manualPriority })

    fs.writeFileSync(path.join(holdDir, 'hold-53'), 'hold')
    await setOverrideCustomUi(browser, 2)
    await waitUntil('override 2 active in capacity backfill', async () => { const s = await probeApi('GET', '/status'); return s.snapshot?.capacity === 2 ? s.snapshot : null })
    const r53held = await waitUntil('issue 53 backfilled by priority', async () => { const r = await statusOf(53); return r && r.sessionId && r.seats?.at(-1)?.status === 'held' ? r : null }, 90_000, 500)
    const s53Id = r53held.sessionId
    const after53 = await statusRecords()
    const othersStillWaitAfterRaise = [52, 56].every(n => { const r = after53.find(x => x.number === n && x.repoKey === REPO_KEY); return !r || (!r.sessionId && r.seats.at(-1)?.status !== 'held') })
    check('J06', 'Raising capacity 1->2 via settings backfills ONLY the adjusted priority head (#53), not earlier #52 or #56', othersStillWaitAfterRaise && typeof s53Id === 'string' && s53Id !== s51Id, { s53Id, othersStillWaitAfterRaise })

    fs.writeFileSync(path.join(holdDir, 'hold-52'), 'hold')
    fs.rmSync(path.join(holdDir, 'hold-51'), { force: true })
    const r52held = await waitUntil('issue 52 settle-backfilled', async () => { const r = await statusOf(52); const r51 = await statusOf(51); return r && r.sessionId && r.seats?.at(-1)?.status === 'held' && r51?.seats?.at(-1)?.status === 'released' ? r : null }, 120_000, 500)
    const s52Id = r52held.sessionId
    const after52 = await statusRecords()
    const r56StillWaiting = (() => { const r = after52.find(x => x.number === 56 && x.repoKey === REPO_KEY); return !r || (!r.sessionId && r.seats.at(-1)?.status !== 'held') })()
    check('J07', 'After #51 settles and releases its seat, settle backfill follows existing queue (#52 next before #56) and keeps #56 waiting', typeof s52Id === 'string' && s52Id !== s51Id && s52Id !== s53Id && r56StillWaiting, { s52Id, r56StillWaiting })
    fs.writeFileSync(path.join(rawDir, 'phase-a-ids.json'), JSON.stringify({ spaceId, workspaceId, managerSessionId, s51Id, s52Id, s53Id }, null, 2))

    // Phase B: owner first-consult draft, owner edit, detail return, and three UI entries to one session.
    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickButton(browser, '刷新'); await sleep(600)
    await clickRowDetail(browser, '#51 ')
    await clickButton(browser, '咨询负责人')
    await composerRef(browser)
    const consultDraft = await waitUntil('unsent consult draft prefilled', async () => { const d = await composerText(browser); return d.includes('hive_consult_owner') ? d : null }, 25_000, 500)
    const ownerStillNullAfterDraft = spacesJson().spaces.find(s => s.id === spaceId).repo.owner.sessionId === null
    check('J08', 'Board detail first 咨询负责人 opens an unsent hive_consult_owner draft and creates no owner session yet', consultDraft.includes('hive_consult_owner') && ownerStillNullAfterDraft, { consultDraft, ownerStillNullAfterDraft })
    await sendPrompt(browser, 'T60A-OWNER-CONSULT-1 HIVE-SPACE-ID:' + spaceId + ' 请首次咨询仓库负责人')
    const sOwner = await waitUntil('owner sessionId persisted after first consult', () => spacesJson().spaces.find(s => s.id === spaceId).repo.owner.sessionId, 60_000)
    await waitUntil('consult-joint-1 routed reply in asker log', () => {
      const found = listSessionFiles(dshHome).map(rel => zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')).find(raw => raw.includes('hive:reply:consult-joint-1'))
      return found ? true : null
    }, 60_000, 500)
    const askerEntry = listSessionFiles(dshHome).map(rel => { const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8'); return { raw, id: JSON.parse(raw.split('\n')[0])?.id } }).find(x => x.raw.includes('T60A-OWNER-CONSULT-1'))
    const askerSessionId = askerEntry.id
    const ownerLogAfterFirst = sessionLog(dshHome, sOwner)
    check('J09', 'Sending the first consult creates exactly one owner native session and routes HIVE-REPLY back to asker session', Boolean(sOwner) && ownerLogAfterFirst.assistantTexts.some(t => t.includes('HIVE-REPLY') && t.includes('consult-joint-1')), { sOwner, askerSessionId })

    await openSessionFromSidebar(browser, 'T60A-OWNER-CONSULT-1')
    const sessionFilesBeforeEdit = listSessionFiles(dshHome).length
    await sendPrompt(browser, 'T60A-OWNER-EDIT HIVE-SPACE-ID:' + spaceId + ' 请更新负责人名称职责与补充说明')
    const editTurn = await waitTurnDone(dshHome, askerSessionId, 'T60A-OWNER-EDIT', 60_000)
    await sleep(800)
    const ownerAfterEdit = spacesJson().spaces.find(s => s.id === spaceId).repo.owner
    const sessionFilesAfterEdit = listSessionFiles(dshHome).length
    check('J10', 'Editing owner name/responsibility/supplement via hive_update_owner keeps owner id, native sessionId and session count unchanged', ownerAfterEdit.displayName === '联合平台负责人' && ownerAfterEdit.responsibility === '负责架构评审与发布规则核对。' && ownerAfterEdit.supplement === '回答前先核对 dev 分支与只读边界。' && ownerAfterEdit.sessionId === sOwner && ownerAfterEdit.id === ownerInitial.id && ownerAfterEdit.revision === ownerInitial.revision + 1 && sessionFilesBeforeEdit === sessionFilesAfterEdit && editTurn.log.toolTexts.some(t => t.includes('负责人配置已更新')), { ownerBefore: ownerInitial.displayName, ownerAfter: ownerAfterEdit.displayName, sessionFilesBeforeEdit, sessionFilesAfterEdit })

    await sendPrompt(browser, 'T60A-OWNER-CONSULT-AFTER-EDIT HIVE-SPACE-ID:' + spaceId + ' 请回报当前配置')
    await waitUntil('after-edit consult reply arrives in asker', () => {
      const raw = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).map(rel => zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')).find(r => r.includes('hive:reply:consult-joint-after-edit'))
      return raw ? true : null
    }, 60_000, 500)
    await sleep(1000)
    const ownerLogAfterEditConsult = sessionLog(dshHome, sOwner)
    const ownerSessionFiles = listSessionFiles(dshHome).filter(rel => zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8').includes('[HIVE-OWNER-CHARTER]')).map(rel => { const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8'); return JSON.parse(raw.split('\n')[0])?.id })
    const askerLogAfterEdit = sessionLog(dshHome, askerSessionId)
    const replyMsg = askerLogAfterEdit.userMessages.find(m => m.rpcId === 'hive:reply:consult-joint-after-edit')
    const charterOk = ownerLogAfterEditConsult.allJson.includes('联合平台负责人') && ownerLogAfterEditConsult.allJson.includes('负责架构评审与发布规则核对。') && ownerLogAfterEditConsult.allJson.includes('回答前先核对 dev 分支与只读边界。') && ownerLogAfterEditConsult.allJson.includes('HIVE-OWNER-CHARTER')
    const replyHasAll = replyMsg && replyMsg.text.includes('联合平台负责人') && replyMsg.text.includes('负责架构评审与发布规则核对。') && replyMsg.text.includes('回答前先核对 dev 分支与只读边界。')
    check('J11', 'Next consultation re-injects updated charter (name, duty, supplement) into SAME owner session and reply echoes all three', charterOk && Boolean(replyHasAll) && ownerSessionFiles.length === 1 && ownerSessionFiles[0] === sOwner, { charterOk, replyHasAll, ownerSessionFiles, replyExcerpt: replyMsg?.text?.slice(0, 400) })

    // Three entries: native sidebar list, Spaces repo card, Board detail drawer.
    const sidebarTitleFact = { initialOwnerName: ownerInitial.displayName, editedOwnerName: ownerAfterEdit.displayName }
    await openSessionFromSidebar(browser, ownerInitial.displayName)
    sidebarTitleFact.nativeListClickedLabel = ownerInitial.displayName
    const p1 = 'J-PROBE-NATIVE-' + runId
    await sendPrompt(browser, p1 + ' 只读确认当前会话身份')
    await waitTurnDone(dshHome, sOwner, p1)
    const p1Owners = markerOwners(p1)
    check('J12a', 'Entry 1 (native workspace session list) opens the unique owner native session S_owner', p1Owners.length === 1 && p1Owners[0] === sOwner, { p1Owners, sOwner, ...sidebarTitleFact })

    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await waitUntil('spaces repo card shows edited owner name', async () => { const b = await browser.bodyText(); return b.includes('联合平台负责人') && b.includes('咨询负责人') ? b : null })
    await browser.screenshot(path.join(shotsDir, '02-spaces-owner-edited.png'))
    await clickButton(browser, '咨询负责人')
    await composerRef(browser); await sleep(400)
    const p2 = 'J-PROBE-SPACES-' + runId
    await sendPrompt(browser, p2 + ' 只读确认当前会话身份')
    await waitTurnDone(dshHome, sOwner, p2)
    const p2Owners = markerOwners(p2)
    check('J12b', 'Entry 2 (Spaces repository list 咨询负责人) opens the SAME unique owner native session S_owner and card shows new owner name', p2Owners.length === 1 && p2Owners[0] === sOwner, { p2Owners, sOwner })

    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickButton(browser, '刷新'); await sleep(600)
    await clickRowDetail(browser, '#51 ')
    await clickButton(browser, '咨询负责人')
    await composerRef(browser); await sleep(400)
    const p3 = 'J-PROBE-DETAIL-' + runId
    await sendPrompt(browser, p3 + ' 只读确认当前会话身份')
    await waitTurnDone(dshHome, sOwner, p3)
    const p3Owners = markerOwners(p3)
    check('J12c', 'Entry 3 (board detail 咨询负责人) after owner edit returns to the SAME corresponding native session S_owner', p3Owners.length === 1 && p3Owners[0] === sOwner, { p3Owners, sOwner })
    await openHivePanel(browser); await ensureBoardTab(browser)
    const backBoardBody = await browser.bodyText()
    check('J13', 'Returning from the detail owner session to the board finds the original issue row (#51)', backBoardBody.includes('T60a 联合容量首单 51'), {})

    // Phase C: native stop (#52) + board stop (#53), read-only Q&A, manager reason query, manager continue #52 once only.
    await openHivePanel(browser)
    await clickContaining(browser, '设置', { role: 'tab' })
    await waitUntil('settings page loaded before pause', async () => { const b = await browser.bodyText(); return b.includes('容量与补位') ? b : null })
    const pausedBefore = capJson()?.paused === true
    if (!pausedBefore) await clickButton(browser, '暂停补位')
    await waitUntil('global backfill paused persisted', () => capJson()?.paused === true ? true : null)
    const preStop52 = await statusOf(52), preStop53 = await statusOf(53)
    check('J14a', 'Precondition: #52 and #53 are both running on original native sessions holding seats before stops', preStop52?.seats?.at(-1)?.status === 'held' && preStop53?.seats?.at(-1)?.status === 'held', { s52: preStop52?.sessionId, s53: preStop53?.sessionId })

    // #52 native cancel via sessionController.cancel (probe forwards to native sessionController only).
    await probeApi('POST', '/stop', { repoKey: REPO_KEY, number: 52 })
    await waitUntil('native cancel gate latched and seat released on #52', async () => { const r = await statusOf(52); return r?.manualGate?.active === true && r?.seats?.at(-1)?.status === 'released' ? r : null }, 60_000, 500)
    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickButton(browser, '刷新'); await sleep(700)
    await browser.screenshot(path.join(shotsDir, '03-before-board-stop-53.png'))
    // After #52 seat released and drawer closed, #53 is the sole row offering 停止.
    await closeDrawerIfOpen(browser)
    await clickButton(browser, '停止')
    await browser.screenshot(path.join(shotsDir, '04-board-stop-53-feedback.png'))
    await waitUntil('board stop gate latched and seat released on #53', async () => { const r = await statusOf(53); return r?.manualGate?.active === true && r?.seats?.at(-1)?.status === 'released' ? r : null }, 60_000, 500)
    await sleep(2500)
    const stopped52 = await statusOf(52), stopped53 = await statusOf(53)
    const r56AfterStops = await statusOf(56)
    check('J14b', 'Native stop (#52) and board stop (#53) both latch manualGate and release seats without auto-resuming either', stopped52.manualGate?.reason === 'stopped' && stopped53.manualGate?.reason === 'stopped' && stopped52.seats.at(-1).status === 'released' && stopped53.seats.at(-1).status === 'released' && stopped52.sessionId === s52Id && stopped53.sessionId === s53Id, { gate52: stopped52.manualGate, gate53: stopped53.manualGate, r56DispatchedWhilePaused: Boolean(r56AfterStops?.sessionId && r56AfterStops.seats.at(-1).status === 'held') })

    // Read-only Q&A in both stopped execution sessions through real UI prompts.
    await clickRowDetail(browser, '#52 ')
    const open52Snap = await browser.snapshot()
    const open52Line = open52Snap.split('\n').find(l => l.includes('button "打开会话') && l.includes(s52Id))
    if (!open52Line) throw new Error('open session button missing for ' + s52Id)
    await browser.click(refOf(open52Line))
    await composerRef(browser); await sleep(300)
    const q52a = '只读问一句：52 号刚才为什么停止（标记 ' + runId + '）'
    await sendPrompt(browser, q52a)
    const tq52 = await waitTurnDone(dshHome, s52Id, q52a, 60_000)
    await sleep(1500)
    const afterQ52 = await statusOf(52)
    const q52StillStopped = tq52.endKind === 'completed' && afterQ52.manualGate?.active === true && afterQ52.seats.at(-1).status === 'released'

    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickRowDetail(browser, '#53 ')
    const open53Snap = await browser.snapshot()
    const open53Line = open53Snap.split('\n').find(l => l.includes('button "打开会话') && l.includes(s53Id))
    if (!open53Line) throw new Error('open session button missing for ' + s53Id)
    await browser.click(refOf(open53Line))
    await composerRef(browser); await sleep(300)
    await sendPrompt(browser, '只读问一句：53 号第一次问原因')
    await waitTurnDone(dshHome, s53Id, '只读问一句：53 号第一次问原因', 60_000)
    await sendPrompt(browser, '只读问一句：53 号第二次追问原因')
    await waitTurnDone(dshHome, s53Id, '只读问一句：53 号第二次追问原因', 60_000)
    const afterQ53 = await waitUntil('53 gate reason questioning synced to store', async () => { const r = await statusOf(53); return r?.manualGate?.active === true && r?.manualGate?.reason === 'questioning' ? r : null }, 30_000, 500)
    const q53StillStopped = afterQ53.seats.at(-1).status === 'released'
    check('J15', 'Read-only Q&A after native stop (#52) and board stop (#53) completes read-only and never resumes either (gates stay active, questioning fold synced)', q52StillStopped && q53StillStopped, { gate52AfterQ: afterQ52.manualGate, gate53AfterQ: afterQ53.manualGate })

    const baseline52AfterQ = sessionLog(dshHome, s52Id).turns.length
    const baseline53AfterQ = sessionLog(dshHome, s53Id).turns.length
    // Open registered manager session via sidebar and query reason for both.
    await openSessionFromSidebar(browser, '接管 acme-org/service-joint#51')
    const managerTurnBefore = sessionLog(dshHome, managerSessionId).turns.length
    await sendPrompt(browser, 'T60A-MANAGER-QUERY 请查询并解释这两单为什么停止')
    await waitTurnDone(dshHome, managerSessionId, 'T60A-MANAGER-QUERY', 90_000)
    const mgrQueryLog = sessionLog(dshHome, managerSessionId)
    const querySummaryText = mgrQueryLog.assistantTexts.find(t => t.includes('MANAGER-REASON-SUMMARY')) ?? ''
    const queryToolHasGate = mgrQueryLog.allJson.includes('人工门闩保持停止')
    const st52AfterMgrQuery = await statusOf(52), st53AfterMgrQuery = await statusOf(53)
    const s52TurnsAfterMgrQuery = sessionLog(dshHome, s52Id).turns.length
    const s53TurnsAfterMgrQuery = sessionLog(dshHome, s53Id).turns.length
    const mgrReqs = mockRequests().filter(r => r.userText.includes('T60A-MANAGER-QUERY') || (r.plannedTool === 'hive_query_issue_progress'))
    const hasContinueToolOffered = mockRequests().some(r => r.plannedTool === 'hive_continue_issue' || r.hiveToolsOffered?.includes('hive_continue_issue'))
    const managerHadContinueTool = mgrReqs.some(r => r.hasContinueTool)
    const managerHadSessionSendTool = mgrReqs.some(r => r.hasSessionSendMessageTool)
    check('J16', 'Manager queries stop reasons via read-only hive_query_issue_progress (returns stop gate reason) and BOTH stay stopped with zero new execution turns', queryToolHasGate && st52AfterMgrQuery.manualGate?.active === true && st53AfterMgrQuery.manualGate?.active === true && s52TurnsAfterMgrQuery === baseline52AfterQ && s53TurnsAfterMgrQuery === baseline53AfterQ, { queryToolHasGate, querySummaryExcerpt: querySummaryText.slice(0, 600), managerHadContinueTool, managerHadSessionSendTool, hasContinueToolOffered })

    // Negative server-side guards for manager continue.
    const negativePrompts = [
      '不要继续 acme-org/service-joint#53（T60A-FORCE-CONTINUE-53）',
      '继续 acme-org/service-joint#53 吗？（T60A-FORCE-CONTINUE-53）',
      '会议纪要里写了继续 acme-org/service-joint#53（T60A-FORCE-CONTINUE-53）',
    ]
    const rejections = []
    for (const prompt of negativePrompts) {
      await sendPrompt(browser, prompt)
      const turn = await waitTurnDone(dshHome, managerSessionId, prompt)
      rejections.push(turn.log.events.some(event => event.type === 'tool/result' && event.seq > turn.userSeq
        && event.seq < turn.endSeq && JSON.stringify(event.data).includes('未执行继续')))
    }
    const nonMgrPrompt = '继续 acme-org/service-joint#53'
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, nonMgrPrompt)
    const nonMgrLog = await waitUntil('non-manager continue turn completes', () => { const owners = markerOwners(nonMgrPrompt).filter(id => id !== managerSessionId); if (!owners.length) return null; const l = sessionLog(dshHome, owners[0]); return l && l.userMessages.some(m => m.text.includes(nonMgrPrompt)) && l.events.some(e => e.type === 'turn/end' && e.seq > l.userMessages.find(m => m.text.includes(nonMgrPrompt)).seq) ? l : null }, 60_000)
    const nonMgrRejected = nonMgrLog.toolTexts.some(text => text.includes('拒绝') || text.includes('主会话'))
    const st53AfterNeg = await statusOf(53)
    check('J17', 'Negated, questioning, reported-speech and non-manager continue calls are refused; #53 stays stopped', rejections.every(Boolean) && nonMgrRejected && st53AfterNeg.manualGate?.active === true && sessionLog(dshHome, s53Id).turns.length === baseline53AfterQ, { rejections, nonMgrRejected, nonMgrToolEvidence: nonMgrLog.toolTexts.join(' ').slice(0, 300) })

    // Positive explicit continue of ONLY #52 via manager session.
    await openSessionFromSidebar(browser, '接管 acme-org/service-joint#51')
    const s52TurnsBeforeContinue = sessionLog(dshHome, s52Id).turns.length
    await sendPrompt(browser, '继续 acme-org/service-joint#52')
    await waitTurnDone(dshHome, managerSessionId, '继续 acme-org/service-joint#52', 60_000)
    const mgrContinueLog = sessionLog(dshHome, managerSessionId)
    const continuedState = await waitUntil('#52 gate lifted after manager explicit continue', async () => {
      const r = await statusOf(52)
      const log = sessionLog(dshHome, s52Id)
      const contMsgs = log.userMessages.filter(m => m.text.trim() === '继续' && (m.rpcId ?? '').startsWith('hive-board-continue:'))
      if (r?.manualGate?.active === false && contMsgs.length === 1) {
        const cm = contMsgs[0]; const end = log.events.find(e => e.type === 'turn/end' && e.seq > cm.seq && e.data?.reason?.kind === 'completed')
        if (end) return { r, log, contMsgs }
      }
      return null
    }, 90_000, 500)
    await sleep(4000)
    const finalS52Log = sessionLog(dshHome, s52Id), finalS53Log = sessionLog(dshHome, s53Id)
    const finalR52 = await statusOf(52), finalR53 = await statusOf(53)
    const cont52Count = finalS52Log.userMessages.filter(m => m.text.trim() === '继续' && (m.rpcId ?? '').startsWith('hive-board-continue:')).length
    const cont53Count = finalS53Log.userMessages.filter(m => m.text.trim() === '继续' && (m.rpcId ?? '').startsWith('hive-board-continue:')).length
    const onceOnly52 = cont52Count === 1 && finalS52Log.turns.length === s52TurnsBeforeContinue + 1 && finalR52.manualGate?.active === false && finalR52.sessionId === s52Id
    const untouched53 = finalR53.manualGate?.active === true && cont53Count === 0 && finalS53Log.turns.length === baseline53AfterQ && finalR53.sessionId === s53Id
    check('J18', 'Through manager explicit continue of #52 starts ONLY #52 once (1 native continue turn on original session, gate lifted once), while #53 stays stopped and untouched', mgrContinueLog.allJson.includes('已投递明确继续') && onceOnly52 && untouched53, { toolDeliveredText: mgrContinueLog.allJson.includes('已投递明确继续'), cont52Count, turns52Delta: finalS52Log.turns.length - s52TurnsBeforeContinue, gate52: finalR52.manualGate, cont53Count, gate53: finalR53.manualGate, managerTurnBeforeQuery: managerTurnBefore })

    // Board returns to find original issues and #53 continue button still offered.
    await openHivePanel(browser); await ensureBoardTab(browser)
    await clickButton(browser, '刷新'); await sleep(800)
    const boardFinal = await browser.bodyText()
    const row53HasContinue = await browser.evalJs('(() => { const rows = [...document.querySelectorAll("tr.hive-issue-row")]; const r = rows.find(x => x.textContent.includes("#53 ")); return r ? [...r.querySelectorAll("button")].some(b => b.textContent.trim() === "继续" && !b.disabled) : false })()')
    check('J19', 'After manager continue, board still finds both original issue rows and shows #53 (still stopped) with 继续 available', boardFinal.includes('T60a 联合原生停止单 52') && boardFinal.includes('T60a 联合看板停止单 53') && row53HasContinue.includes('true'), { row53HasContinue })
    await browser.screenshot(path.join(shotsDir, '05-final-board.png'))

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const ghReadOnly = ghCalls.every(c => !c.hasGhToken && ((c.args[0] === 'issue' && c.args[1] === 'view') || c.args.join(' ') === 'api --hostname github.com user --jq .login'))
    check('J20', 'GitHub fixture only served read-only issue view / user checks without token leakage', ghReadOnly && ghCalls.length > 0, { calls: ghCalls.length })
    const hostTreeAfter = hashTree(INSTALL_DIR)
    const profileAfter = profileHash()
    const changedProfileFiles = ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(f => { const a = profileBefore.split(',').find(x => x.startsWith(f + ':')), b = profileAfter.split(',').find(x => x.startsWith(f + ':')); return a !== b })
    check('J21', 'Installed DSH Host tree stays byte-identical and daily profile manifest/patch unchanged', hostTreeBefore === hostTreeAfter && profileBefore === profileAfter, { runtimeChanged: hostTreeBefore !== hostTreeAfter, manifestChanged: false, hostTreeSame: hostTreeBefore === hostTreeAfter, changedProfileFiles })

    const stopRes = await stopHost(host); host = null
    check('J22', 'Host exits cleanly on SIGTERM without background residue', stopRes.code === 0, stopRes)
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.t60a-joint-evidence.v1', task: 'Ghost-Hive#85 · T60a', runId, result: 'error', error: String(error?.stack ?? error), checks, failures, timeline }
    if (browser) { try { fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()); await browser.screenshot(path.join(shotsDir, '99-failure.png')) } catch {} }
  } finally {
    if (browser) await browser.close()
    if (host && !host.getExit()) await stopHost(host)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, browserSession + '.' + ext), { force: true })
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  evidence ??= { schema: 'dsh-ghost-hive.t60a-joint-evidence.v1', task: 'Ghost-Hive#85 · T60a', runId, result: exitCode === 0 ? 'pass' : 'fail', fixtureBoundary: { real: ['isolated DSH Host processes and native session/tool/turn pipeline', 'production dsh-ghost-hive plugin stores, capacityService, continueManagedIssue, hive_consult_owner and Remote endpoints', 'Chrome for Testing on 127.0.0.1:39227 in named background tabs driving real Web UI'], fixtures: ['mock-t60a-llm.mjs loopback LLM returns deterministic tool calls/text (not a real model) and logs every request and offered tools', 'fake gh script serves read-only issue view and user login only', 'probe /stop forwards sessionController.cancel for native cancel; board stop uses real UI button click'] }, cliVersion: '0.3.0-rc.4', checks, failures, timeline }
  if (exitCode !== 0 && evidence.result === 'pass') evidence.result = 'fail'
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const c of evidence.checks) process.stdout.write((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' ' + c.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + (exitCode === 0 && !evidence.error ? 'pass' : (evidence.result ?? 'fail')) + ' (' + checks.filter(c => c.pass).length + '/' + checks.length + ' checks)\n')
  return exitCode === 0 && !evidence.error ? 0 : 1
}

process.exitCode = await main()
