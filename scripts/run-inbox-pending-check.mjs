#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #122: the inbox shows a real
// pending ask_user_question first, verbatim from the native execution session,
// keeps its source entries, records only a local inbox choice, and leaves the
// native session untouched. Only the LLM route is a loopback fixture.
import fs from 'node:fs'
import zlib from 'node:zlib'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_SOURCE = path.join(REPO, 'scripts/hive-inbox-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')

function parseArgs(argv) {
  const out = { out: '/tmp/hive122-e2e', keepTemp: false }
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
async function makeRepo(dir, remote, configuredLogin = 'alice') {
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
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', configuredLogin])
  fs.writeFileSync(path.join(dir, '.ghswitch'), configuredLogin + '\n')
  const profile = path.join(path.dirname(path.dirname(dir)), 'gh-profiles', configuredLogin)
  fs.mkdirSync(profile, { recursive: true })
  const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
  const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  if (r.code !== 0) throw new Error(r.stderr)
}
const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }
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
      await this.raw(['scrollintoview', `@${ref}`]); await sleep(300); await this.raw(['click', `@${ref}`])
    }
  }
  async evalJs(code) { return this.raw(['eval', code]) }
  async bodyText() {
    const out = (await this.raw(['eval', 'document.body.innerText'])).trim()
    try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
  }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}
