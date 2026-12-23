#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T41 (model inheritance and repository override).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic Git
// checkout, loads local Hive bundles through a temporary --patch overlay, declares two
// synthetic models with different reasoning efforts, and exercises the real native
// session controller, model-selection events and persistence.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-dispatch-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-model-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 22
const SPACE_ID = 'space-dispatch-probe'
const PROVIDER = 'hive-dispatch-mock'
const ASTRA = { provider: PROVIDER, model: 'mock-astra' }
const SOL = { provider: PROVIDER, model: 'mock-sol' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/model'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }
function sha256File(file) { return sha256(fs.readFileSync(file)) }

function hashTree(root) {
  const entries = []
  let totalBytes = 0
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { entries.push(`${rel}\0link\0${fs.readlinkSync(full)}`); continue }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      entries.push(`${rel}\0${stat.size}\0${sha256File(full)}`)
    }
  }
  walk(root)
  return { root, fileCount: entries.length, totalBytes, digest: sha256(entries.join('\n')) }
}

function fingerprintHost() {
  const hostPackage = hashTree(INSTALL_DIR)
  const normalProfile = os.homedir()
  const profileFiles = ['package.json', 'cordis.patch.yml', 'cordis.yml']
    .map(name => path.join(normalProfile, '.dsh/profiles/desktop', name))
    .filter(file => fs.existsSync(file))
    .map(file => ({ file, sha256: sha256File(file), size: fs.statSync(file).size }))
  const resourcesManifest = path.join(RESOURCES, 'package.json')
  return { dshPackage: hostPackage, resourcesManifest: { file: resourcesManifest, sha256: sha256File(resourcesManifest) }, existingDesktopProfileFiles: profileFiles }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitForFile(file, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* partial write */ } }
    await sleep(120)
  }
  throw new Error(`timed out waiting for ${label}: ${file}`)
}

