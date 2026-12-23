#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #44 (T35): after a trusted
// upstream change, the native progress/change tools join the persisted #42
// settlement with the #30 revision, persist a read-only rework plan and block
// delivery. Uses the real installed DSH Host, native tool pipeline and durable
// stores; only the LLM route and GitHub CLI are local fixtures.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openCapacityBackfill, latestRoundSuperseded } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-downstream-rework'
const ALPHA = 'github.com/acme-org/service-alpha'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence/downstream-rework-host'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitUntil(label, fn, timeoutMs = 25000, intervalMs = 350) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}

async function run(file, args, options = {}) {
  try {
    const result = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60000, ...options })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const result = await run('git', ['-C', dir, ...args])
    if (result.code !== 0) throw new Error(result.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  for (const args of [['add', 'README.md'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', 'https://github.com/acme-org/service-alpha.git'], ['update-ref', 'refs/remotes/origin/dev', 'HEAD'], ['config', 'credential.https://github.com.username', 'alice']]) {
    const result = await run('git', ['-C', dir, ...args])
    if (result.code !== 0) throw new Error(result.stderr)
  }
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  const profile = path.join(dir, '..', 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=' + profile + ' /nonexistent/repo-config/gh auth git-credential'
  const result = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  if (result.code !== 0) throw new Error(result.stderr)
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) entries.push(path.relative(root, full) + '\0' + sha256File(full))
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
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(file => fs.existsSync(path.join(desktop, file))).map(file => sha256File(path.join(desktop, file))),
  }
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  let exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { err += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host ' + label, async () => {
    if (exitInfo) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + out + '\n' + err)
    const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match) { url = match[1].trim(); return true }
    return false
  }, 35000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}

async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

