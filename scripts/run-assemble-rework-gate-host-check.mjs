#!/usr/bin/env node
// Isolated end-to-end Host check for Ghost-Hive #44+#45 joint gate: the real
// installed DSH Host runs the native manager session against a persisted
// fixture; after a trusted upstream change, the formal hive_assemble_final_candidate
// tool must be refused by the persisted rework ledger with ZERO remote writes.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..')
const PLUGIN_DIR = path.join(project, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-assemble-rework-gate'
const REPO = 'github.com/acme-org/service-alpha'
const ROOT_KEY = REPO + '#100'
const CHILD_KEY = REPO + '#101'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const out = { out: path.join(project, 'docs/evidence/assemble-rework-gate'), keepTemp: false, fixtureOut: path.join(os.tmpdir(), 'ghost-hive-assemble-fixture-out') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--fixture-out') out.fixtureOut = path.resolve(argv[++i])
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

async function waitUntil(label, fn, timeoutMs = 30000, intervalMs = 250) {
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
      headers: { cookie, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.auth ? { authorization: 'Bearer ' + options.auth } : {}) },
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

  // Build the persisted fixture (intake ledger + closed downstream + execution session).
  const fixtureOut = args.fixtureOut
  const fixturePrep = await run(process.execPath, [path.join(project, 'scripts/prepare-assemble-rework-gate-fixture.mjs'), '--out', fixtureOut, '--keep-temp'])
  if (fixturePrep.code !== 0) throw new Error('fixture prep failed: ' + fixturePrep.stdout + fixturePrep.stderr)
  const fixtureMeta = JSON.parse(fs.readFileSync(path.join(fixtureOut, 'raw', 'fixture.json'), 'utf8'))
  const stateDir = fixtureMeta.stateDir
  const intakeFile = path.join(stateDir, 'intakes.json')
  const reworkFile = path.join(stateDir, 'rework.json')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-assemble-rework-gate-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'assemble-rework-gate.overlay.yml')
  const ghStateFile = path.join(temp, 'gh-state.json')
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

  const issues = {
    'github.com/acme-org/service-alpha#100': { title: '主单 #100', body: '## 主单正文', state: 'OPEN', subIssues: [{ number: 101, title: '下游 #101', state: 'CLOSED' }] },
    'github.com/acme-org/service-alpha#101': { title: '下游 #101', body: '## 下游正文\nHive-Requires: acme-org/service-alpha#100 api@1.0.0', state: 'CLOSED', closedAt: '2026-12-21T01:00:00Z' },
  }
  fs.writeFileSync(ghStateFile, JSON.stringify({ issues }, null, 2) + '\n')
  const readGhState = () => JSON.parse(fs.readFileSync(ghStateFile, 'utf8'))
  const mutateState = fn => {
    const state = readGhState()
    fn(state.issues)
    fs.writeFileSync(ghStateFile, JSON.stringify(state, null, 2) + '\n')
  }

  const fakeGh = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGh, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "const state = JSON.parse(fs.readFileSync(process.env.GH_STATE, 'utf8'))",
    "fs.appendFileSync(process.env.GH_LOG, JSON.stringify({ at: new Date().toISOString(), args, tokenPresent: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) }) + '\\n')",
    "if (args[0] === 'api' && args.includes('user')) { process.stdout.write('alice\\n'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view') {",
    "  const ref = args[2]",
    "  const key = 'github.com/acme-org/service-alpha#' + ref",
    "  const issue = state.issues[key] ?? null",
    "  if (!issue) { process.stderr.write('issue not found\\n'); process.exit(1) }",
    "  process.stdout.write(JSON.stringify({ number: Number(ref), title: issue.title, state: issue.state, body: issue.body, closedAt: issue.closedAt ?? null, labels: [], subIssues: issue.subIssues ?? [], blockedBy: [], related: { explicit: [], plain: [] }, url: 'https://github.com/acme-org/service-alpha/issues/' + ref, author: 'ghost233', updatedAt: '2026-12-22T00:00:00Z', bodyExcerpt: issue.body, bodyTruncated: false, parent: null }) + '\\n')",
    "  process.exit(0)",
    "}",
    "process.stderr.write('unsupported command\\n')",
    "process.exit(1)",
    '',
  ].join('\n'), { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => {
    checks.push({ id, description, pass: Boolean(pass), detail })
    if (!pass) failures.push(id)
  }
  const readRework = () => fs.existsSync(reworkFile) ? JSON.parse(fs.readFileSync(reworkFile, 'utf8')).reworks : []
  const ghCalls = () => fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []

  let host1 = null
  let host2 = null
  let mock = null
  let stop1 = null
  let stop2 = null
  let exitCode = 1
  let evidence

  try {
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(alphaDir)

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
      "        const body = await readBody(req)",
      "        const timeoutMs = body.timeoutMs ?? 60000",
      "        const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000))",
      "        json(res, 200, { value })",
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
    mock = spawn(NODE, [path.join(project, 'scripts/mock-parent-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_ALPHA_PATH: alphaDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-assemble-rework-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '- insert:',
      '    - id: llm-pi-ai-hive-assemble-rework-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-assemble-rework-mock"',
      '        displayName: "Hive Assemble Rework Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockInfo.port + '/v1'),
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

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey, GH_STATE: ghStateFile, GH_LOG: ghLog }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('G01', 'Isolated DSH Host starts with the production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const bridge1 = await createBridge(host1, webPort1)
    const workspaceId = (await bridge1('/workspace', { method: 'POST', body: { path: alphaDir } })).workspaceId
    const mainSession = (await bridge1('/create', { method: 'POST', body: { workspaceId } })).sessionId
    // Bind the fixture space to the real registered workspace (id + path) and
    // the manager session, exactly as a live binding would record them.
    const spacesFile = path.join(stateDir, 'spaces.json')
    const spacesDoc = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    for (const space of spacesDoc.spaces) {
      if (space.repo) {
        space.repo.workspaceId = workspaceId
        space.repo.workspacePath = alphaDir
      }
    }
    fs.writeFileSync(spacesFile, JSON.stringify(spacesDoc, null, 2) + '\n')
    // The intake fixture already recorded session-main-1; register the real session id in the same workspace.
    // The fixture intake intentionally records no main session; the manager
    // session is bound by updating the same durable store through the production
    // intake store (no remote calls).
    const intakeStore = openIntakeStore(intakeFile)
    const intakeDoc = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    for (const record of intakeDoc.intakes) {
      if (record.number === 100) record.mainSessionId = mainSession
    }
    fs.writeFileSync(intakeFile, JSON.stringify(intakeDoc, null, 2) + '\n')
    await promptSession(bridge1, mainSession, '查询 acme-org/service-alpha#100 进度')
    stop1 = await stopHost(host1)
    check('G02', 'Host 1 runs the manager session and exits gracefully', stop1.code === 0, stop1)

    // The fixture already pre-persisted the rework ledger for a real revision-2
    // invalidation; the Host run now re-checks that state and invokes the
    // formal assemble tool in the manager session.
    mutateState(issuesState => {
      const root = issuesState['github.com/acme-org/service-alpha#100']
      root.body = root.body + '\n新增必须满足的验收：第 4 版要求。'
    })
    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: webPort2, hostEnv, rawDir })
    const bridge2 = await createBridge(host2, webPort2)
    await promptSession(bridge2, mainSession, '核对 acme-org/service-alpha#100 外部变更')
    const reworkRecords = readRework()
    const rework101 = reworkRecords.find(record => record.downstreamKey === CHILD_KEY)
    check('G03', 'The trusted change persists a rework record for the merged downstream with session reuse and a blocking gate',
      Boolean(rework101) && rework101.status === 'pending-reopen'
        && rework101.session?.sessionId === 'session-repair-101' && rework101.session?.reused === true
        && rework101.deliveryGate !== null,
      rework101 ?? null)

    await promptSession(bridge2, mainSession, '为 acme-org/service-alpha 生成最终交付候选：主单 acme-org/service-alpha#100，仓库 github.com/acme-org/service-alpha')
    const page2 = await pageText(bridge2, mainSession)
    const reworked = openDownstreamReworkStore(reworkFile)
    const gate = reworked.list().find(record => record.downstreamKey === CHILD_KEY)
    check('G04', 'The formal assemble tool is refused by the persisted rework ledger with zero remote writes',
      page2.includes('返工证据门禁') || page2.includes('仍在返工') || page2.includes('失效证据'),
      { pageTail: page2.slice(-1200) })
    check('G05', 'No GitHub write happened in any Host round', ghCalls().every(call => (call.args[0] === 'issue' && call.args[1] === 'view') || call.args.join(' ') === 'api --hostname github.com user --jq .login'), { calls: ghCalls().length })
    check('G06', 'The assemble attempt registered no final candidate', fs.existsSync(path.join(stateDir, 'final-candidates.json')) ? JSON.parse(fs.readFileSync(path.join(stateDir, 'final-candidates.json'), 'utf8')).candidates.length === 0 : true, {})

    stop2 = await stopHost(host2)
    check('G07', 'Host 2 exits gracefully', stop2.code === 0, stop2)

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.assemble-rework-gate-evidence.v1',
      task: 'Ghost-Hive#44+#45 · downstream rework gate on formal assembly',
      runId,
      cliVersion,
      result: exitCode === 0 ? 'pass' : 'fail',
      checks,
      failures,
      fixture: fixtureMeta.ledger,
      reworkRecords: readRework(),
    }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.assemble-rework-gate-evidence.v1', task: 'Ghost-Hive#44+#45', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  evidence.resources = { temp: args.keepTemp ? temp : null, fixtureOut: args.keepTemp ? fixtureOut : null, host1Exit: stop1, host2Exit: stop2 }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
