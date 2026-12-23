#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #57 (T44a): view the real ordering
// conditions/reasons and adjust one issue's manual priority from the task detail,
// verifying the shared ready queue reorders by the SAME deterministic criteria while
// every other issue keeps its priority and eligibility. Real installed DSH Host,
// native Web UI, Chrome for Testing on 127.0.0.1:39227 (own background tab, closed at
// the end); only the LLM route and the GitHub CLI are local loopback fixtures.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const PROFILE = 'hive-priority'
const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-priority'), keepTemp: false }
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
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  const r = await run('git', ['-C', dir, 'add', '.'])
  if (r.code !== 0) throw new Error(r.stderr)
  const c = await run('git', ['-C', dir, 'commit', '-m', 'fixture'])
  if (c.code !== 0) throw new Error(c.stderr)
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
    desktopProfile: Object.fromEntries(['package.json', 'cordis.patch.yml', 'cordis.yml']
      .filter(name => fs.existsSync(path.join(desktop, name)))
      .map(name => [name, sha256File(path.join(desktop, name))])),
  }
}

class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await run(AGENT_BROWSER, full, { env: this.env, timeoutMs: 90_000 })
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

async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  const panel = await waitUntil('hive panel ready', async () => {
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
  const skip = panel.split('\n').find(line => line.includes('button "跳过，稍后再补"') || line.includes('button "Skip and finish later"'))
  if (skip) {
    await browser.click(refOf(skip))
    await waitUntil('first-run wizard dismissed', async () => {
      const s = await browser.snapshot()
      return !s.includes('button "跳过，稍后再补"') && !s.includes('button "Skip and finish later"')
    })
  }
}

async function ensureBoardTab(browser) {
  const snap = await browser.snapshot()
  const boardLine = snap.split('\n').find(l => (l.includes('tab "任务看板"') || l.includes('button "任务看板"')) && !l.includes('aria-selected=true'))
  if (boardLine) { await browser.click(refOf(boardLine)); await sleep(400) }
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

function ref(repoKey, repo, number) {
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: `${repoKey}#${number}`, url: `https://${repoKey}/issues/${number}` }
}
function issueOf(target, title) {
  return { url: target.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' }
}
function planItem(target, overrides = {}) {
  return {
    key: target.key, repoKey: target.repoKey, number: target.number, title: `工单 ${target.number}`,
    included: true, executableScope: 'ready', dependencies: [], dependencyDetails: [],
    queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false },
    ...overrides,
  }
}

// Seed the persisted ledger directly (the takeover flow itself is covered by earlier
// checks): space 工作 holds a parent plan — ready root #10, ready child #11 (priority
// 1), two dependency-blocked children #12/#9 and an unauthorized ready single #13;
// space 个人 holds service-beta#10 with the SAME number under a different repo key.
function seedStores(stateDir) {
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  hiveStore.createSpace({ name: '工作' })
  hiveStore.createSpace({ name: '个人' })
  const store = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const spaceA = { id: hiveStore.listSpaces().find(s => s.name === '工作').id, name: '工作' }
  const spaceB = { id: hiveStore.listSpaces().find(s => s.name === '个人').id, name: '个人' }
  const a10 = ref(ALPHA, 'service-alpha', 10)
  const a11 = ref(ALPHA, 'service-alpha', 11)
  const a12 = ref(ALPHA, 'service-alpha', 12)
  const a9 = ref(ALPHA, 'service-alpha', 9)
  const a13 = ref(ALPHA, 'service-alpha', 13)
  const b10 = ref(BETA, 'service-beta', 10)
  const plan = { version: 1, items: [
    planItem(a10),
    planItem(a11, { dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'ready' }], queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 1, unlockCount: 0, resume: false } }),
    planItem(a12, { executableScope: 'takeover-blocked', dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(a9, { executableScope: 'takeover-blocked', dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
  ] }
  store.takeOverPlan({
    space: spaceA, rootRef: a10, rootIssue: issueOf(a10, '根单'), plan, sessionId: 'session-work', startRequested: true,
    included: plan.items.map(item => {
      const target = [a10, a11, a12, a9].find(candidate => candidate.key === item.key)
      return { item, ref: target, issue: issueOf(target, item.title) }
    }),
  })
  store.takeOver({ space: spaceA, ref: a13, issue: issueOf(a13, '未授权新单'), sessionId: 'session-work', queue: { ready: true, blockers: [], manualPriority: 0 } })
  store.takeOver({ space: spaceB, ref: b10, issue: issueOf(b10, '同号个人单'), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0, resume: true } })
  return { spaceA, spaceB, a10, a11, a12, a9, a13, b10 }
}

async function drawerVisible(browser) {
  const out = (await browser.evalJs("(() => { const d = document.querySelector('.hive-drawer-dialog'); return d ? String(d.open) : 'missing' })()")).trim()
  return out.includes('true')
}

async function drawerText(browser) {
  const out = (await browser.evalJs("document.querySelector('.hive-drawer')?.innerText ?? ''")).trim()
  try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
}

async function closeDrawerIfOpen(browser) {
  if (await drawerVisible(browser)) await clickButton(browser, '关闭详情 · 返回看板')
  await sleep(250)
}

async function clickRowDetail(browser, matcher) {
  if (await drawerVisible(browser)) await clickButton(browser, '关闭详情 · 返回看板')
  const snap = await waitUntil(`detail button ${matcher}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "查看详情') && l.includes(matcher)) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "查看详情') && l.includes(matcher))))
  await waitUntil('drawer body with queue section', async () => {
    const text = await drawerText(browser)
    return text.includes('排队优先级') && text.includes('人工优先级') ? text : null
  })
  await sleep(300)
}

async function fieldRef(browser, label) {
  const snap = await waitUntil(`field ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => /- (textbox|searchbox|combobox|spinbutton) "/.test(l) && l.includes(`"${label}"`)) ? s : null
  })
  const line = snap.split('\n').find(l => /- (textbox|searchbox|combobox|spinbutton) "/.test(l) && l.includes(`"${label}"`))
  return refOf(line)
}

async function applyPriority(browser, value) {
  await browser.fill(await fieldRef(browser, '新优先级'), String(value))
  await clickButton(browser, '应用调整')
  await waitUntil('priority applied message', async () => {
    const text = await drawerText(browser)
    return text.includes('已调整人工优先级') ? text : null
  })
  // The drawer refetches itself after the adjustment; wait until the fresh detail
  // actually renders the new value (a stale pre-refresh frame still shows the old one).
  // Blocked issues have no queue rank line, so only the priority fact must return.
  await waitUntil(`refreshed priority fact ${value}`, async () => {
    const text = await drawerText(browser)
    const flat = text.replace(/\s+/g, ' ')
    return flat.includes(`人工优先级 ${value}`) && text.includes('新优先级') ? text : null
  })
  await sleep(300)
}

async function rowText(browser, matcher) {
  const script = '(() => { const rows = [...document.querySelectorAll("table.hive-table tbody tr.hive-issue-row")];'
    + ' const row = rows.find(r => r.innerText.includes(' + JSON.stringify(matcher) + '));'
    + ' return row ? row.innerText : "" })()'
  const out = (await browser.evalJs(script)).trim()
  try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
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
  const temp = path.join(os.tmpdir(), `ghost-hive-priority-${runId}`)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'priority.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  const intakeFile = path.join(stateDir, 'intakes.json')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  fs.writeFileSync(path.join(binDir, 'gh'), [
    '#!/bin/sh',
    `echo "$@" >> ${JSON.stringify(ghLog)}`,
    'echo "unexpected gh call" >&2',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, browser = null
  let exitCode = 1
  let evidence

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()

    await makeRepo(alphaDir)
    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin install failed: ' + install.stderr)

    const seeded = seedStores(stateDir)
    const baselineIntakes = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      profile: PROFILE,
      stateDir,
      spaces: [{ name: '工作', issues: [10, 11, 12, 9, 13] }, { name: '个人', issues: [10] }],
      note: 'service-alpha#10 and service-beta#10 share the number across repositories',
    }, null, 2) + '\n')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-board-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const overlayLines = []
    overlayLines.push('- id: agent-default-model')
    overlayLines.push('  config:')
    overlayLines.push('    provider: "hive-priority-mock"')
    overlayLines.push('    model: "mock-echo"')
    overlayLines.push('- id: session-title-llm')
    overlayLines.push('  disabled: true')
    overlayLines.push('- id: session-log-deepseek')
    overlayLines.push('  disabled: true')
    overlayLines.push('- id: workspace-controller')
    overlayLines.push('  config:')
    overlayLines.push('    documentsDirectory: ' + JSON.stringify(documents))
    overlayLines.push('- id: dsh-ghost-hive')
    overlayLines.push('  config:')
    overlayLines.push('    stateDir: ' + JSON.stringify(stateDir))
    overlayLines.push('- insert:')
    overlayLines.push('    - id: llm-pi-ai-hive-priority-mock')
    overlayLines.push('      name: "@deepseek-ai/dsh-llm-pi-ai/provider"')
    overlayLines.push('      config:')
    overlayLines.push('        provider: "hive-priority-mock"')
    overlayLines.push('        displayName: "Hive Priority Mock"')
    overlayLines.push('        apiKeyEnv: "HIVE_MOCK_KEY"')
    overlayLines.push('        api: "openai-completions"')
    overlayLines.push('        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockInfo.port + '/v1'))
    overlayLines.push('        models:')
    overlayLines.push('          - id: "mock-echo"')
    overlayLines.push('            name: "Mock Echo"')
    overlayLines.push('            contextWindow: 65536')
    overlayLines.push('            maxTokens: 1024')
    overlayLines.push('            input: ["text"]')
    overlayLines.push('            reasoningEfforts: false')
    overlayLines.push('')
    fs.writeFileSync(overlayPath, overlayLines.join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    host1 = await startHost({ cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('P01', 'Isolated DSH Host starts with the Ghost Hive plugin for the priority check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser('hive-priority-' + runId)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await waitUntil('board rows', async () => {
      const text = await browser.bodyText()
      return text.includes('根单') && text.includes('同号个人单') ? text : null
    })
    check('P02', 'Board lists seeded issues from both spaces', true, {})

    // Initial ordering, read from the board ranks: #11 (priority 1) → #10 (2 unlockables)
    // → beta #10 (resume); unauthorized #13 shows no queue rank at all.
    const rankOf = async (matcher) => {
      const text = await rowText(browser, matcher)
      const m = /队列第(\d+)/.exec(text)
      return m ? Number(m[1]) : null
    }
    const initialRanks = {
      alpha11: await rankOf('工单 11'),
      alpha10: await rankOf('根单'),
      beta10: await rankOf('同号个人单'),
      alpha13: await rowText(browser, '未授权新单'),
    }
    check('P03', 'Initial queue order follows the existing criteria: priority, unlockables, resume',
      initialRanks.alpha11 === 1 && initialRanks.alpha10 === 2 && initialRanks.beta10 === 3,
      initialRanks)
    check('P04', 'The unauthorized ready issue shows no queue rank and still waits for start authorization',
      initialRanks.alpha13 != null && !initialRanks.alpha13.includes('队列第') && initialRanks.alpha13.includes('等待开工授权'),
      { row: initialRanks.alpha13 })

    // Detail shows the real ordering conditions and reason before any change.
    await clickRowDetail(browser, '#10 根单')
    let drawer = await drawerText(browser)
    check('P05', 'Detail shows manual priority, queue rank, partition and the real ordering reason',
      drawer.includes('人工优先级') && drawer.includes('队列名次') && drawer.includes('可派发') && drawer.includes('排序原因') && drawer.includes('1 高于 0'),
      { excerpt: drawer.split('\n').filter(l => l.includes('优先级') || l.includes('队列') || l.includes('原因')).slice(0, 8) })
    await browser.screenshot(path.join(shotsDir, '01-detail-before.png'))

    // The user action: raise alpha#10 to priority 5 from the detail drawer.
    await applyPriority(browser, 5)
    drawer = await drawerText(browser)
    const drawerFlat = drawer.replace(/\s+/g, ' ')
    check('P06', 'After the adjustment the same detail shows priority 5, rank 1 and the head reason',
      drawer.includes('已调整人工优先级') && drawerFlat.includes('人工优先级 5') && /1\s*（可派发）/.test(drawer) && drawer.includes('队首'),
      { excerpt: drawer.split('\n').filter(l => l.includes('优先级') || l.includes('队列') || l.includes('队首')).slice(0, 8) })
    await browser.screenshot(path.join(shotsDir, '02-detail-after-adjust.png'))
    await closeDrawerIfOpen(browser)
    await waitUntil('board refreshed', async () => (await rowText(browser, '根单')).includes('队列第1'))
    const afterRanks = { alpha10: await rankOf('根单'), alpha11: await rankOf('工单 11'), beta10: await rankOf('同号个人单') }
    check('P07', 'Board re-reads the shared queue: alpha#10 now first, #11 second, beta#10 third',
      afterRanks.alpha10 === 1 && afterRanks.alpha11 === 2 && afterRanks.beta10 === 3,
      afterRanks)

    // Ledger facts: exactly one record changed, with an audit activity; eligibility intact.
    const intakesNow = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const rec = key => intakesNow.intakes.find(r => r.repoKey + '#' + r.number === key)
    const audit = rec(`${ALPHA}#10`).activity.at(-1)
    const changedRecords = intakesNow.intakes.filter((r, i) => JSON.stringify(r) !== JSON.stringify(baselineIntakes.intakes[i]))
    check('P08', 'Ledger persisted priority 5 on alpha#10 with a priority-adjusted audit entry',
      rec(`${ALPHA}#10`).queue.manualPriority === 5 && audit?.type === 'priority-adjusted' && audit.from === 0 && audit.to === 5,
      { audit })
    check('P09', 'Every other ledger record is byte-identical and alpha#13 still has no start intent',
      changedRecords.length === 1 && changedRecords[0].repoKey === ALPHA && changedRecords[0].number === 10
        && rec(`${ALPHA}#13`).startIntent.requested === false && rec(`${BETA}#10`).queue.manualPriority === 0
        && rec(`${ALPHA}#11`).queue.manualPriority === 1,
      { changed: changedRecords.map(r => r.repoKey + '#' + r.number) })
    // The capacity service creates an empty executions ledger at plugin load; what
    // matters is that the adjustment added no execution record to it.
    const executionsLedger = fs.existsSync(path.join(stateDir, 'executions.json'))
      ? JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8'))
      : null
    check('P10', 'No execution record, session or worktree was created by the adjustment',
      executionsLedger == null || (Array.isArray(executionsLedger.executions) && executionsLedger.executions.length === 0),
      { executions: executionsLedger?.executions?.length ?? null })

    // Dependency protection: boosting the blocked alpha#12 cannot bypass the blocker.
    await clickRowDetail(browser, '#12 工单 12')
    let blockedDrawer = await drawerText(browser)
    check('P11', 'Blocked issue detail reports it is not in the ready queue',
      blockedDrawer.includes('未进入就绪队列') || blockedDrawer.includes('未就绪'),
      { excerpt: blockedDrawer.split('\n').filter(l => l.includes('队列') || l.includes('就绪')).slice(0, 6) })
    await applyPriority(browser, 9)
    blockedDrawer = await drawerText(browser)
    const blockedFlat = blockedDrawer.replace(/\s+/g, ' ')
    check('P12', 'A blocked issue keeps priority 9 persisted but still stays out of the queue',
      blockedFlat.includes('人工优先级 9') && (blockedDrawer.includes('未进入就绪队列') || blockedDrawer.includes('不参与排序')),
      { excerpt: blockedDrawer.split('\n').filter(l => l.includes('优先级') || l.includes('队列')).slice(0, 6) })
    await browser.screenshot(path.join(shotsDir, '03-detail-blocked-boosted.png'))
    await closeDrawerIfOpen(browser)
    await waitUntil('board stable after blocked boost', async () => (await rowText(browser, '根单')).includes('队列第1'))
    const blockedRanks = { alpha10: await rankOf('根单'), alpha11: await rankOf('工单 11'), beta10: await rankOf('同号个人单'), alpha12: await rowText(browser, '工单 12') }
    check('P13', 'Boosting the blocked issue changed nothing: ranks unchanged, blocked row still waits on readiness',
      blockedRanks.alpha10 === 1 && blockedRanks.alpha11 === 2 && blockedRanks.beta10 === 3
        && !blockedRanks.alpha12.includes('队列第') && blockedRanks.alpha12.includes('等待就绪'),
      { alpha12Row: blockedRanks.alpha12 })
    const intakesBlocked = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P14', 'The blocked issue keeps ready=false in the ledger despite priority 9',
      intakesBlocked.intakes.find(r => r.repoKey === ALPHA && r.number === 12).queue.manualPriority === 9
        && intakesBlocked.intakes.find(r => r.repoKey === ALPHA && r.number === 12).queue.ready === false,
      {})

    // Same-number cross-repository isolation, verified in the beta detail.
    await clickRowDetail(browser, '#10 同号个人单')
    const betaDrawer = await drawerText(browser)
    const betaFlat = betaDrawer.replace(/\s+/g, ' ')
    check('P15', 'Same-number beta#10 is untouched: priority 0, rank 3, no phantom rank change',
      betaFlat.includes('人工优先级 0') && /3\s*（可派发）/.test(betaDrawer),
      { excerpt: betaDrawer.split('\n').filter(l => l.includes('优先级') || l.includes('队列')).slice(0, 6) })
    await browser.screenshot(path.join(shotsDir, '04-detail-beta-same-number.png'))
    await closeDrawerIfOpen(browser)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
    check('P16', 'No gh call was made and no remote write happened', ghCalls.length === 0, { ghCalls })
    const hostFingerprintAfter = fingerprintHost()
    const profileFiles = new Set([...Object.keys(hostFingerprintBefore.desktopProfile), ...Object.keys(hostFingerprintAfter.desktopProfile)])
    check('P17', 'The installed Host and the daily-use profile stayed byte-identical',
      JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {
        runtimeChanged: hostFingerprintBefore.dshPackage !== hostFingerprintAfter.dshPackage,
        manifestChanged: hostFingerprintBefore.resourcesManifest !== hostFingerprintAfter.resourcesManifest,
        changedProfileFiles: [...profileFiles].filter(name => hostFingerprintBefore.desktopProfile[name] !== hostFingerprintAfter.desktopProfile[name]),
      })
    const pageErrors = (await browser.pageErrors()).trim()
    const consoleOut = (await browser.consoleMessages()).trim()
    const consoleErrors = consoleOut.split('\n').filter(l => /error/i.test(l) && !/favicon|net::ERR_ABORTED|404/.test(l))
    check('P18', 'No uncaught page errors and no console errors during the whole flow', pageErrors.length === 0 && consoleErrors.length === 0,
      { pageErrors: pageErrors.slice(0, 400), consoleErrors: consoleErrors.slice(0, 400) })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.priority-host-evidence.v1',
      task: 'Ghost-Hive#57 · T44a',
      runId, profile: PROFILE, result: exitCode === 0 ? 'pass' : 'fail',
      checks, failures,
      initialRanks, afterRanks,
      fixtureInputs: JSON.parse(fs.readFileSync(path.join(rawDir, 'fixture-inputs.json'), 'utf8')),
    }
  } catch (error) {
    exitCode = 1
    try { if (browser) await browser.screenshot(path.join(shotsDir, '99-failure.png')) } catch {}
    evidence = { schema: 'dsh-ghost-hive.priority-host-evidence.v1', task: 'Ghost-Hive#57 · T44a', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) { try { await browser.close() } catch {} }
    if (host1) await stopHost(host1)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(300) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  const evidencePath = path.join(outDir, 'evidence.json')
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write(`${item.pass ? 'PASS' : 'FAIL'} ${item.id} ${item.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(item => item.pass).length}/${evidence.checks.length} checks)\n` + `evidence: ${evidencePath}\n`)
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
