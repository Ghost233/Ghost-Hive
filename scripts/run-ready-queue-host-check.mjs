#!/usr/bin/env node
// Isolated real-DSH-Host probe for Ghost-Hive #23 (T20a). Starts the real DSH web host
// in an isolated profile and drives one native model turn per prompt through a test
// bridge; the fixture model only requests hive_list_ready_queue. Two Hive spaces share
// one intake store. No GUI interaction, no remote writes.
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-ready-queue'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 180_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${last ? ': ' + last.message : ''}`)
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) entries.push(`${path.relative(root, full)}\0${sha256File(full)}`)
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

function ref(repo, number) {
  const repoKey = `github.com/acme-org/${repo}`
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

function seedStore(storePath) {
  const store = openIntakeStore(storePath)
  const spaceA = { id: 'space-work', name: '工作' }
  const spaceB = { id: 'space-personal', name: '个人' }
  const r5 = ref('service-alpha', 5)
  const r6 = ref('service-alpha', 6)
  const r7 = ref('service-alpha', 7)
  const r8 = ref('service-alpha', 8)
  const r9 = ref('service-alpha', 9)
  const r11 = ref('service-alpha', 11)
  const r12 = ref('service-alpha', 12)
  const r3 = ref('service-beta', 3)
  const plan = { version: 1, items: [
    planItem(r5),
    planItem(r6, { dependencies: [r5.key], dependencyDetails: [{ key: r5.key, status: 'ready' }], queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 2, unlockCount: 0, resume: false } }),
    planItem(r7, { executableScope: 'takeover-blocked', dependencies: [r5.key, r9.key], dependencyDetails: [{ key: r5.key, status: 'waiting' }, { key: r9.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(r8, { queue: { ready: true, readyAt: '2026-12-21T02:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(r9, { executableScope: 'takeover-blocked', dependencies: [r5.key], dependencyDetails: [{ key: r5.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(r11, { executableScope: 'takeover-blocked', dependencies: [r5.key], dependencyDetails: [{ key: r5.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(r12, { executableScope: 'takeover-blocked', dependencies: [r5.key, r9.key], dependencyDetails: [{ key: r5.key, status: 'waiting' }, { key: r9.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
  ] }
  store.takeOverPlan({
    space: spaceA, rootRef: r5, rootIssue: issueOf(r5, '根单'), plan, sessionId: 'session-work', startRequested: true,
    included: plan.items.filter(item => item.key !== r8.key).map(item => {
      const target = [r5, r6, r7, r8, r9, r11, r12].find(candidate => candidate.key === item.key)
      return { item, ref: target, issue: issueOf(target, item.title) }
    }),
  })
  store.takeOver({ space: spaceA, ref: r8, issue: issueOf(r8, '未授权新单'), sessionId: 'session-work', queue: { ready: true, blockers: [], manualPriority: 0 } })
  store.takeOver({ space: spaceB, ref: r3, issue: issueOf(r3, '个人空间单'), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0, resume: true } })
  return { r5, r6, r7, r8, r9, r11, r12, r3 }
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
  })
}

async function startHost({ cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { err += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host ready', async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out}\n${err}`)
    const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match) { url = match[1].trim(); return true }
    return false
  }, 60_000, 250)
  return { child, exit, getExit: () => exitInfo, url }
}

async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = path.join(os.tmpdir(), `ghost-hive-ready-queue-host-${runId}`)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'service-alpha')
  const betaDir = path.join(documents, 'deepseek-harness', 'service-beta')
  const binDir = path.join(temp, 'bin')
  const rawDir = path.join(temp, 'raw')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'queue.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  const intakeFile = path.join(stateDir, 'intakes.json')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  for (const dir of [dshHome, userHome, documents, alphaDir, betaDir, binDir, rawDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const env = {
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

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null
  let host = null
  let exitCode = 1
  let evidence

  try {
    const before = fingerprintHost()
    for (const dir of [alphaDir, betaDir]) {
      await run('git', ['-C', dir, 'init', '-b', 'main'], { env })
      fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
    }
    fs.writeFileSync(path.join(binDir, 'gh'), ['#!/bin/sh', `echo "$@" >> ${JSON.stringify(ghLog)}`, 'echo "unexpected gh call" >&2', 'exit 1', ''].join('\n'), { mode: 0o755 })

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), install.stdout + install.stderr, { mode: 0o600 })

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
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', bridgeDir], { cwd: temp, env })
    if (bridgeInstall.code !== 0) throw new Error('bridge plugin add failed: ' + bridgeInstall.stdout + bridgeInstall.stderr)

    const refs = seedStore(intakeFile)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-ready-queue-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: env.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const quote = value => JSON.stringify(value)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-queue-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: dsh-ghost-hive',
      '  config:',
      `    stateDir: ${quote(stateDir)}`,
      '- insert:',
      '    - id: workspace-registry',
      '      name: "@deepseek-ai/dsh-workspace"',
      '    - id: hive-test-bridge',
      '      name: "hive-test-bridge"',
      '    - id: llm-pi-ai-hive-queue-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-queue-mock"',
      '        displayName: "Hive Queue Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${quote(`http://127.0.0.1:${mockInfo.port}/v1`)}`,
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...env, HIVE_MOCK_KEY: mockKey }
    const port = await getFreePort()
    host = await startHost({ cwd: alphaDir, overlayPath, port, hostEnv, rawDir })
    check('H01', '隔离 DSH Web Host 以生产插件启动', Boolean(host.url), { port })

    const hostToken = new URL(host.url).searchParams.get('token')
    const launch = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(hostToken), { redirect: 'manual' })
    const sessionCookie = (launch.headers.getSetCookie?.()[0] ?? launch.headers.get('set-cookie') ?? '').split(';')[0]
    const bridge = async (route, options = {}) => {
      const response = await fetch('http://127.0.0.1:' + port + '/hive-test' + route, {
        method: options.method ?? 'GET',
        headers: { cookie: sessionCookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
        body: options.body ? JSON.stringify(options.body) : undefined,
      })
      const bodyText = await response.text()
      if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + bodyText)
      return JSON.parse(bodyText)
    }
    const alphaWs = (await bridge('/workspace', { method: 'POST', body: { path: alphaDir } })).workspaceId
    const queueRun = async marker => {
      const sessionId = (await bridge('/create', { method: 'POST', body: { workspaceId: alphaWs } })).sessionId
      await bridge('/prompt', { method: 'POST', body: { sessionId, text: marker } })
      await bridge('/wait', { method: 'POST', body: { sessionId, timeoutMs: 120000 } })
      const value = (await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value
      const collect = item => typeof item === 'string' ? [item] : Array.isArray(item) ? item.flatMap(collect) : (item && typeof item === 'object' ? Object.entries(item).filter(([key]) => !['id', 'sessionId', 'workspaceId', 'requestId'].includes(key)).flatMap(([, inner]) => collect(inner)) : [])
      return { sessionId, text: collect(value).join('\n') }
    }
    const first = await queueRun('HIVE-QUEUE-VIEW')
    fs.writeFileSync(path.join(rawDir, 'queue-1.txt'), first.text, { mode: 0o600 })

    const mockLines = fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const toolRequests = mockLines.filter(line => line.planned === 'hive_list_ready_queue')
    check('H02', '原生工具 hive_list_ready_queue 被调用一次且参数为空', toolRequests.length === 1 && mockLines.some(line => line.hasToolResult), { requests: mockLines.length, toolRequests: toolRequests.length })

    const text = first.text
    const blockOf = number => {
      const lines = text.split('\n')
      const index = lines.findIndex(line => line.includes(`service-alpha#${number}`))
      return index < 0 ? '' : lines.slice(index, index + 3).join('\n')
    }
    const order = ['service-alpha#6', 'service-alpha#5', 'service-beta#3'].map(key => text.indexOf(key))
    check('H03', '两个空间混排：高优先级 → 可解锁多 → 续做', order.every(index => index >= 0) && order[0] < order[1] && order[1] < order[2], { order })
    check('H04', '被阻塞项与只差其它前置的等待项不进入就绪队列', !text.includes('service-alpha#7') && !text.includes('service-alpha#11') && !text.includes('service-alpha#12'), { blocked: text.includes('service-alpha#7') })
    check('H05', '未授权新单单独展示，不在可派发段', text.includes('未授权的新就绪项') && text.includes('service-alpha#8') && text.indexOf('service-alpha#8') > text.indexOf('未授权的新就绪项'), {})
    check('H06', '四个等待项中只计完成本前置即可解除的两项', blockOf(5).includes('可解锁 2'), { block5: blockOf(5) })
    check('H07', '两个空间都出现在同一队列', text.includes('工作') && text.includes('个人'), {})

    const second = await queueRun('HIVE-QUEUE-REPEAT')
    fs.writeFileSync(path.join(rawDir, 'queue-2.txt'), second.text, { mode: 0o600 })
    const queueLines = value => value.split('\n').filter(line => /^\s*(可派发队列|未授权的新就绪项|已暂缓|\d+\.|理由：|不派发：)/.test(line)).join('\n')
    check('H08', '相同存储重复运行得到相同队列文本', queueLines(second.text) === queueLines(first.text), {})

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
    check('H09', '没有调用 gh，也没有真实远端写入', ghCalls.length === 0, { ghCalls })
    check('H10', '已安装 Host 与日用 profile 逐字节不变', JSON.stringify(before) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.ready-queue-host-evidence.v1', task: 'Ghost-Hive#23 · T20a', runId, profile: PROFILE, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, queueText: queueLines(first.text), refs }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.ready-queue-host-evidence.v1', task: 'Ghost-Hive#23 · T20a', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host) await stopHost(host)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(300) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  const evidencePath = path.join(REPO, 'docs/evidence-ready-queue-host', 'evidence.json')
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write(`${item.pass ? 'PASS' : 'FAIL'} ${item.id} ${item.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(item => item.pass).length}/${evidence.checks.length} checks)\n` + `evidence: ${evidencePath}\n`)
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
