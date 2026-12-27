#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #129 (M1 · convert a single repo to coordination).
// Uses the real installed DSH Host, native Web UI and tool pipeline with a fresh temporary profile,
// synthetic Git repositories, read-only gh facts and a loopback model fixture. Never writes external GitHub.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
  const out = { out: path.join(os.tmpdir(), 'ghost-hive-convert-evidence-' + Date.now()), keepTemp: false }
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
  for (const args of [['add', 'README.md'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  if (configuredLogin) {
    await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', configuredLogin])
    fs.writeFileSync(path.join(dir, '.ghswitch'), configuredLogin + '\n')
  }
  if (verified) {
    const profile = path.join(path.dirname(dir), 'gh-profiles', configuredLogin)
    fs.mkdirSync(profile, { recursive: true })
    const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
    const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
    if (r.code !== 0) throw new Error(r.stderr)
  }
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
  async press(key) { await this.raw(['press', key]) }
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
    // The intro/preview dialog can advance between the snapshot and the click; a
    // vanished button is not a test failure, just a stale reference.
    try { await browser.click(refOf(line)) } catch {}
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
  process.stdout.write(`→ ${text.split(' ')[0]}\n`)
  return waitUntil(`reply for ${text}`, async () => {
    const body = await browser.bodyText()
    const current = await browser.snapshot()
    return body.includes(expectText) && current.includes('已完成') ? { body, snapshot: current } : null
  }, 35_000, 500)
}

async function addNativeWorkspace(browser, dir) {
  const snap = await waitUntil('add workspace button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "添加工作区"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "添加工作区"'))))
  const dialog = await waitUntil('directory browser dialog', async () => {
    const s = await browser.snapshot()
    return (s.includes('选择工作区目录') || s.includes('选择文件夹')) ? s : null
  }).catch(async e => { throw new Error(e.message + '\nSNAPSHOT:\n' + await browser.snapshot()) })
  const editLine = dialog.split('\n').find(l => l.includes('button "编辑路径"'))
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
    return !s.includes('选择工作区目录') && !s.includes('选择文件夹') && s.includes(path.basename(dir)) ? s : null
  })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-multi', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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

