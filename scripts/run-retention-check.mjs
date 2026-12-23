#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #79 (T57b · uninstall and explicit clear).
// Uses the real installed DSH 0.3.0-rc.4 Host, Web UI, human slash command, user-questions
// confirmation card, workspace registry and profile plugin manager (add/remove).

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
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
const PROFILE = 'hive-retention'
const DAY_MS = 24 * 60 * 60 * 1000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-retention'), keepTemp: false }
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
  for (const args of [['add', 'README.md'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', 'https://fixture-user:fixture-secret@github.com/acme-org/service-alpha.git?access_token=fixture-query-secret#fixture-frag'], ['update-ref', 'refs/remotes/origin/dev', 'HEAD'], ['config', 'credential.https://github.com.username', 'alice']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  const profile = path.join(path.dirname(dir), 'gh-profiles/alice')
  fs.mkdirSync(profile, { recursive: true })
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`])
  return { head: (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() }
}

function hashTree(root) {
  if (!fs.existsSync(root)) return 'missing'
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
  async pressKey(key) { await this.raw(['press', key]) }
  async eval(script) {
    const out = (await this.raw(['eval', script])).trim()
    try { return JSON.parse(out) } catch { return out }
  }
  async bodyText() { return this.eval('document.body.innerText') }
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
async function sendSlashCommand(browser, command) {
  const snap = await waitComposer(browser)
  const ref = composerRef(snap)
  await browser.click(ref)
  await browser.raw(['type', `@${ref}`, command])
  const option = await waitUntil('hive-clear-data palette option or claimed command', async () => {
    const s = await browser.snapshot()
    const line = s.split('\n').find(l => l.includes('option "hive-clear-data '))
    if (line) return { option: line }
    return command.includes(' ') ? { claimed: true } : null
  }, 8_000, 250)
  if (option.option) await browser.click(refOf(option.option))
  else await browser.pressKey('Enter')
}
async function answerClearQuestion(browser, optionLabel) {
  const card = await waitUntil('Hive clear confirmation card', async () => {
    const snap = await browser.snapshot()
    const option = snap.split('\n').find(l => l.includes('radio') && l.includes(`"${optionLabel}"`))
    return option ? { snap, option } : null
  })
  await browser.click(refOf(card.option))
  const submitted = await browser.eval(`(() => {
    const card = document.querySelector('[data-question-key]')
    const footer = card?.querySelector('footer')
    const submit = footer ? [...footer.querySelectorAll('button')].at(-1) : null
    if (!submit || submit.disabled) return false
    submit.click()
    return true
  })()`)
  if (!submitted) throw new Error('question submit button not found')
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-retention-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const externalMemoryDir = path.join(temp, 'external-memory')
  const githubFixturesDir = path.join(temp, 'github-records')
  const stateDir = path.join(temp, 'hive-state')
  const storeFile = path.join(stateDir, 'spaces.json')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'retention.overlay.yml')
  for (const d of [dshHome, documents, externalMemoryDir, githubFixturesDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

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

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    const alpha = await makeRepo(alphaDir)
    fs.writeFileSync(path.join(externalMemoryDir, 'project-note.md'), '# External memory sentinel\nDo not delete.\n')
    fs.writeFileSync(path.join(githubFixturesDir, 'issue-79.json'), JSON.stringify({ number: 79, state: 'OPEN', title: 'T57b synthetic record' }, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({ alphaDir, alpha, externalMemoryDir, githubFixturesDir, stateDir }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_WORKSPACE_PATHS: JSON.stringify({ alpha: alphaDir }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-retention-mock"',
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
      '    - id: llm-pi-ai-hive-retention-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-retention-mock"',
      '        displayName: "Hive Retention Mock"',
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
    check('R01', 'Isolated DSH 0.3.0-rc.4 Host starts with the bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const session = `hive-retention-${runId}`
    browser = new Browser(session)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    const snap1 = await browser.snapshot()
    const newSession = snap1.split('\n').find(l => l.includes('button') && l.includes('中新建会话')) ?? snap1.split('\n').find(l => l.includes('button "新建会话"'))
    if (!newSession) throw new Error('new session button missing')
    await browser.click(refOf(newSession))
    await waitComposer(browser)

    await sendPrompt(browser, 'HIVE-E2E-CREATE-ALPHA 创建单仓空间', '已创建单仓空间')
    const boundReply = await sendPrompt(browser, 'HIVE-E2E-BIND-ALPHA 绑定默认工作区，开发分支 origin/dev', '已核实 alice')
    check('R02', 'Native tools create and bind a single-repo space before uninstall', boundReply.body.includes('owner=acme-org') && boundReply.body.includes('已核实 alice'), {})

    await browser.close(); browser = null
    const stop1 = await stopHost(host1)
    check('R03', 'Host 1 exits cleanly before profile plugin removal', stop1.code === 0, stop1)

    // Seed inbox history (31d expired + 5d unexpired), a pending decision, and Hive cache with an external symlink.
    const seeded = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    seeded.spaces[0].pendingDecision = { id: 'pending-auth-1', status: 'awaiting-user', summary: '等待用户确认交付范围' }
    seeded.history = [
      { id: 'evt-expired-31d', kind: 'decision', createdAt: new Date(Date.now() - 31 * DAY_MS).toISOString() },
      { id: 'evt-recent-5d', kind: 'progress', createdAt: new Date(Date.now() - 5 * DAY_MS).toISOString() },
    ]
    fs.writeFileSync(storeFile, JSON.stringify(seeded, null, 2) + '\n')
    const cacheDir = path.join(stateDir, 'hive-cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, '.dsh-ghost-hive-owner.json'), JSON.stringify({ owner: 'dsh-ghost-hive' }) + '\n')
    fs.writeFileSync(path.join(cacheDir, 'report-cache.json'), '{"stale":true}\n')
    fs.symlinkSync(externalMemoryDir, path.join(cacheDir, 'external-memory-link'))
    const unownedCacheDir = path.join(stateDir, 'cache')
    fs.mkdirSync(unownedCacheDir, { recursive: true })
    fs.writeFileSync(path.join(unownedCacheDir, 'other-app.json'), '{"keep":true}\n')

    const sessionsDir = path.join(dshHome, 'sessions')
    const sessionFilesBefore = fs.readdirSync(sessionsDir, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const externalHashBefore = hashTree(externalMemoryDir)
    const githubHashBefore = hashTree(githubFixturesDir)
    const repoHeadBefore = (await run('git', ['-C', alphaDir, 'rev-parse', 'HEAD'])).stdout.trim()
    const repoBranchBefore = (await run('git', ['-C', alphaDir, 'branch', '--show-current'])).stdout.trim()
    const seededHash = sha256File(storeFile)

    // 1. Default uninstall through the real host plugin manager CLI.
    const remove = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'remove', 'dsh-ghost-hive'], { cwd: temp, env: hostEnvBase })
    fs.writeFileSync(path.join(rawDir, 'plugin-remove.log'), `${remove.stdout}\n${remove.stderr}`, { mode: 0o600 })
    const profileAfterRemove = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    check('R04', 'dsh plugin remove succeeds and deselects dsh-ghost-hive', remove.code === 0 && !(profileAfterRemove.dependencies && profileAfterRemove.dependencies['dsh-ghost-hive']), { exitCode: remove.code })
    check('R05', 'Default uninstall preserves Hive spaces, bindings, pending decision and unexpired history byte-identically', fs.existsSync(storeFile) && sha256File(storeFile) === seededHash, { sha256: seededHash })

    // 2. Reinstall and verify expired history is pruned on first open before any read.
    const reinstall = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (reinstall.code !== 0) throw new Error('reinstall failed: ' + reinstall.stderr)
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    const afterReopen = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    check('R06', 'Reinstall first open physically prunes expired history before any read while keeping unexpired history and pending decision',
      afterReopen.history.length === 1 && afterReopen.history[0].id === 'evt-recent-5d' && afterReopen.spaces[0].pendingDecision?.id === 'pending-auth-1' && afterReopen.spaces[0].repo?.owner?.role === 'repo-owner',
      { history: afterReopen.history, pendingDecision: afterReopen.spaces[0].pendingDecision })

    browser = new Browser(`${session}-reopen`)
    await browser.open(host2.url)
    await dismissPreview(browser)
    await waitUntil('previous session visible', async () => { const s = await browser.snapshot(); return s.includes('HIVE-E2E-CREATE-ALPHA') ? s : null })
    const sessionsTree = await browser.snapshot()
    const sessionRow = sessionsTree.split('\n').find(l => l.includes('treeitem') && l.includes('HIVE-E2E-CREATE-ALPHA'))
    await browser.click(refOf(sessionRow))
    await waitComposer(browser)
    const listed = await sendPrompt(browser, 'HIVE-E2E-LIST 重装后查询空间', 'Alpha 单仓空间')
    check('R07', 'Reinstalled plugin still lists the retained bound space in native UI', listed.body.includes('service-alpha') && listed.body.includes('已核实 alice'), {})
    await browser.screenshot(path.join(shotsDir, '01-reinstalled-retained.png'))
    const sessionLinesBeforeClear = Object.fromEntries(sessionFilesBefore.map(rel => [
      rel,
      zstdDecompressSync(fs.readFileSync(path.join(sessionsDir, rel))).toString('utf8').split('\n').filter(Boolean),
    ]))

    // 3. Explicit clear requires the human-only slash command + confirmation card.
    await sendSlashCommand(browser, '/hive-clear-data /tmp')
    await waitUntil('path text reached model log', async () => fs.existsSync(mockLog) && fs.readFileSync(mockLog, 'utf8').includes('/hive-clear-data /tmp') ? true : null)
    const afterPathAttempt = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    check('R08', 'Path arguments never trigger a clear (neither via command palette nor model fallback)', afterPathAttempt.spaces.length === 1 && fs.existsSync(path.join(cacheDir, 'report-cache.json')), {})

    await sendSlashCommand(browser, '/hive-clear-data')
    await answerClearQuestion(browser, '取消')
    await waitUntil('cancel message', async () => (await browser.bodyText()).includes('已取消清除，Hive 数据保持不变') ? true : null)
    const afterCancel = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    check('R09', 'Cancelling the native confirmation card keeps all Hive data and cache', afterCancel.spaces.length === 1 && fs.existsSync(path.join(cacheDir, 'report-cache.json')), {})

    await sendSlashCommand(browser, '/hive-clear-data')
    await answerClearQuestion(browser, '确认清除 Hive 数据')
    await waitUntil('clear confirmation message', async () => (await browser.bodyText()).includes('已清除 Hive 本机数据') ? true : null)
    await browser.screenshot(path.join(shotsDir, '02-explicit-clear-confirmed.png'))
    const afterClear = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    check('R10', 'Human-confirmed /hive-clear-data clears Hive spaces, bindings, history and cache immediately',
      afterClear.version === 1 && afterClear.spaces.length === 0 && afterClear.history === undefined && !fs.existsSync(cacheDir) && fs.existsSync(path.join(unownedCacheDir, 'other-app.json')), { afterClear })

    const sessionFilesAfter = fs.readdirSync(sessionsDir, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const sessionsAppendOnly = sessionFilesBefore.every(rel => {
      if (!sessionFilesAfter.includes(rel)) return false
      const after = zstdDecompressSync(fs.readFileSync(path.join(sessionsDir, rel))).toString('utf8').split('\n').filter(Boolean)
      const before = sessionLinesBeforeClear[rel]
      return after.length >= before.length && before.every((line, i) => after[i] === line)
    })
    const externalHashAfter = hashTree(externalMemoryDir)
    const githubHashAfter = hashTree(githubFixturesDir)
    const repoHeadAfter = (await run('git', ['-C', alphaDir, 'rev-parse', 'HEAD'])).stdout.trim()
    const repoBranchAfter = (await run('git', ['-C', alphaDir, 'branch', '--show-current'])).stdout.trim()
    check('R11', 'Explicit clear never follows cache symlinks or touches external memory and GitHub records', externalHashBefore === externalHashAfter && githubHashBefore === githubHashAfter && fs.existsSync(path.join(externalMemoryDir, 'project-note.md')), { externalHashBefore, externalHashAfter, githubHashBefore, githubHashAfter })
    check('R12', 'Explicit clear preserves native DSH sessions (append-only, none deleted) and Git repository/branch', sessionsAppendOnly && repoHeadBefore === repoHeadAfter && repoBranchBefore === repoBranchAfter, { sessionFilesBefore, sessionFilesAfter, sessionsAppendOnly, repoHeadBefore, repoBranchBefore })

    await browser.close(); browser = null
    const stop2 = await stopHost(host2)
    check('R13', 'Host 2 exits gracefully with no leftover background process', stop2.code === 0, stop2)

    const mockRequests = fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const exposedHiveTools = [...new Set(mockRequests.flatMap(r => r.toolNames))]
    const spaceTools = ['hive_create_space', 'hive_bind_workspace', 'hive_list_spaces']
    const dataManagementTools = exposedHiveTools.filter(name => /(?:^|[-_])(?:clear|delete|uninstall)(?:[-_]|$)/.test(name))
    check('R14', 'Model tool list includes the space tools and excludes data-clear, deletion and uninstall commands',
      spaceTools.every(name => exposedHiveTools.includes(name)) && dataManagementTools.length === 0, { exposedHiveTools, dataManagementTools })

    const hostFingerprintAfter = fingerprintHost()
    check('R15', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.retention-evidence.v1', task: 'Ghost-Hive#79 · T57b', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, seededBeforeUninstall: seeded, afterReinstallFirstOpen: afterReopen, afterExplicitClear: afterClear, externalHashBefore, externalHashAfter, githubHashBefore, githubHashAfter, sessionFilesBefore, sessionFilesAfter, sessionsAppendOnly }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.retention-evidence.v1', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const name of [`hive-retention-${runId}`, `hive-retention-${runId}-reopen`]) {
      for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, `${name}.${ext}`), { force: true })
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
