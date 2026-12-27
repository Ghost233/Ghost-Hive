#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #49 (T40a): project-space settings Web UI.
// Uses the real installed DSH 0.3.0-rc.4 Host, native Web UI, native workspace registry,
// the plugin's Typert Remote surface and durable storage; only the LLM route is a loopback stub.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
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
  const out = { out: path.join(REPO, 'docs/evidence-space-settings'), keepTemp: false }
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

async function makeRepo(dir, { remote, configuredLogin, verified, localDev = false }) {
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
  if (localDev) await run('git', ['-C', dir, 'branch', 'dev'])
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

/** Native sessions are stored as <workspace>/session-<uuid>/session.v4.jsonl.zstd. */
const sessionIdOf = rel => path.basename(path.dirname(rel))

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
  async reopen() {
    await this.raw(['reload'])
    await sleep(800)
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

async function fillField(browser, label, text) {
  await browser.fill(await fieldRef(browser, label), text)
}

async function selectField(browser, label, value) {
  await browser.select(await fieldRef(browser, label), value)
}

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

async function checkField(browser, label) {
  const snap = await waitUntil(`checkbox ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(`checkbox "${label}"`)) ? s : null
  })
  await browser.check(refOf(snap.split('\n').find(l => l.includes(`checkbox "${label}"`))))
}

async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  // The first-run wizard overlays the panel on a fresh DSH_HOME; skip it as a
  // real user would, then switch from the default board to the spaces tab.
  let panel = await browser.snapshot()
  const skipLine = panel.split('\n').find(l => l.includes('button "跳过，稍后再补"') && !l.includes('disabled'))
  if (skipLine) {
    await browser.click(refOf(skipLine))
    await sleep(600)
    panel = await browser.snapshot()
  }
  const tabLine = panel.split('\n').find(l => l.includes('tab "项目空间"'))
  if (tabLine) {
    await browser.click(refOf(tabLine))
    await sleep(400)
  }
  await waitUntil('hive panel title', async () => {
    const s = await browser.snapshot()
    return s.includes('heading "项目空间"') ? s : null
  })
}

async function addNativeWorkspace(browser, dir) {
  const snap = await waitUntil('add workspace button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "添加工作区"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "添加工作区"'))))
  const dialog = await waitUntil('directory browser dialog', async () => {
    const s = await browser.snapshot()
    return s.includes('选择工作区目录') ? s : null
  })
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
    return !s.includes('选择工作区目录') && s.includes(path.basename(dir)) ? s : null
  })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-settings', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-space-settings-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const defaultWsDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const serviceADir = path.join(externalRoot, 'service-a')
  const serviceBDir = path.join(externalRoot, 'service-b')
  const serviceACopyDir = path.join(externalRoot, 'service-a-copy')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-settings')
  const overlayPath = path.join(temp, 'settings.overlay.yml')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-settings',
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
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN), ghConfigDir: cfg }) + '\\n')",
    "if (args.includes('--show-token')) { process.stderr.write('token flag forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login') {",
    "  for (const login of ['alice', 'bob', 'carol']) {",
    "    if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) }",
    '  }',
    '}',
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

    // Synthetic repositories: the default workspace inside Documents plus out-of-tree business checkouts.
    await makeRepo(defaultWsDir, { remote: 'https://fixture-user:fixture-secret@github.com/acme-org/alpha.git?access_token=fixture-query-secret#fixture-frag', configuredLogin: 'alice', verified: true, localDev: true })
    await makeRepo(serviceADir, { remote: 'https://github.com/acme-org/service.git', configuredLogin: 'bob', verified: true, localDev: true })
    await makeRepo(serviceBDir, { remote: 'https://github.com/acme-org/other.git', configuredLogin: 'carol', verified: true })
    await makeRepo(serviceACopyDir, { remote: 'https://github.com/acme-org/service.git', configuredLogin: 'bob', verified: true })
    const fixtureInputs = {
      defaultWorkspace: { path: defaultWsDir, remote: 'https://github.com/acme-org/alpha.git', login: 'alice', branches: ['main', 'dev', 'origin/dev'] },
      serviceA: { path: serviceADir, remote: 'https://github.com/acme-org/service.git', login: 'bob' },
      serviceB: { path: serviceBDir, remote: 'https://github.com/acme-org/other.git', login: 'carol' },
      serviceACopy: { path: serviceACopyDir, remote: 'https://github.com/acme-org/service.git', login: 'bob', sameRemoteAsServiceA: true },
    }
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify(fixtureInputs, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-settings', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-settings', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), [install.stdout.trimEnd(), install.stderr.trimEnd()].filter(Boolean).join('\n') + '\n', { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-settings-mock"',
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
      '    - id: llm-pi-ai-hive-settings-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-settings-mock"',
      '        displayName: "Hive Settings Mock"',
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
    host1 = await startHost({ label: '1', cwd: defaultWsDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('S01', 'Isolated DSH Host starts with the Ghost Hive settings plugin', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-space-${runId}`)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    let snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话'))
    if (!newSession) newSession = snap.split('\n').find(l => l.includes('button "新建会话"'))
    if (!newSession) throw new Error('new session button missing:\n' + snap)
    await browser.click(refOf(newSession))
    await waitUntil('composer', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })

    for (const dir of [serviceADir, serviceBDir, serviceACopyDir]) await addNativeWorkspace(browser, dir)
    check('S02', 'Out-of-tree repositories are registered as native DSH workspaces through the native picker', true, { dirs: [serviceADir, serviceBDir, serviceACopyDir] })

    await openHivePanel(browser)
    await browser.screenshot(path.join(shotsDir, '01-empty-space-page.png'))
    check('S03', 'Sidebar entry opens the Ghost Hive project-space panel', (await browser.bodyText()).includes('新建空间'), {})

    // Create the first space with a non-default icon and color from the UI.
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 单仓空间')
    snap = await browser.snapshot()
    await browser.click(refOf(snap.split('\n').find(l => l.includes('radio "rocket"'))))
    await browser.click(refOf(snap.split('\n').find(l => l.includes('radio "#0d9488"'))))
    await clickButton(browser, '创建空间')
    await waitUntil('space created notice', async () => (await browser.bodyText()).includes('空间已创建'))
    const storeFile = path.join(temp, 'hive-state', 'spaces.json')
    const storeAfterCreate = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const alpha = storeAfterCreate.spaces.find(s => s.name === 'Alpha 单仓空间')
    check('S04', 'Creating a space from the UI persists its name, icon, and color', Boolean(alpha) && alpha.icon === 'rocket' && alpha.color === '#0d9488' && alpha.multiRepoMode === false, { space: alpha && { id: alpha.id, icon: alpha.icon, color: alpha.color } })

    // Bind the default workspace to the single-repo space.
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspection facts', async () => { const b = await browser.bodyText(); return b.includes('acme-org/alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '自定义 Alpha')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound notice', async () => { const b = await browser.bodyText(); return b.includes('仓库配置已保存') || b.includes('已保存') ? b : null })
    const storeAfterBind = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const alphaBound = storeAfterBind.spaces.find(s => s.id === alpha.id).repo
    check('S05', 'Binding from the UI records sanitized remote, verified account, chosen dev branch and a single owner',
      alphaBound && alphaBound.displayName === '自定义 Alpha' && alphaBound.devBranch?.name === 'origin/dev' && alphaBound.devBranch?.source === 'remote'
        && alphaBound.account?.status === 'verified' && alphaBound.account?.login === 'alice'
        && alphaBound.remote?.url === 'https://github.com/acme-org/alpha.git' && !JSON.stringify(alphaBound).includes('fixture-secret')
        && alphaBound.owner?.sessionId === null,
      { repo: alphaBound && { displayName: alphaBound.displayName, devBranch: alphaBound.devBranch, account: alphaBound.account, remote: alphaBound.remote, ownerSessionId: alphaBound.owner?.sessionId } })
    const ghCallsAfterBind = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).length : 0
    await browser.screenshot(path.join(shotsDir, '02-alpha-bound.png'))

    // A second space must not overlap the already-bound workspace.
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Beta 重叠空间')
    await clickButton(browser, '创建空间')
    await waitUntil('second space created', async () => (await browser.bodyText()).includes('Beta 重叠空间'))
    snap = await browser.snapshot()
    const betaSelectLine = snap.split('\n').find(l => l.includes('combobox "原生工作区"'))
    const betaSelectOptions = snap.split('\n').filter(l => l.includes('option "'))
    const betaBody = await browser.bodyText()
    const hashBeforeDuplicateAttempt = sha256File(storeFile)
    check('S06', 'A workspace already bound elsewhere is excluded from binding and listed with its owning space',
      Boolean(betaSelectLine) && !betaSelectOptions.some(l => l.includes('default-workspace')) && betaBody.includes('default-workspace：已绑定到「Alpha 单仓空间」'),
      { options: betaSelectOptions.slice(0, 12), storeHash: hashBeforeDuplicateAttempt })

    // multi-repo space: designate coordination workspace, then bind a business repo.
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Work 多仓空间')
    await checkField(browser, '启用多仓协作模式')
    await clickButton(browser, '创建空间')
    await waitUntil('multi space created', async () => (await browser.bodyText()).includes('Work 多仓空间'))
    await selectByOptionText(browser, '原生工作区', 'service-a (')
    await waitUntil('coordination inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await clickButton(browser, '协调工作区')
    await waitUntil('coordination saved', async () => { const b = await browser.bodyText(); return b.includes('协调仓 1') ? b : null })
    let storeMulti = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const work = storeMulti.spaces.find(s => s.name === 'Work 多仓空间')
    check('S07', 'multi-repo space can select its coordination workspace from the UI', Boolean(work?.coordinationRepo) && work.coordinationRepo.remote?.repo === 'service' && work.coordinationRepo.owner?.sessionId === null, { coordinationRepo: work?.coordinationRepo && { repo: work.coordinationRepo.remote?.repo, workspaceId: work.coordinationRepo.workspaceId } })

    await clickButton(browser, '绑定业务工作区')
    await selectByOptionText(browser, '原生工作区', 'service-b (')
    await waitUntil('business inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/other') && b.includes('已核实 carol') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '业务 B')
    await clickButton(browser, '绑定工作区')
    await waitUntil('business bound', async () => (await browser.bodyText()).includes('业务 B'))
    storeMulti = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const workBound = storeMulti.spaces.find(s => s.name === 'Work 多仓空间')
    check('S08', 'Business repository binds after coordination with an explicit display name', workBound.businessRepos.length === 1 && workBound.businessRepos[0].displayName === '业务 B', { businessRepos: workBound.businessRepos.map(r => ({ displayName: r.displayName, repo: r.remote?.repo })) })

    // Same remote in a second checkout must be rejected by the Host and shown in the UI.
    await clickButton(browser, '绑定业务工作区')
    await selectByOptionText(browser, '原生工作区', 'service-a-copy (')
    await waitUntil('copy inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await clickButton(browser, '绑定工作区')
    const duplicateBody = await waitUntil('duplicate rejection', async () => { const b = await browser.bodyText(); return b.includes('同一空间内同一远端仓库只能绑定一次') ? b : null }, 20_000)
    const storeAfterDuplicate = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    check('S09', 'Host rejects overlapping same-remote binding and the UI shows the exact error without persisting',
      duplicateBody.includes('同一空间内同一远端仓库只能绑定一次') && storeAfterDuplicate.spaces.find(s => s.name === 'Work 多仓空间').businessRepos.length === 1,
      {})
    await clickButton(browser, '取消')

    // An invalid display name must not persist a binding; the valid retry binds once.
    await clickContaining(browser, 'Beta 重叠空间')
    await selectByOptionText(browser, '原生工作区', 'service-a-copy (')
    await waitUntil('beta inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '   ')
    await clickButton(browser, '绑定工作区')
    const invalidBody = await waitUntil('invalid display name error', async () => { const b = await browser.bodyText(); return b.includes('仓库显示名不能为空') ? b : null }, 20_000)
    const spaceAfterInvalid = JSON.parse(fs.readFileSync(storeFile, 'utf8')).spaces.find(s => s.name === 'Beta 重叠空间')
    await fillField(browser, '仓库显示名', 'Beta 合法名')
    await clickButton(browser, '绑定工作区')
    await waitUntil('beta bound', async () => (await browser.bodyText()).includes('Beta 合法名'))
    const spaceAfterRetry = JSON.parse(fs.readFileSync(storeFile, 'utf8')).spaces.find(s => s.name === 'Beta 重叠空间')
    check('S06b', 'An invalid display name leaves the space unbound and a valid retry binds exactly once',
      invalidBody.includes('仓库显示名不能为空') && spaceAfterInvalid.repo === null && spaceAfterRetry.repo?.displayName === 'Beta 合法名' && spaceAfterRetry.repo?.owner?.sessionId === null,
      { afterInvalid: spaceAfterInvalid.repo, afterRetry: spaceAfterRetry.repo && { displayName: spaceAfterRetry.repo.displayName, owner: spaceAfterRetry.repo.owner.id } })
    await clickContaining(browser, 'Work 多仓空间')

    // Edit display info and dev branch only: ownership, remote, account and boundAt stay untouched.
    const ghCallsBeforeEdit = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).length
    snap = await browser.snapshot()
    const editButtonLines = snap.split('\n').filter(l => l.includes('button "编辑仓库配置"'))
    await browser.click(refOf(editButtonLines[0]))
    await waitUntil('repo editor open', async () => { const s = await browser.snapshot(); return s.split('\n').filter(l => l.includes('button "保存仓库配置"')).length >= 1 ? s : null })
    await fillField(browser, '仓库显示名', '协调仓新名')
    await fillField(browser, '开发分支', 'dev')
    await clickButton(browser, '保存仓库配置')
    await waitUntil('repo saved', async () => (await browser.bodyText()).includes('协调仓新名'))
    const storeAfterEdit = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const edited = storeAfterEdit.spaces.find(s => s.name === 'Work 多仓空间').coordinationRepo
    const coordinationBefore = storeMulti.spaces.find(s => s.name === 'Work 多仓空间').coordinationRepo
    const ghCallsAfterEdit = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).length
    check('S10', 'Editing display name and dev branch keeps owner, remote, account, workspace and boundAt, and runs no new gh auth',
      edited.displayName === '协调仓新名' && edited.devBranch?.name === 'dev' && edited.devBranch?.source === 'local'
        && edited.owner.id === coordinationBefore.owner.id
        && JSON.stringify(edited.remote) === JSON.stringify(coordinationBefore.remote)
        && JSON.stringify(edited.account) === JSON.stringify(coordinationBefore.account)
        && edited.boundAt === coordinationBefore.boundAt
        && ghCallsAfterEdit === ghCallsBeforeEdit,
      { edited: { displayName: edited.displayName, devBranch: edited.devBranch, owner: edited.owner.id, account: edited.account.status }, ghCallsBeforeEdit, ghCallsAfterEdit })
    await browser.screenshot(path.join(shotsDir, '03-settings-edited.png'))

    // Reopen the page: persisted values must be visible again.
    const hashBeforeReopen = sha256File(storeFile)
    await browser.reopen()
    await dismissPreview(browser)
    await openHivePanel(browser)
    await waitUntil('reopened alpha values', async () => {
      const b = await browser.bodyText()
      return b.includes('自定义 Alpha') && b.includes('origin/dev (remote)') && b.includes('已核实 alice') ? b : null
    })
    await clickContaining(browser, 'Work 多仓空间')
    await waitUntil('reopened work values', async () => {
      const b = await browser.bodyText()
      return b.includes('协调仓新名') && b.includes('acme-org/service') && b.includes('已核实 bob') && b.includes('dev (local)') ? b : null
    })
    const hashAfterReopen = sha256File(storeFile)
    check('S11', 'Reopening the page shows repository display name, remote, account, selected dev branch and coordination workspace; reads do not rewrite the store',
      hashBeforeReopen === hashAfterReopen, { hashBeforeReopen, hashAfterReopen })

    // Owner consultation: one real button that opens an unsent draft in the bound workspace.
    const sessionFilesBefore = listSessionFiles(dshHome)
    snap = await browser.snapshot()
    const consultLine = snap.split('\n').find(l => l.includes('button "咨询负责人"'))
    if (!consultLine) throw new Error('consult button missing:\n' + snap.slice(0, 2500))
    await browser.click(refOf(consultLine))
    const draftText = await waitUntil('consult draft', async () => {
      const b = await browser.bodyText()
      return b.includes('hive_consult_owner') && b.includes('协调仓新名') ? b : null
    }, 25_000)
    await sleep(800)
    const sessionsAfterDraft = listSessionFiles(dshHome)
    const newSessionFiles = sessionsAfterDraft.filter(f => !sessionFilesBefore.includes(f))
    const hasUserMessage = rel => {
      const events = zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', rel))).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      return events.some(event => event.type === 'user/message')
    }
    const newSessionHasUserMessage = newSessionFiles.some(hasUserMessage)
    // startSession may reuse an existing blank session in the workspace instead of creating a file.
    const serviceASessions = listSessionFiles(dshHome).filter(f => f.includes('external-service-a--'))
    const serviceASessionSent = serviceASessions.some(hasUserMessage)
    const ownersStillUncreated = JSON.parse(fs.readFileSync(storeFile, 'utf8')).spaces.every(space =>
      [space.repo, space.coordinationRepo, ...(space.businessRepos ?? [])].filter(Boolean).every(repo => repo.owner.sessionId === null))
    check('S12', 'Consult owner opens an unsent draft in the repository workspace without sending or pre-creating the owner session',
      Boolean(draftText) && !newSessionHasUserMessage && !serviceASessionSent && ownersStillUncreated,
      { draft: draftText.match(/请使用[^\n]*/)?.[0]?.slice(0, 160) ?? null, newSessionFiles, newSessionHasUserMessage, serviceASessions, serviceASessionSent, ownersStillUncreated })
    await openHivePanel(browser)
    await browser.screenshot(path.join(shotsDir, '04-reopened.png'))

    // Dark theme readability and console health.
    await browser.raw(['set', 'media', 'dark'])
    await sleep(600)
    await browser.screenshot(path.join(shotsDir, '05-dark-theme.png'))
    const consoleText = await browser.consoleMessages()
    const errorText = await browser.pageErrors()
    const consoleBad = consoleText.split('\n').filter(l => /\berror\b/i.test(l) && !l.includes('favicon'))
    check('S13', 'Page renders in dark theme without console errors or uncaught exceptions', consoleBad.length === 0 && !errorText.trim(), { consoleBad: consoleBad.slice(0, 5), errors: errorText.slice(0, 500) })
    await browser.raw(['set', 'media', 'light'])

    // Real Host positive case: card consult opens an unsent draft, then an explicit send creates
    // the correct repository owner and routes its reply back to the originating session.
    await clickContaining(browser, 'Alpha 单仓空间')
    await waitUntil('alpha detail', async () => { const b = await browser.bodyText(); return b.includes('自定义 Alpha') ? b : null })
    const alphaOwnerBefore = JSON.parse(fs.readFileSync(storeFile, 'utf8')).spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner
    snap = await browser.snapshot()
    const alphaConsultLine = snap.split('\n').find(l => l.includes('button "咨询负责人"'))
    if (!alphaConsultLine) throw new Error('alpha consult button missing:\n' + snap.slice(0, 2500))
    await browser.click(refOf(alphaConsultLine))
    const alphaDraft = await waitUntil('alpha consult draft', async () => {
      const b = await browser.bodyText()
      return b.includes('hive_consult_owner') && b.includes('自定义 Alpha') ? b : null
    }, 25_000)
    await sendPrompt(browser, `HIVE-SPACE-ID:${alpha.id} HIVE-E2E-CONSULT-PAGE 首次咨询模块边界`, '已收到 reply:consult-page-alpha')
    const storeAfterConsult = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const alphaAfterConsult = storeAfterConsult.spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner
    const consultLedger = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'consults.json'), 'utf8'))
    const consultRecord = consultLedger.consults['consult-page-alpha']
    check('S12b', 'Sending the completed draft runs the real hive_consult_owner: one owner session for the correct repo, reply routed back',
      Boolean(alphaDraft) && alphaAfterConsult.id === alphaOwnerBefore.id && typeof alphaAfterConsult.sessionId === 'string' && alphaAfterConsult.sessionId !== ''
        && consultRecord?.ownerSessionId === alphaAfterConsult.sessionId && consultRecord?.spaceId === storeAfterConsult.spaces.find(s => s.name === 'Alpha 单仓空间').id,
      { ownerBefore: alphaOwnerBefore.id, ownerSessionId: alphaAfterConsult.sessionId, consult: consultRecord && { consultId: consultRecord.consultId, spaceId: consultRecord.spaceId, ownerSessionId: consultRecord.ownerSessionId, status: consultRecord.status } })
    await openHivePanel(browser)
    await browser.screenshot(path.join(shotsDir, '07-owner-created.png'))

    // Same native page flow from a business repository card in the multi-repo space.
    await clickContaining(browser, 'Work 多仓空间')
    await waitUntil('work detail', async () => { const b = await browser.bodyText(); return b.includes('业务 B') ? b : null })
    const bizWorkspaceId = workBound.businessRepos[0].workspaceId
    const coordinationOwnerSessionBefore = workBound.coordinationRepo.owner.sessionId
    snap = await browser.snapshot()
    const bizLines = snap.split('\n')
    const bizIndex = bizLines.findIndex(l => l.includes('业务 B'))
    const bizConsultLine = bizLines.slice(bizIndex).find(l => l.includes('button "咨询负责人"'))
    if (!bizConsultLine) throw new Error('business consult button missing:\n' + snap.slice(0, 2500))
    await browser.click(refOf(bizConsultLine))
    await waitUntil('business consult draft', async () => { const b = await browser.bodyText(); return b.includes('hive_consult_owner') && b.includes('业务 B') ? b : null }, 25_000)
    await sendPrompt(browser, `HIVE-SPACE-ID:${workBound.id} HIVE-REPO-ID:${bizWorkspaceId} HIVE-E2E-CONSULT-BIZ 业务仓首次咨询`, '已收到 reply:consult-page-biz')
    const storeAfterBizConsult = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const workAfterBizConsult = storeAfterBizConsult.spaces.find(s => s.name === 'Work 多仓空间')
    const bizConsultRecord = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state', 'consults.json'), 'utf8')).consults['consult-page-biz']
    check('S12c', 'A business-card draft consults that business owner and routes the reply back, leaving the coordination owner untouched',
      typeof workAfterBizConsult.businessRepos[0].owner.sessionId === 'string'
        && workAfterBizConsult.coordinationRepo.owner.sessionId === coordinationOwnerSessionBefore
        && bizConsultRecord?.repositoryWorkspaceId === bizWorkspaceId
        && bizConsultRecord?.ownerSessionId === workAfterBizConsult.businessRepos[0].owner.sessionId
        && bizConsultRecord?.status === 'answered',
      { businessOwnerSessionId: workAfterBizConsult.businessRepos[0].owner.sessionId, coordinationOwnerSessionId: workAfterBizConsult.coordinationRepo.owner.sessionId, record: bizConsultRecord && { repositoryWorkspaceId: bizConsultRecord.repositoryWorkspaceId, ownerSessionId: bizConsultRecord.ownerSessionId, status: bizConsultRecord.status } })
    await openHivePanel(browser)

    // Restart persistence.
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('S14', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    host2 = await startHost({ label: '2', cwd: defaultWsDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    browser = new Browser(`hive-space-${runId}-reopen`)
    await browser.open(host2.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    const alphaAfterRestart = await waitUntil('after restart alpha values', async () => {
      const b = await browser.bodyText()
      return b.includes('自定义 Alpha') && b.includes('已核实 alice') ? b : null
    })
    const sessionsBeforeJump = listSessionFiles(dshHome).length
    const ownerSessionId = JSON.parse(fs.readFileSync(storeFile, 'utf8')).spaces.find(s => s.name === 'Alpha 单仓空间').repo.owner.sessionId
    snap = await browser.snapshot()
    const ownerConsultLine = snap.split('\n').find(l => l.includes('button "咨询负责人"'))
    if (!ownerConsultLine) throw new Error('owner consult button missing after restart:\n' + snap.slice(0, 2500))
    await browser.click(refOf(ownerConsultLine))
    const jumped = await waitUntil('owner native session opened', async () => {
      const s = await browser.snapshot()
      return !s.includes('heading "项目空间"') && s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称')) ? s : null
    })
    const sessionsAfterJump = listSessionFiles(dshHome).length
    check('S15b', 'An existing owner session opens natively from the repository entry without creating another session',
      Boolean(jumped) && sessionsAfterJump === sessionsBeforeJump,
      { ownerSessionId, sessionsBeforeJump, sessionsAfterJump })
    await openHivePanel(browser)
    await clickContaining(browser, 'Work 多仓空间')
    const workAfterRestart = await waitUntil('after restart work values', async () => {
      const b = await browser.bodyText()
      return b.includes('协调仓新名') && b.includes('dev (local)') && b.includes('业务 B') ? b : null
    })
    check('S15', 'After a Host restart the same spaces, display names, accounts and dev branches are read from storage',
      alphaAfterRestart.includes('acme-org/alpha') && workAfterRestart.includes('acme-org/service'), {})
    await browser.screenshot(path.join(shotsDir, '06-after-restart.png'))

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('S16', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const hostFingerprintAfter = fingerprintHost()
    check('S17', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), { same: JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), before: hostFingerprintBefore, after: hostFingerprintAfter })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.space-settings-evidence.v1', task: 'Ghost-Hive#49 · T40a', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.space-settings-evidence.v1', task: 'Ghost-Hive#49 · T40a', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-space-${runId}`, `hive-space-${runId}-reopen`]) {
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