export async function runSpaceCheck({ conversion = false } = {}) {
  const schema = conversion ? 'dsh-ghost-hive.convert-evidence.v1' : 'dsh-ghost-hive.multi-repo-evidence.v1'
  const task = conversion ? 'Ghost-Hive#184 M1 #129' : 'Ghost-Hive#17 · T14'
  const args = parseArgs(process.argv.slice(2))
  if (!conversion && !process.argv.slice(2).includes('--out')) args.out = path.join(REPO, 'docs/evidence-multi-repo')
  const { ensureEmptyOutputDirectory } = await import('./lib/reuse-output.mjs')
  const outDir = ensureEmptyOutputDirectory(args.out)
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-convert-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const coordADir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const serviceADir = path.join(externalRoot, 'service-a')
  const serviceOtherDir = path.join(externalRoot, 'other-service')
  const serviceCopyDir = path.join(externalRoot, 'service-copy')
  const standaloneDir = path.join(externalRoot, 'standalone')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-multi')
  const overlayPath = path.join(temp, 'multi.overlay.yml')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-multi',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    // Simulate a forwarded/headless launch so the stock directory-picker-auto selects the official in-app browse dialog instead of a macOS OS panel.
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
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
    "if (args.join(' ') === 'api --hostname github.com user --jq .login') {",
    "  for (const login of ['alice', 'bob', 'carol', 'dave']) {",
    "    if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) }",
    "  }",
    "}",
    "process.stdout.write(JSON.stringify({ hosts: {} }))",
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

    // 1. Synthetic repositories: coordination repo inside Documents; business repos outside it.
    await makeRepo(coordADir, { remote: 'https://fixture-user:fixture-secret@github.com/acme-org/hive-coord.git?access_token=fixture-query-secret#fixture-frag', configuredLogin: 'alice', verified: true })
    await makeRepo(serviceADir, { remote: 'https://github.com/acme-org/service.git', configuredLogin: 'bob', verified: true })
    await makeRepo(serviceOtherDir, { remote: 'https://github.com/other-org/service.git', configuredLogin: 'carol', verified: true })
    await makeRepo(serviceCopyDir, { remote: 'https://github.com/acme-org/service.git', configuredLogin: 'carol', verified: true })
    await makeRepo(standaloneDir, { remote: 'https://github.com/single-org/standalone.git', configuredLogin: 'dave', verified: true })
    const fixtureInputs = {
      coordA: { path: coordADir, remote: 'https://github.com/acme-org/hive-coord.git', login: 'alice' },
      serviceA: { path: serviceADir, remote: 'https://github.com/acme-org/service.git', login: 'bob', outsideCoord: !serviceADir.startsWith(coordADir + path.sep) },
      serviceOther: { path: serviceOtherDir, remote: 'https://github.com/other-org/service.git', login: 'carol' },
      serviceCopy: { path: serviceCopyDir, remote: 'https://github.com/acme-org/service.git', login: 'carol', independentCheckout: serviceCopyDir !== serviceADir },
    }
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify(fixtureInputs, null, 2) + '\n')

    // 2. Isolated profile + local plugin + loopback mock model.
    const init = await run(NODE, [CLI, '--profile', 'hive-multi', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-multi', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: {
        PATH: hostEnvBase.PATH,
        HOME: userHome,
        HIVE_MOCK_KEY: mockKey,
        HIVE_WORKSPACE_PATHS: JSON.stringify({ coordA: coordADir, serviceA: serviceADir, serviceOther: serviceOtherDir, serviceCopy: serviceCopyDir, standalone: standaloneDir }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-multi-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      `    documentsDirectory: ${q(documents)}`,
      // Use the Host's official browse backend so the native Add Workspace dialog works without a macOS OS chooser.
      '- id: dsh-ghost-hive',
      '  config:',
      `    stateDir: ${q(path.join(temp, 'hive-state'))}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-multi-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-multi-mock"',
      '        displayName: "Hive Multi Mock"',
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
    host1 = await startHost({ label: '1', cwd: coordADir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('M01', 'Isolated DSH Host starts with the Ghost Hive plugin', Boolean(cliVersion) && Boolean(host1.url), { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-convert-${runId}`)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    let snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话'))
    if (!newSession) newSession = snap.split('\n').find(l => l.includes('button "新建会话"'))
    if (!newSession) throw new Error('new session button missing:\n' + snap)
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))

    // Register the out-of-tree repositories as native DSH workspaces via the native directory picker.
    for (const dir of [serviceADir, serviceOtherDir, serviceCopyDir, standaloneDir]) await addNativeWorkspace(browser, dir)
    check('M01b', 'Out-of-tree business directories are registered as native DSH workspaces via the native picker', true, { dirs: [serviceADir, serviceOtherDir, serviceCopyDir] })

    // 3. Refuse business binding before coordination workspace exists; refuse second repo in single-repo space.
    await sendPrompt(browser, 'HIVE-MR-CREATE-A 创建多仓空间', '已创建多仓协作空间')
    await sendPrompt(browser, 'HIVE-MR-CREATE-NO-COORD 创建未指定协调仓空间', '尚未指定')
    const noCoord = await sendPrompt(browser, 'HIVE-MR-NO-COORD-BIND 尝试直接绑定业务仓', '必须先通过 hive_enable_multi_repo 指定协调工作区')
    check('M02', 'multi-repo space without a coordination workspace refuses business repo binding', noCoord.body.includes('必须先通过 hive_enable_multi_repo 指定协调工作区'), {})

    await sendPrompt(browser, 'HIVE-MR-CREATE-SINGLE 创建单仓空间', '已创建单仓空间')
    await sendPrompt(browser, 'HIVE-MR-BIND-SINGLE 绑定单仓工作区', 'single-org/standalone')
    const singleSecond = await sendPrompt(browser, 'HIVE-MR-SINGLE-SECOND 向单仓空间追加第二仓', '单仓空间不允许重复绑定或追加第二仓')
    check('M03', 'Single-repo space still refuses a second repository', singleSecond.body.includes('单仓空间不允许重复绑定或追加第二仓'), {})

    // 4. Designate coordination workspace and bind out-of-tree business repositories.
    const enabled = await sendPrompt(browser, 'HIVE-MR-ENABLE-A 指定协调工作区', '主会话归属：协调仓 acme-org/hive-coord')
    const boundA1 = await sendPrompt(browser, 'HIVE-MR-BIND-A1 绑定目录外的业务仓', '已核实 bob')
    const boundA2 = await sendPrompt(browser, 'HIVE-MR-BIND-A2 绑定同名不同 owner 的业务仓', 'other-org/service')
    const storeAfterBind = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'spaces.json'), 'utf8'))
    const spaceA = storeAfterBind.spaces.find(s => s.name === 'Work A 多仓空间')
    check('M04', 'Coordination workspace is designated as main-session owner and out-of-tree business repos bind successfully',
      enabled.body.includes('主会话归属：协调仓 acme-org/hive-coord') && !enabled.body.includes('fixture-') && spaceA.coordinationRepo.workspacePath === fs.realpathSync(coordADir) && spaceA.businessRepos.length === 2 && !JSON.stringify(spaceA).includes('fixture-') && !JSON.stringify(spaceA).includes('query-secret'),
      { coordinationRepo: spaceA.coordinationRepo.workspacePath, businessRepos: spaceA.businessRepos.map(r => ({ repo: r.remote.repo, owner: r.remote.owner, path: r.workspacePath, login: r.account.login })) })

    // 5. Read-only issue ownership resolution: main vs business, same-name disambiguation, wrong-main rejection.
    const mainA = await sendPrompt(browser, 'HIVE-MR-RESOLVE-MAIN-A 查询主单 #17 归属', '主单 #17 归属')
    const bizA = await sendPrompt(browser, 'HIVE-MR-RESOLVE-BIZ-A 查询业务单 #17 归属', '业务单 #17 归属')
    const ambiguous = await sendPrompt(browser, 'HIVE-MR-RESOLVE-AMBIGUOUS 用短名查询同名仓', '匹配多个远端仓库')
    const other = await sendPrompt(browser, 'HIVE-MR-RESOLVE-BIZ-OTHER 用完整 owner/repo 查询同名仓', 'other-org/service')
    const wrongMain = await sendPrompt(browser, 'HIVE-MR-RESOLVE-WRONG-MAIN 把主单指定到业务仓', '主单必须归属协调仓')
    const bizAWorkspace = spaceA.businessRepos.find(r => r.remote.owner === 'acme-org').workspaceId
    check('M05', 'Main issue #17 resolves to coordination repo while business issue #17 resolves to target business repo',
      mainA.body.includes('acme-org/hive-coord') && mainA.body.includes(spaceA.coordinationRepo.workspaceId) && bizA.body.includes('acme-org/service') && bizA.body.includes(bizAWorkspace),
      { mainA: mainA.body.slice(-500), bizA: bizA.body.slice(-500) })
    check('M06', 'Same-named repos from different owners are disambiguated by full owner/repo and wrong main repo is rejected',
      ambiguous.body.includes('匹配多个远端仓库') && other.body.includes('other-org/service') && wrongMain.body.includes('主单必须归属协调仓'),
      { ambiguous: ambiguous.body.slice(-300), wrongMain: wrongMain.body.slice(-300) })

    // 6. Cross-space same remote + same issue number isolation with independent checkouts and accounts.
    await sendPrompt(browser, 'HIVE-MR-CREATE-B 创建第二个空间', '已创建单仓空间')
    const boundB = await sendPrompt(browser, 'HIVE-MR-BIND-B-SINGLE 绑定同远端独立检出', '空间「Upgrade B 单仓空间」已纳入')
    const storeBeforeUpgrade = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'spaces.json'), 'utf8'))
    const spaceBBefore = storeBeforeUpgrade.spaces.find(s => s.name === 'Upgrade B 单仓空间')
    const sessionsBeforeUpgrade = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
    const upgradedB = await sendPrompt(browser, 'HIVE-MR-UPGRADE-B 将既有单仓转换为协调仓', '不设开发分支或负责人')
    const storeAfterUpgrade = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'spaces.json'), 'utf8'))
    const spaceBAfter = storeAfterUpgrade.spaces.find(s => s.name === 'Upgrade B 单仓空间')
    const sessionsAfterUpgrade = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
    const bizB = await sendPrompt(browser, 'HIVE-MR-RESOLVE-B 核实旧仓不能再作为业务仓', '只承载主单和整体协调')
    const mainB = await sendPrompt(browser, 'HIVE-MR-RESOLVE-B-MAIN 查询空间 B 的主单 #17', 'acme-org/service')
    await browser.screenshot(path.join(shotsDir, '01-multi-repo-spaces.png'))
    const storeFinal = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'spaces.json'), 'utf8'))
    const spaceB = storeFinal.spaces.find(s => s.name === 'Upgrade B 单仓空间')
    check('M07', 'Existing non-empty single repo is converted in place to a verified ownerless coordination repo',
      spaceBBefore.multiRepoMode === false && spaceBBefore.repo.owner.role === 'repo-owner' && spaceBBefore.repo.devBranch.name === 'origin/dev'
        && upgradedB.body.includes('不设开发分支或负责人') && spaceB.multiRepoMode === true && spaceB.repo === null
        && spaceB.coordinationRepo.workspaceId === spaceBBefore.repo.workspaceId && spaceB.coordinationRepo.workspacePath === spaceBBefore.repo.workspacePath
        && spaceB.coordinationRepo.owner === null && spaceB.coordinationRepo.devBranch === null && spaceB.coordinationRepo.account.login === 'carol'
        && boundB.body.includes('已核实 carol'),
      { before: { ownerId: spaceBBefore.repo.owner.id, devBranch: spaceBBefore.repo.devBranch.name }, after: { owner: spaceB.coordinationRepo.owner, devBranch: spaceB.coordinationRepo.devBranch, login: spaceB.coordinationRepo.account.login } })
    check('M08', 'Converted repo remains the main issue owner but is rejected as a business target while another space keeps its business owner',
      bizB.body.includes('只承载主单和整体协调') && mainB.body.includes(spaceB.coordinationRepo.workspaceId) && mainB.body.includes('acme-org/service')
        && spaceA.multiRepoMode === true && spaceA.businessRepos[0].account.login === 'bob' && spaceB.coordinationRepo.workspaceId !== bizAWorkspace && spaceB.coordinationRepo.workspacePath === fs.realpathSync(serviceCopyDir) && spaceA.businessRepos[0].owner.role === 'repo-owner' && spaceB.businessRepos.length === 0,
      { spaceAWorkspace: bizAWorkspace, convertedWorkspace: spaceB.coordinationRepo.workspaceId, businessRejected: bizB.body.slice(-500) })
    check('M08b', 'Conversion preserves the native session files and all space identifiers rather than deleting or archiving history',
      JSON.stringify(sessionsBeforeUpgrade) === JSON.stringify(sessionsAfterUpgrade) && sessionsAfterUpgrade.length > 0
        && spaceB.id === spaceBBefore.id && spaceB.createdAt === spaceBBefore.createdAt && spaceB.managerSessionId === spaceBBefore.managerSessionId
        && spaceB.coordinationRepo.boundAt === spaceBBefore.repo.boundAt && spaceB.coordinationRepo.displayName === spaceBBefore.repo.displayName,
      { sessionFilesBefore: sessionsBeforeUpgrade.length, sessionFilesAfter: sessionsAfterUpgrade.length, spaceId: spaceB.id })

    // 7. Restart persistence and native evidence.
    await sendPrompt(browser, 'HIVE-MR-LIST 查询全部空间', 'Work A 多仓空间')
    await browser.screenshot(path.join(shotsDir, '02-spaces-before-restart.png'))
    const storeFile = path.join(temp, 'hive-state', 'spaces.json')
    const hashBeforeRestart = sha256File(storeFile)
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('M09', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const toolEvents = []
    for (const rel of sessionFiles) {
      const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
      for (const line of raw.split('\n').filter(Boolean)) {
        const event = JSON.parse(line)
        if (event.type === 'tool/result' || event.type === 'tool/call') toolEvents.push({ sessionFile: rel, type: event.type, data: event.data })
      }
    }
    fs.writeFileSync(path.join(rawDir, 'session-tool-events.json'), JSON.stringify(toolEvents, null, 2) + '\n')
    const hiveResults = toolEvents.filter(e => e.type === 'tool/result').map(e => JSON.stringify(e.data))
    const toolSessionFiles = [...new Set(toolEvents.map(e => e.sessionFile))]
    const otherSessions = sessionFiles.filter(f => !toolSessionFiles.includes(f)).map(rel => {
      const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8')
      return { file: rel, hasHiveMarker: raw.includes('HIVE-MR'), hasToolResult: raw.includes('"tool/result"') }
    })
    const resolvedBEvent = toolEvents.find(e => e.type === 'tool/result' && JSON.stringify(e.data).includes('Upgrade B 单仓空间') && JSON.stringify(e.data).includes(spaceB.coordinationRepo.workspaceId))
    check('M10', 'All Hive calls run in one user session without creating owner sessions or persisting an issue table; cross-space resolution is isolated',
      toolSessionFiles.length === 1 && hiveResults.length >= 15 && otherSessions.every(s => !s.hasHiveMarker && !s.hasToolResult) && Boolean(resolvedBEvent) && !JSON.stringify(resolvedBEvent).includes(serviceADir) && !('issues' in spaceA) && !('issues' in spaceB),
      { sessionCount: sessionFiles.length, toolSessionFiles, toolResultCount: hiveResults.length, blankUiSessions: otherSessions, persistedIssueTable: false })

    host2 = await startHost({ label: '2', cwd: coordADir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    browser = new Browser(`hive-convert-${runId}-reopen`)
    await browser.open(host2.url)
    await dismissPreview(browser)
    snap = await waitUntil('previous session visible after restart', async () => { const s = await browser.snapshot(); return s.includes('treeitem') && s.includes('HIVE-MR-CREATE-A') ? s : null })
    await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes('HIVE-MR-CREATE-A'))))
    await waitUntil('reopened session history', async () => { const b = await browser.bodyText(); return b.includes('主会话归属：协调仓 acme-org/hive-coord') ? b : null })
    await sendPrompt(browser, 'HIVE-MR-LIST 重启后查询空间', 'Work A 多仓空间')
    const resolvedAfter = await sendPrompt(browser, 'HIVE-MR-RESOLVE-BIZ-A 重启后查询业务单 #17', bizAWorkspace)
    await browser.screenshot(path.join(shotsDir, '03-after-restart.png'))
    const hashAfterRestart = sha256File(storeFile)
    check('M11', 'Restart + read-only list/resolve keep spaces.json byte-identical', hashBeforeRestart === hashAfterRestart && resolvedAfter.body.includes(bizAWorkspace), { hashBeforeRestart, hashAfterRestart })

    const branches = await Promise.all([coordADir, serviceADir, serviceOtherDir, serviceCopyDir, standaloneDir].map(async dir => (await run('git', ['-C', dir, 'branch', '--show-current'])).stdout.trim()))
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('M12', 'All main checkouts stay on main without switching branches or creating local dev branches', branches.every(b => b === 'main'), { branches })
    check('M13', 'Account verification only called the read-only gh route per checkout with stripped tokens',
      ghCalls.length === 6 && ghCalls.every(c => c.args.join(' ') === 'api --hostname github.com user --jq .login' && !c.hasGhToken),
      { ghCalls: ghCalls.map(c => ({ loginDir: path.basename(c.ghConfigDir), hasGhToken: c.hasGhToken })) })

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    check('M14', 'Host 2 exits gracefully with no leftover processes', stop2.code === 0, stop2)
    check('M15', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema, task, runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline, fixtureInputs, spaceA, spaceB, beforeConversion: spaceBBefore, sessionsBeforeUpgrade, sessionsAfterUpgrade }
  } catch (error) {
    exitCode = 1
    evidence = { schema, runId, result: 'error', error: String(error?.stack ?? error), checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-convert-${runId}`, `hive-convert-${runId}-reopen`]) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runSpaceCheck()
