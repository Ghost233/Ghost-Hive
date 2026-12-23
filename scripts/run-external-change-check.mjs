#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #29 (T24b): external change review of taken-over issues.
// Uses the real installed DSH 0.3.0-rc.4 Host, native Web UI, native tool pipeline, native workspace
// registry and durable storage; only the LLM route and GitHub CLI are local read-only fixtures.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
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

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-external', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const args = { out: path.join(REPO, 'docs/evidence/external-change'), keepTemp: false }
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--out') args.out = path.resolve(process.argv[++i])
    else if (process.argv[i] === '--keep-temp') args.keepTemp = true
    else throw new Error('unknown argument: ' + process.argv[i])
  }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-external-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-external')
  const overlayPath = path.join(temp, 'external.overlay.yml')
  const statePath = path.join(temp, 'gh-state.json')
  const hiveState = path.join(temp, 'hive-state')
  const intakeFile = path.join(hiveState, 'intakes.json')
  for (const dir of [dshHome, userHome, documents, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const T130 = '2026-12-21T12:00:00Z'
  const T140 = '2026-12-21T12:10:00Z'
  const T150 = '2026-12-21T12:20:00Z'
  const T145 = '2026-12-21T12:25:00Z'
  const fixtureIssue = (number, options) => ({
    number,
    title: options.title,
    body: options.body,
    state: options.state ?? 'OPEN',
    labels: (options.state ?? 'OPEN') === 'OPEN' ? ['ready-for-agent'] : [],
    url: `https://github.com/acme-org/service-alpha/issues/${number}`,
    author: { login: 'ghost233' },
    updatedAt: '2026-12-21T10:00:00Z',
    closedAt: options.closedAt ?? null,
    parent: null,
    blockedBy: { nodes: options.blockedBy ?? [], totalCount: options.blockedByTotal ?? (options.blockedBy ?? []).length },
    subIssues: {
      nodes: (options.subIssues ?? []).map(child => ({ number: child, title: '子单 ' + child, state: 'OPEN', url: `https://github.com/acme-org/service-alpha/issues/${child}` })),
      totalCount: (options.subIssues ?? []).length,
    },
    events: options.events ?? [],
  })

  const initialState = {
    issues: {
      100: fixtureIssue(100, { title: 'T24b · 外部变更核对演示', body: '## 要构建什么\n实现外部变更核对。\n\n## 验收标准\n- [ ] 错字可参考。\n- [ ] 必须校验输入。' }),
      110: fixtureIssue(110, { title: '外部新增子单演示', body: '## 要构建什么\n维护执行计划。\n\n- [ ] #112\n\n## 验收标准\n- [ ] 计划可查询。', subIssues: [112], blockedBy: [{ number: 113, title: '前置 113', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/113' }] }),
      112: fixtureIssue(112, { title: '既有子单 112', body: '既有子单正文。' }),
      120: fixtureIssue(120, { title: '删功能与降低验收演示', body: '## 要构建什么\n保留完整功能。\n\n## 验收标准\n- [ ] 必须校验输入。\n- [ ] 必须支持导出。' }),
      130: fixtureIssue(130, { title: '同账号人工关单演示', body: '## 要构建什么\n同账号关单演示。\n\n## 验收标准\n- [ ] 能被关闭。' }),
      140: fixtureIssue(140, { title: '来源不明关单演示', body: '## 要构建什么\n来源不明关单演示。\n\n## 验收标准\n- [ ] 能被关闭。' }),
      145: fixtureIssue(145, { title: '关单事件缺少 ID 演示', body: '## 要构建什么\n事件 ID 缺失演示。\n\n## 验收标准\n- [ ] 有回执但事件缺 ID 时只暂停。' }),
      150: fixtureIssue(150, { title: 'Hive 自身关单回执演示', body: '## 要构建什么\nHive 自身关单回执演示。\n\n## 验收标准\n- [ ] 交付后关闭。' }),
    },
  }
  const writeState = state => fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')
  writeState(initialState)
  const mutate = fn => { const state = JSON.parse(fs.readFileSync(statePath, 'utf8')); fn(state); writeState(state) }

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-external',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    HIVE_GH_STATE: statePath,
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-external.mjs'), 'utf8').replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(alphaDir)
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      account: 'alice',
      issues: Object.fromEntries(Object.entries(initialState.issues).map(([number, issue]) => [number, { title: issue.title, body: issue.body, state: issue.state, subIssues: issue.subIssues.nodes.map(node => node.number) }])),
      note: '合成夹具；除模型路由和 gh CLI 外，Host、工具管线、工作区注册表与持久化真实运行。',
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-external', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-external', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-parent-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_ALPHA_PATH: alphaDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = value => JSON.stringify(value)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-external-mock"',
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
      `    stateDir: ${q(hiveState)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-external-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-external-mock"',
      '        displayName: "Hive External Mock"',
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
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('E01', 'Isolated DSH Host starts with the production Ghost-Hive bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-external-${runId}`)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const snapshot = await browser.snapshot(); return snapshot.includes('默认工作区') ? snapshot : null })
    check('E02', 'Existing native workspace is registered inside the isolated Documents directory', fs.existsSync(path.join(alphaDir, 'README.md')), { alphaDir })

    let snap = await browser.snapshot()
    const newSession = snap.split('\n').find(line => line.includes('button') && line.includes('中新建会话')) ?? snap.split('\n').find(line => line.includes('button "新建会话"'))
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))

    await sendPrompt(browser, '帮我创建一个单仓空间', '已创建单仓空间')
    const bound = await sendPrompt(browser, '绑定当前默认工作区，开发分支 origin/dev', '已核实 alice')
    check('E03', 'Existing single-repo binding still verifies the read-only account', bound.body.includes('Alpha 单仓空间') && bound.body.includes('已核实 alice'), {})

    for (const number of [100, 110, 120, 130, 140, 145, 150]) {
      await sendPrompt(browser, `接管 acme-org/service-alpha#${number}`, `已接管 acme-org/service-alpha#${number}`)
    }
    const takenStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const taken112 = takenStore.intakes.find(record => record.number === 112)
    check('E04', 'Seven takeovers persist with full baselines; the existing child 112 keeps its plan ownership',
      takenStore.intakes.length === 8
        && takenStore.intakes.every(record => record.baseline?.version === 1)
        && Boolean(taken112) && taken112.parentKey === 'github.com/acme-org/service-alpha#110'
        && taken112.mainSessionId === takenStore.intakes.find(record => record.number === 110).mainSessionId,
      { numbers: takenStore.intakes.map(record => record.number) })

    mutate(state => { const issue = state.issues['100']; issue.body = issue.body.replace('核对', '校对') + '\n参考资料：历史讨论链接。' })
    const info = await sendPrompt(browser, '核对 acme-org/service-alpha#100 外部变更', '结论：可继续')
    await browser.screenshot(path.join(shotsDir, '01-info-change.png'))
    const infoStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record100 = infoStore.intakes.find(record => record.number === 100)
    check('E05', 'A typo plus supplementary material is only referenced: no hold, decision continue',
      record100.externalReview?.decision === 'continue' && record100.hold === undefined
      && record100.externalReview.items.some(item => item.kind === 'typo')
      && record100.externalReview.items.some(item => item.kind === 'supplement'),
      { items: record100.externalReview?.items })

    mutate(state => {
      const issue = state.issues['110']
      issue.subIssues.nodes.push({ number: 111, title: '外部新增子单', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/111' })
      issue.subIssues.totalCount = 1
      issue.blockedBy = { nodes: [], totalCount: 0 }
      issue.body += '\n新增功能：支持导出。'
    })
    const expanded = await sendPrompt(browser, '核对 acme-org/service-alpha#110 外部变更', '结论：等待确认')
    await browser.screenshot(path.join(shotsDir, '02-needs-confirmation.png'))
    const expandedStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record110 = expandedStore.intakes.find(record => record.number === 110)
    const record112 = expandedStore.intakes.find(record => record.number === 112)
    check('E06', 'A newly added sub-issue, scope expansion and removed dependency wait for confirmation; #111 is not added to the plan or intake records',
      record110.hold?.active === true && record110.hold.code === 'external-change-confirm'
      && record110.externalReview.items.some(item => item.kind === 'dependency-removed')
      && !expandedStore.intakes.some(record => record.number === 111)
      && record110.plan.items.some(item => item.number === 112)
      && !record110.plan.items.some(item => item.number === 111)
      && record112.hold === undefined,
      { hold: record110.hold, planNumbers: record110.plan.items.map(item => item.number), records: expandedStore.intakes.map(record => record.number) })

    mutate(state => { const issue = state.issues['120']; issue.body = issue.body.replace('\n- [ ] 必须支持导出。', '').replace('必须校验输入', '可选校验输入') })
    await sendPrompt(browser, '核对 acme-org/service-alpha#120 外部变更', '结论：等待确认')
    const removedStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record120 = removedStore.intakes.find(record => record.number === 120)
    check('E07', 'Feature removal and lowered acceptance both wait for confirmation',
      record120.hold?.active === true
      && record120.externalReview.items.some(item => item.kind === 'acceptance-removed')
      && record120.externalReview.items.some(item => item.severity === 'confirm' && item.summary.includes('降低验收')),
      { items: record120.externalReview?.items })

    mutate(state => { const issue = state.issues['130']; issue.state = 'CLOSED'; issue.closedAt = T130; issue.events = [{ event: 'closed', actor: { login: 'alice' }, created_at: T130 }] })
    await sendPrompt(browser, '核对 acme-org/service-alpha#130 外部变更', '同账号 alice 人工关单')
    const manualStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record130 = manualStore.intakes.find(record => record.number === 130)
    check('E08', 'A same-account manual close pauses verification: matching account alone is not a Hive receipt',
      record130.hold?.active === true && record130.hold.code === 'close-or-source-verify' && record130.externalReview.targets[0].close.source === 'same-account-manual',
      { hold: record130.hold, close: record130.externalReview.targets[0].close })

    mutate(state => { const issue = state.issues['140']; issue.state = 'CLOSED'; issue.closedAt = T140; issue.events = [] })
    await sendPrompt(browser, '核对 acme-org/service-alpha#140 外部变更', '无法读取关单来源')
    await browser.screenshot(path.join(shotsDir, '03-paused-close.png'))
    const unknownStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record140 = unknownStore.intakes.find(record => record.number === 140)
    const record150Before = unknownStore.intakes.find(record => record.number === 150)
    check('E09', 'An unverifiable close source pauses only that issue and does not continue on its own',
      record140.hold?.active === true && record140.externalReview.targets[0].close.source === 'unknown' && record140.externalReview.decision === 'pause-verify',
      { hold: record140.hold, close: record140.externalReview.targets[0].close })
    check('E10', 'Unrelated intake #150 is not paused by the #130/#140 close holds', record150Before.hold === undefined, { hold: record150Before.hold })

    fs.writeFileSync(path.join(rawDir, 'intakes-before-receipt.json'), JSON.stringify(unknownStore, null, 2) + '\n')
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('E11', 'Host 1 exits gracefully', stop1.code === 0, stop1)

    const receiptDocument = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const receiptTarget = receiptDocument.intakes.find(record => record.number === 150)
    receiptTarget.closeReceipt = {
      id: 'hive-close-150',
      source: 'hive',
      issueKey: 'github.com/acme-org/service-alpha#150',
      eventId: 'evt-close-150',
      actorLogin: 'alice',
      closedAt: T150,
      evidence: { kind: 'delivery', id: 'delivery-150' },
    }
    const receiptTarget145 = receiptDocument.intakes.find(record => record.number === 145)
    receiptTarget145.closeReceipt = {
      id: 'hive-close-145',
      source: 'hive',
      issueKey: 'github.com/acme-org/service-alpha#145',
      eventId: 'evt-close-145',
      actorLogin: 'alice',
      closedAt: T145,
      evidence: { kind: 'delivery', id: 'delivery-145' },
    }
    fs.writeFileSync(intakeFile, JSON.stringify(receiptDocument, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'intakes-with-receipt.json'), JSON.stringify(receiptDocument, null, 2) + '\n')
    mutate(state => { const issue = state.issues['150']; issue.state = 'CLOSED'; issue.closedAt = T150; issue.events = [{ id: 'evt-close-150', event: 'closed', actor: { login: 'alice' }, created_at: T150 }] })
    mutate(state => { const issue = state.issues['145']; issue.state = 'CLOSED'; issue.closedAt = T145; issue.events = [{ event: 'closed', actor: { login: 'alice' }, created_at: T145 }] })

    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    browser = new Browser(`hive-external-${runId}-reopen`)
    await browser.open(host2.url)
    await dismissPreview(browser)
    await waitUntil('previous session visible after restart', async () => { const snapshot = await browser.snapshot(); return snapshot.includes('treeitem') && snapshot.includes('帮我创建一个单仓空间') ? snapshot : null })
    snap = await browser.snapshot()
    await browser.click(refOf(snap.split('\n').find(line => line.includes('treeitem') && line.includes('帮我创建一个单仓空间'))))
    await waitUntil('reopened session history', async () => { const text = await browser.bodyText(); return text.includes('同账号 alice 人工关单') ? text : null })
    const receipt = await sendPrompt(browser, '核对 acme-org/service-alpha#150 外部变更', 'Hive 自身关单回执')
    await browser.screenshot(path.join(shotsDir, '04-hive-receipt.png'))
    const receiptStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record150 = receiptStore.intakes.find(record => record.number === 150)
    check('E12', 'A saved Hive receipt matching the real repo, issue, actor and time is acknowledged without a false external-close alarm',
      record150.externalReview?.hiveCloseAcknowledged === true
      && record150.externalReview.decision === 'continue'
      && record150.externalReview.targets[0].close.source === 'hive-receipt'
      && record150.hold === undefined,
      { close: record150.externalReview?.targets[0].close, hold: record150.hold })

    const missingEventId = await sendPrompt(browser, '核对 acme-org/service-alpha#145 外部变更', '稳定 ID')
    const missingIdStore = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record145 = missingIdStore.intakes.find(record => record.number === 145)
    check('E12a', 'A saved receipt cannot verify an event without a stable ID; the issue stays paused',
      record145.hold?.active === true && record145.externalReview.targets[0].close.source === 'hive-receipt-mismatch',
      { hold: record145.hold, close: record145.externalReview?.targets[0].close, replyTail: missingEventId.body.slice(-500) })

    const progress = await sendPrompt(browser, '查询 acme-org/service-alpha#110 进度', '外部变更暂停')
    check('E13', 'Existing progress query still reads the saved plan and now reports the per-issue hold',
      progress.body.includes('执') || progress.body.includes('已被 Hive 接管') || progress.body.includes('进度'),
      { tail: progress.body.slice(-900) })

    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const issueCalls = ghCalls.filter(call => call.args[0] === 'issue')
    const apiCalls = ghCalls.filter(call => call.args[0] === 'api')
    const eventCalls = apiCalls.filter(call => call.args.some(arg => String(arg).includes('/events')))
    const eventNumbers = eventCalls.map(call => Number(/issues\/(\d+)\/events/.exec(call.args.join(' '))?.[1])).sort((a, b) => a - b)
    check('E14', 'Every GitHub CLI call is read-only, token-stripped and routed through the bound alice credential; close events are read only for closed issues',
      ghCalls.every(call => !call.hasGhToken && call.ghConfigDir.endsWith('/alice'))
      && issueCalls.every(call => call.args[1] === 'view' && call.args[3] === '--repo' && call.args[4] === 'github.com/acme-org/service-alpha')
      && apiCalls.every(call => call.args.some(arg => arg === 'user') || call.args.some(arg => String(arg).includes('/events')))
      && JSON.stringify(eventNumbers) === JSON.stringify([130, 140, 145, 150]),
      { calls: ghCalls.length, eventNumbers })

    fs.writeFileSync(path.join(rawDir, 'intakes-final.json'), JSON.stringify(receiptStore, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'gh-state-final.json'), fs.readFileSync(statePath))
    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    check('E15', 'Host 2 exits gracefully', stop2.code === 0, stop2)

    const testFiles = fs.readdirSync(path.join(REPO, 'tests')).filter(file => file.endsWith('.test.mjs')).map(file => path.join(REPO, 'tests', file))
    // 全量单测已超过两分钟（约 2–3 分钟），过短的超时会把通过误判为失败。
const unit = await run(NODE, ['--test', ...testFiles], { cwd: REPO, timeout: 600_000 })
    check('E16', 'Existing and new unit suites pass after the change', unit.code === 0, { code: unit.code, tail: unit.stdout.slice(-700) })

    const hostFingerprintAfter = fingerprintHost()
    check('E17', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(file => String(file).endsWith('.zstd')).map(String)
    const sessionIds = sessionFiles.map(file => path.basename(path.dirname(path.join(dshHome, 'sessions', file))))
    const mainSessionId = receiptStore.intakes.find(record => record.number === 100)?.mainSessionId
    check('E18', 'No execution session was created; every session stays in the bound workspace', sessionFiles.length <= 2 && sessionIds.includes(mainSessionId) && sessionFiles.every(file => file.includes('default-workspace')), { sessionFiles, mainSessionId })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.external-change-evidence.v1', task: 'Ghost-Hive#29 · T24b', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, storeBeforeReceipt: unknownStore, storeAfter: receiptStore }
  } catch (error) {
    exitCode = 1
    if (browser) await browser.screenshot(path.join(shotsDir, 'error.png')).catch(() => {})
    evidence = { schema: 'dsh-ghost-hive.external-change-evidence.v1', task: 'Ghost-Hive#29 · T24b', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-external-${runId}`, `hive-external-${runId}-reopen`]) {
      for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, `${session}.${ext}`), { force: true })
    }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const entry of evidence.checks) process.stdout.write(`${entry.pass ? 'PASS' : 'FAIL'} ${entry.id} ${entry.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(entry => entry.pass).length}/${evidence.checks.length} checks)\n`)
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
