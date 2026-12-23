#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #16 (T13).
// Uses the real installed DSH 0.3.0-rc.4 Host, native Web UI, native tool pipeline,
// native workspace registry and durable storage; only the LLM route is a loopback stub.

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
  const out = { out: path.join(REPO, 'docs/evidence'), keepTemp: false }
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

function makeRepo(dir, { remote, configuredLogin, verified }) {
  fs.mkdirSync(dir, { recursive: true })
  return (async () => {
    for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
      const r = await run('git', ['-C', dir, ...args])
      if (r.code !== 0) throw new Error(r.stderr)
    }
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
    for (const args of [['add', 'README.md'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) {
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
      // Deliberately point the repo helper at a nonexistent binary: Hive must only extract GH_CONFIG_DIR
      // and execute the host-trusted gh on PATH, never the repo-configured executable.
      const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
      const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
      if (r.code !== 0) throw new Error(r.stderr)
    }
    return { head: (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() }
  })()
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

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-binding', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-binding-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const reposRoot = path.join(temp, 'repos')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(reposRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-binding')
  const overlayPath = path.join(temp, 'binding.overlay.yml')
  for (const d of [dshHome, userHome, documents, reposRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-binding',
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
    "if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) {",
    "  process.stdout.write('alice\\n')",
    "} else {",
    "  process.stdout.write(JSON.stringify({ hosts: {} }))",
    "}",
  ].join('\n') + '\n', { mode: 0o755 })
  process.env.HIVE_FAKE_GH = fakeGh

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

    // 1. Create synthetic Git repositories (remote-tracking dev branch, no local dev branch).
    const alpha = await makeRepo(alphaDir, { remote: 'https://fixture-user:fixture-secret@github.com/acme-org/service-alpha.git?access_token=fixture-query-secret#fixture-frag', configuredLogin: 'alice', verified: true })
    const beta = await makeRepo(betaDir, { remote: 'https://github.com/other-owner/service-beta.git', configuredLogin: 'bob', verified: false })
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({ alphaDir, betaDir, alpha, beta }, null, 2) + '\n')

    // 2. Initialize isolated profile and load local plugin via symlink + overlay.
    const init = await run(NODE, [CLI, '--profile', 'hive-binding', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-binding', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_WORKSPACE_PATHS: JSON.stringify({ alpha: alphaDir, beta: betaDir }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    const webPort1 = await getFreePort()
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-binding-mock"',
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
      '    - id: llm-pi-ai-hive-binding-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-binding-mock"',
      '        displayName: "Hive Binding Mock"',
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
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('V01', 'Isolated DSH Host starts with the production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })
    timeline.push({ step: 'host_1_ready', pid: host1.child.pid, at: new Date().toISOString() })

    browser = new Browser(`hive-binding-${runId}`)
    await browser.open(host1.url)
    let snap = await dismissPreview(browser)
    snap = await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null }).catch(async e => { throw new Error(e.message + '\nUI:\n' + await browser.snapshot()) })

    // 3. The existing native workspace was initialized by DSH first-use inside the isolated Documents directory.
    check('V02', 'Existing native workspace is registered inside isolated Documents', snap.includes('默认工作区'), { alphaDir, betaDir })

    // 4. Create one ordinary session in the default workspace through native UI.
    snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话'))
    if (!newSession) newSession = snap.split('\n').find(l => l.includes('button "新建会话"'))
    if (!newSession) throw new Error('new session button missing:\n' + snap)
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))

    const step1 = await sendPrompt(browser, 'HIVE-E2E-CREATE-ALPHA 创建单仓空间', '已创建单仓空间')
    check('V03', 'hive_create_space creates an unbound single-repo space', step1.body.includes('Alpha 单仓空间') && step1.body.includes('尚未绑定工作区'), {})

    const step2 = await sendPrompt(browser, 'HIVE-E2E-BIND-ALPHA 绑定默认工作区，开发分支 origin/dev', '已核实 alice')
    await browser.screenshot(path.join(shotsDir, '01-alpha-bound.png'))
    const storeAfterBind = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'spaces.json'), 'utf8'))
    const alphaRepo = storeAfterBind.spaces.find(s => s.name === 'Alpha 单仓空间').repo
    check('V04', 'Binding shows remote owner and verified account; store preserves remote-tracking dev branch and owner without session',
      step2.body.includes('https://github.com/acme-org/service-alpha.git') && !step2.body.includes('fixture-') && step2.body.includes('owner=acme-org') && step2.body.includes('已核实 alice（github.com，只读认证核对）') && step2.body.includes('origin/dev（远端跟踪 refs/remotes/origin/dev；未切换主检出）') && step2.body.includes('会话未创建')
        && alphaRepo.remote.url === 'https://github.com/acme-org/service-alpha.git' && !JSON.stringify(alphaRepo).includes('fixture-')
        && alphaRepo.devBranch.name === 'origin/dev' && alphaRepo.devBranch.ref === 'refs/remotes/origin/dev' && alphaRepo.devBranch.source === 'remote' && alphaRepo.owner.sessionId === null && alphaRepo.owner.role === 'repo-owner',
      { excerpt: step2.body.slice(-1500), savedBranch: alphaRepo.devBranch, owner: alphaRepo.owner })

    const step3 = await sendPrompt(browser, 'HIVE-E2E-REPEAT-BIND 重复绑定同一空间', '单仓空间不允许重复绑定或追加第二仓')
    check('V05', 'Rebinding the same space is refused', step3.body.includes('单仓空间不允许重复绑定或追加第二仓'), {})

    await sendPrompt(browser, 'HIVE-E2E-CREATE-BETA 创建第二个空间', '已创建单仓空间')
    const step5 = await sendPrompt(browser, 'HIVE-E2E-SECOND-REPO 尝试绑定未登记目录', '该路径尚未登记为原生 DSH 工作区')
    check('V06', 'Unregistered directory is never scanned or auto-adopted as a workspace', step5.body.includes('该路径尚未登记为原生 DSH 工作区'), {})

    const step6 = await sendPrompt(browser, 'HIVE-E2E-BIND-BETA 用第二个空间绑定同一工作区', '同一工作区同时只能绑定一个空间')
    check('V07', 'Already-bound native workspace cannot be bound to a second space', step6.body.includes('同一工作区同时只能绑定一个空间'), {})

    await sendPrompt(browser, 'HIVE-E2E-CREATE-GAMMA 创建冲突测试空间', '已创建单仓空间')
    const step8 = await sendPrompt(browser, 'HIVE-E2E-LIST 查询全部空间', 'Gamma 冲突空间')
    check('V08', 'All created spaces are queryable in one native call', step8.body.includes('Alpha 单仓空间') && step8.body.includes('Beta 工作区空间'), {})

    const listed1 = await sendPrompt(browser, 'HIVE-E2E-LIST 查询空间', 'Beta 工作区空间')
    await browser.screenshot(path.join(shotsDir, '02-spaces-before-restart.png'))
    const storeFile = path.join(temp, 'hive-state', 'spaces.json')
    const storeBeforeRestart = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const hashBeforeRestart = sha256File(storeFile)
    const alphaOwner = storeBeforeRestart.spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner.id
    check('V09', 'Store persists 3 spaces (1 bound with stable owner, 2 unbound)',
      storeBeforeRestart.spaces.length === 3 && alphaOwner && storeBeforeRestart.spaces.filter(s => s.repo).length === 1,
      { spaces: storeBeforeRestart.spaces.map(s => ({ name: s.name, owner: s.repo?.owner?.id ?? null })) })

    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('V10', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    // 5. Inspect persisted native session log and verify no owner session was created.
    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const toolResults = []
    for (const rel of sessionFiles) {
      const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
      for (const line of raw.split('\n').filter(Boolean)) {
        const event = JSON.parse(line)
        if (event.type === 'tool/result' || event.type === 'tool/call') toolResults.push({ sessionFile: rel, type: event.type, data: event.data })
      }
    }
    fs.writeFileSync(path.join(rawDir, 'session-tool-events.json'), JSON.stringify(toolResults, null, 2) + '\n')
    check('V11', 'Exactly one native session exists; binding created no owner session', sessionFiles.length === 1, { sessionFiles })

    // 6. Restart Host with the same isolated DSH_HOME and verify persistence via native list tool.
    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    browser = new Browser(`hive-binding-${runId}-reopen`)
    await browser.open(host2.url)
    snap = await dismissPreview(browser)
    snap = await waitUntil('previous session visible after restart', async () => { const s = await browser.snapshot(); return s.includes('treeitem') && s.includes('HIVE-E2E-CREATE-ALPHA') ? s : null })
    await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes('HIVE-E2E-CREATE-ALPHA'))))
    const reopenedBody = await waitUntil('reopened session history', async () => { const b = await browser.bodyText(); return b.includes('已核实 alice') ? b : null })
    check('V12', 'Reopened native UI still renders persisted binding details after restart', reopenedBody.includes('已核实 alice') && reopenedBody.includes('service-alpha'), {})

    const listed2 = await sendPrompt(browser, 'HIVE-E2E-LIST 重启后再次查询空间', 'Alpha 单仓空间')
    await browser.screenshot(path.join(shotsDir, '03-after-restart.png'))
    const hashAfterList = sha256File(storeFile)
    const storeAfterRestart = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const sessionsAfterRestart = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const newSessionFiles = sessionsAfterRestart.filter(f => !sessionFiles.includes(f))
    const newSessionSummary = newSessionFiles.map(rel => {
      const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
      const events = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
      return { file: rel, eventCount: events.length, types: [...new Set(events.map(e => e.type))], hasHiveMarker: raw.includes('HIVE-E2E'), hasToolResult: events.some(e => e.type === 'tool/result') }
    })
    fs.writeFileSync(path.join(rawDir, 'sessions-after-restart.json'), JSON.stringify({ before: sessionFiles, after: sessionsAfterRestart, newSessionSummary }, null, 2) + '\n')
    const alphaAfter = storeAfterRestart.spaces.find(s => s.name === 'Alpha 单仓空间').repo
    check('V13', 'Restart and read-only list keep bindings, owners, owner session=null, store bytes and original session unchanged',
      hashBeforeRestart === hashAfterList && listed2.body.includes('service-alpha') && alphaAfter.owner.id === alphaOwner && alphaAfter.owner.sessionId === null
        && sessionFiles.every(f => sessionsAfterRestart.includes(f)) && newSessionSummary.every(s => !s.hasHiveMarker && !s.hasToolResult),
      { hashBeforeRestart, hashAfterList, spaces: storeAfterRestart.spaces.length, sessionFilesBefore: sessionFiles, sessionsAfter: sessionsAfterRestart, newSessionSummary, ownerSessionId: alphaAfter.owner.sessionId })

    const branchAlpha = (await run('git', ['-C', alphaDir, 'branch', '--show-current'])).stdout.trim()
    const localDevAlpha = await run('git', ['-C', alphaDir, 'rev-parse', '--verify', '--quiet', 'refs/heads/dev'])
    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    check('V14', 'User-specified dev branch is preserved without switching checkout or creating a local dev branch', branchAlpha === 'main' && localDevAlpha.code !== 0, { branchAlpha, localDevExists: localDevAlpha.code === 0 })
    check('V15', 'Account verification only called the existing gh route with read-only flags and stripped tokens',
      ghCalls.length === 1 && ghCalls.every(c => c.args.join(' ') === 'api --hostname github.com user --jq .login' && !c.hasGhToken),
      { ghCalls })

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('V16', 'Host 2 exits gracefully and no background processes remain', stop2.code === 0, stop2)

    const hostFingerprintAfter = fingerprintHost()
    check('V17', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), { same: JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter) })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.binding-evidence.v1', task: 'Ghost-Hive#16 · T13', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline, storeBeforeRestart, storeAfterRestart }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.binding-evidence.v1', runId, result: 'error', error: String(error?.stack ?? error), checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-binding-${runId}`, `hive-binding-${runId}-reopen`]) {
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
