#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #31 (T26a · 负责人咨询).
// Real DSH 0.3.0-rc.4 Host, native Web UI (127.0.0.1:39227 named tab), native tool pipeline,
// native sessionController + Agent inbox, durable store and restart; only the LLM route is a loopback stub.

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
  const out = { out: path.join(REPO, 'docs/evidence-consult'), keepTemp: false }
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

async function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const remote = 'https://github.com/acme-org/service-alpha.git'
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# service-alpha fixture\n')
  for (const args of [['add', 'README.md'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', 'alice'])
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  await run('git', ['-C', dir, 'add', '.ghswitch'])
  await run('git', ['-C', dir, 'commit', '-m', 'fixture ghswitch'])
  const profile = path.join(path.dirname(path.dirname(dir)), 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  return { head: (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() }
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
  async click(ref) { await this.raw(['click', `@${ref}`]) }
  async fill(ref, text) { await this.raw(['fill', `@${ref}`, text]) }
  async bodyText() {
    const out = (await this.raw(['eval', 'document.body.innerText'])).trim()
    try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
  }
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
    quiet = 0
    await browser.click(refOf(line))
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
async function newSessionInWorkspace(browser) {
  let snap = await browser.snapshot()
  let btn = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话'))
  if (!btn) btn = snap.split('\n').find(l => l.includes('button "新建会话"'))
  if (!btn) throw new Error('new session button missing:\n' + snap)
  await browser.click(refOf(btn))
  await waitComposer(browser)
}
async function openSessionFromList(browser, titleFragment) {
  const snap = await waitUntil(`sidebar session ${titleFragment}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('treeitem') && l.includes(titleFragment)) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes(titleFragment))))
  await waitComposer(browser)
}
async function sendPrompt(browser, text, expectText) {
  let snap = await waitComposer(browser)
  await browser.fill(composerRef(snap), text)
  snap = await waitUntil('enabled send button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
  try {
    return await waitUntil(`reply for ${text}`, async () => {
      const body = await browser.bodyText()
      const current = await browser.snapshot()
      return body.includes(expectText) && current.includes('已完成') ? { body, snapshot: current } : null
    }, 45_000, 500)
  } catch (error) {
    const tail = (await browser.bodyText()).slice(-1600)
    throw new Error(`${error.message}\n--- UI tail ---\n${tail}`)
  }
}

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
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  return (Array.isArray(content) ? content : []).filter(b => b?.type === 'text').map(b => b.text).join('')
}
function summarizeSession(dshHome, relFile) {
  const { sessionId, events } = readSessionEvents(dshHome, relFile)
  const turns = events.filter(e => e.type === 'turn/start').map(start => {
    const turn = start.data?.turn
    const end = events.find(e => e.type === 'turn/end' && e.seq > start.seq && e.data?.turn === turn)
    const within = events.filter(e => e.seq >= start.seq && (end === undefined || e.seq <= end.seq))
    const user = within.find(e => e.type === 'user/message' && e.data?.source?.kind === 'user')
    const assistant = within.findLast(e => e.type === 'assistant/message')
    return { turn, completed: Boolean(end), userText: textOf(user?.data), rpcId: user?.data?.source?.rpcId ?? null, assistantText: textOf(assistant?.data?.message) }
  })
  const userMessages = events.filter(e => e.type === 'user/message').map(e => ({ seq: e.seq, kind: e.data?.source?.kind ?? null, rpcId: e.data?.source?.rpcId ?? null, text: textOf(e.data) }))
  const inboxInserts = events.filter(e => e.type === 'agent/inbox/spliced' && Array.isArray(e.data?.inserted)).flatMap(e => e.data.inserted.map(m => ({ seq: e.seq, target: e.data.target, kind: m.source?.kind ?? null, rpcId: m.source?.rpcId ?? null, text: textOf(m) })))
  const toolResults = events.filter(e => e.type === 'tool/result').map(e => ({ seq: e.seq, callId: e.data?.message?.source?.callId ?? null, text: textOf(e.data?.message) }))
  const permissionEvents = events.filter(e => e.type === 'permission/preset' || e.type === 'sandbox/mode' || e.type === 'approval/policy').map(e => ({ seq: e.seq, type: e.type, data: e.data }))
  return { sessionId, file: relFile, eventCount: events.length, turns, userMessages, inboxInserts, toolResults, permissionEvents }
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-consult', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-consult-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'hive-state')
  const profileDir = path.join(dshHome, 'profiles/hive-consult')
  const overlayPath = path.join(temp, 'consult.overlay.yml')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-consult',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGh, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    `const log = ${JSON.stringify(ghLog)}`,
    "const args = process.argv.slice(2)",
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN), ghConfigDir: cfg }) + '\\n')",
    "if (args.includes('--show-token')) { process.stderr.write('token flag forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) { process.stdout.write('alice\\n') } else { process.stdout.write(JSON.stringify({ hosts: {} })) }",
  ].join('\n') + '\n', { mode: 0o755 })

  const timeline = []
  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence
  const browserSessions = [`hive-consult-${runId}`, `hive-consult-${runId}-reopen`]

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    const repo = await makeRepo(alphaDir)
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({ alphaDir, repo, questions: {
      first: 'service-alpha 的模块边界是什么？',
      queueB: 'service-alpha 的测试策略是什么？',
      queueA2: 'service-alpha 的模块边界补充：插件与工具如何分层？',
      formal: '请直接帮我开发一个新的导出功能',
      afterRestart: '重启后继续按同一仓库身份咨询：回归范围是什么？',
      ownerFollowup: 'HIVE-E2E-OWNER-FOLLOWUP 继续按同一仓库身份补充发布注意事项',
    } }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-consult', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-consult', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    const mockLogPath = path.join(rawDir, 'mock-process.log')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_WORKSPACE_PATHS: JSON.stringify({ alpha: alphaDir }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    mock.stdout.on('data', c => fs.appendFileSync(mockLogPath, c))
    mock.stderr.on('data', c => fs.appendFileSync(mockLogPath, c))
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })
    const mockUrl = `http://127.0.0.1:${mockInfo.port}`
    const setGate = async hold => JSON.parse((await run('curl', ['-sS', '-X', 'POST', `${mockUrl}/gate`, '-H', 'content-type: application/json', '-d', JSON.stringify({ hold })])).stdout)

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-consult-mock"',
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
      '    - id: llm-pi-ai-hive-consult-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-consult-mock"',
      '        displayName: "Hive Consult Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${q(`${mockUrl}/v1`)}`,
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
    check('V01', 'Isolated DSH Host starts with the consult-enabled bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })
    timeline.push({ step: 'host_1_ready', pid: host1.child.pid, at: new Date().toISOString() })

    browser = new Browser(browserSessions[0])
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    await newSessionInWorkspace(browser)
    const sessionFilesBefore = listSessionFiles(dshHome)
    const sourceA = sessionFilesBefore[0] ? summarizeSession(dshHome, sessionFilesBefore[0]).sessionId : null

    await sendPrompt(browser, 'HIVE-E2E-CREATE-ALPHA 创建单仓空间', '已创建单仓空间')
    const bound = await sendPrompt(browser, 'HIVE-E2E-BIND-ALPHA 绑定默认工作区，开发分支 origin/dev', '会话未创建')
    const spacesFile = path.join(stateDir, 'spaces.json')
    const ledgerFile = path.join(stateDir, 'consults.json')
    const storeAfterBind = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const alphaBeforeConsult = storeAfterBind.spaces.find(s => s.name === 'Alpha 单仓空间')
    check('V02', 'Binding preserves #16 behavior and creates no owner session before the first consultation',
      alphaBeforeConsult.repo.owner.sessionId === null && bound.body.includes('会话未创建') && listSessionFiles(dshHome).length === 1,
      { owner: alphaBeforeConsult.repo.owner, sessionCount: listSessionFiles(dshHome).length })

    await sendPrompt(browser, 'HIVE-E2E-CONSULT-FIRST 首次咨询模块边界', '已收到 reply:consult-alpha-boundary')
    const storeAfterFirst = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const ownerSessionId = storeAfterFirst.spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner.sessionId
    const filesAfterFirst = listSessionFiles(dshHome).map(f => summarizeSession(dshHome, f))
    const firstToolResult = filesAfterFirst.find(s => s.sessionId === sourceA).toolResults.findLast(r => r.text.includes('hive_consult_owner') || r.text.includes('原生会话：'))?.text ?? ''
    const first = { body: firstToolResult }
    const ownerAfterFirst = filesAfterFirst.find(s => s.sessionId === ownerSessionId)
    const askerAAfterFirst = filesAfterFirst.find(s => s.sessionId === sourceA)
    check('V03', 'First consultation creates exactly one owner native session inside the bound workspace with the owner identity',
      Boolean(ownerSessionId) && first.body.includes(ownerSessionId) && filesAfterFirst.length === 2 && ownerAfterFirst.turns.length === 1 && ownerAfterFirst.turns[0].completed && ownerAfterFirst.turns[0].assistantText.includes('HIVE-REPLY'),
      { ownerSessionId, firstToolResult, ownerTurns: ownerAfterFirst.turns, sessions: filesAfterFirst.map(s => ({ id: s.sessionId, turns: s.turns.length })) })
    check('V04', 'Owner charter is injected non-waking into next-step and claimed in the first real turn; reply routes back to the native caller session',
      ownerAfterFirst.inboxInserts.some(i => i.target === 'next-step' && i.kind === 'hive-status' && i.text.includes('HIVE-OWNER-CHARTER')) &&
      ownerAfterFirst.userMessages.some(m => m.kind === 'hive-status' && m.text.includes('HIVE-OWNER-CHARTER')) &&
      JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).consults['consult-alpha-boundary'].fromSessionId === sourceA &&
      askerAAfterFirst.turns.at(-1).rpcId === 'hive:reply:consult-alpha-boundary',
      { charterInserted: ownerAfterFirst.inboxInserts.find(i => i.text.includes('HIVE-OWNER-CHARTER')), sourceA, sourceATurns: askerAAfterFirst.turns.length })

    // Queue two related consultations from two different native source sessions while the owner is held.
    await setGate(true)
    await newSessionInWorkspace(browser)
    const sourceBFile = listSessionFiles(dshHome).find(f => !summarizeSession(dshHome, f).sessionId || ![sourceA, ownerSessionId].includes(summarizeSession(dshHome, f).sessionId))
    const sourceB = summarizeSession(dshHome, sourceBFile).sessionId
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-QUEUE-B 咨询测试策略', '咨询已排队送达')
    await waitUntil('owner turn 2 held by gate', async () => {
      const stats = JSON.parse((await run('curl', ['-sS', `${mockUrl}/health`])).stdout)
      return stats.state.held === 1 ? stats : null
    })
    await openSessionFromList(browser, 'HIVE-E2E-CREATE-ALPHA')
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-QUEUE-A 补充咨询模块边界', '咨询已排队送达')
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-QUEUE-A 重复提交同一咨询', '重复咨询已去重')
    const ownerWhileHeld = summarizeSession(dshHome, ownerAfterFirst.file)
    const mockHeld = JSON.parse((await run('curl', ['-sS', `${mockUrl}/health`])).stdout)
    await browser.screenshot(path.join(shotsDir, '01-owner-queued.png'))
    check('V05', 'Multiple sources queue while owner is busy; same-kind questions stay separate and duplicate consultId is deduplicated natively',
      ownerWhileHeld.turns.length === 2 && !ownerWhileHeld.turns[1].completed &&
      ownerWhileHeld.inboxInserts.filter(i => i.rpcId === 'hive:consult:consult-test-strategy').length === 1 &&
      ownerWhileHeld.inboxInserts.filter(i => i.rpcId === 'hive:consult:consult-boundary-2').length === 1 &&
      mockHeld.state.markerKinds['consult-request'] === 2,
      { ownerTurns: ownerWhileHeld.turns.length, held: mockHeld.state.held, consultRequests: mockHeld.state.markerKinds['consult-request'], sourceB })

    const released = await setGate(false)
    await waitUntil('both queued replies routed and acked', async () => {
      const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
      return ledger.replies['reply:consult-test-strategy']?.routed && ledger.replies['reply:consult-boundary-2']?.routed ? ledger : null
    })
    const ownerAfterQueue = summarizeSession(dshHome, ownerAfterFirst.file)
    const askerBAfterQueue = summarizeSession(dshHome, sourceBFile)
    const askerAAfterQueue = summarizeSession(dshHome, askerAAfterFirst.file)
    const aReplyRpcIds = askerAAfterQueue.userMessages.filter(m => m.rpcId?.startsWith('hive:reply:')).map(m => m.rpcId)
    const bReplyRpcIds = askerBAfterQueue.userMessages.filter(m => m.rpcId?.startsWith('hive:reply:')).map(m => m.rpcId)
    fs.writeFileSync(path.join(rawDir, 'sessions-after-queue.json'), JSON.stringify({ owner: ownerAfterQueue, sourceA: askerAAfterQueue, sourceB: askerBAfterQueue, released }, null, 2) + '\n')
    check('V06', 'Owner answers each queued consultation in its own turn and routes each reply only to its original source session',
      ownerAfterQueue.turns.length === 3 && ownerAfterQueue.turns.every(t => t.completed) &&
      JSON.stringify(aReplyRpcIds) === JSON.stringify(['hive:reply:consult-alpha-boundary', 'hive:reply:consult-boundary-2']) &&
      JSON.stringify(bReplyRpcIds) === JSON.stringify(['hive:reply:consult-test-strategy']),
      { ownerTurns: ownerAfterQueue.turns.length, aReplyRpcIds, bReplyRpcIds })

    // Two accepted consultations queued behind the gate are answered in ONE owner turn with two line-start HIVE-REPLY lines.
    await setGate(true)
    await openSessionFromList(browser, 'HIVE-E2E-CONSULT-QUEUE-B')
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-PAIR-B 咨询缓存键规范', '咨询已排队送达')
    await waitUntil('owner pair turn held by gate', async () => {
      const stats = JSON.parse((await run('curl', ['-sS', `${mockUrl}/health`])).stdout)
      return stats.state.held === 1 ? stats : null
    })
    await openSessionFromList(browser, 'HIVE-E2E-CREATE-ALPHA')
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-PAIR-A 咨询缓存隔离策略', '咨询已排队送达')
    await setGate(false)
    await waitUntil('pair replies routed and acked', async () => {
      const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
      return ledger.replies['reply:consult-pair-a']?.routed && ledger.replies['reply:consult-pair-b']?.routed && (await browser.bodyText()).includes('已收到 reply:consult-pair-a') ? ledger : null
    })
    const ownerAfterPair = summarizeSession(dshHome, ownerAfterFirst.file)
    const askerAAfterPair = summarizeSession(dshHome, askerAAfterFirst.file)
    const askerBAfterPair = summarizeSession(dshHome, sourceBFile)
    const pairTurn = ownerAfterPair.turns[4]
    const replyLines = pairTurn.assistantText.split('\n').filter(l => l.startsWith('HIVE-REPLY '))
    check('V06b', 'A single owner turn emits two traceable line-start HIVE-REPLY envelopes and routes each only to its own source',
      ownerAfterPair.turns.length === 5 && replyLines.length === 2 &&
      askerAAfterPair.userMessages.some(m => m.rpcId === 'hive:reply:consult-pair-a') && !askerAAfterPair.userMessages.some(m => m.rpcId === 'hive:reply:consult-pair-b') &&
      askerBAfterPair.userMessages.some(m => m.rpcId === 'hive:reply:consult-pair-b') && !askerBAfterPair.userMessages.some(m => m.rpcId === 'hive:reply:consult-pair-a'),
      { ownerTurns: ownerAfterPair.turns.length, replyLines, aPair: askerAAfterPair.userMessages.filter(m => m.rpcId?.includes('pair')).map(m => m.rpcId), bPair: askerBAfterPair.userMessages.filter(m => m.rpcId?.includes('pair')).map(m => m.rpcId) })

    // Formal new development request must not create execution sessions or occupy formal slots.
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-FORMAL 请求直接开发新功能', '已收到 reply:consult-formal-work')
    const formalOwnerSession = summarizeSession(dshHome, ownerAfterFirst.file)
    const formalOwnerTurn = formalOwnerSession.turns.find(t => t.rpcId === 'hive:consult:consult-formal-work')
    const readOnlyDenied = formalOwnerSession.toolResults.some(r => r.text.includes('file access denied under read-only mode'))
    const exportFileCreated = fs.existsSync(path.join(alphaDir, 'src/export.js'))
    check('V07a', 'Owner refuses direct formal development and directs the request to the space manager',
      formalOwnerTurn?.assistantText.includes('正式新增开发需求') && formalOwnerTurn.assistantText.includes('空间总管'),
      { reply: formalOwnerTurn?.assistantText })
    const formalStore = JSON.parse(fs.readFileSync(spacesFile, 'utf8')).spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner
    const gitBranch = (await run('git', ['-C', alphaDir, 'branch', '--show-current'])).stdout.trim()
    const gitDirty = (await run('git', ['-C', alphaDir, 'status', '--porcelain'])).stdout.trim()
    check('V07', 'Host read-only permission preset blocks owner file writes; formal work creates no slot, execution session or checkout change',
      formalStore.sessionId === ownerSessionId && listSessionFiles(dshHome).length === 3 && gitBranch === 'main' && gitDirty === '' &&
      formalOwnerSession.permissionEvents.some(e => e.type === 'permission/preset' && e.data.preset === 'read-only') &&
      formalOwnerSession.permissionEvents.some(e => e.type === 'sandbox/mode' && e.data.mode === 'read-only') &&
      readOnlyDenied && !exportFileCreated,
      { ownerSessionId: formalStore.sessionId, totalSessions: listSessionFiles(dshHome).length, gitBranch, gitDirty, permissionEvents: formalOwnerSession.permissionEvents, readOnlyDenied, exportFileCreated })

    // Real native subagent delegation: owner spawns a read-only child, child reads README and reports back.
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-DELEGATE 委派只读子代理调查', '已收到 reply:consult-delegate')
    const ownerAfterDelegate = summarizeSession(dshHome, ownerAfterFirst.file)
    const delegateTurn = ownerAfterDelegate.turns.find(t => t.rpcId === 'hive:consult:consult-delegate')
    const settlementTurn = ownerAfterDelegate.turns.find(t => t.assistantText.includes('只读子代理调查完成'))
    const childSummary = listSessionFiles(dshHome).map(f => ({ summary: summarizeSession(dshHome, f), events: readSessionEvents(dshHome, f).events }))
      .find(({ events }) => events[0]?.type === 'session' && events[0]?.parentSession === ownerSessionId)
    const childHeader = childSummary?.events[0] ?? null
    const childReport = childSummary?.summary.turns.at(-1)?.assistantText ?? ''
    const childCompleted = childSummary?.summary.turns.at(-1)?.completed === true
    check('V07c', 'Owner delegates a real native read-only subagent that inherits workspace and read-only sandbox, reports back, and finishes',
      childHeader?.origin === 'subagent' &&
      childSummary?.summary.permissionEvents.some(e => e.type === 'sandbox/mode' && e.data.mode === 'read-only') &&
      childReport.includes('SUBAGENT-REPORT') && childCompleted &&
      delegateTurn?.completed === true && settlementTurn?.assistantText.includes('只读子代理调查完成') &&
      !fs.existsSync(path.join(alphaDir, 'subagent-report.txt')),
      { childSessionId: childSummary?.summary.sessionId, parentSession: childHeader?.parentSession, origin: childHeader?.origin, childPermissionEvents: childSummary?.summary.permissionEvents, childReport, childCompleted, settlementReply: settlementTurn?.assistantText })

    // Isolated fixture: add a second bound space on another workspace so the
    // source-workspace check can be exercised through the real tool pipeline.
    const crossSpaceId = 'space-cross-fixture'
    const crossOwnerId = 'owner-cross-fixture'
    const crossTime = new Date().toISOString()
    const storeWithCross = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    storeWithCross.spaces.push({
      id: crossSpaceId,
      name: 'Beta 交叉空间',
      multiRepoMode: false,
      createdAt: crossTime,
      updatedAt: crossTime,
      repo: {
        workspaceId: 'ws-cross-fixture',
        workspaceTitle: '交叉工作区',
        workspacePath: path.join(temp, 'cross-workspace'),
        repoName: 'service-cross',
        displayName: 'service-cross',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service-cross.git', host: 'github.com', owner: 'acme-org', repo: 'service-cross' },
        account: { status: 'unknown', host: 'github.com', login: null, configuredLogin: null, via: 'none', reason: '隔离夹具', checkedAt: crossTime },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        owner: {
          id: crossOwnerId,
          role: 'repo-owner',
          displayName: 'Cross 仓库负责人',
          avatar: '🏛️',
          responsibility: '',
          supplement: '',
          revision: 0,
          createdAt: crossTime,
          sessionId: null,
        },
        boundAt: crossTime,
      },
    })
    fs.writeFileSync(spacesFile, JSON.stringify(storeWithCross, null, 2) + '\n', { mode: 0o600 })
    const spacesHashBeforeRestart = sha256File(spacesFile)
    const consultsBeforeRestart = fs.readFileSync(ledgerFile, 'utf8')
    fs.writeFileSync(path.join(rawDir, 'consults-before-restart.json'), consultsBeforeRestart)
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('V08', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    // Restart Host and resume the owner directly from the native workspace session list.
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    browser = new Browser(browserSessions[1])
    await browser.open(host2.url)
    await dismissPreview(browser)
    await openSessionFromList(browser, 'service-alpha 仓库负责人')
    const reopenedBody = await waitUntil('owner history visible after restart', async () => {
      const b = await browser.bodyText()
      return b.includes('service-alpha 的模块边界是什么？') && b.includes('service-alpha 的测试策略是什么？') ? b : null
    })
    const followup = await sendPrompt(browser, 'HIVE-E2E-OWNER-FOLLOWUP 继续按同一仓库身份补充发布注意事项', '同一原生会话继续咨询')
    await browser.screenshot(path.join(shotsDir, '02-owner-native-list-followup.png'))
    check('V09', 'Owner session is directly resumable from the native workspace list after restart and keeps the same repository identity',
      reopenedBody.includes('service-alpha 仓库负责人') && followup.body.includes('发布前需核对 dev 分支'),
      { excerpt: followup.body.slice(-800) })

    const selfAttempt = await sendPrompt(browser, 'HIVE-E2E-CONSULT-SELF 尝试自我咨询', '负责人不能对自身发起咨询')
    const ledgerAfterSelf = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
    check('V09b', 'Owner session calling hive_consult_owner on itself is rejected before creating any consult record',
      selfAttempt.body.includes('负责人不能对自身发起咨询') && ledgerAfterSelf.consults['consult-self-loop'] === undefined,
      { excerpt: selfAttempt.body.slice(-500) })

    await openSessionFromList(browser, 'HIVE-E2E-CREATE-ALPHA')
    await sendPrompt(browser, 'HIVE-E2E-CONSULT-AFTER-RESTART 重启后继续咨询', '已收到 reply:consult-after-restart')
    await browser.screenshot(path.join(shotsDir, '03-after-restart-reused.png'))
    const finalFiles = listSessionFiles(dshHome).map(f => summarizeSession(dshHome, f))
    const restartToolResult = finalFiles.find(s => s.sessionId === sourceA).toolResults.findLast(r => r.text.includes('原生会话：'))?.text ?? ''
    const afterRestart = { body: restartToolResult }
    const finalStore = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const finalOwnerId = finalStore.spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner.sessionId
    const finalMock = JSON.parse((await run('curl', ['-sS', `${mockUrl}/health`])).stdout)
    fs.writeFileSync(path.join(rawDir, 'sessions-final.json'), JSON.stringify(finalFiles, null, 2) + '\n')
    const sessionOrigins = Object.fromEntries(finalFiles.map(s => [s.sessionId, readSessionEvents(dshHome, s.file).events[0] ?? {}]))
    const childSessions = finalFiles.filter(s => sessionOrigins[s.sessionId]?.origin === 'subagent' && sessionOrigins[s.sessionId]?.parentSession === ownerSessionId)
    const extraBlankSessions = finalFiles.filter(s => ![sourceA, sourceB, ownerSessionId].includes(s.sessionId) && !childSessions.includes(s))
    const onlyFrontendBlank = extraBlankSessions.every(s => s.turns.length === 0 && s.toolResults.length === 0 && !JSON.stringify(s.userMessages).includes('HIVE-'))
    check('V10', 'Post-restart consultation reuses the persisted owner sessionId; no second owner session or duplicate turn is created',
      finalOwnerId === ownerSessionId && afterRestart.body.includes(ownerSessionId) &&
      finalFiles.length - extraBlankSessions.length === 4 && childSessions.length === 1 && onlyFrontendBlank &&
      finalFiles.filter(s => s.sessionId === ownerSessionId).length === 1 &&
      finalFiles.find(s => s.sessionId === ownerSessionId).turns.length === 11 && finalMock.state.markerKinds['consult-request'] === 10 && finalMock.state.markerKinds['consult-reply'] === 8 && finalMock.state.markerKinds['subagent-report'] === 1,
      { ownerSessionId: finalOwnerId, hiveSessions: finalFiles.length - extraBlankSessions.length, subagentChildren: childSessions.map(s => s.sessionId), frontendBlankSessions: extraBlankSessions.map(s => ({ id: s.sessionId, turns: s.turns.length, eventCount: s.eventCount })), ownerTurns: finalFiles.find(s => s.sessionId === ownerSessionId).turns.length, markerKinds: finalMock.state.markerKinds })
    check('V11', 'spaces.json bytes remain unchanged across Host restart and all consultations', spacesHashBeforeRestart === sha256File(spacesFile), { spacesHashBeforeRestart })

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('V12', 'Only the single bind-time read-only gh auth check ran; consultations perform zero auth calls', ghCalls.length === 1 && !ghCalls[0].hasGhToken, { ghCalls })

    // T40b · owner configuration: cross-space rejection + positive in-place edit.
    await openSessionFromList(browser, 'HIVE-E2E-CREATE-ALPHA')
    const crossAttempt = await sendPrompt(browser, 'HIVE-E2E-OWNER-EDIT-CROSS 尝试跨空间编辑负责人', '不一致')
    const storeAfterCross = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const crossOwner = storeAfterCross.spaces.find(s => s.id === crossSpaceId).repo.owner
    const crossExcerpt = crossAttempt.body.split('\n').filter(line => /不一致|跨空间|负责人/.test(line)).slice(-8).join('\n')
    check('V15', 'Owner config edit from a Session in another space workspace is rejected before any mutation',
      crossOwner.id === crossOwnerId && crossOwner.displayName === 'Cross 仓库负责人' && crossOwner.revision === 0 &&
      crossAttempt.body.includes('跨空间/跨仓授权尚未启用'),
      { excerpt: crossExcerpt, crossOwner })

    const sessionsBeforeEdit = listSessionFiles(dshHome).length
    const storeBeforeEdit = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const alphaBeforeEdit = storeBeforeEdit.spaces.find(s => s.name === 'Alpha 单仓空间')
    const ownerBeforeEdit = alphaBeforeEdit.repo.owner
    await sendPrompt(browser, 'HIVE-E2E-OWNER-EDIT 编辑负责人配置', '负责人配置已更新')
    const storeAfterEdit = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    const alphaAfterEdit = storeAfterEdit.spaces.find(s => s.name === 'Alpha 单仓空间')
    const ownerAfterEdit = alphaAfterEdit.repo.owner
    await sendPrompt(browser, 'HIVE-E2E-OWNER-CONSULT-AFTER-EDIT 编辑后咨询', '已收到 reply:consult-after-edit')
    const sessionsAfterEdit = listSessionFiles(dshHome).length
    const ownerAfterEditSession = summarizeSession(dshHome, ownerAfterFirst.file)
    const askerAAfterEdit = summarizeSession(dshHome, askerAAfterFirst.file)
    const editReply = askerAAfterEdit.userMessages.find(m => m.rpcId === 'hive:reply:consult-after-edit')
    const charterInsert = ownerAfterEditSession.inboxInserts.filter(i => i.text.includes('HIVE-OWNER-CHARTER')).at(-1)
    const plannedTools = fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).map(entry => entry.plannedTool).filter(Boolean)
    const imageToolCalls = plannedTools.filter(name => /image/i.test(name))
    check('V16', 'Owner config edit keeps the same owner and native Session, applies to the next consultation, and calls no image tool',
      ownerAfterEdit.id === ownerBeforeEdit.id &&
      ownerAfterEdit.sessionId === ownerSessionId &&
      ownerAfterEdit.role === 'repo-owner' &&
      alphaAfterEdit.repo.workspaceId === alphaBeforeEdit.repo.workspaceId &&
      ownerAfterEdit.displayName === '平台负责人' &&
      ownerAfterEdit.avatar === '🧭' &&
      ownerAfterEdit.responsibility === '负责架构评审与发布规则核对。' &&
      ownerAfterEdit.supplement === '回答前先核对 dev 分支与只读边界。' &&
      ownerAfterEdit.revision === ownerBeforeEdit.revision + 1 &&
      sessionsAfterEdit === sessionsBeforeEdit &&
      storeAfterEdit.spaces.filter(s => s.repo?.owner?.id === ownerBeforeEdit.id).length === 1 &&
      editReply?.text.includes('平台负责人') && editReply.text.includes('负责架构评审与发布规则核对。') && editReply.text.includes('回答前先核对 dev 分支与只读边界。') &&
      charterInsert?.text.includes('"profileRevision":1') &&
      ownerAfterEditSession.permissionEvents.some(e => e.type === 'permission/preset' && e.data.preset === 'read-only') &&
      imageToolCalls.length === 0 && plannedTools.includes('hive_update_owner'),
      { ownerBeforeEdit, ownerAfterEdit, workspaceId: alphaAfterEdit.repo.workspaceId, sessionsBeforeEdit, sessionsAfterEdit, editReply: editReply?.text, charterInsert: charterInsert?.text.slice(0, 400), imageToolCalls, plannedTools })

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    check('V13', 'Host 2 exits gracefully on SIGTERM', stop2.code === 0, stop2)
    const hostFingerprintAfter = fingerprintHost()
    check('V14', 'Installed Host and daily desktop profile remain byte-identical across the run', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), { same: JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter) })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.consult-evidence.v1', task: 'Ghost-Hive#31 · T26a', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline, ownerSessionId, sourceA, sourceB, markerKinds: finalMock.state.markerKinds }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.consult-evidence.v1', runId, result: 'error', error: String(error?.stack ?? error), checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await new Promise(r => mock.once('exit', r)) }
    for (const session of browserSessions) {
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