async function waitUntil(label, check, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function api(control, method, pathname, body) {
  const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(180_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error(`control ${method} ${pathname} -> ${response.status}: ${text.slice(0, 1200)}`); error.body = parsed; throw error }
  return parsed
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function git(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# model fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO_NAME}.git`])
  return fs.realpathSync(checkout)
}

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  const startedAt = Date.now()
  let url = null
  let control = null
  await waitUntil('host startup', async () => {
    if (exitInfo !== null) throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stdout}\n${stderr}`)
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?[^\s]*)/); if (match !== null) url = match[1].trim() }
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return url !== null && control !== null
  }, 45_000, 200)
  timeline.push({ at: new Date().toISOString(), step: 'host_ready', detail: { pid: child.pid, url: url.replace(/token=.*/, 'token=<redacted>'), controlPort: control.port, startupMs: Date.now() - startedAt } })
  return { child, exit, getExit: () => exitInfo, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr }
}

async function stopHost(host, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  const startedAt = Date.now()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exit
    timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...killed, forcedKill: true, stopMs: Date.now() - startedAt } })
    return { ...killed, forcedKill: true }
  }
  timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...result, forcedKill: false, stopMs: Date.now() - startedAt } })
  return { ...result, forcedKill: false }
}

function mockRequests(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(entry => entry?.event === 'request')
}

function modelEvents(events) {
  return events.filter(event => event.type === 'model/selection').map(event => ({ seq: event.seq, ...event.data }))
}

function requestHeaders(events) {
  return events.filter(event => event.type === 'request/header').map(event => ({ seq: event.seq, provider: event.data?.header?.config?.provider ?? null, model: event.data?.header?.config?.model ?? null, reasoningEffort: event.data?.header?.config?.reasoningEffort ?? null }))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-model-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-model-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-model-check-')) throw new Error(`unexpected temp path ${temp}`)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, `profiles/${PROFILE}`)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const timeline = []
  const t0 = Date.now()
  const mark = (step, detail) => { timeline.push({ at: new Date().toISOString(), elapsedMs: Date.now() - t0, step, ...(detail === undefined ? {} : { detail }) }); process.stdout.write(`[${Date.now() - t0}ms] ${step}\n`) }
  const checks = []
  const failures = []
  const check = (id, description, expected, actual, pass) => {
    checks.push({ id, description, expected, actual, pass: Boolean(pass) })
    if (!pass) failures.push(id)
  }
  const recordEvidence = (name, value) => {
    fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
    return value
  }

  const mockKey = `probe-${crypto.randomBytes(12).toString('hex')}`
  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    HIVE_DISPATCH_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let exitCode = 1
  let evidence = null
  try {
    mark('run_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const installedManifest = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8'))
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const hostFingerprintBefore = fingerprintHost()
    mark('versions_recorded', { cli: cliVersion, node: nodeVersion })

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error(`profile init failed: ${init.stderr}`)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`
    manifest.dependencies['@local/hive-dispatch-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-dispatch-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-dispatch-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-model-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-dispatch-mock"',
      '    model: "mock-sol"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-dispatch-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-dispatch-probe"',
      '    issueNumber: 22',
      '    issueTitle: "Model inheritance and repository override"',
      '    slotId: "slot-1"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: "acme-org"',
      '    repo: "service"',
      '    remoteUrl: "https://github.com/acme-org/service.git"',
      '- insert:',
      '    - id: llm-pi-ai-hive-dispatch-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-dispatch-mock"',
      '        displayName: "Hive Dispatch Mock"',
      '        apiKeyEnv: "HIVE_DISPATCH_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify(`http://127.0.0.1:${mockReady.port}/v1`),
      '        models:',
      '          - id: "mock-astra"',
      '            name: "Mock Astra"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts:',
      '              off:',
      '              low: low',
      '              high: high',
      '            compat:',
      '              supportsReasoningEffort: true',
      '          - id: "mock-sol"',
      '            name: "Mock Sol"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts:',
      '              off:',
      '              medium: medium',
      '            compat:',
      '              supportsReasoningEffort: true',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const control = host.control

    const getModels = spaceId => api(control, 'GET', `/models${spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : ''}`)
    const configure = body => api(control, 'POST', '/configure', body)
    const getEvents = sessionId => api(control, 'GET', `/events?sessionId=${encodeURIComponent(sessionId)}`)
    const getMain = sessionId => api(control, 'GET', `/main-session?sessionId=${encodeURIComponent(sessionId)}`)
    const waitRecord = (predicate, label, timeoutMs = 90_000) => waitUntil(label, async () => { const record = await api(control, 'GET', '/record'); return predicate(record) ? record : null }, timeoutMs, 300)

    const initial = await getModels()
    recordEvidence('models-initial.json', initial)
    const astraEntry = initial.catalog.find(entry => entry.id === 'mock-astra')
    const solEntry = initial.catalog.find(entry => entry.id === 'mock-sol')
    check('M01', 'Installed DSH Host boots with an isolated profile and advertises two synthetic models with distinct reasoning efforts',
      { cli: installedManifest.version, astra: ['off', 'low', 'high'], sol: ['off', 'medium'] },
      { cli: cliVersion, node: nodeVersion, dshHome, catalog: initial.catalog },
      cliVersion === installedManifest.version && astraEntry?.reasoningEfforts.join(',') === 'off,low,high' && solEntry?.reasoningEfforts.join(',') === 'off,medium')

    const roleDefault = Object.fromEntries(initial.roles.map(row => [row.role, row]))
    recordEvidence('role-defaults.json', roleDefault)
    check('M02', 'A space manager defaults to Astra while repository, execution, review and arbitration default to Sol, all as role defaults rather than explicit configuration',
      { 'space-manager': 'mock-astra', execution: 'mock-sol', 'repo-owner': 'mock-sol', review: 'mock-sol', arbitration: 'mock-sol', source: 'role-default' },
      Object.fromEntries(Object.entries(roleDefault).map(([role, row]) => [role, { model: row.selection?.model ?? null, source: row.source }])),
      roleDefault['space-manager'].selection?.model === 'mock-astra' && ['execution', 'repo-owner', 'review', 'arbitration'].every(role => roleDefault[role].selection?.model === 'mock-sol') && Object.values(roleDefault).every(row => row.source === 'role-default'))

    const main = await api(control, 'POST', '/main-session', { provider: PROVIDER, model: 'mock-astra', reasoningEffort: 'high' })
    recordEvidence('main-session-initial.json', main)
    check('M03', 'The native main Session keeps a user hand-picked model and reasoning effort through the native selector path',
      { selection: { provider: PROVIDER, model: 'mock-astra', reasoningEffort: 'high' }, modelEvents: 1 },
      main,
      main.selection?.model === 'mock-astra' && main.selection?.reasoningEffort === 'high' && main.modelEvents.length === 1)

    // ---- Real registered Hive tools run in this Host: create and bind the space ----
    const promptMain = text => api(control, 'POST', '/prompt', { sessionId: main.sessionId, text })
    const waitMainTurns = count => waitUntil('main turns', async () => { const state = await getMain(main.sessionId); return state.turnEnds >= count ? state : null }, 120_000, 300)
    const pluginState = file => path.join(dshHome, 'data', 'dsh-ghost-hive', file)
    const readPluginJson = file => JSON.parse(fs.readFileSync(pluginState(file), 'utf8'))
    let mainTurns = 0
    const toolTurn = async (text) => { await promptMain(text); mainTurns += 1; return waitMainTurns(mainTurns) }

    const createTurn = await toolTurn('创建一个模型验收空间。 TOOL-CALL hive_create_space {"name":"Model Probe Space"}')
    const spaceId = readPluginJson('spaces.json').spaces[0].id
    const bindTurn = await toolTurn(`把当前工作区绑定到这个空间，使用 dev 分支。 TOOL-CALL hive_bind_workspace {"spaceId":"${spaceId}","workspacePath":${JSON.stringify(checkout)},"devBranch":"dev"}`)
    const boundSpace = readPluginJson('spaces.json').spaces[0]
    recordEvidence('spaces-bound.json', { createTurn, bindTurn, boundSpace })
    check('M04', 'The real Hive tools create and bind the space in this isolated Host, so later model tools act on an owned workspace',
      { spaceId, workspacePath: checkout, bound: true },
      { spaceId, workspaceId: boundSpace.repo?.workspaceId ?? null, workspacePath: boundSpace.repo?.workspacePath ?? null },
      boundSpace.repo?.workspacePath === checkout && createTurn.toolResults.every(result => result.isError === false) && bindTurn.toolResults.every(result => result.isError === false))

    // ---- Positive: a real hive_configure_model sets the global value ----
    const positiveMain = await toolTurn('角色 执行 · 范围 全局 · 模型 hive-dispatch-mock/mock-sol · 强度 medium TOOL-CALL hive_configure_model {"role":"execution","provider":"hive-dispatch-mock","model":"mock-sol","reasoningEffort":"medium"}')
    const positiveSettings = readPluginJson('models.json')
    const positiveCall = positiveMain.toolCalls.find(call => call.name === 'hive_configure_model')
    const positiveResult = positiveMain.toolResults.at(-1)
    recordEvidence('tool-configure-positive.json', { main: positiveMain, settings: positiveSettings })
    check('M05', 'A real registered hive_configure_model call from an explicit user turn writes the global value without switching the main Session',
      { toolCalled: true, isError: false, globalExecution: { model: 'mock-sol', reasoningEffort: 'medium' }, mainSelection: 'mock-astra/high' },
      { toolCalled: Boolean(positiveCall), arguments: positiveCall?.arguments ?? null, result: positiveResult, globalExecution: positiveSettings.global.roles.execution, mainSelection: positiveMain.selection },
      Boolean(positiveCall) && positiveResult?.isError === false && positiveSettings.global.roles.execution?.model === 'mock-sol' && positiveSettings.global.roles.execution?.reasoningEffort === 'medium' && positiveMain.selection?.model === 'mock-astra' && positiveMain.selection?.reasoningEffort === 'high')

    // ---- Negative: reported speech is refused by the same real tool ----
    const reportedMain = await toolTurn('他原话是：设置执行模型为 fixture/model-a。 TOOL-CALL hive_configure_model {"role":"execution","provider":"hive-dispatch-mock","model":"mock-astra","reasoningEffort":"high"}')
    const shortRouteMain = await toolTurn('角色 执行 · 范围 全局 · 模型 hive-dispatch-mock/mock-sol · 强度 medium TOOL-CALL hive_configure_model {"role":"execution","provider":"other-provider","model":"mock-sol","reasoningEffort":"medium"}')
    const reportedSettings = readPluginJson('models.json')
    const reportedResult = reportedMain.toolResults.at(-1)
    recordEvidence('tool-configure-reported.json', { main: reportedMain, settings: reportedSettings })
    recordEvidence('tool-configure-short-route.json', shortRouteMain)
    check('M06', 'Reported speech that mentions model settings is refused and leaves the stored configuration unchanged',
      { isError: true, globalExecution: { model: 'mock-sol', reasoningEffort: 'medium' } },
      { toolCalls: reportedMain.toolCalls.map(call => call.name), result: reportedResult, globalExecution: reportedSettings.global.roles.execution },
      reportedResult?.isError === true && reportedSettings.global.roles.execution?.model === 'mock-sol' && reportedSettings.global.roles.execution?.reasoningEffort === 'medium')

    // ---- Negative: wording and scope must agree ----
    const mismatchMain = await toolTurn(`角色 执行 · 范围 全局 · 模型 hive-dispatch-mock/mock-astra · 强度 high TOOL-CALL hive_configure_model {"role":"execution","spaceId":"${spaceId}","provider":"hive-dispatch-mock","model":"mock-astra","reasoningEffort":"high"}`)
    const mismatchSettings = readPluginJson('models.json')
    const mismatchResult = mismatchMain.toolResults.at(-1)
    recordEvidence('tool-configure-mismatch.json', { main: mismatchMain, settings: mismatchSettings })
    check('M07', 'A call whose scope does not match the wording is refused before writing: global wording cannot create a repository override',
      { isError: true, repository: null },
      { result: mismatchResult, repository: mismatchSettings.repositories[spaceId] ?? null },
      mismatchResult?.isError === true && /仓库/.test(mismatchResult?.text ?? '') && mismatchSettings.repositories[spaceId] === undefined)

    // ---- Global default reaches a follower execution Session ----
    const afterGlobal = await getModels(spaceId)
    recordEvidence('models-after-global.json', afterGlobal)
    const requestsBefore = mockRequests(mockLog).length
    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-1', slotId: 'slot-1', instruction: 'MODEL-ONE：按全局默认执行。' })
    const first = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-1')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'delivery-1 settled')
    const firstEvents = await getEvents(first.sessionId)
    const firstRequests = mockRequests(mockLog).slice(requestsBefore)
    recordEvidence('dispatch-global.json', { record: first, modelEvents: modelEvents(firstEvents), requestHeaders: requestHeaders(firstEvents), mockRequests: firstRequests })
    check('M08', 'The global execution value reaches the following execution Session: the new native Session records that model and effort before its first request',
      { source: 'global', model: 'mock-sol', reasoningEffort: 'medium', selectionEvent: true, requestModel: 'mock-sol' },
      { source: first.model?.source, selection: first.model?.selection, modelEvents: modelEvents(firstEvents), headers: requestHeaders(firstEvents), mock: firstRequests.map(entry => ({ model: entry.model, reasoningEffort: entry.reasoningEffort })) },
      first.model?.source === 'global' && first.model?.selection?.model === 'mock-sol' && first.model?.selection?.reasoningEffort === 'medium' && modelEvents(firstEvents).some(event => event.model === 'mock-sol' && event.reasoningEffort === 'medium') && firstRequests.some(entry => entry.model === 'mock-sol'))

    // ---- A repository independent value survives a later global change ----
    const spaceBefore = await getModels(spaceId)
    await toolTurn(`角色 执行 · 范围 本仓 · 模型 hive-dispatch-mock/mock-astra · 强度 low TOOL-CALL hive_configure_model {"role":"execution","spaceId":"${spaceId}","provider":"hive-dispatch-mock","model":"mock-astra","reasoningEffort":"low"}`)
    const offTurn = await toolTurn('角色 执行 · 范围 全局 · 模型 hive-dispatch-mock/mock-sol · 强度 off TOOL-CALL hive_configure_model {"role":"execution","provider":"hive-dispatch-mock","model":"mock-sol","reasoningEffort":"off"}')
    recordEvidence('tool-configure-off.json', offTurn)
    const mixed = await getModels(spaceId)
    recordEvidence('models-mixed.json', { spaceBefore, mixed, settingsFile: readPluginJson('models.json') })
    const executionRow = mixed.roles.find(row => row.role === 'execution')
    check('M09', 'A repository independent value stays fixed when the global value changes, while the global table itself changed',
      { repository: { model: 'mock-astra', reasoningEffort: 'low', source: 'repository' }, global: { model: 'mock-sol', reasoningEffort: 'off' }, mode: 'independent' },
      { repository: executionRow.selection, source: executionRow.source, global: mixed.global.execution, mode: mixed.repository?.mode ?? null },
      executionRow.source === 'repository' && executionRow.selection.model === 'mock-astra' && executionRow.selection.reasoningEffort === 'low' && mixed.global.execution.model === 'mock-sol' && mixed.global.execution.reasoningEffort === 'off' && (mixed.repository?.mode ?? null) === 'independent')

    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-2', slotId: 'slot-2', openNewSession: 'user-requested', instruction: 'MODEL-TWO：仓库独立设置。' })
    const second = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-2')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'delivery-2 settled')
    const secondEvents = await getEvents(second.sessionId)
    recordEvidence('dispatch-repository.json', { record: second, modelEvents: modelEvents(secondEvents), requestHeaders: requestHeaders(secondEvents) })
    check('M10', 'A new execution Session in the overridden repository uses its independent model and effort, not the changed global value',
      { source: 'repository', model: 'mock-astra', reasoningEffort: 'low' },
      { source: second.model?.source, selection: second.model?.selection, headers: requestHeaders(secondEvents) },
      second.model?.source === 'repository' && second.model?.selection?.model === 'mock-astra' && second.model?.selection?.reasoningEffort === 'low' && modelEvents(secondEvents).some(event => event.model === 'mock-astra' && event.reasoningEffort === 'low'))

    // ---- Following the global again picks up the latest global value ----
    await toolTurn(`角色 执行 · 范围 本仓 · 跟随全局 TOOL-CALL hive_configure_model {"role":"execution","spaceId":"${spaceId}","followGlobal":true}`)
    await toolTurn('角色 执行 · 范围 全局 · 模型 hive-dispatch-mock/mock-sol · 强度 medium TOOL-CALL hive_configure_model {"role":"execution","provider":"hive-dispatch-mock","model":"mock-sol","reasoningEffort":"medium"}')
    const following = await getModels(spaceId)
    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-3', slotId: 'slot-3', openNewSession: 'user-requested', instruction: 'MODEL-THREE：重新跟随全局。' })
    const third = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-3')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'delivery-3 settled')
    const thirdEvents = await getEvents(third.sessionId)
    recordEvidence('dispatch-follow.json', { following, record: third, modelEvents: modelEvents(thirdEvents) })
    check('M11', 'Switching the repository back to follow uses the latest global value while its stored independent value stays recorded but inactive',
      { source: 'global', model: 'mock-sol', reasoningEffort: 'medium', storedIndependent: { model: 'mock-astra', reasoningEffort: 'low' } },
      { source: third.model?.source, selection: third.model?.selection, repoMode: following.repository?.mode, storedIndependent: following.repository?.roles?.execution },
      third.model?.source === 'global' && third.model?.selection?.model === 'mock-sol' && third.model?.selection?.reasoningEffort === 'medium' && following.repository?.mode === 'follow' && following.repository?.roles?.execution?.model === 'mock-astra' && following.repository?.roles?.execution?.reasoningEffort === 'low')
    // ---- A failed model application is fixed and continued in the same Session ----
    await api(control, 'POST', '/fail-next-model')
    let failure = null
    try { await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-4', slotId: 'slot-4', openNewSession: 'user-requested', instruction: 'MODEL-FAIL：先失败再修复。' }) } catch (error) { failure = error.message }
    const failedRecord = await api(control, 'GET', '/record')
    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-4', slotId: 'slot-4', instruction: 'MODEL-FAIL：修复后继续。' })
    const recovered = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-4')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'delivery-4 recovered')
    recordEvidence('dispatch-failure-recovery.json', { failure, failedRecord, recovered })
    check('M12', 'A Session created by a failed model application is retried before delivery: the same Session applies the model after the fix and completes its turn',
      { failure: true, failedModelStatus: 'failed', failedSeat: 'held', sameSession: true, recoveredModelStatus: 'applied', delivery: 'observed' },
      { failure, failedModelStatus: failedRecord.model?.status, failedSeat: failedRecord.seats.at(-1)?.status, failedDeliveryId: failedRecord.seats.at(-1)?.deliveryId, failedSessionId: failedRecord.sessionId, recoveredSessionId: recovered.sessionId, recoveredModelStatus: recovered.model?.status, delivery: recovered.deliveries.find(d => d.id === 'delivery-4')?.status },
      failure !== null && failedRecord.model?.status === 'failed' && failedRecord.seats.at(-1)?.status === 'held' && failedRecord.seats.at(-1)?.deliveryId === null && recovered.sessionId === failedRecord.sessionId && recovered.model?.status === 'applied' && recovered.deliveries.find(d => d.id === 'delivery-4')?.status === 'observed')

    const mainAfter = await getMain(main.sessionId)
    recordEvidence('main-session-after.json', mainAfter)
    check('M13', 'Global and repository model changes never switch the native main Session: its hand-picked model and effort are unchanged with no extra model event',
      { selection: { provider: PROVIDER, model: 'mock-astra', reasoningEffort: 'high' }, modelEvents: 1 },
      mainAfter,
      mainAfter.selection?.model === 'mock-astra' && mainAfter.selection?.reasoningEffort === 'high' && mainAfter.modelEvents.length === 1)

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('M14', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true },
      { hostUnchanged, before: hostFingerprintBefore, after: hostFingerprintAfter }, hostUnchanged)

    const hostStop = await stopHost(host, timeline)
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')])
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false }
    }
    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version, node: nodeVersion },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      settings: JSON.parse(fs.readFileSync(path.join(dshHome, 'data', 'dsh-ghost-hive', 'models.json'), 'utf8')),
      mockRequests: mockRequests(mockLog).map(entry => ({ seq: entry.seq, scenario: entry.scenario, authOk: entry.authOk, model: entry.model, reasoningEffort: entry.reasoningEffort, stream: entry.stream, lastUserText: entry.lastUserText })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub with two synthetic model entries; real provider behavior is not covered.',
        'Role defaults are matched by display name against the live catalog; a renamed or duplicated display name stays unresolved and falls back to the Host default.',
        'Only one local Host process, one synthetic Git checkout and its worktrees are used.',
        'The main Session is created through the same native Session controller and selectModel path the Web UI uses; the Web UI itself is not driven.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures } }
    exitCode = 1
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host, timeline).catch(() => {})
    if (mock !== null && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(resolve => mock.once('exit', resolve)), sleep(3000)]) }
    if (evidence !== null) {
      fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
      const summary = evidence.summary ?? { total: 0, passed: 0, failed: [] }
      process.stdout.write(`checks ${summary.passed}/${summary.total}${summary.failed.length ? ` failed: ${summary.failed.join(',')}` : ''}\n`)
      if (evidence.error) process.stdout.write(evidence.error + '\n')
    }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write(`temp kept: ${temp}\n`)
  }
  return exitCode
}

process.exitCode = await main()
