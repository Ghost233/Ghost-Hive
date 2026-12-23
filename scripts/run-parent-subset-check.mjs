#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #18 (T15): native main-session takeover of one full GitHub issue.
// Uses the real installed DSH 0.3.0-rc.4 Host, native Web UI, native model selector, native tool pipeline,
// native workspace registry and durable storage; only the LLM route and GitHub CLI are local fixtures.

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
  const out = { out: path.join(REPO, 'docs/evidence/parent-subset'), keepTemp: false }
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

async function makeRepo(dir, remote = 'https://github.com/acme-org/service-alpha.git') {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture Author'],
    ['config', 'user.email', 'author@example.invalid'],
  ]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  for (const args of [
    ['add', 'README.md'],
    ['commit', '-m', 'fixture'],
    ['remote', 'add', 'origin', remote],
    ['update-ref', 'refs/remotes/origin/dev', 'HEAD'],
    ['config', 'credential.https://github.com.username', 'alice'],
  ]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  const profile = path.join(dir, '..', 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
  const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  if (r.code !== 0) throw new Error(r.stderr)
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
async function sendPrompt(browser, text, expectText) {
  let snap = await waitComposer(browser)
  await browser.fill(composerRef(snap), text)
  snap = await waitUntil('enabled send button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
  return waitUntil(`reply for ${text}`, async () => {
    const body = await browser.bodyText()
    const current = await browser.snapshot()
    return body.includes(expectText) && current.includes('已完成') ? { body, snapshot: current } : null
  }, 35_000, 500)
}

async function switchModel(browser, targetName) {
  let snap = await waitComposer(browser)
  const trigger = snap.split('\n').find(l => l.includes('button "选择模型，当前'))
  if (!trigger) throw new Error('model selector missing:\n' + snap)
  await browser.click(refOf(trigger))
  snap = await waitUntil('model menu open', async () => {
    const s = await browser.snapshot()
    return s.includes('menuitem') || s.includes('menuitemradio') ? s : null
  })
  let option = snap.split('\n').find(l => l.includes('menuitemradio') && l.includes(targetName))
  if (!option) {
    const modelRow = snap.split('\n').find(l => l.includes('menuitem') && l.includes('模型'))
    if (modelRow) {
      await browser.click(refOf(modelRow))
      snap = await waitUntil('model list pane', async () => {
        const s = await browser.snapshot()
        return s.includes(targetName) ? s : null
      })
      option = snap.split('\n').find(l => l.includes('menuitemradio') && l.includes(targetName))
    }
  }
  if (!option) throw new Error(`model option ${targetName} missing:\n${snap}`)
  await browser.click(refOf(option))
  await waitUntil('selected model reflected in composer', async () => {
    const s = await browser.snapshot()
    return s.includes(`button "选择模型，当前 ${targetName}`) ? s : null
  })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-parent', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-parent-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const crossCoordDir = path.join(documents, 'cross-coord')
  const crossBizDir = path.join(documents, 'cross-biz')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-parent')
  const overlayPath = path.join(temp, 'intake.overlay.yml')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-parent',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-parent.mjs'), 'utf8').replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence
  const intakeFile = path.join(temp, 'hive-state', 'intakes.json')

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()

    await makeRepo(alphaDir)
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      issues: [
        { ref: 'acme-org/service-alpha#100', note: 'parent: native #101 #102 #201; task list #101 #102 #103(closed); plain #104' },
        { ref: 'acme-org/service-alpha#110', note: 'parent for explicit subset; children #111 #112' },
        { ref: 'acme-org/service-alpha#120', note: 'parent for explicit exclusion; children #121 #122' },
        { ref: 'other-owner/service-beta#201', note: 'unbound cross-repo child, never read' },
      ],
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-parent', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-parent', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const bridgeDir = path.join(temp, 'hive-test-bridge')
    fs.mkdirSync(bridgeDir, { recursive: true })
    fs.writeFileSync(path.join(bridgeDir, 'package.json'), JSON.stringify({ name: 'hive-test-bridge', version: '1.0.0', type: 'module', main: 'index.js' }, null, 2) + '\n')
    fs.writeFileSync(path.join(bridgeDir, 'index.js'), [
      "export const name = 'hive-test-bridge'",
      "export const inject = ['sessionController', 'sessionPersistence', 'webServer', 'workspaceController', 'workspaceRegistry']",
      "const deadline = ms => AbortSignal.timeout(ms)",
      "const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }",
      "const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString('utf8'); return text.trim() ? JSON.parse(text) : {} }",
      "export function apply(ctx) {",
      "  const unregister = ctx.webServer.register({",
      "    kind: 'prefix',",
      "    path: '/hive-test',",
      "    handler: async (req, res) => {",
      "      try {",
      "        const url = new URL(req.url ?? '/', 'http://localhost')",
      "        const route = url.pathname.slice('/hive-test'.length)",
      "        if (route === '/create' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.sessionController.create({ workspaceId: body.workspaceId }, deadline(30000))",
      "          json(res, 200, { sessionId: value.sessionId ?? value.session?.id, value })",
      "        } else if (route === '/prompt' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30000))",
      "          await ctx.sessionPersistence.flush()",
      "          json(res, 200, { value })",
      "        } else if (route === '/wait' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const timeoutMs = body.timeoutMs ?? 60000",
      "          const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000))",
      "          json(res, 200, { value })",
      "        } else if (route === '/page' && req.method === 'GET') {",
      "          const sessionId = url.searchParams.get('sessionId')",
      "          const value = await ctx.sessionController.page({ address: { kind: 'session', sessionId }, maxMessages: 200 }, deadline(30000))",
      "          json(res, 200, { value })",
      "        } else if (route === '/workspace' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.workspaceController.create({ path: body.path })",
      "          json(res, 200, { workspaceId: value.workspace?.workspaceId ?? value.workspaceId, value })",
      "        } else if (route === '/membership' && req.method === 'GET') {",
      "          const sessions = await ctx.sessionController.list({}, deadline(10000))",
      "          json(res, 200, { workspaces: ctx.workspaceRegistry.list().map(w => ({ id: w.id, path: w.path, title: w.title, sessionIds: w.sessionIds })), sessions: sessions.items ?? [] })",
      "        } else {",
      "          res.writeHead(404)",
      "          res.end()",
      "        }",
      "      } catch (error) {",
      "        json(res, 500, { error: String(error?.stack ?? error) })",
      "      }",
      "    },",
      "  })",
      "  ctx.effect(() => () => { unregister?.() })",
      "}",
    ].join('\n') + '\n')
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', 'hive-parent', 'add', bridgeDir], { cwd: temp, env: hostEnvBase })
    if (bridgeInstall.code !== 0) throw new Error('bridge plugin add failed: ' + bridgeInstall.stdout + bridgeInstall.stderr)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-parent-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_ALPHA_PATH: alphaDir, HIVE_CROSS_COORD: crossCoordDir, HIVE_CROSS_BIZ: crossBizDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-parent-mock"',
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
      `    stateDir: ${q(path.join(temp, 'hive-state'))}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-parent-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-parent-mock"',
      '        displayName: "Hive Intake Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${q(`http://127.0.0.1:${mockInfo.port}/v1`)}`,
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '          - id: "mock-echo-2"',
      '            name: "Mock Echo 2"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '    - id: hive-test-bridge',
      '      name: "hive-test-bridge"',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('P01', 'Isolated DSH Host starts with the merged production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-parent-${runId}`)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    check('P02', 'Existing native workspace is registered inside isolated Documents', fs.existsSync(path.join(alphaDir, 'README.md')), { alphaDir })

    let snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话')) ?? snap.split('\n').find(l => l.includes('button "新建会话"'))
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))

    await sendPrompt(browser, '帮我创建一个单仓空间 Alpha 单仓空间', '已创建单仓空间')
    const bound = await sendPrompt(browser, '绑定当前默认工作区，开发分支 origin/dev', '已核实 alice')
    check('P02a', 'Existing single-repo binding still works with verified read-only account', bound.body.includes('Alpha 单仓空间') && bound.body.includes('已核实 alice'), {})

    const taken = await sendPrompt(browser, '接管 acme-org/service-alpha#100', '本轮执行清单')
    await browser.screenshot(path.join(shotsDir, '01-parent-plan.png'))
    const store1 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root1 = store1.intakes.find(r => r.number === 100)
    check('P03', 'Parent takeover expands two same-repo children, keeps a closed child as evidence, ignores a plain mention, and reports an unbound cross-repo child',
      taken.body.includes('已接管 acme-org/service-alpha#100')
        && store1.intakes.length === 3
        && root1.plan.items.filter(i => i.included).length === 3
        && root1.plan.items.filter(i => i.included).every(i => i.repoKey === 'github.com/acme-org/service-alpha')
        && root1.plan.items.some(i => i.number === 103 && i.role === 'evidence' && !i.included)
        && root1.plan.items.some(i => i.number === 201 && i.role === 'gap' && i.missing.length > 0)
        && root1.plan.ignored.some(i => i.key === 'github.com/acme-org/service-alpha#104')
        && !store1.intakes.some(r => r.number === 103 || r.number === 104 || r.number === 201),
      { intakeNumbers: store1.intakes.map(r => r.number).sort((a, b) => a - b) })

    const queried = await sendPrompt(browser, '查询 acme-org/service-alpha#100 进度', '执行计划（父单展开')
    const store2 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root2 = store2.intakes.find(r => r.number === 100)
    check('P04', 'Progress query shows the saved plan and only appends activity',
      queried.body.includes('本轮执行清单') && store2.intakes.length === 3 && root2.activity.length === 2 && root2.activity.at(-1).type === 'progress-query',
      { activity: root2.activity.map(a => a.type) })

    const repeat = await sendPrompt(browser, '再接管一次 acme-org/service-alpha#100', '重复指定，复用原接管记录')
    const store3 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P05', 'Repeated parent designation deduplicates all intake records',
      repeat.body.includes('重复指定，复用原接管记录')
        && store3.intakes.length === 3
        && store3.intakes.every(r => store1.intakes.some(old => old.id === r.id && old.repoKey === r.repoKey && old.number === r.number)),
      { ids: store3.intakes.map(r => r.id) })

    const scopeError = await sendPrompt(browser, '接管 acme-org/service-alpha#101，只处理', '限定短语无法完整解析')
    const storeScopeError = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P05a', 'A limiting phrase without a complete list is clarified and writes nothing',
      scopeError.body.includes('不会默认纳入全部子单') && storeScopeError.intakes.length === 3,
      { intakes: storeScopeError.intakes.length })

    const subset = await sendPrompt(browser, '接管 acme-org/service-alpha#110，只处理 #111', '用户限定子集')
    const store4 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root110 = store4.intakes.find(r => r.number === 110)
    check('P06', 'An explicit subset takes over only the selected child and lists the rest as not selected',
      subset.body.includes('本轮执行清单')
        && store4.intakes.length === 5
        && store4.intakes.some(r => r.number === 111)
        && !store4.intakes.some(r => r.number === 112)
        && root110.plan.items.some(i => i.number === 112 && !i.included),
      { intakeNumbers: store4.intakes.map(r => r.number).sort((a, b) => a - b) })

    const excluded = await sendPrompt(browser, '接管 acme-org/service-alpha#120，排除 #121', '用户排除指定项')
    const store5 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P07', 'An explicit exclusion takes over the other child only',
      excluded.body.includes('本轮执行清单')
        && store5.intakes.some(r => r.number === 120)
        && !store5.intakes.some(r => r.number === 121)
        && store5.intakes.some(r => r.number === 122),
      { intakeNumbers: store5.intakes.map(r => r.number).sort((a, b) => a - b) })

    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const issueCalls = ghCalls.filter(c => c.args[0] === 'issue')
    const readNumbers = issueCalls.map(c => Number(c.args[2]))
    check('P08', 'All GitHub CLI calls are read-only, repo-pinned, token-stripped; plain mentions and unbound repos are never read',
      ghCalls.every(c => !c.hasGhToken && c.ghConfigDir.endsWith('/alice'))
        && issueCalls.every(c => c.args[1] === 'view' && c.args[3] === '--repo' && c.args[4] === 'github.com/acme-org/service-alpha')
        && !readNumbers.includes(104) && !readNumbers.includes(201),
      { readNumbers: readNumbers.sort((a, b) => a - b) })

    const hostToken = new URL(host1.url).searchParams.get('token')
    const launchResponse = await fetch('http://127.0.0.1:' + webPort1 + '/?token=' + encodeURIComponent(hostToken), { redirect: 'manual' })
    const sessionCookie = (launchResponse.headers.getSetCookie?.()[0] ?? launchResponse.headers.get('set-cookie') ?? '').split(';')[0]
    if (!sessionCookie) throw new Error('launch token exchange did not return a session cookie')
    const bridge = async (route, options = {}) => {
      const response = await fetch('http://127.0.0.1:' + webPort1 + '/hive-test' + route, {
        method: options.method ?? 'GET',
        headers: { cookie: sessionCookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
        body: options.body ? JSON.stringify(options.body) : undefined,
      })
      const bodyText = await response.text()
      if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + bodyText)
      return JSON.parse(bodyText)
    }
    const promptSession = async (sessionId, promptText) => {
      await bridge('/prompt', { method: 'POST', body: { sessionId, text: promptText } })
      await bridge('/wait', { method: 'POST', body: { sessionId, timeoutMs: 90000 } })
    }
    const pageText = async sessionId => JSON.stringify((await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value)

    // Native API proof: create ordinary root sessions explicitly in the coordination and business workspaces.
    await makeRepo(crossCoordDir, 'https://github.com/acme-org/hive-coord.git')
    await makeRepo(crossBizDir, 'https://github.com/acme-org/service.git')
    const coordWs = (await bridge('/workspace', { method: 'POST', body: { path: crossCoordDir } })).workspaceId
    const bizWs = (await bridge('/workspace', { method: 'POST', body: { path: crossBizDir } })).workspaceId
    const coordSession = (await bridge('/create', { method: 'POST', body: { workspaceId: coordWs } })).sessionId
    const bizSession = (await bridge('/create', { method: 'POST', body: { workspaceId: bizWs } })).sessionId
    await promptSession(coordSession, 'CROSS-CREATE-SPACE 创建跨仓空间')
    await promptSession(coordSession, 'CROSS-ENABLE-COORD 指定协调仓')
    await promptSession(coordSession, 'CROSS-BIND-BIZ 绑定业务仓')

    // A business-repo root session may take its own target but must not claim the space main session.
    await promptSession(bizSession, '接管 acme-org/service#300')
    const storeAfterBiz = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const bizRecord = storeAfterBiz.intakes.find(r => r.repoKey === 'github.com/acme-org/service' && r.number === 300)
    const bizPage = await pageText(bizSession)
    check('P08a', 'A business-repo root session takes its target without claiming the space main session',
      Boolean(bizRecord) && bizRecord.mainSessionId === null,
      { mainSessionId: bizRecord?.mainSessionId, sessionId: bizRecord?.takeover?.sessionId, intakes: storeAfterBiz.intakes.map(r => r.repoKey + '#' + r.number), pageTail: bizPage.slice(-1200) })

    // The same business session cannot take over the coordination parent.
    await promptSession(bizSession, '接管 acme-org/hive-coord#300')
    const negativePage = await pageText(bizSession)
    const storeAfterNegative = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P08b', 'A business-repo session cannot take over the coordination parent',
      negativePage.includes('未绑定 acme-org/hive-coord') && !storeAfterNegative.intakes.some(r => r.repoKey === 'github.com/acme-org/hive-coord' && r.number === 300),
      { pageTail: negativePage.slice(-800) })

    // The coordination session takes the parent with explicit start authorization.
    await promptSession(coordSession, '接管 acme-org/hive-coord#300 并开工')
    const storeAfterParent = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root300 = storeAfterParent.intakes.find(r => r.repoKey === 'github.com/acme-org/hive-coord' && r.number === 300)
    const child300 = storeAfterParent.intakes.find(r => r.repoKey === 'github.com/acme-org/service' && r.number === 300)
    const child301 = storeAfterParent.intakes.find(r => r.repoKey === 'github.com/acme-org/service' && r.number === 301)
    const rootItem = root300?.plan?.items?.find(item => item.role === 'root')
    check('P08c', 'Coordination parent expands same-number business children, keeps full dependency keys, and separates start intent from readiness',
      Boolean(root300) && Boolean(child300) && Boolean(child301)
        && root300.mainSessionId === coordSession && child300.mainSessionId === coordSession && child301.parentKey === 'github.com/acme-org/hive-coord#300'
        && rootItem?.dependencies?.includes('github.com/acme-org/hive-coord#17')
        && rootItem.executableScope !== 'ready'
        && rootItem.missing.some(item => item.includes('前置工单列表不完整'))
        && root300.startIntent.requested === true && child301.startIntent.requested === true,
      { rootMain: root300?.mainSessionId, childMain: child300?.mainSessionId, rootDeps: rootItem?.dependencies, rootScope: rootItem?.executableScope, rootMissing: rootItem?.missing, rootStart: root300?.startIntent?.requested, childStart: child301?.startIntent?.requested, intakes: storeAfterParent.intakes.map(r => r.repoKey + '#' + r.number), pageTail: (await pageText(coordSession)).slice(-1200) })

    await promptSession(coordSession, '接管 acme-org/hive-coord#310，只处理 acme-org/service#311')
    const storeSubset = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P08d', 'An explicit subset on a cross-repo parent takes only the selected child',
      storeSubset.intakes.some(r => r.repoKey === 'github.com/acme-org/hive-coord' && r.number === 310)
        && storeSubset.intakes.some(r => r.repoKey === 'github.com/acme-org/service' && r.number === 311)
        && !storeSubset.intakes.some(r => r.repoKey === 'github.com/acme-org/service' && r.number === 312),
      { numbers: storeSubset.intakes.map(r => r.repoKey + '#' + r.number) })

    await promptSession(coordSession, '查询 acme-org/hive-coord#300 进度')
    const queryPage = await pageText(coordSession)
    check('P08e', 'Readback shows the cross-repo plan and dependency gap without starting execution',
      queryPage.includes('跨仓主单') && queryPage.includes('github.com/acme-org/hive-coord#17') && queryPage.includes('前置工单列表不完整'),
      { pageTail: queryPage.slice(-1200) })

    const membership = await bridge('/membership')
    fs.writeFileSync(path.join(rawDir, 'workspace-membership.json'), JSON.stringify(membership, null, 2) + '\n')
    const coordRow = membership.workspaces.find(row => row.id === coordWs)
    const bizRow = membership.workspaces.find(row => row.id === bizWs)
    check('P08f', 'No execution session was created; the actual membership table places both root sessions in their workspaces',
      membership.sessions.length === 3 && coordRow.sessionIds.includes(coordSession) && bizRow.sessionIds.includes(bizSession),
      { sessionCount: membership.sessions.length, coordSessions: coordRow.sessionIds, bizSessions: bizRow.sessionIds })
    const storeFinal = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))

    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('P09', 'Host exits gracefully', stop1.code === 0, stop1)

    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    check('P10', 'No execution session was created; only the native UI session and the two bridge root sessions exist', sessionFiles.length === 3, { sessionFiles })

    const hostFingerprintAfter = fingerprintHost()
    check('P11', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.parent-subset-evidence.v1', task: 'Ghost-Hive#19 · T16', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, store: storeFinal }
  } catch (error) {
    exitCode = 1
    if (browser) await browser.screenshot(path.join(shotsDir, 'error.png')).catch(() => {})
    evidence = { schema: 'dsh-ghost-hive.parent-subset-evidence.v1', task: 'Ghost-Hive#19 · T16', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-parent-${runId}`, `hive-parent-${runId}-reopen`]) {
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

const exitCode = await main()
process.exit(exitCode)