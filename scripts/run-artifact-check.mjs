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
import { dependencyContentDigest } from '../plugin/dsh-ghost-hive/lib/artifact-dependency.js'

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
  const out = { out: path.join(REPO, 'docs/evidence/artifact'), keepTemp: false }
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
  const child = spawn(NODE, [CLI, '--profile', 'hive-artifact', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-artifact-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-artifact')
  const overlayPath = path.join(temp, 'intake.overlay.yml')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-artifact',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')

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
    const scenarioFile = path.join(temp, 'gh-scenario.json')
    const contractPath = path.join(alphaDir, 'contracts', 'hive-plan.json')
    const substantive90 = ['## 上游交付', '- 提供 hive-plan-contract 1.2.0', '- 导出 planReadiness', '- 保持只读'].join('\n')
    // Digest of the substantive issue content: the declaration line is excluded, so it can be
    // computed before the declaration is published and stays stable when only the declaration changes.
    const contentDigest = dependencyContentDigest({ title: '前置契约单', body: substantive90 })
    const writeContract = (overrides = {}) => {
      const manifest = { name: 'hive-plan-contract', version: '1.2.0', exports: ['planReadiness'], sourceContentDigest: contentDigest, ...overrides }
      fs.mkdirSync(path.dirname(contractPath), { recursive: true })
      fs.writeFileSync(contractPath, JSON.stringify(manifest, null, 2) + '\n')
      return { manifest, digest: sha256File(contractPath) }
    }
    // Order: substantive issue content -> artifact file -> Hive-Artifact declaration.
    const produced = writeContract()
    const declaration = expires => 'Hive-Artifact: name=hive-plan-contract path=contracts/hive-plan.json digest=sha256:' + produced.digest + ' evidence=https://github.com/acme-org/service-alpha/actions/runs/9001' + (expires ? ' expires=' + expires : '')
    const node = (number, state, title) => ({ number, state, title, url: 'https://github.com/acme-org/service-alpha/issues/' + number })
    const issue = (number, title, state, body, { subIssues = [], blockedBy = [], labels = [] } = {}) => ({
      number, title, state, body,
      labels: labels.map(name => ({ name })),
      url: 'https://github.com/acme-org/service-alpha/issues/' + number,
      author: { login: 'ghost233' },
      updatedAt: '2026-12-21T10:00:00Z',
      closedAt: state === 'CLOSED' ? '2026-12-20T10:00:00Z' : null,
      parent: null,
      blockedBy: { nodes: blockedBy, totalCount: blockedBy.length },
      subIssues: { nodes: subIssues, totalCount: subIssues.length },
    })
    const requires = number => 'Hive-Requires: acme-org/service-alpha#' + number + ' hive-plan-contract@' + (number === 93 ? '2.0.0' : '1.2.0') + '#planReadiness'
    const current = () => ({
      issues: {
        200: issue(200, '主单 · 产物依赖', 'OPEN', '按产物解除依赖。', { subIssues: [201, 202, 203, 204, 205].map(n => node(n, 'OPEN', '子单 ' + n)) }),
        201: issue(201, '可提前开工', 'OPEN', requires(90), { blockedBy: [node(90, 'OPEN', '前置契约单')] }),
        202: issue(202, '上游仅自测', 'OPEN', requires(91), { blockedBy: [node(91, 'CLOSED', '自测通过无产物')] }),
        203: issue(203, '过期产物', 'OPEN', requires(92), { blockedBy: [node(92, 'OPEN', '实质内容已变化')] }),
        204: issue(204, '版本不足', 'OPEN', requires(93), { blockedBy: [node(93, 'OPEN', '需要更高版本')] }),
        205: issue(205, '无关单', 'OPEN', '没有前置。'),
        90: issue(90, '前置契约单', 'OPEN', substantive90 + '\n\n' + declaration('2026-12-01T00:00:00Z')),
        91: issue(91, '自测通过无产物', 'CLOSED', '单元测试全部通过，但尚未发布可消费产物。', { labels: ['self-test-passed'] }),
        92: issue(92, '实质内容已变化', 'OPEN', substantive90 + '\n- 新增要求：兼容旧接口\n\n' + declaration('')),
        93: issue(93, '需要更高版本', 'OPEN', substantive90 + '\n\n' + declaration('')),
      },
    })
    const scenario = current()
    const publishScenario = () => fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2) + '\n')
    publishScenario()
    const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-artifact.mjs'), 'utf8')
      .replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
      .replace('__SCENARIO_FILE__', JSON.stringify(scenarioFile))
    fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      order: ['issue substantive content', 'contracts/hive-plan.json', 'Hive-Artifact declaration'],
      artifact: { path: 'contracts/hive-plan.json', manifest: produced.manifest, sha256: produced.digest, contentDigest },
      issues: [
        { ref: 'acme-org/service-alpha#200', note: 'parent with 5 children: expired declaration, self-test only, stale content, low version, unrelated' },
        { ref: 'acme-org/service-alpha#90', note: 'OPEN upstream; declaration initially expired, then republished, then substantive content changes' },
        { ref: 'acme-org/service-alpha#91', note: 'CLOSED upstream, self-test passed, no artifact' },
        { ref: 'acme-org/service-alpha#92', note: 'artifact published, upstream substantive content differs' },
        { ref: 'acme-org/service-alpha#93', note: 'artifact version 1.2.0, downstream needs 2.0.0' },
      ],
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-artifact', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-artifact', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), `${install.stdout}\n${install.stderr}`, { mode: 0o600 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-artifact-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_ALPHA_PATH: alphaDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-artifact-mock"',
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
      '    - id: llm-pi-ai-hive-artifact-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-artifact-mock"',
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

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('P01', 'Isolated DSH Host starts with the merged production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-artifact-${runId}`)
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

    const taken = await sendPrompt(browser, '接管 acme-org/service-alpha#200', '本轮执行清单')
    await browser.screenshot(path.join(shotsDir, '01-artifact-plan.png'))
    const store1 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root1 = store1.intakes.find(r => r.number === 200)
    const item = (store, number) => store.intakes.find(r => r.number === 200).plan.items.find(i => i.number === number)
    const digestProof = dependencyContentDigest({ title: '前置契约单', body: substantive90 + '\n\n' + declaration('') })
    check('P03', 'Takeover shows required version and evidence, keeps an expired contract, self-test-only, stale and low-version items waiting, and leaves an unrelated item ready',
      taken.body.includes('已接管 acme-org/service-alpha#200')
        && taken.body.includes('需要 hive-plan-contract >= 1.2.0')
        && taken.body.includes('证据 https://github.com/acme-org/service-alpha/actions/runs/9001')
        && item(store1, 201).executableScope === 'takeover-blocked'
        && item(store1, 201).dependencyDetails[0].blockers.some(b => b.includes('已过期'))
        && item(store1, 202).executableScope === 'takeover-blocked'
        && item(store1, 202).dependencyDetails[0].state === 'CLOSED'
        && item(store1, 202).dependencyDetails[0].blockers.some(b => b.includes('未声明产物'))
        && item(store1, 203).executableScope === 'takeover-blocked'
        && item(store1, 203).dependencyDetails[0].blockers.some(b => b.includes('证据过期'))
        && item(store1, 204).executableScope === 'takeover-blocked'
        && item(store1, 204).dependencyDetails[0].blockers.some(b => b.includes('版本不足'))
        && item(store1, 205).executableScope === 'ready'
        && store1.intakes.length === 6,
      { scopes: [201, 202, 203, 204, 205].map(n => [n, item(store1, n).executableScope]) })
    check('P03a', 'The content digest is computed before the declaration is published and is unchanged by publishing it',
      digestProof === contentDigest && produced.manifest.sourceContentDigest === contentDigest,
      { contentDigest })

    // Republish the declaration without the expired timestamp: only availability may change.
    scenario.issues[90].body = substantive90 + '\n\n' + declaration('')
    publishScenario()
    const queried = await sendPrompt(browser, '查询 acme-org/service-alpha#200 进度', '依赖复核')
    const store2 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    check('P04', 'Progress query re-checks the same plan: the contract becomes usable while other items stay waiting and the unrelated item stays ready',
      queried.body.includes('依赖复核：检查 4 项，可用 1')
        && item(store2, 201).executableScope === 'ready'
        && item(store2, 201).dependencyDetails[0].artifacts[0].availableVersion === '1.2.0'
        && item(store2, 203).executableScope === 'takeover-blocked'
        && item(store2, 204).executableScope === 'takeover-blocked'
        && item(store2, 205).executableScope === 'ready'
        && store2.intakes.find(r => r.number === 200).activity.length === 2,
      { scopes: [201, 203, 204, 205].map(n => [n, item(store2, n).executableScope]) })

    // A substantive upstream change invalidates the artifact evidence without changing the declaration.
    scenario.issues[90].body = substantive90 + '\n- 新增要求：需要重新发布\n\n' + declaration('')
    publishScenario()
    const requery = await sendPrompt(browser, '查询 acme-org/service-alpha#200 进度', '依赖复核')
    const store3 = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    const root3 = store3.intakes.find(r => r.number === 200)
    check('P05', 'A changed upstream content turns the item back to waiting while plan scope, included set and start intent stay unchanged',
      item(store3, 201).executableScope === 'takeover-blocked'
        && item(store3, 201).dependencyDetails[0].blockers.some(b => b.includes('证据过期'))
        && item(store3, 205).executableScope === 'ready'
        && JSON.stringify(root3.plan.scope) === JSON.stringify(root1.plan.scope)
        && JSON.stringify(root3.plan.items.filter(i => i.included).map(i => i.key).sort()) === JSON.stringify(root1.plan.items.filter(i => i.included).map(i => i.key).sort())
        && JSON.stringify(root3.startIntent) === JSON.stringify(root1.startIntent)
        && root3.activity.length === 3
        && requery.body.includes('依赖复核'),
      { scopes: [201, 205].map(n => [n, item(store3, n).executableScope]) })

    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const issueCalls = ghCalls.filter(c => c.args[0] === 'issue')
    const readNumbers = issueCalls.map(c => Number(c.args[2]))
    check('P06', 'All GitHub CLI calls are read-only, repo-pinned and token-stripped; dependency issues come from the issue graph',
      ghCalls.every(c => !c.hasGhToken && c.ghConfigDir.endsWith('/alice'))
        && issueCalls.every(c => c.args[1] === 'view' && c.args[3] === '--repo' && c.args[4] === 'github.com/acme-org/service-alpha')
        && [90, 91, 92, 93].every(n => readNumbers.includes(n)),
      { readNumbers: [...new Set(readNumbers)].sort((a, b) => a - b) })

    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('P07', 'Host exits gracefully', stop1.code === 0, stop1)

    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String)
    check('P08', 'No execution session was created; only the native main session exists', sessionFiles.length === 1, { sessionFiles })

    const hostFingerprintAfter = fingerprintHost()
    check('P09', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.artifact-evidence.v1', task: 'Ghost-Hive#20 · T17', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, store: store3 }
  } catch (error) {
    exitCode = 1
    if (browser) await browser.screenshot(path.join(shotsDir, 'error.png')).catch(() => {})
    evidence = { schema: 'dsh-ghost-hive.artifact-evidence.v1', task: 'Ghost-Hive#20 · T17', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-artifact-${runId}`, `hive-artifact-${runId}-reopen`]) {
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