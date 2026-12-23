#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #28 (T24a): manager-session in-flight scope adjustment.
// Uses the real installed DSH Host, native tool pipeline, native workspace registry and durable storage
// through an isolated web bridge; only the LLM route and GitHub CLI are local fixtures.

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence/inflight-scope'), keepTemp: false }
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
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function waitUntil(label, fn, timeoutMs = 25000, intervalMs = 350) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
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

async function makeRepo(dir, remote = 'https://github.com/acme-org/service-alpha.git') {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture Author'],
    ['config', 'user.email', 'author@example.invalid'],
  ]) {
    const result = await run('git', ['-C', dir, ...args])
    if (result.code !== 0) throw new Error(result.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  for (const args of [
    ['add', 'README.md'],
    ['commit', '-m', 'fixture'],
    ['remote', 'add', 'origin', remote],
    ['update-ref', 'refs/remotes/origin/dev', 'HEAD'],
    ['config', 'credential.https://github.com.username', 'alice'],
  ]) {
    const result = await run('git', ['-C', dir, ...args])
    if (result.code !== 0) throw new Error(result.stderr)
  }
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  const profile = path.join(dir, '..', 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=' + profile + ' /nonexistent/repo-config/gh auth git-credential'
  const result = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
  if (result.code !== 0) throw new Error(result.stderr)
  return { head: (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() }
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
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml']
      .filter(file => fs.existsSync(path.join(desktop, file)))
      .map(file => sha256File(path.join(desktop, file))),
  }
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  const child = spawn(NODE, [CLI, '--profile', 'hive-inflight', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd,
    env: hostEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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
    if (result === 'timeout') {
      host.child.kill('SIGKILL')
      result = await host.exit
    }
  }
  if (fs.existsSync(host.logPath)) {
    fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  }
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
  const temp = path.join(os.tmpdir(), 'ghost-hive-inflight-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-inflight')
  const overlayPath = path.join(temp, 'inflight.overlay.yml')
  for (const dir of [dshHome, userHome, documents, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome,
    TMPDIR: os.tmpdir(),
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-inflight',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }

  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-parent.mjs'), 'utf8').replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => {
    checks.push({ id, description, pass: Boolean(pass), detail })
    if (!pass) failures.push(id)
  }

  let mock = null
  let host1 = null
  let host2 = null
  let exitCode = 1
  let evidence
  let stop1 = null
  let stop2 = null
  const intakeFile = path.join(temp, 'hive-state', 'intakes.json')
  const readStore = () => JSON.parse(fs.readFileSync(intakeFile, 'utf8'))

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(alphaDir)
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alphaDir,
      remote: 'https://github.com/acme-org/service-alpha.git',
      iteration: 'acme-org/service-alpha#100',
      commands: [
        'acme-org/service-alpha#100 追加 acme-org/service-alpha#105',
        'acme-org/service-alpha#100 取消 acme-org/service-alpha#101',
        'acme-org/service-alpha#100 修改 acme-org/service-alpha#102 为 acme-org/service-alpha#106',
        '要不要追加 acme-org/service-alpha#107？',
      ],
      note: 'All GitHub traffic goes to the local fake gh fixture; no real repository is read or written.',
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-inflight', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-inflight', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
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
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', 'hive-inflight', 'add', bridgeDir], { cwd: temp, env: hostEnvBase })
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
      '    provider: "hive-inflight-mock"',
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
      '    - id: llm-pi-ai-hive-inflight-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-inflight-mock"',
      '        displayName: "Hive Inflight Mock"',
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
    check('F01', 'Isolated DSH Host starts with the merged production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const bridge1 = await createBridge(host1, webPort1)
    const workspaceId = (await bridge1('/workspace', { method: 'POST', body: { path: alphaDir } })).workspaceId
    const mainSession = (await bridge1('/create', { method: 'POST', body: { workspaceId } })).sessionId
    await promptSession(bridge1, mainSession, '帮我创建一个单仓空间 Alpha 单仓空间')
    await promptSession(bridge1, mainSession, '绑定当前默认工作区，开发分支 origin/dev')
    await promptSession(bridge1, mainSession, '接管 acme-org/service-alpha#100 并开工')
    const store0 = readStore()
    const root0 = store0.intakes.find(record => record.number === 100)
    check('F02', 'Explicit parent takeover creates the iteration plan and one record per included ticket',
      Boolean(root0) && store0.intakes.length === 3 && root0.plan.items.filter(item => item.included).length === 3
        && store0.intakes.every(record => record.mainSessionId === mainSession)
        && store0.intakes.every(record => record.startIntent.requested === true),
      { numbers: store0.intakes.map(record => record.number).sort((a, b) => a - b), mainSession })

    await promptSession(bridge1, mainSession, 'acme-org/service-alpha#100 追加 acme-org/service-alpha#105')
    const store1 = readStore()
    const root1 = store1.intakes.find(record => record.number === 100)
    const record105 = store1.intakes.find(record => record.number === 105)
    const appendEntry = root1.adjustments?.at(-1)
    check('F03', 'Append adds the requested ticket, records the affected owner and notification intent, and does not ask again',
      appendEntry?.action === 'append'
        && appendEntry.targets[0].key === 'github.com/acme-org/service-alpha#105'
        && Boolean(appendEntry.targets[0].ownerIdentity?.id)
        && appendEntry.notification.intent.length === 1
        && appendEntry.notification.delivered === false
        && appendEntry.notification.deliveryTask === 'T59b/#83'
        && record105?.parentKey === 'github.com/acme-org/service-alpha#100'
        && record105?.scope?.state === 'active'
        && root1.plan.items.find(item => item.number === 105)?.included === true,
      { appendEntry, record105: record105 && { id: record105.id, parentKey: record105.parentKey, scope: record105.scope } })

    await promptSession(bridge1, mainSession, '接管 acme-org/service-alpha#130')
    const storeB = readStore()
    const rootB = storeB.intakes.find(record => record.number === 130)
    const record101Before = storeB.intakes.find(record => record.number === 101)
    const record101BeforeJson = JSON.stringify(record101Before)
    const planBBefore = JSON.stringify(rootB.plan)

    await promptSession(bridge1, mainSession, 'acme-org/service-alpha#100 取消 acme-org/service-alpha#101')
    const store2 = readStore()
    const root2 = store2.intakes.find(record => record.number === 100)
    const record101 = store2.intakes.find(record => record.number === 101)
    const record102 = store2.intakes.find(record => record.number === 102)
    const item101 = root2.plan.items.find(item => item.number === 101)
    const item102 = root2.plan.items.find(item => item.number === 102)
    const cancelEntry = root2.adjustments?.at(-1)
    check('F04', 'Cancel in iteration A marks only its plan item and leaves the record authorized by iteration B byte-identical',
      record101?.id === record101Before.id
        && JSON.stringify(record101) === record101BeforeJson
        && JSON.stringify(store2.intakes.find(record => record.number === 130).plan) === planBBefore
        && record101?.parentKey === 'github.com/acme-org/service-alpha#100'
        && cancelEntry?.recordOutcome === 'deferred'
        && cancelEntry.stillActiveIn.includes('github.com/acme-org/service-alpha#130')
        && item101?.included === false && item101?.cancelled === true && item101?.scopeHistory?.at(-1)?.includedBefore === true
        && item102?.included === true && item102?.cancelled !== true
        && record102?.scope === undefined,
      { record101: record101 && { id: record101.id, parentKey: record101.parentKey, scope: record101.scope }, cancelEntry, item101: item101 && { included: item101.included, cancelled: item101.cancelled } })

    await promptSession(bridge1, mainSession, 'acme-org/service-alpha#130 取消 acme-org/service-alpha#101')
    const store2b = readStore()
    const record101Final = store2b.intakes.find(record => record.number === 101)
    check('F04a', 'After the last authorizing iteration cancels too, the shared record is cancelled without changing its first owner',
      record101Final?.scope?.state === 'cancelled'
        && record101Final?.parentKey === 'github.com/acme-org/service-alpha#100'
        && record101Final?.scope?.ownedBy === 'github.com/acme-org/service-alpha#100'
        && store2b.intakes.find(record => record.number === 130).plan.items.find(item => item.number === 101).cancelled === true,
      { record101: record101Final && { parentKey: record101Final.parentKey, scope: record101Final.scope } })

    await promptSession(bridge1, mainSession, 'acme-org/service-alpha#100 修改 acme-org/service-alpha#102 为 acme-org/service-alpha#106')
    const store3 = readStore()
    const root3 = store3.intakes.find(record => record.number === 100)
    const record102After = store3.intakes.find(record => record.number === 102)
    const record106 = store3.intakes.find(record => record.number === 106)
    const modifyEntry = root3.adjustments?.at(-1)
    check('F05', 'Modify replaces one ticket atomically and links the preserved old record to the new one',
      modifyEntry?.action === 'modify'
        && modifyEntry.from === 'github.com/acme-org/service-alpha#102'
        && modifyEntry.to === 'github.com/acme-org/service-alpha#106'
        && record102After?.scope?.state === 'cancelled'
        && record102After?.scope?.replacementKey === 'github.com/acme-org/service-alpha#106'
        && record102After?.startIntent?.requested === true
        && record106?.scope?.state === 'active'
        && root3.plan.items.find(item => item.number === 102)?.cancelled === true
        && root3.plan.items.find(item => item.number === 106)?.included === true
        && root3.adjustments.length === 3,
      { modifyEntry, record102: record102After && { id: record102After.id, scope: record102After.scope }, record106: record106 && { id: record106.id, scope: record106.scope } })

    const beforeDiscussion = JSON.stringify(store3.intakes)
    await promptSession(bridge1, mainSession, '要不要追加 acme-org/service-alpha#107？')
    const store4 = readStore()
    const ghCalls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const issueCalls = ghCalls.filter(call => call.args[0] === 'issue')
    const readNumbers = issueCalls.map(call => Number(call.args[2]))
    check('F06', 'Discussion wording changes nothing and never reads the discussed ticket', JSON.stringify(store4.intakes) === beforeDiscussion && !readNumbers.includes(107), { readNumbers: readNumbers.sort((a, b) => a - b) })
    check('F07', 'Every GitHub CLI call is read-only, repo-pinned and token-stripped; only explicitly authorized tickets are read',
      ghCalls.every(call => !call.hasGhToken && call.ghConfigDir.endsWith('/alice'))
        && issueCalls.every(call => call.args[1] === 'view' && call.args[3] === '--repo' && call.args[4] === 'github.com/acme-org/service-alpha')
        && ghCalls.every(call => call.args[0] === 'issue' || call.args.join(' ') === 'api --hostname github.com user --jq .login')
        && readNumbers.includes(105) && readNumbers.includes(106) && !readNumbers.includes(107),
      { ghCalls })

    stop1 = await stopHost(host1)
    check('F08', 'Host 1 exits gracefully', stop1.code === 0, stop1)

    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    const bridge2 = await createBridge(host2, webPort2)
    await promptSession(bridge2, mainSession, '查询 acme-org/service-alpha#100 进度')
    const queryPage = await pageText(bridge2, mainSession)
    const store5 = readStore()
    const root5 = store5.intakes.find(record => record.number === 100)
    check('F09', 'Restart preserves the adjusted plan, cancelled records and adjustment log; query only appends activity',
      queryPage.includes('已取消') && queryPage.includes('范围调整') && queryPage.includes('github.com/acme-org/service-alpha#105')
        && root5.adjustments.length === 3
        && root5.plan.items.find(item => item.number === 101)?.cancelled === true
        && store5.intakes.find(record => record.number === 101)?.scope?.state === 'cancelled'
        && root5.activity.at(-1)?.type === 'progress-query',
      { adjustments: root5.adjustments.map(entry => entry.action), activity: root5.activity.map(entry => entry.type), pageTail: queryPage.slice(-1200) })

    const secondSession = (await bridge2('/create', { method: 'POST', body: { workspaceId } })).sessionId
    await promptSession(bridge2, secondSession, 'acme-org/service-alpha#100 追加 acme-org/service-alpha#107')
    const secondPage = await pageText(bridge2, secondSession)
    const store6 = readStore()
    check('F10', 'Another ordinary session cannot adjust the iteration or overwrite the recorded manager session',
      secondPage.includes('总管主会话已记录为') && JSON.stringify(store6.intakes) === JSON.stringify(store5.intakes),
      { pageTail: secondPage.slice(-1200) })

    stop2 = await stopHost(host2)
    check('F11', 'Host 2 exits gracefully', stop2.code === 0, stop2)
    const sessionFiles = fs.readdirSync(path.join(dshHome, 'sessions'), { recursive: true }).filter(file => String(file).endsWith('.zstd')).map(String)
    check('F12', 'No execution session is created; only the manager session and the deliberately created second session exist', sessionFiles.length === 2, { sessionFiles })
    check('F13', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.inflight-scope-evidence.v1',
      task: 'Ghost-Hive#28 · T24a',
      runId,
      cliVersion,
      result: exitCode === 0 ? 'pass' : 'fail',
      checks,
      failures,
      storeBeforeRestart: store4,
      storeAfterRestart: store6,
    }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.inflight-scope-evidence.v1', task: 'Ghost-Hive#28 · T24a', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  evidence.resources = { temp, kept: args.keepTemp, host1Exit: stop1, host2Exit: stop2 }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
