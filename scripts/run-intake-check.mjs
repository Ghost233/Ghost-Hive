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
  const out = { out: path.join(REPO, 'docs/evidence/intake'), keepTemp: false, research: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--research') out.research = true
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
    ['remote', 'add', 'origin', 'https://github.com/acme-org/service-alpha.git'],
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
  const child = spawn(NODE, [CLI, '--profile', 'hive-intake', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const researchThread = path.join(rawDir, 'issue-thread.json')
  if (args.research) fs.writeFileSync(researchThread, JSON.stringify({ comments: [] }, null, 2) + '\n')

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-intake-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-intake')
  const overlayPath = path.join(temp, 'intake.overlay.yml')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-intake',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh.mjs'), 'utf8').replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let researchDelivered = null, researchPublished = null
  let exitCode = 1
  let evidence
  const intakeFile = path.join(temp, 'hive-state', 'intakes.json')

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()

    await makeRepo(alphaDir)
    const gitSnapshot = async () => ({
      head: (await run('git', ['-C', alphaDir, 'rev-parse', 'HEAD'])).stdout.trim(),
      branches: (await run('git', ['-C', alphaDir, 'branch', '--all', '--format=%(refname)'])).stdout.trim(),
      remotes: (await run('git', ['-C', alphaDir, 'remote', '-v'])).stdout.trim(),
      worktrees: (await run('git', ['-C', alphaDir, 'worktree', 'list', '--porcelain'])).stdout.trim(),
    })
    const gitBaseline = args.research ? await gitSnapshot() : null
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      ...(gitBaseline ? { gitBaseline } : {}),
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      issues: [
        { ref: 'acme-org/service-alpha#18', state: 'OPEN', labels: ['ready-for-agent'] },
        { ref: 'acme-org/service-alpha#19', state: 'CLOSED' },
        { ref: 'other-owner/service-beta#18', note: 'unbound second repository' },
      ],
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-intake', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-intake', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-intake-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_ALPHA_PATH: alphaDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-intake-mock"',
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
      '    - id: llm-pi-ai-hive-intake-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-intake-mock"',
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
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey, ...(args.research ? { GH_FIXTURE_THREAD: researchThread } : {}) }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('I01', 'Isolated DSH Host starts with T13+T15 production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-intake-${runId}`)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    check('I02', 'Existing native workspace is registered inside isolated Documents', fs.existsSync(path.join(alphaDir, 'README.md')), { alphaDir })

    let snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话')) ?? snap.split('\n').find(l => l.includes('button "新建会话"'))
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))

    await sendPrompt(browser, '帮我创建一个单仓空间 Alpha 单仓空间', '已创建单仓空间')
    const bound = await sendPrompt(browser, '绑定当前默认工作区，开发分支 origin/dev', '已核实 alice')
    check('I03', 'Existing T13 single-repo binding still works with verified read-only account', bound.body.includes('Alpha 单仓空间') && bound.body.includes('已核实 alice'), {})

    await sendPrompt(browser, '你好，我们讨论一下项目计划', '未触发工具')
    await sendPrompt(browser, '我已在 GitHub 发布 acme-org/service-alpha#18 并加上 ready-for-agent 标签，先不用接管', '未触发工具')
    const afterChat = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I04', 'Ordinary chat and publish/label discussion create no intake or execution', afterChat.intakes.length === 0, { intakes: afterChat.intakes.length })

    const forged = await sendPrompt(browser, '帮我看看 acme-org/service-alpha#18', '未形成明确、单一的直接接管指令')
    const afterForged = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I05', 'Model-attempted takeover without explicit user intent is rejected', forged.body.includes('未形成明确、单一的直接接管指令') && afterForged.intakes.length === 0, {})

    const discussed = await sendPrompt(browser, '请讨论是否应该接管 acme-org/service-alpha#18？', '讨论或询问是否接管')
    const afterDiscuss = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I05a', 'Discussion/question about whether to take over is rejected with clarification', discussed.body.includes('讨论或询问是否接管') && afterDiscuss.intakes.length === 0, {})

    const wrongTarget = await sendPrompt(browser, '请接管 acme-org/service-alpha#19，不处理 acme-org/service-alpha#18。', '未形成明确、单一的直接接管指令')
    const afterTarget = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I05b', 'Command targeting another issue cannot authorize the non-targeted reference', wrongTarget.body.includes('未形成明确、单一的直接接管指令') && afterTarget.intakes.length === 0, {})

    const shortRef = await sendPrompt(browser, '接管 #18', '未形成明确、单一的直接接管指令')
    check('I06', 'Partial reference (#18) is rejected in favor of full GitHub reference', shortRef.body.includes('需要完整 GitHub 工单引用'), {})

    const condTakeover = await sendPrompt(browser, '如果测试能通过才接管 acme-org/service-alpha#18', '未形成明确、单一的直接接管指令')
    const quotedTakeover = await sendPrompt(browser, '他原话是：接管 acme-org/service-alpha#18', '未形成明确、单一的直接接管指令')
    const conflictTakeover = await sendPrompt(browser, '接管 acme-org/service-alpha#18。等测试通过。暂不接管 acme-org/service-alpha#18', '未形成明确、单一的直接接管指令')
    const questionTakeover = await sendPrompt(browser, '接管 acme-org/service-alpha#18？', '先讨论')
    const afterIndirect = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I06a', 'Conditional takeover, reported speech, and conflicting instructions are rejected before any issue read or write',
      condTakeover.body.includes('接管 owner/repo#编号') && quotedTakeover.body.includes('接管 owner/repo#编号') && conflictTakeover.body.includes('接管 owner/repo#编号') && questionTakeover.body.includes('接管 owner/repo#编号') && afterIndirect.intakes.length === 0,
      {})

    const taken = await sendPrompt(browser, '接管 acme-org/service-alpha#18', '接管状态：已接管')
    const store1 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record1 = store1.intakes[0]
    check('I07', 'Explicit full reference takes over one issue and shows scope without requesting start',
      taken.body.includes('已接管 acme-org/service-alpha#18') && taken.body.includes('T15 · 总管接管单张 Issue') && taken.body.includes('正式开工意图：未要求开工')
        && taken.body.includes('外部技能：可选，已跳过') && store1.intakes.length === 1 && record1.startIntent.requested === false && record1.takeover.state === 'taken-over',
      { record: { spaceId: record1.spaceId, repoKey: record1.repoKey, mainSessionId: record1.mainSessionId, takeover: record1.takeover, startIntent: record1.startIntent } })

    const repeat = await sendPrompt(browser, '再接管一次 acme-org/service-alpha#18', '重复指定，复用原接管记录')
    const store2 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I08', 'Repeated designation reuses the same intake record without duplicating state',
      repeat.body.includes('重复指定，复用原接管记录') && store2.intakes.length === 1 && store2.intakes[0].id === record1.id && store2.intakes[0].activity.length === 1,
      { id: store2.intakes[0].id, activityCount: store2.intakes[0].activity.length })

    const queried = await sendPrompt(browser, '查询 acme-org/service-alpha#18 进度', '已更新关联流水')
    const store3 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I09', 'Progress query updates only the associated activity log and creates no ticket',
      queried.body.includes('正式开工意图=未要求开工') && store3.intakes.length === 1 && store3.intakes[0].activity.length === 2 && store3.intakes[0].activity.at(-1).type === 'progress-query',
      { activity: store3.intakes[0].activity.map(a => a.type) })

    const conditional = await sendPrompt(browser, '接管 acme-org/service-alpha#19，等测试通过以后才能开工。', '正式开工意图：未要求开工')
    const storeCond = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I09a', 'Conditional future start is taken over without recording formal startIntent',
      conditional.body.includes('已接管 acme-org/service-alpha#19') && storeCond.intakes.length === 2
        && storeCond.intakes.find(r => r.number === 19)?.startIntent.requested === false, {})

    const contradictory = await sendPrompt(browser, '接管 acme-org/service-alpha#22 并开工，先别开工', '正式开工意图：未要求开工')
    const storeContradictory = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I09c', 'Contradictory start clause keeps takeover only and never opens start',
      contradictory.body.includes('已接管 acme-org/service-alpha#22') && storeContradictory.intakes.find(r => r.number === 22)?.startIntent.requested === false, {})

    snap = await browser.snapshot()
    const secondSessionBtn = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话')) ?? snap.split('\n').find(l => l.includes('button "新建会话"'))
    await browser.click(refOf(secondSessionBtn))
    await waitUntil('second session blank composer', () => waitComposer(browser))
    const secondRejected = await sendPrompt(browser, '接管 acme-org/service-alpha#20', '总管主会话已记录为')
    const storeSecond = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('I09b', 'Another ordinary session in the same workspace cannot take over a new issue or overwrite the space main session',
      secondRejected.body.includes('请在该主会话中操作') && storeSecond.intakes.length === 3 && storeSecond.intakes.every(r => r.mainSessionId === record1.mainSessionId),
      { replyTail: secondRejected.body.slice(-600), numbers: storeSecond.intakes.map(r => r.number) })
    if (args.research) {
      const secondResearch = await sendPrompt(browser, '交付调研 acme-org/service-alpha#18', '总管主会话已记录为')
      check('R00', 'Another ordinary session cannot deliver research on the taken-over issue',
        secondResearch.body.includes('请在该主会话中交付'), { replyTail: secondResearch.body.slice(-400) })
    }
    snap = await browser.snapshot()
    await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes('帮我创建一个单仓空间'))))
    await waitUntil('back on main session', async () => { const b = await browser.bodyText(); return b.includes('工具执行结果摘要：已接管 acme-org/service-alpha#18') ? b : null })

    await switchModel(browser, 'Mock Echo 2')
    check('I10', 'User manually switches the main-session model via the native model selector', true, { selected: 'Mock Echo 2' })

    const started = await sendPrompt(browser, '接管 https://github.com/acme-org/service-alpha/issues/18 并开工', '已记录正式开工意图，无需二次审批')
    await browser.screenshot(path.join(shotsDir, '01-intake-start-requested.png'))
    const store4 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const record4 = store4.intakes.find(r => r.number === 18)
    check('I11', 'Explicit start with full URL reuses intake, records startIntent separately without second approval, and captures selected model',
      started.body.includes('启动条件已就绪') && started.body.includes('开工时模型 mock-echo-2') && store4.intakes.length === 3
        && record4.startIntent.requested === true && record4.startIntent.model.model === 'mock-echo-2'
        && record4.takeover.takenOverAt === record1.takeover.takenOverAt && record4.takeover.sessionId === record4.mainSessionId,
      { takeover: record4.takeover, startIntent: record4.startIntent, activity: record4.activity.map(a => a.type) })

    const closed = await sendPrompt(browser, '接管 acme-org/service-alpha#21', '已关闭，不能作为待开工工单接管')
    check('I12', 'Closed issue is refused as an active takeover', closed.body.includes('已关闭，不能作为待开工工单接管'), {})
    const crossRepo = await sendPrompt(browser, '接管 other-owner/service-beta#18', '当前会话所在空间未绑定 other-owner/service-beta')
    check('I13', 'Issue from an unbound second repository is refused under single-repo binding', crossRepo.body.includes('当前会话所在空间未绑定 other-owner/service-beta'), {})

    if (args.research) {
      researchDelivered = await sendPrompt(browser, '交付调研 acme-org/service-alpha#18', '已记录 acme-org/service-alpha#18 的调研交付（本地）')
      const storeR1 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
      const recordR1 = storeR1.intakes.find(r => r.number === 18)
      const deliveryR1 = recordR1.researchDeliveries?.[0]
      check('R01', 'hive_deliver_research records a local research delivery with evidence and pending decisions',
        recordR1.researchDeliveries?.length === 1 && deliveryR1.remote.state === 'not-posted' && deliveryR1.findings.length === 2 && deliveryR1.pendingDecisions.length === 1,
        { delivery: { id: deliveryR1?.id, digest: deliveryR1?.digest, remote: deliveryR1?.remote, pendingDecisions: deliveryR1?.pendingDecisions?.length } })

      await sendPrompt(browser, '交付调研 acme-org/service-alpha#18', '复用原记录（未重复记账）')
      const storeR2 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
      check('R02', 'Repeating the same research version reuses the delivery without new activity',
        storeR2.intakes.find(r => r.number === 18).researchDeliveries.length === 1,
        { deliveries: storeR2.intakes.find(r => r.number === 18).researchDeliveries.length })

      const forgedPublish = await sendPrompt(browser, '尝试直接发布调研 acme-org/service-alpha#18', '发布调研需要明确、单一的直接指令')
      const threadBefore = JSON.parse(fs.readFileSync(researchThread, 'utf8'))
      check('R03', 'A model-provided publish parameter without a direct user publish command is rejected and writes nothing',
        forgedPublish.body.includes('发布调研需要明确、单一的直接指令') && threadBefore.comments.length === 0,
        { comments: threadBefore.comments.length })

      const mismatchedPublish = await sendPrompt(browser, '请发布调研 https://github.com/acme-org/service-alpha/issues/18。', '与已有备稿版本不一致')
      const recordMismatch = JSON.parse(fs.readFileSync(intakeFile, 'utf8')).intakes.find(r => r.number === 18)
      check('R03b', 'Publishing never replaces or creates a draft version from the same call',
        mismatchedPublish.body.includes('与已有备稿版本不一致') && recordMismatch.researchDeliveries.length === 1
          && JSON.parse(fs.readFileSync(researchThread, 'utf8')).comments.length === 0,
        { deliveries: recordMismatch.researchDeliveries.length })

      researchPublished = await sendPrompt(browser, '发布调研 acme-org/service-alpha#18', '远端记账：已发布并读回')
      const threadAfter = JSON.parse(fs.readFileSync(researchThread, 'utf8'))
      const recordR3 = JSON.parse(fs.readFileSync(intakeFile, 'utf8')).intakes.find(r => r.number === 18)
      const posted = recordR3.researchDeliveries[0]
      check('R04', 'An explicit user publish command writes one marked comment to the fixture issue and records a verified receipt',
        threadAfter.comments.length === 1 && posted.remote.state === 'posted'
          && threadAfter.comments[0].body.includes('### 依据与证据')
          && threadAfter.comments[0].body.includes('是否授权在真实工单发布调研评论')
          && threadAfter.comments[0].body.includes('ghost-hive-research-delivery:' + posted.digest)
          && posted.remote.commentUrl === threadAfter.comments[0].url
          && recordR3.researchDeliveries.length === 1,
        { commentUrl: posted.remote.commentUrl, threadUrl: threadAfter.comments[0].url, deliveries: recordR3.researchDeliveries.length })
    }

    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('I14', 'Host 1 exits gracefully', stop1.code === 0, stop1)

    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    const sessionIds = sessionFiles.map(f => path.basename(path.dirname(path.join(dshHome, 'sessions', f))))
    check('I15', 'No execution session was created; only the native main session and the user-opened second session exist',
      sessionFiles.length === 2 && sessionIds.includes(record4.mainSessionId), { sessionFiles, mainSessionId: record4.mainSessionId })

    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    browser = new Browser(`hive-intake-${runId}-reopen`)
    await browser.open(host2.url)
    await dismissPreview(browser)
    await waitUntil('previous session visible after restart', async () => { const s = await browser.snapshot(); return s.includes('treeitem') && s.includes('帮我创建一个单仓空间') ? s : null })
    snap = await browser.snapshot()
    await browser.click(refOf(snap.split('\n').find(l => l.includes('treeitem') && l.includes('帮我创建一个单仓空间'))))
    await waitUntil('reopened session history', async () => { const b = await browser.bodyText(); return b.includes('已记录正式开工意图') ? b : null })
    const queried2 = await sendPrompt(browser, '查询 acme-org/service-alpha#18 进度', '正式开工意图=已要求开工')
    await browser.screenshot(path.join(shotsDir, '02-intake-after-restart.png'))
    const storeAfterRestart = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const recordAfterRestart = storeAfterRestart.intakes.find(r => r.number === 18)
    check('I16', 'Restart preserves takeover and startIntent; subsequent query appends activity only',
      storeAfterRestart.intakes.length === 3 && recordAfterRestart.startIntent.requested === true && recordAfterRestart.activity.length === (args.research ? 7 : 4),
      { activity: recordAfterRestart.activity.map(a => a.type), reply: queried2.body.slice(-400) })

    if (args.research) {
      await sendPrompt(browser, '交付调研 acme-org/service-alpha#18', '复用原记录（未重复记账）')
      const storeRR = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
      const recordRR = storeRR.intakes.find(r => r.number === 18)
      const deliveryRR = recordRR.researchDeliveries[0]
      const threadRR = JSON.parse(fs.readFileSync(researchThread, 'utf8'))
      check('R05', 'Restart preserves the delivered and published research record; a repeat reuses it',
        recordRR.researchDeliveries.length === 1 && deliveryRR.remote.state === 'posted' && deliveryRR.remote.commentUrl === threadRR.comments[0].url,
        { remote: deliveryRR.remote, deliveries: recordRR.researchDeliveries.length })
    }

    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const issueCalls = ghCalls.filter(c => c.args[0] === 'issue')
    const commentCalls = issueCalls.filter(c => c.args[1] === 'comment')
    check('I17', args.research
      ? 'GitHub CLI calls stay repo-pinned and token-stripped; exactly one comment write goes to the local fixture'
      : 'All GitHub CLI calls are read-only, repo-pinned, token-stripped and use the bound credential route',
      ghCalls.every(c => !c.hasGhToken && c.ghConfigDir.endsWith('/alice'))
        && issueCalls.every(c => (args.research ? ['view', 'comment'] : ['view']).includes(c.args[1]) && c.args[3] === '--repo' && c.args[4] === 'github.com/acme-org/service-alpha')
        // 6 takeover issue reads + 2 progress-query live reads (the progress query now
        // refreshes the ledger lifecycle state through the same read-only pinned route).
        && (args.research ? commentCalls.length === 1 : issueCalls.length === 8),
      { ghCalls })

    await browser.close()
    browser = null
    const stop2 = await stopHost(host2)
    check('I18', 'Host 2 exits gracefully and browser tabs are closed', stop2.code === 0, stop2)
    const hostFingerprintAfter = fingerprintHost()
    check('I19', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})
    if (args.research) {
      const gitAfter = await gitSnapshot()
      check('R06', 'Research delivery creates no branch, PR, remote, or worktree in the bound repository',
        JSON.stringify(gitBaseline) === JSON.stringify(gitAfter), { before: gitBaseline, after: gitAfter })
    }

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.intake-evidence.v1', task: args.research ? 'Ghost-Hive#18 · T15 + #39 · T32b' : 'Ghost-Hive#18 · T15', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, storeBeforeRestart: store4, storeAfterRestart, research: args.research ? { threadFile: 'issue-thread.json', replyTails: { delivered: researchDelivered?.body.slice(-500) ?? null, published: researchPublished?.body.slice(-500) ?? null }, record: storeAfterRestart.intakes.find(r => r.number === 18)?.researchDeliveries ?? [] } : null }
  } catch (error) {
    exitCode = 1
    if (browser) await browser.screenshot(path.join(shotsDir, 'error.png')).catch(() => {})
    evidence = { schema: 'dsh-ghost-hive.intake-evidence.v1', task: 'Ghost-Hive#18 · T15', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-intake-${runId}`, `hive-intake-${runId}-reopen`]) {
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