async function createBridge(host, port) {
  const token = new URL(host.url).searchParams.get('token')
  const launch = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
  const cookie = (launch.headers.getSetCookie?.()[0] ?? launch.headers.get('set-cookie') ?? '').split(';')[0]
  if (!cookie) throw new Error('launch token exchange did not return a session cookie')
  return async (route, options = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + '/hive-test' + route, {
      method: options.method ?? 'GET',
      headers: { cookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + text)
    return JSON.parse(text)
  }
}

async function promptSession(bridge, sessionId, text) {
  await bridge('/prompt', { method: 'POST', body: { sessionId, text } })
  await bridge('/wait', { method: 'POST', body: { sessionId, timeoutMs: 90000 } })
}

async function pageText(bridge, sessionId) {
  return JSON.stringify((await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value)
}
async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-downstream-rework-host-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'replan.overlay.yml')
  const ghStateFile = path.join(temp, 'gh-state.json')
  const intakeFile = path.join(temp, 'hive-state', 'intakes.json')
  const executionFile = path.join(temp, 'hive-state', 'executions.json')
  for (const dir of [dshHome, userHome, documents, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome,
    TMPDIR: os.tmpdir(),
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
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-replan.mjs'), 'utf8')
    .replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
    .replace('__GH_STATE_PATH__', JSON.stringify(ghStateFile))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => {
    checks.push({ id, description, pass: Boolean(pass), detail })
    if (!pass) failures.push(id)
  }

  const link = (number, title, state = 'OPEN') => ({ number, title, state })
  const initialIssues = {
    'github.com/acme-org/service-alpha#100': {
      title: '迭代 A', body: '## 迭代 A\n主单正文。',
      subIssues: [link(101, '共享上游'), link(102, 'A 下游'), link(103, 'A 独立')],
    },
    'github.com/acme-org/service-alpha#101': { title: '共享上游', body: '## 要构建什么\n基础正文。' },
    'github.com/acme-org/service-alpha#102': {
      title: 'A 下游',
      body: '## 要构建什么\n下游。\nHive-Requires: acme-org/service-alpha#101 api@1.0.0',
      blockedBy: [link(101, '共享上游')],
    },
    'github.com/acme-org/service-alpha#103': { title: 'A 独立', body: '独立工单。' },
    'github.com/acme-org/service-alpha#130': {
      title: '迭代 B', body: '## 迭代 B\n主单正文。',
      subIssues: [link(101, '共享上游'), link(113, 'B 独立')],
    },
    'github.com/acme-org/service-alpha#113': { title: 'B 独立', body: 'B 独立工单。' },
    'github.com/acme-org/service-alpha#105': { title: '外部新增子单', body: '不应进入计划。' },
  }
  fs.writeFileSync(ghStateFile, JSON.stringify({ issues: initialIssues }, null, 2) + '\n')
  const mutateState = fn => {
    const state = JSON.parse(fs.readFileSync(ghStateFile, 'utf8'))
    fn(state.issues)
    fs.writeFileSync(ghStateFile, JSON.stringify(state, null, 2) + '\n')
  }
  const readStore = () => JSON.parse(fs.readFileSync(intakeFile, 'utf8'))

  let mock = null
  let host1 = null
  let host2 = null
  let host3 = null
  let exitCode = 1
  let evidence
  let stop1 = null
  let stop2 = null
  let stop3 = null
  const rounds = { superseded: null, beforeCapacity: null, capacity: null, afterFresh: null }

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(alphaDir)
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      iterations: ['acme-org/service-alpha#100', 'acme-org/service-alpha#130'],
      shared: 'acme-org/service-alpha#101',
      dependent: 'acme-org/service-alpha#102',
      prompts: [
        '接管 acme-org/service-alpha#100 并开工',
        '接管 acme-org/service-alpha#130 并开工',
        '核对 acme-org/service-alpha#100 外部变更',
        '查询 acme-org/service-alpha#100 进度',
      ],
      note: 'All GitHub traffic goes to the local mutable gh fixture; no real repository is read or written.',
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + install.stderr)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), install.stdout + '\n' + install.stderr, { mode: 0o600 })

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
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', bridgeDir], { cwd: temp, env: hostEnvBase })
    if (bridgeInstall.code !== 0) throw new Error('bridge plugin add failed: ' + bridgeInstall.stdout + bridgeInstall.stderr)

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
      '    provider: "hive-replan-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + q(path.join(temp, 'hive-state')),
      '- insert:',
      '    - id: llm-pi-ai-hive-replan-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-replan-mock"',
      '        displayName: "Hive Replan Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + q('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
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
    check('R01', 'Isolated DSH Host starts with the production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const bridge1 = await createBridge(host1, webPort1)
    const workspaceId = (await bridge1('/workspace', { method: 'POST', body: { path: alphaDir } })).workspaceId
    const mainSession = (await bridge1('/create', { method: 'POST', body: { workspaceId } })).sessionId
    await promptSession(bridge1, mainSession, '帮我创建一个单仓空间 Alpha 单仓空间')
    await promptSession(bridge1, mainSession, '绑定当前默认工作区，开发分支 origin/dev')
    await promptSession(bridge1, mainSession, '接管 acme-org/service-alpha#100 并开工')
    const storeA = readStore()
    const rootA0 = storeA.intakes.find(record => record.number === 100)
    check('R02', 'Iteration A is taken over with a plan of included tickets and explicit start intent',
      Boolean(rootA0) && rootA0.plan.items.filter(item => item.included).length === 4
        && rootA0.plan.items.every(item => item.iterationKey === 'github.com/acme-org/service-alpha#100')
        && storeA.intakes.filter(record => [100, 101, 102, 103].includes(record.number)).every(record => record.startIntent.requested === true),
      { items: rootA0?.plan.items.map(item => item.key) })

    await promptSession(bridge1, mainSession, '接管 acme-org/service-alpha#130 并开工')
    const storeB = readStore()
    const planABefore = JSON.stringify(storeB.intakes.find(record => record.number === 100).plan)
    const planBBefore = JSON.stringify(storeB.intakes.find(record => record.number === 130).plan)
    check('R03', 'Iteration B is taken over separately and shares child 101 without rewriting A',
      storeB.intakes.filter(record => record.number === 101).length === 1
        && JSON.parse(planBBefore).items.some(item => item.key === 'github.com/acme-org/service-alpha#101' && item.iterationKey === 'github.com/acme-org/service-alpha#130')
        && JSON.stringify(storeB.intakes.find(record => record.number === 100).plan) === planABefore,
      {})

    // The shared upstream requirement changes and a new sub-issue appears on GitHub.
    mutateState(issues => {
      const upstream = issues['github.com/acme-org/service-alpha#101']
      upstream.body = upstream.body + '\n新增功能：必须支持导出。'
      upstream.subIssues = [link(105, '外部新增子单')]
    })
    await promptSession(bridge1, mainSession, '核对 acme-org/service-alpha#100 外部变更')
    const storeAfterCheck = readStore()
    const rootA1 = storeAfterCheck.intakes.find(record => record.number === 100)
    const item101A = rootA1.plan.items.find(item => item.key === 'github.com/acme-org/service-alpha#101')
    const item102A = rootA1.plan.items.find(item => item.key === 'github.com/acme-org/service-alpha#102')
    const planBAfter = JSON.stringify(storeAfterCheck.intakes.find(record => record.number === 130).plan)
    check('R04', 'The trusted change invalidates only A: 101 gets a new revision, dependent 102 waits, B keeps every byte',
      item101A.requirementRevision === 2 && item101A.invalidated?.revision === 2
        && item102A.replanBlocked?.[0]?.upstreamKey === 'github.com/acme-org/service-alpha#101'
        && item102A.replanBlocked?.[0]?.requiredRevision === 2
        && item102A.executableScope === 'takeover-blocked'
        && planBAfter === planBBefore,
      { item101A: item101A && { revision: item101A.requirementRevision, invalidated: item101A.invalidated }, item102A: item102A && { scope: item102A.executableScope, blocked: item102A.replanBlocked } })
    check('R05', 'The externally added sub-issue is never added to the plan or the intake table',
      rootA1.plan.items.every(item => item.key !== 'github.com/acme-org/service-alpha#105')
        && storeAfterCheck.intakes.every(record => record.number !== 105),
      { planNumbers: rootA1.plan.items.map(item => item.number) })
    const ghCalls1 = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    check('R06', 'Every GitHub call is read-only and the discussed/new ticket 105 is never read',
      ghCalls1.every(call => !call.hasGhToken && call.ghConfigDir.endsWith('/alice'))
        && ghCalls1.every(call => (call.args[0] === 'issue' && call.args[1] === 'view') || call.args.join(' ') === 'api --hostname github.com user --jq .login')
        && ghCalls1.every(call => call.args[0] !== 'issue' || Number(call.args[2]) !== 105),
      { calls: ghCalls1.length })

    stop1 = await stopHost(host1)
    check('R07', 'Host 1 exits gracefully', stop1.code === 0, stop1)

    // Seed one already-merged downstream result for #102 under requirement revision 1,
    // with a still-usable execution session, so the next trusted change must find it.
    const executionStore1 = openExecutionStore(executionFile)
    const record102 = readStore().intakes.find(record => record.number === 102)
    const acquired102 = executionStore1.acquireSeat({
      space: { id: record102.spaceId },
      intake: record102,
      slot: { slotId: 'slot-rework-102', status: 'granted', spaceId: record102.spaceId, issueKey: 'github.com/acme-org/service-alpha#102' },
    })
    executionStore1.update(acquired102.record.id, next => {
      next.sessionId = 'session-repair-102'
      next.originalSessionId = 'session-original-102'
      next.sessions = [
        { sessionId: 'session-original-102', replaces: null, reason: 'initial' },
        { sessionId: 'session-repair-102', replaces: 'session-original-102', reason: 'user-requested' },
      ]
      next.status = 'active'
      next.deliveries.push({ id: 'round-102-r1', sessionId: 'session-repair-102', requestedAt: '2026-12-21T00:00:00.000Z', acceptedAt: '2026-12-21T00:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: 'github.com/acme-org/service-alpha#100', revision: 1 } })
    })
    const settleStore1 = openIntegrationSettleStore(path.join(temp, 'hive-state', 'integration-settles.json'))
    const settle102 = settleStore1.register({
      spaceId: record102.spaceId,
      issueKey: 'github.com/acme-org/service-alpha#102',
      repoKey: 'github.com/acme-org/service-alpha',
      number: 102,
      integrationMergeId: 'merge-fixture-102',
      iterationId: 'iteration-fixture-100',
      executionPrId: 'pr-fixture-102',
      candidateCommit: 'a'.repeat(40),
      mergeCommit: 'b'.repeat(40),
      branch: 'hive/work/102',
      eventWatermark: null,
    })
    settleStore1.update(settle102.record.id, next => {
      next.status = 'closed'
      next.close = { state: 'closed', closedAt: '2026-12-21T01:00:00.000Z', readBackAt: '2026-12-21T01:00:01.000Z', eventId: '77', actor: 'alice' }
    })

    // Seed an old in-flight round for A and an unrelated round for B on the shared issue.
    const record101 = readStore().intakes.find(record => record.number === 101)
    const acquired = executionStore1.acquireSeat({
      space: { id: record101.spaceId },
      intake: record101,
      slot: { slotId: 'slot-replan-e2e', status: 'granted', spaceId: record101.spaceId, issueKey: 'github.com/acme-org/service-alpha#101' },
    })
    executionStore1.update(acquired.record.id, next => {
      next.deliveries.push({ id: 'round-a-r2', sessionId: null, requestedAt: 't1', acceptedAt: 't1', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: 'github.com/acme-org/service-alpha#100', revision: 2 } })
      next.deliveries.push({ id: 'round-b-r1', sessionId: null, requestedAt: 't2', acceptedAt: 't2', userSeq: 3, turn: 2, endSeq: 4, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: 'github.com/acme-org/service-alpha#130', revision: 1 } })
      next.seats.at(-1).deliveryId = 'round-a-r2'
    })

    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    const bridge2 = await createBridge(host2, webPort2)
    mutateState(issues => {
      const upstream = issues['github.com/acme-org/service-alpha#101']
      upstream.body = upstream.body + '\n必须支持批量导入。'
    })
    await promptSession(bridge2, mainSession, '核对 acme-org/service-alpha#100 外部变更')
    const page2 = await pageText(bridge2, mainSession)
    const executionAfter = openExecutionStore(executionFile).getByIssue('github.com/acme-org/service-alpha', 101)
    rounds.superseded = {
      a: executionAfter.deliveries.find(item => item.id === 'round-a-r2')?.superseded ?? null,
      b: executionAfter.deliveries.find(item => item.id === 'round-b-r1')?.superseded ?? null,
      latestSuperseded: latestRoundSuperseded(executionAfter),
    }
    const rootA2 = readStore().intakes.find(record => record.number === 100)
    check('R08', 'A late round of the old requirement is superseded by plan identity; the other iteration receipt is untouched',
      rounds.superseded.a?.byRevision === 3 && rounds.superseded.b === null && rounds.superseded.latestSuperseded === true
        && rootA2.plan.items.find(item => item.number === 101).requirementRevision === 3
        && rootA2.plan.items.find(item => item.number === 102).replanBlocked?.[0]?.requiredRevision === 3,
      rounds.superseded)

    const reworkFile = path.join(temp, 'hive-state', 'rework.json')
    const reworkRecords = fs.existsSync(reworkFile) ? JSON.parse(fs.readFileSync(reworkFile, 'utf8')).reworks : []
    const rework102 = reworkRecords.find(record => record.downstreamKey === 'github.com/acme-org/service-alpha#102')
    check('R16', 'A merged downstream of the changed upstream is reopened in the plan, keeps the usable session and blocks delivery',
      Boolean(rework102) && rework102.status === 'pending-reopen'
        && rework102.decision === 'reopen-original'
        && rework102.invalidatedEvidence.some(item => item.id === 'settle:' + settle102.record.id)
        && rework102.session?.sessionId === 'session-repair-102' && rework102.session?.reused === true
        && rework102.session?.originalSessionId === 'session-original-102'
        && rework102.reopen?.action === 'reopen-issue',
      rework102 ?? null)
    check('R17', 'The native page reports the read-only rework plan and a blocking delivery gate without any reopen write',
      page2.includes('下游失效返工') && page2.includes('交付门禁：阻止') && page2.includes('待获准正式适配器'),
      { pageTail: page2.slice(-1200) })

    stop2 = await stopHost(host2)
    check('R09', 'Host 2 exits gracefully', stop2.code === 0, stop2)

    // The normal capacity entry over the real durable stores: stale A never runs, B does.
    const intakeStore = openIntakeStore(intakeFile)
    const executionStore2 = openExecutionStore(executionFile)
    const grants = []
    const backfill = openCapacityBackfill({
      intakeStore, executionStore: executionStore2, capacity: 10,
      dispatch: async ({ entry }) => { grants.push(entry.key); return { sessionId: 'fake-' + entry.number, seats: [{ status: 'held' }] } },
    })
    const started = backfill.start()
    // 补位入口在派发前让出一次微任务并重读空间生命周期，派发是异步落地的；
    // 必须在断言前等完全部本轮预约，否则读到的是尚未派发的空列表。
    await Promise.all(started.pending)
    rounds.beforeCapacity = { grants: [...grants], skipped: started.skipped }
    check('R10', 'The normal capacity entry dispatches the unrelated iteration and never the waiting dependent or the superseded round',
      grants.includes('github.com/acme-org/service-alpha#113')
        && !grants.includes('github.com/acme-org/service-alpha#102')
        && !grants.includes('github.com/acme-org/service-alpha#101'),
      { grants: [...grants] })

    // A genuinely fresh A round is the only thing that clears the dependent.
    executionStore2.update(executionStore2.getByIssue('github.com/acme-org/service-alpha', 101).id, next => {
      next.deliveries.push({ id: 'round-a-r3', sessionId: null, requestedAt: 't3', acceptedAt: 't3', userSeq: 5, turn: 3, endSeq: 6, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: 'github.com/acme-org/service-alpha#100', revision: 3 } })
    })
    const webPort3 = await getFreePort()
    host3 = await startHost({ label: '3', cwd: alphaDir, overlayPath, port: webPort3, hostEnv, rawDir })
    const bridge3 = await createBridge(host3, webPort3)
    await promptSession(bridge3, mainSession, '查询 acme-org/service-alpha#100 进度')
    const page3 = await pageText(bridge3, mainSession)
    const storeFinal = readStore()
    const rootAFinal = storeFinal.intakes.find(record => record.number === 100)
    rounds.afterFresh = { pageTail: page3.slice(-800), item102: rootAFinal.plan.items.find(item => item.number === 102) }
    check('R11', 'A fresh round alone does not clear the dependent without verified artifact identity; the query adds no scope',
      rootAFinal.plan.items.find(item => item.number === 102).replanBlocked?.[0]?.requiredRevision === 3
        && rootAFinal.plan.items.every(item => item.number !== 105)
        && rootAFinal.plan.items.length === 4,
      { item102: rootAFinal.plan.items.find(item => item.number === 102) })
    check('R12', 'Restart keeps the replan log, revisions and superseded receipts on disk',
      rootAFinal.replans.length >= 2
        && rootAFinal.replans.at(-1).supersededDeliveries.length >= 0
        && openExecutionStore(executionFile).getByIssue('github.com/acme-org/service-alpha', 101).deliveries.find(item => item.id === 'round-a-r2').superseded?.byRevision === 3,
      { replans: rootAFinal.replans.length })

    stop3 = await stopHost(host3)
    check('R13', 'Host 3 exits gracefully', stop3.code === 0, stop3)
    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(file => String(file).endsWith('.zstd')).map(String)
    check('R14', 'No execution session is created by the Host checks; only the manager session exists', sessionFiles.length === 1, { sessionFiles })
    const ghCallsAll = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    check('R18', 'No GitHub write happened in any Host round', ghCallsAll.every(call => (call.args[0] === 'issue' && call.args[1] === 'view') || call.args.join(' ') === 'api --hostname github.com user --jq .login'), { calls: ghCallsAll.length })
    check('R15', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.downstream-rework-host-evidence.v1',
      task: 'Ghost-Hive#44 · T35',
      runId,
      cliVersion,
      result: exitCode === 0 ? 'pass' : 'fail',
      checks,
      failures,
      rounds,
      storeFinal,
    }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.downstream-rework-host-evidence.v1', task: 'Ghost-Hive#44 · T35', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (host3 && !host3.getExit()) await stopHost(host3)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  evidence.resources = { temp, kept: args.keepTemp, host1Exit: stop1, host2Exit: stop2, host3Exit: stop3 }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