async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0
    await browser.click(refOf(line)); await sleep(800); snap = await browser.snapshot()
  }
  return snap
}
async function newSessionInWorkspace(browser, name) {
  const snap = await waitUntil(`workspace ${name} entry`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(name) && /button|link|treeitem/.test(l)) ? s : null
  })
  const line = snap.split('\n').find(l => l.includes(name) && /button|link|treeitem/.test(l))
  await browser.click(refOf(line)); await sleep(600)
  const lines2 = (await browser.snapshot()).split('\n')
  const scoped = lines2.find(l => l.includes('button') && l.includes('中新建会话') && l.includes(name))
  const newSession = scoped ?? lines2.find(l => l.includes('button') && l.includes('中新建会话')) ?? lines2.find(l => l.includes('button "新建会话"'))
  if (!newSession) throw new Error('new session button missing')
  await browser.click(refOf(newSession))
  await waitUntil('composer', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
}
async function sendPrompt(browser, text, expectText, timeoutMs = 60_000) {
  const snap = await waitUntil('composer textbox', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
  })
  await browser.raw(['fill', '@' + refOf(snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区'))), text])
  const ready = await waitUntil('enabled send button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(ready.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
  return waitUntil(`reply for ${text}`, async () => {
    const body = await browser.bodyText(); const current = await browser.snapshot()
    return body.includes(expectText) && current.includes('已完成') ? body : null
  }, timeoutMs, 600)
}
async function clickButton(browser, name) {
  const snap = await waitUntil(`button ${name}`, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes(`button "${name}"`) && !l.includes('disabled')) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes(`button "${name}"`) && !l.includes('disabled')))); await sleep(250)
}
async function fillField(browser, label, text) {
  const snap = await waitUntil(`field ${label}`, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`)) ? s : null })
  await browser.raw(['fill', '@' + refOf(snap.split('\n').find(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`))), text])
}
async function selectByOptionText(browser, fieldLabel, optionText) {
  const snap = await waitUntil(`${fieldLabel} option ${optionText}`, async () => { const s = await browser.snapshot(); const lines = s.split('\n'); const index = lines.findIndex(l => l.includes(`combobox "${fieldLabel}"`)); return index >= 0 && lines.slice(index + 1).some(l => l.includes('option "') && l.includes(optionText)) ? s : null })
  const lines = snap.split('\n'); const index = lines.findIndex(l => l.includes(`combobox "${fieldLabel}"`))
  const optionLine = lines.slice(index + 1).find(l => l.includes('option "') && l.includes(optionText))
  const optionLabel = /option "([^"]+)"/.exec(optionLine)?.[1]; if (!optionLabel) throw new Error('option label missing')
  await browser.raw(['select', '@' + refOf(lines[index]), optionLabel, '--by', 'label']); await sleep(200)
}
async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  await waitUntil('hive board tab', async () => { const s = await browser.snapshot(); return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null })
  const panel = await browser.snapshot()
  const skipLine = panel.split('\n').find(l => l.includes('button "跳过，稍后再补"') && !l.includes('disabled'))
  if (skipLine) { await browser.click(refOf(skipLine)); await sleep(600) }
}
async function clickContaining(browser, text, role = 'tab') {
  const snap = await waitUntil(`${role} containing ${text}`, async () => {
    const s = await browser.snapshot(); return s.split('\n').some(l => l.includes(`${role} "`) && l.includes(text)) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes(`${role} "`) && l.includes(text)))); await sleep(300)
}
async function startHost({ cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', 'hive-inbox', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { out += c.toString(); fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c.toString(); fs.appendFileSync(logPath, c) })
  let url = null
  await waitUntil('host', async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out.slice(-3000)}\n${err.slice(-2000)}`)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 40_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}
async function stopHost(host) {
  let result = host.getExit()
  if (!result) { host.child.kill('SIGTERM'); result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')]); if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit } }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}
function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
}
function readSessionFile(dshHome, rel) {
  const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
  const events = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { sessionId: events[0]?.type === 'session' ? events[0].id : null, events }
}
function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  return (Array.isArray(content) ? content : []).filter(b => b?.type === 'text').map(b => b.text).join('')
}
const EXPECT = {
  header: '发布范围',
  question: '本次发布是否包含灰度用户？',
  detail: '已查：灰度用户 320 人，占现有付费用户 4%；回滚脚本已通过演练。',
  options: [
    { label: '包含灰度用户', description: '先向 320 名灰度用户开放，观察 24 小时后全量。' },
    { label: '仅正式用户', description: '灰度用户本轮不开放，无额外观察期。' },
  ],
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.out, rawDir = path.join(outDir, 'raw'), shotsDir = path.join(outDir, 'screenshots')
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length) throw new Error('Output directory is not empty: ' + outDir)
  fs.mkdirSync(rawDir, { recursive: true }); fs.mkdirSync(shotsDir, { recursive: true })
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-inbox-pending-${runId}`
  const dshHome = path.join(temp, 'dsh-home'), userHome = path.join(temp, 'user-home'), documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace'), externalRoot = path.join(temp, 'external')
  const profileDir = path.join(dshHome, 'profiles/hive-inbox'), overlayPath = path.join(temp, 'board.overlay.yml'), stateDir = path.join(temp, 'hive-state'), binDir = path.join(temp, 'bin')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  const ghLog = path.join(rawDir, 'gh-calls.jsonl'), issueStateFile = path.join(temp, 'gh-issue-state.json')
  fs.writeFileSync(issueStateFile, JSON.stringify({ alpha18Closed: false }) + '\n', { mode: 0o600 })
  const hostEnvBase = { PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`, HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: 'hive-inbox', DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED', SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22', HIVE_FAKE_GH_LOG: ghLog, HIVE_FAKE_GH_STATE: issueStateFile }
  const fakeGh = path.join(binDir, 'gh'); fs.copyFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-inbox.mjs'), fakeGh); fs.chmodSync(fakeGh, 0o755)
  const checks = [], checksOut = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); checksOut.push({ id, pass: Boolean(pass) }) }
  let host = null, mock = null, browser = null, exitCode = 1, evidence = null
  try {
    await makeRepo(alphaDir, 'https://github.com/acme-org/service-alpha.git', 'alice')
    const init = await run(NODE, [CLI, '--profile', 'hive-inbox', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-inbox', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    // Reuse the existing probe fixture from a temporary copy; only the copy's
    // engine declaration is widened for this Host (the repo fixture stays untouched).
    // Keep the copy two levels below temp so its '../../plugin/...' import lands
    // on a temp symlink to this worktree's plugin; the repo fixture stays untouched.
    const probeDir = path.join(temp, 'probe-root', 'probe')
    fs.mkdirSync(path.dirname(probeDir), { recursive: true })
    fs.cpSync(PROBE_SOURCE, probeDir, { recursive: true })
    fs.symlinkSync(path.join(REPO, 'plugin'), path.join(temp, 'plugin'), 'dir')
    const probeManifestPath = path.join(probeDir, 'package.json')
    const probeManifest = JSON.parse(fs.readFileSync(probeManifestPath, 'utf8'))
    probeManifest.engines = { ...(probeManifest.engines ?? {}), dsh: '^0.3.0-rc.4 || 0.4.0-alpha.1' }
    fs.writeFileSync(probeManifestPath, JSON.stringify(probeManifest, null, 2) + '\n')
    // Add one fixture-only control endpoint to the TEMP copy so the stale-draft
    // check can change the execution record's displayed title through the
    // production executionStore.update API. The repo probe stays unchanged.
    const probeIndexPath = path.join(probeDir, 'index.js')
    const probeIndex = fs.readFileSync(probeIndexPath, 'utf8')
    const seedMarker = "      if (req.method === 'POST' && url.pathname === '/intake/seed') {"
    if (!probeIndex.includes(seedMarker)) throw new Error('probe seed marker missing')
    const titleRoute = [
      "      if (req.method === 'POST' && url.pathname === '/execution/flow-fixture') {",
      "        const record = entry.executionStore.list().find(item => item.number === 40)",
      "        entry.executionStore.update(record.id, next => {",
      "          for (const status of ['rejected', 'unknown']) next.deliveries.push({ id: 'fixture-' + status, sessionId: next.sessionId, requestedAt: new Date().toISOString(), status, error: status === 'rejected' ? '模拟目标拒绝' : '模拟回执缺失' })",
      "        })",
      "        sendJson(res, 200, { ok: true })",
      "        return",
      "      }",
      "      if (req.method === 'POST' && url.pathname === '/execution/title') {",
      "        const body = await readBody(req)",
      "        const record = entry.executionStore.list().find(item => item.number === Number(body?.number ?? 40))",
      "        if (!record) { sendJson(res, 404, { error: 'execution not found' }); return }",
      "        const record2 = entry.executionStore.update(record.id, next => { next.title = String(body?.title ?? '') })",
      "        sendJson(res, 200, { ok: true, record: record2 })",
      "        return",
      "      }",
      "",
    ].join('\n')
    const staged = probeIndex.replace(seedMarker, titleRoute + seedMarker)
      .replace('        const result = entry.intakeStore.takeOver({', "        const events = ctx.sessions.get(mainSessionId).snapshotEvents()\n        const user = events.findLast(e => e.type === 'user/message' && e.data?.source?.kind === 'user')\n        const start = events.findLast(e => e.type === 'turn/start' && e.seq < user.seq)\n        const live = ctx.get('agents').get(mainSessionId) ?? (await ctx.sessionController.resolveAgent(mainSessionId)).agent\n        const policy = await ctx.get('commands').execute(live, '/hive-start-auth set global full', [], new AbortController().signal)\n        if (policy?.result?.kind !== 'success') throw new Error('fixture start command failed')\n        const result = entry.intakeStore.takeOver({")
      .replace('          startRequested: true,', '          startRequested: true, claimMainSession: true, startSource: { userSeq: user.seq, turnSeq: start?.seq, turn: start?.data?.turn },')
    fs.writeFileSync(probeIndexPath, staged)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-inbox-probe'] = `file:${probeDir}`
    if (!manifest.dsh.profile.bundles.includes('@local/hive-inbox-probe')) manifest.dsh.profile.bundles.push('@local/hive-inbox-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.symlinkSync(probeDir, path.join(profileDir, 'node_modules/@local/hive-inbox-probe'), 'dir') } catch {}
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const spaceFile = path.join(stateDir, 'spaces.json')
    const controlToken = crypto.randomBytes(16).toString('hex')
    const mockKey = crypto.randomBytes(16).toString('hex'), mockReady = path.join(temp, 'mock-ready.json'), mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-inbox-pending-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], { env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })
    const q = v => JSON.stringify(v)
    // Apply timed ask only to this disposable Host's standard agent preset.
    const preset = fs.readFileSync(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'), 'utf8')
    const plugins = preset.slice(preset.indexOf('        id: standard')).replace(/^    /gm, '')
    const ask = "name: '@deepseek-ai/dsh-tool-ask-user'"
    if (!plugins.includes(ask)) throw new Error('standard ask-user preset missing')
    fs.writeFileSync(overlayPath, [
      '- id: preset-standard', '  config:', plugins.replace(ask, ask + '\n        config: { mode: timed, timeout: 1 }'),
      '- id: agent-default-model', '  config:', '    provider: "hive-inbox-mock"', '    model: "mock-echo"',
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', `    documentsDirectory: ${q(documents)}`,
      '- id: dsh-ghost-hive', '  config:', `    stateDir: ${q(stateDir)}`,
      '- id: hive-inbox-probe', '  config:', `    stateDir: ${q(stateDir)}`, `    controlToken: ${q(controlToken)}`,
      '- insert:', '    - id: llm-pi-ai-hive-inbox-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:',
      '        provider: "hive-inbox-mock"', '        displayName: "Hive Pending Mock"', '        apiKeyEnv: "HIVE_MOCK_KEY"', '        api: "openai-completions"',
      `        baseURL: ${q(`http://127.0.0.1:${mockInfo.port}/v1`)}`, '        models:', '          - id: "mock-echo"', '            name: "Mock Echo"', '            contextWindow: 65536', '            maxTokens: 1024', '            input: ["text"]', '            reasoningEfforts: false', '',
    ].join('\n'), { mode: 0o600 })
    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    host = await startHost({ cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    const control = await waitUntil('probe control ready', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox-control.json'), 'utf8')) } catch { return null } }, 20_000)
    const probeApi = async (method, pathname, payload) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': control.token, ...(payload ? { 'content-type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(180000) })
      const text = await response.text()
      if (!response.ok) throw new Error(`probe ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`)
      return text ? JSON.parse(text) : null
    }
    browser = new Browser(`hive122-${runId}`)
    await browser.open(host.url)
    await browser.raw(['set', 'viewport', '1440', '900']); await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => (await browser.snapshot()).includes('默认工作区') ? true : null)
    // Bind the fixture repository through the production Web setup so the real
    // capacity tick can dispatch a managed execution session.
    await openHivePanel(browser)
    await clickContaining(browser, '项目空间')
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 待决空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await fillField(browser, '仓库显示名', '待决 Alpha')
    await clickButton(browser, '绑定工作区')
    const space = await waitUntil('fixture space bound', () => { try { return JSON.parse(fs.readFileSync(spaceFile, 'utf8')).spaces.find(s => s.name === 'Alpha 待决空间' && s.repo?.remote?.repo === 'service-alpha') ?? null } catch { return null } }, 30_000)
    check('P01', 'Isolated Host starts with this worktree plugin and a production-bound fixture space', Boolean(space?.id) && space.repo?.account?.status === 'verified' && space.repo?.devBranch?.name === 'dev' && Boolean(host.url), { spaceId: space?.id, account: space.repo?.account?.status, devBranch: space.repo?.devBranch?.name, pid: host.child.pid })
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#40 并开工。', '未触发工具')
    const managerFile = await waitUntil('manager session log', () => {
      for (const rel of listSessionFiles(dshHome)) {
        const s = readSessionFile(dshHome, rel)
        if (s.events.some(e => e.type === 'user/message' && textOfMessage(e.data).includes('接管 acme-org/service-alpha#40 并开工。'))) return rel
      }
      return null
    }, 20_000)
    const managerId = readSessionFile(dshHome, managerFile).sessionId
    check('P02', 'A real native manager session is available for the seeded intake', Boolean(managerId), { sessionId: managerId })
    const seed = await probeApi('POST', '/intake/seed', { spaceId: space.id, repoKey: 'github.com/acme-org/service-alpha', number: 40, title: '待决夹具：灰度发布', mainSessionId: managerId })
    check('P03', 'Synthetic intake enters through the production intake store with start intent', seed?.record?.startIntent?.requested === true, { id: seed?.record?.id })
    const tickResult = await probeApi('POST', '/capacity/backfill')
    fs.writeFileSync(path.join(rawDir, 'backfill.json'), JSON.stringify(tickResult, null, 2) + '\n')
    const status = await waitUntil('execution session dispatched', async () => { const s = await probeApi('GET', '/status'); fs.writeFileSync(path.join(rawDir, 'status.json'), JSON.stringify(s.records.map(r => ({ issueKey: r.issueKey, sessionId: r.sessionId, status: r.status, lastError: r.lastError })), null, 2) + '\n'); return s.records.find(r => r.number === 40)?.sessionId ? s : null }, 25_000, 500)
    const record = status.records.find(r => r.number === 40)
    const execSessionId = record.sessionId
    check('P04', 'Production backfill dispatches issue #40 to a real native execution session', Boolean(execSessionId), { sessionId: execSessionId })
    const execFile = await waitUntil('native ask_user_question call', () => {
      for (const rel of listSessionFiles(dshHome)) {
        const s = readSessionFile(dshHome, rel)
        if (s.sessionId !== execSessionId) continue
        const call = s.events.find(e => e.type === 'tool/call' && e.data?.name === 'ask_user_question')
        if (call) return rel
      }
      return null
    }, 30_000)
    const nativeCall = readSessionFile(dshHome, execFile).events.find(e => e.type === 'tool/call' && e.data?.name === 'ask_user_question')
    const nativeArgs = typeof nativeCall.data.arguments === 'string' ? JSON.parse(nativeCall.data.arguments) : nativeCall.data.arguments
    const callId = nativeCall.data.callId ?? nativeCall.data.id
    check('P05', 'Native session log holds the exact ask_user_question text and options before the UI check', JSON.stringify(nativeArgs.questions[0].question) === JSON.stringify(EXPECT.question) && JSON.stringify(nativeArgs.questions[0].options) === JSON.stringify(EXPECT.options), { callId, seq: nativeCall.seq })
    await waitUntil('timed question pending', () => readSessionFile(dshHome, execFile).events.some(e => e.type === 'tool/result' && e.data?.message?.toolCallId === callId && JSON.stringify(e.data.message.content).includes('pending')), 12000)
    await openHivePanel(browser)
    await clickContaining(browser, '收件箱', 'tab')
    const body = await waitUntil('priority inbox rendered', async () => { const b = await browser.bodyText(); return b.includes(EXPECT.question) && b.includes('待你决定') && b.includes('来源入口') ? b : null }, 30_000)
    await browser.screenshot(path.join(shotsDir, '01-pending-inbox.png'))
    const dom = JSON.parse(JSON.parse((await browser.evalJs(`JSON.stringify((() => { const top = document.querySelector('[data-hive-user-pending="true"]'); const cards = [...document.querySelectorAll('[data-hive-pending-item]')]; const first = document.querySelector('[data-hive-timeline]'); return { topText: top ? top.innerText : '', cards: cards.map(c => ({ id: c.getAttribute('data-hive-pending-item'), cls: c.getAttribute('data-classification'), text: c.innerText })), topBeforeTimeline: Boolean(top && first && (top.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING)), radioValues: [...document.querySelectorAll('[data-hive-pending-item] input[type=radio]')].map(r => r.value), topBottom: top ? top.getBoundingClientRect().bottom : null, timelineTop: first ? first.getBoundingClientRect().top : null, sessionButtons: [...document.querySelectorAll('[data-hive-pending-item] button')].map(b => b.innerText), issueLinks: [...document.querySelectorAll('[data-hive-pending-item] a')].map(a => a.href) } })())`)).trim()))
    const card = dom.cards[0] ?? { text: '' }
    const verbatim = [EXPECT.header, EXPECT.question, EXPECT.detail, ...EXPECT.options.flatMap(o => [o.label, o.description])].every(t => card.text.includes(t))
    check('P06', 'Top section is rendered before the ordinary timeline with the native question, detail and both option labels/descriptions verbatim', dom.topBeforeTimeline && dom.cards.length === 1 && verbatim, { cardCount: dom.cards.length, classification: card.cls, radioValues: dom.radioValues })
    check('P07', 'Question card offers correct source entries and no missing-original fabrication', dom.sessionButtons.includes('打开来源会话') && dom.sessionButtons.includes('定位任务') && dom.issueLinks.includes('https://github.com/acme-org/service-alpha/issues/40') && !card.text.includes('未能取得问题原文'), { buttons: dom.sessionButtons, links: dom.issueLinks })
    check('P08', 'Ordinary progress and team-handled counts are separated from the pending question', body.includes('待你决定 1') && body.includes('团队处理') && body.includes('普通进度') && body.includes('已完成') && body.includes('团队处理（无需你授权）'), { counts: (dom.topText.match(/待你决定 \d+|团队处理 \d+|普通进度 \d+|已完成 \d+/g) ?? []) })
    const sessionHashBefore = sha256(fs.readFileSync(path.join(dshHome, 'sessions', execFile)))
    const decisionsFile = path.join(stateDir, 'inbox-decisions.json')
    const decisionBytes = () => fs.existsSync(decisionsFile) ? fs.readFileSync(decisionsFile) : Buffer.from('{}')

    // Stale-draft race: the user prepares a different radio and a note, then the
    // source title changes before submission. The browser still holds the version
    // it actually saw; the server must reject with zero writes, the page refreshes,
    // announces the stale state via role=status, and clears both drafts.
    const updatedTitle = '待决夹具：灰度发布（来源更新）'
    const ledgerHashBeforeStale = sha256(decisionBytes())
    const seenVersion = JSON.parse(JSON.parse((await browser.evalJs("JSON.stringify(document.querySelector('[data-hive-pending-item]')?.getAttribute('data-hive-binding-version') ?? '')")).trim()))
    const pickedStale = (await browser.evalJs(`(() => { const r = document.querySelector('[data-hive-pending-item] input[type=radio][value="option-2"]'); if (!r) return 'missing'; r.click(); return r.checked })()`)).trim()
    await waitUntil('stale draft radio selected', async () => (await browser.evalJs(`String(document.querySelector('[data-hive-pending-item] input[type=radio][value="option-2"]')?.checked)`)).trim().includes('true') ? true : null)
    const draftSnap = await browser.snapshot()
    const noteLine = draftSnap.split('\n').find(line => line.includes('- textbox') && line.includes('发送补充意见'))
    if (!noteLine) throw new Error('pending opinion textbox missing for stale draft')
    await browser.raw(['fill', '@' + refOf(noteLine), '更新前的失效草稿'])
    await waitUntil('stale draft note value', async () => (await browser.evalJs("document.querySelector('[data-hive-pending-item] input.hive-input')?.value ?? ''")).includes('更新前的失效草稿') ? true : null)
    const renamed = await probeApi('POST', '/execution/title', { number: 40, title: updatedTitle })
    if (renamed?.record?.title !== updatedTitle) throw new Error('fixture title change did not persist')
    const staleClick = (await browser.evalJs(`(() => { const b = [...document.querySelectorAll('[data-hive-pending-item] button')].find(x => x.innerText.includes('提交选定方案')); if (!b) return 'missing'; b.click(); return 'clicked' })()`)).trim()
    const staleState = await waitUntil('stale version notice and cleared drafts', async () => {
      const state = JSON.parse(JSON.parse((await browser.evalJs(`JSON.stringify((() => {
        const card = document.querySelector('[data-hive-pending-item]')
        const radios = card ? [...card.querySelectorAll('input[type=radio]')] : []
        const note = card?.querySelector('input.hive-input') ?? null
        const notice = document.querySelector('[data-hive-pending-notice]')
        return {
          cardText: card?.innerText ?? '', version: card?.getAttribute('data-hive-binding-version') ?? '',
          anyChecked: radios.some(radio => radio.checked), checkedValues: radios.filter(radio => radio.checked).map(radio => radio.value),
          noteValue: note?.value ?? null, statusText: notice?.innerText ?? '', statusRole: notice?.getAttribute('role') ?? '', statusLive: notice?.getAttribute('aria-live') ?? '',
        }
      })())`)).trim()))
      return state.statusText.includes('已刷新，请重新核对并选择') && state.cardText.includes(updatedTitle) ? state : null
    }, 25_000)
    await sleep(900)
    const ledgerAfterStale = JSON.parse(decisionBytes().toString())
    const staleRows = Object.values(ledgerAfterStale.decisions ?? {})
    const ledgerUnchanged = sha256(decisionBytes()) === ledgerHashBeforeStale
    const nativeUnchangedStale = sha256(fs.readFileSync(path.join(dshHome, 'sessions', execFile))) === sessionHashBefore
    await browser.screenshot(path.join(shotsDir, '03-stale-reset.png'))
    check('P09', 'A stale draft submitted after the source title changes is rejected with zero writes; the view refreshes, clears both drafts and announces via an accessible status', pickedStale === 'true' && String(staleClick).includes('clicked') && pickedStale === 'true' && seenVersion.startsWith('pending-v1:') && staleState.version.startsWith('pending-v1:') && staleState.version !== seenVersion && staleState.statusText.includes('该待决事项的来源、原文或选项已变化，未记录刚才的选择') && staleState.statusRole === 'status' && staleState.statusLive === 'polite' && staleState.cardText.includes(updatedTitle) && staleState.anyChecked === false && staleState.noteValue === '' && staleRows.length === 0 && ledgerUnchanged && nativeUnchangedStale, { seenVersion, refreshedVersion: staleState.version, statusRole: staleState.statusRole, statusLive: staleState.statusLive, anyChecked: staleState.anyChecked, noteValue: staleState.noteValue, ledgerUnchanged, nativeUnchanged: nativeUnchangedStale })

    // Fresh selection from the refreshed version records the new answer only.
    const pickedFresh = (await browser.evalJs(`(() => { const r = document.querySelector('[data-hive-pending-item] input[type=radio][value="option-2"]'); if (!r) return 'missing'; r.click(); return r.checked })()`)).trim()
    await waitUntil('fresh draft radio selected', async () => (await browser.evalJs(`String(document.querySelector('[data-hive-pending-item] input[type=radio][value="option-2"]')?.checked)`)).trim().includes('true') ? true : null)
    const freshClick = (await browser.evalJs(`(() => { const b = [...document.querySelectorAll('[data-hive-pending-item] button')].find(x => x.innerText.includes('提交选定方案')); if (!b) return 'missing'; b.click(); return 'clicked' })()`)).trim()
    await waitUntil('verified answer receipt', async () => (await browser.bodyText()).includes('原请求已接收答复'), 20000)
    const afterEvents = await waitUntil('native reply to the original call', () => {
      const events = readSessionFile(dshHome, execFile).events
      return events.some(e => e.type === 'user/message' && e.data?.source?.kind === 'user-question-reply' && e.data.source.callId === callId) ? events : null
    }, 25000)
    const rows = Object.values(JSON.parse(fs.readFileSync(decisionsFile, 'utf8')).decisions ?? {})
    const row = rows[0] ?? {}
    check('P10', 'One answer bound to the refreshed question and selected option', pickedFresh === 'true' && freshClick.includes('clicked') && rows.length === 1 && row.option === 'option-2' && row.pendingSource?.sessionId === execSessionId && row.pendingSource?.title === updatedTitle && row.pendingBinding?.question === EXPECT.question, { count: rows.length, option: row.option })
    const results = afterEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'user-question-reply' && e.data.source.callId === callId)
    check('P11', 'Native question answered exactly once with the selected label', results.length === 1 && JSON.parse(results[0].data.content[0].text).answers[0].selected[0] === EXPECT.options[1].label, { results: results.length })
    await browser.screenshot(path.join(shotsDir, '04-reselected.png'))
    // Synthetic outcomes are confined to the disposable Host, after all native answer checks.
    await probeApi('POST', '/execution/flow-fixture', {})
    await browser.evalJs("[...document.querySelectorAll('button,[role=treeitem],[role=button],a')].find(b=>b.textContent.trim().startsWith('接管 acme-org/service-alpha'))?.click()")
    await sleep(500)
    await browser.raw(['press', 'Meta+Alt+,'])
    const visible = async code => (await browser.evalJs(code)).trim() === 'true'
    await waitUntil('Hive settings', () => visible("[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Ghost Hive 诊断')"), 12000)
    await browser.evalJs("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Ghost Hive 诊断').click()")
    const flowPanel = "document.querySelector('#hive-message-flow-panel')"
    await waitUntil('message flow', () => visible(flowPanel + "?.innerText.includes('模拟目标拒绝')"), 15000)
    const flowText = JSON.parse(await browser.evalJs(flowPanel + '.innerText'))
    check('D01', 'Real dispatch and synthetic rejection / unknown are distinct', ['模拟目标拒绝', '模拟回执缺失', '不代表任务'].every(text => flowText.includes(text)), {})
    await browser.evalJs("[...document.querySelectorAll('.hive-flow-status-btn')].find(b=>b.textContent.startsWith('未送达')).click()")
    await waitUntil('filtered failure', () => visible("document.querySelector('.hive-flow-item[data-status=undelivered]') !== null && !document.querySelector('.hive-flow-item:not([data-status=undelivered])')"), 5000)
    const failure = JSON.parse(await browser.evalJs("[...document.querySelectorAll('.hive-flow-item')].map(el=>el.innerText).join(' ')"))
    check('D02', 'Failed delivery identifies ticket, recipient and reason', ['service-alpha#40','执行','模拟目标拒绝'].every(text=>failure.includes(text)) && !failure.includes(execSessionId), {})
    await browser.evalJs(flowPanel + ".scrollIntoView({block:'center'})")
    await browser.screenshot(path.join(shotsDir, '05-message-flow.png'))
    const rawEvidence = { runId, spaceId: space.id, managerId, executionSessionId: execSessionId, callId, checks, decision: row, nativeEvents: afterEvents.length }
    fs.writeFileSync(path.join(rawDir, 'evidence.json'), JSON.stringify(rawEvidence, null, 2) + '\n')
    exitCode = checks.every(c => c.pass) ? 0 : 1
    evidence = { runId, checks, failed: checks.filter(c => !c.pass).map(c => c.id), screenshot: path.join(shotsDir, '01-pending-inbox.png'), screenshotStaleReset: path.join(shotsDir, '03-stale-reset.png'), screenshotReselected: path.join(shotsDir, '04-reselected.png') }
  } catch (error) {
    try { fs.copyFileSync(path.join(stateDir, 'inbox-decisions.json'), path.join(rawDir, 'failure-decisions.json')) } catch {}
    evidence = { runId, error: String(error?.stack ?? error).replace(/token=[^\s]+/g, 'token=<redacted>'), checks }
    try { if (browser) await browser.screenshot(path.join(shotsDir, '99-failure.png')) } catch {}
    try { if (host?.logPath) fs.writeFileSync(path.join(rawDir, 'host-tail.log'), fs.readFileSync(host.logPath, 'utf8').slice(-8000).replace(/token=[^\s]+/g, 'token=<redacted>')) } catch {}
    exitCode = 1
  } finally {
    try { if (host) await stopHost(host) } catch {}
    try { if (mock) { mock.kill('SIGTERM'); await sleep(300) } } catch {}
    try { if (browser) await browser.close() } catch {}
    try { if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true }) } catch {}
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  }
  process.stdout.write(JSON.stringify({ exitCode, checks: checksOut, evidence: path.join(outDir, 'evidence.json') }) + '\n')
  process.exit(exitCode)
}
main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1) })
