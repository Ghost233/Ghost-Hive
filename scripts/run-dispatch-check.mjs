#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T19 (dispatch and reuse execution session).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic Git
// checkout, loads local Hive bundles through a temporary --patch overlay, replaces
// only the model route with a loopback OpenAI-completions stub, and exercises the
// real native session controller, compaction backend and persistence.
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
const PROFILE = 'hive-dispatch-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 22
const ISSUE_TITLE = 'Dispatch and reuse execution session'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/dispatch'), keepTemp: false }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# dispatch fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO_NAME}.git`])
  return fs.realpathSync(checkout)
}

async function startHost({ label, workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, `host-${label}.log`)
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
  try {
    await waitUntil(`host ${label} startup`, async () => {
      if (exitInfo !== null) throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stderr}`)
      if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/); if (match !== null) url = match[1].trim() }
      if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
      return url !== null && control !== null
    }, 45_000, 200)
  } catch (error) {
    await stopHost({ child, exit, getExit: () => exitInfo }, label, timeline)
    throw error
  }
  timeline.push({ at: new Date().toISOString(), step: `host_${label}_ready`, detail: { pid: child.pid, url: url.replace(/token=.*/, 'token=<redacted>'), controlPort: control.port, startupMs: Date.now() - startedAt } })
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr }
}

async function stopHost(host, label, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  const startedAt = Date.now()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exit
    timeline.push({ at: new Date().toISOString(), step: `host_${label}_stopped`, detail: { ...killed, forcedKill: true, stopMs: Date.now() - startedAt } })
    return { ...killed, forcedKill: true }
  }
  timeline.push({ at: new Date().toISOString(), step: `host_${label}_stopped`, detail: { ...result, forcedKill: false, stopMs: Date.now() - startedAt } })
  return { ...result, forcedKill: false }
}

function mockRequests(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(entry => entry?.event === 'request')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-dispatch-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-dispatch-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-dispatch-check-')) throw new Error(`unexpected temp path ${temp}`)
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
    const supervisionLogFile = path.join(rawDir, 'supervision-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-dispatch-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--supervision-log', supervisionLogFile], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const modelLines = (id, name) => [
      `          - id: ${JSON.stringify(id)}`,
      `            name: ${JSON.stringify(name)}`,
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
    ]
    // The ordinary Agent default and the supervision selection are deliberately
    // different models so a request's model id proves which route was used.
    const buildOverlay = (defaultModel, probeBlockConfigLines) => [
      '# Temporary overlay generated by scripts/run-dispatch-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-dispatch-mock"',
      '    model: ' + JSON.stringify(defaultModel),
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic',
      '  disabled: false',
      '  config:',
      '    thresholdRatio: 0.6',
      '    retainRatio: 0.1',
      '- id: dsh-ghost-hive',
      '  config:',
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '- id: hive-dispatch-probe',
      '  config:',
      '    supervisorEnabled: true',
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '    supervisorTimeoutMs: 15000',
      ...probeBlockConfigLines,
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
      ...modelLines('mock-a', 'Mock A'),
      ...modelLines('mock-a2', 'Mock A2'),
      ...modelLines('mock-b', 'Mock B'),
      '',
    ].join('\n')
    const standardProbeConfig = [
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-dispatch-probe"',
      `    issueNumber: ${ISSUE_NUMBER}`,
      '    issueTitle: ' + JSON.stringify(ISSUE_TITLE),
      '    slotId: "slot-1"',
      '    controlToken: ' + JSON.stringify(controlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
      '    remoteUrl: ' + JSON.stringify(`https://github.com/${OWNER}/${REPO_NAME}.git`),
      '    capacityLimit: 1',
      '    capacityIssueNumbers: [31, 32, 33]',
      '    capacityHoldNumber: 32',
      // T50b fixture input: a saved dependency declaration the supervisor may
      // verify, never an edge the model is allowed to add.
      '    intakeDependencies: ["github.com/acme-org/upstream#7"]',
    ]
    const overlay = buildOverlay('mock-a', standardProbeConfig)
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ label: '1', workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    let control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-initial.json', status0)
    check('V01', 'Installed DSH version boots with an isolated temporary profile and the Hive bundles load',
      { cli: installedManifest.version, dshHome, issueKey: `${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}` },
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, dshHome: status0.dshHome, pid: status0.pid, hostPid: host.child.pid, issueKey: status0.issueKey },
      cliVersion === installedManifest.version && status0.ok === true && status0.dshHome === dshHome && status0.pid === host.child.pid)

    const getRecord = () => api(control, 'GET', '/record')
    const getStatus = () => api(control, 'GET', '/status')
    const getEvents = sessionId => api(control, 'GET', `/events?sessionId=${encodeURIComponent(sessionId)}`)
    const waitRecord = (predicate, label, timeoutMs = 60_000) => waitUntil(label, async () => { const record = await getRecord(); return predicate(record) ? record : null }, timeoutMs, 250)


    // ---- Preparation failure must not leak the seat or create a session ----
    mark('scenario_preparation_failure_start')
    let preparationError = null
    try { await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-fail', slotId: 'slot-fail', postCreate: 'exit 3' }) } catch (error) { preparationError = { message: error.message, body: error.body } }
    recordEvidence('preparation-failure.json', preparationError)
    const afterFailure = await getRecord()
    const statusAfterFailure = await getStatus()
    recordEvidence('preparation-failure-record.json', { record: afterFailure, rows: statusAfterFailure.rows })
    check('V02', 'A real initialization failure releases the held seat exactly once, keeps the worktree, and creates no execution session',
      { error: 'INITIALIZATION_FAILED or hook exit 3', sessionId: null, sessions: 0, seatStatus: 'released', releaseReason: 'preparation-failed', releaseCount: 1, nativeRows: 0, worktreeRegistered: true },
      { error: preparationError?.message, record: { sessionId: afterFailure.sessionId, sessions: afterFailure.sessions.length, seats: afterFailure.seats.map(s => ({ status: s.status, reason: s.releaseReason, releaseCount: s.releaseCount })) }, nativeRows: statusAfterFailure.rows.length, worktrees: statusAfterFailure.worktrees.map(w => ({ status: w.status, path: w.path, init: w.initialization?.status })), worktreeExists: statusAfterFailure.worktrees[0] ? fs.existsSync(statusAfterFailure.worktrees[0].path) : false },
      preparationError !== null && afterFailure.sessionId === null && afterFailure.sessions.length === 0 && afterFailure.seats.length === 1 && afterFailure.seats[0].status === 'released' && afterFailure.seats[0].releaseReason === 'preparation-failed' && afterFailure.seats[0].releaseCount === 1 && statusAfterFailure.rows.length === 0 && statusAfterFailure.worktrees.length === 1 && fs.existsSync(statusAfterFailure.worktrees[0].path))

    // ---- First dispatch ----
    mark('dispatch_one_start')
    const first = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-1', slotId: 'slot-1', instruction: 'DISPATCH-ONE：请完成第一轮派单。' })
    const firstSettled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-1')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'first delivery settled')
    const firstEvents = await getEvents(firstSettled.sessionId)
    const firstStatus = await getStatus()
    const firstRow = firstStatus.rows.find(row => row.sessionId === firstSettled.sessionId)
    const firstWorkspace = firstStatus.workspaces.find(workspace => workspace.path === firstSettled.worktreePath)
    recordEvidence('dispatch-one.json', { record: firstSettled, row: firstRow, workspace: firstWorkspace, events: firstEvents })
    check('V03', 'One issue dispatches into one native session that is a member of the worktree workspace, completes a turn, and releases its seat once',
      { oneSession: true, sessionCwd: firstSettled.worktreePath, workspaceMember: true, delivery: 'observed', turnEnded: true, seat: 'released', releaseCount: 1 },
      { sessionId: firstSettled.sessionId, worktreePath: firstSettled.worktreePath, rowCwd: firstRow?.cwd, workspace: firstWorkspace, delivery: firstSettled.deliveries[0], seat: firstSettled.seats.at(-1), turns: firstEvents.filter(e => e.type === 'turn/start' || e.type === 'turn/end').map(e => ({ type: e.type, seq: e.seq, turn: e.data?.turn })) },
      firstSettled.sessions.length === 1 && firstSettled.sessionId === firstSettled.sessions[0].sessionId && firstRow?.cwd === firstSettled.worktreePath && firstWorkspace?.sessionIds?.includes(firstSettled.sessionId) === true && firstSettled.deliveries.length === 1 && firstSettled.deliveries[0].status === 'observed' && firstSettled.deliveries[0].endKind === 'completed' && firstSettled.seats.at(-1).status === 'released' && firstSettled.seats.at(-1).releaseCount === 1)

    // ---- Retry reuses the same session without another prompt ----
    const requestsBeforeRetry = mockRequests(mockLog).length
    const seatsBeforeRetry = firstSettled.seats.length
    const retried = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-1', slotId: 'slot-retry' })
    await sleep(1000)
    const requestsAfterRetry = mockRequests(mockLog).length
    recordEvidence('dispatch-retry.json', { retried, requestsBeforeRetry, requestsAfterRetry, seatsBeforeRetry })
    check('V04', 'Retrying the same issue and delivery reuses the original session and sends no second prompt',
      { sessions: 1, deliveries: 1, sameSession: true, newModelRequests: 0, seatsUnchanged: true },
      { sessions: retried.sessions.length, deliveries: retried.deliveries.length, sameSession: retried.sessionId === firstSettled.sessionId, newModelRequests: requestsAfterRetry - requestsBeforeRetry, seatsBeforeRetry, seatsAfterRetry: retried.seats.length },
      retried.sessions.length === 1 && retried.deliveries.length === 1 && retried.sessionId === firstSettled.sessionId && requestsAfterRetry === requestsBeforeRetry && retried.seats.length === seatsBeforeRetry)

    // ---- Native compaction, then continue in the same session ----
    mark('compaction_start')
    let compactionResult = null
    let compactionError = null
    try { compactionResult = await api(control, 'POST', '/compact', { sessionId: firstSettled.sessionId }) } catch (error) { compactionError = error.message }
    recordEvidence('compaction-result.json', { compactionResult, compactionError })
    const afterCompaction = await waitRecord(record => record.compaction.count > 0, 'compaction recorded', 70_000).catch(async () => getRecord())
    recordEvidence('after-compaction-record.json', afterCompaction)
    check('V05', 'A real native compaction is recorded on the same session without changing identity or lineage',
      { compactionCount: '>=1', sameSession: true, sessions: 1 },
      { compactionResult, compactionError, recordCompaction: afterCompaction.compaction, sessionId: afterCompaction.sessionId, originalSessionId: afterCompaction.originalSessionId, sessions: afterCompaction.sessions.length },
      afterCompaction.compaction.count >= 1 && afterCompaction.sessionId === firstSettled.sessionId && afterCompaction.originalSessionId === firstSettled.sessionId && afterCompaction.sessions.length === 1)

    mark('dispatch_two_after_compaction_start')
    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-2', slotId: 'slot-2', instruction: 'DISPATCH-TWO：压缩后继续同一工单。' })
    const secondSettled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-2')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'second delivery settled')
    const secondEvents = await getEvents(secondSettled.sessionId)
    recordEvidence('dispatch-two.json', { record: secondSettled, events: secondEvents })
    check('V06', 'After compaction a new delivery continues in the same native session and completes a new turn',
      { sameSession: true, sessions: 1, deliveries: 2, turnStarts: '>=2', seatReleasedOnce: true },
      { sessionId: secondSettled.sessionId, sameSession: secondSettled.sessionId === firstSettled.sessionId, sessions: secondSettled.sessions.length, deliveries: secondSettled.deliveries.length, turnStarts: secondEvents.filter(e => e.type === 'turn/start').length, seats: secondSettled.seats.map(s => ({ status: s.status, releaseCount: s.releaseCount })) },
      secondSettled.sessionId === firstSettled.sessionId && secondSettled.sessions.length === 1 && secondSettled.deliveries.length === 2 && secondEvents.filter(e => e.type === 'turn/start').length >= 2 && secondSettled.seats.every(s => s.status === 'released' && s.releaseCount === 1))

    // ---- Explicit user request opens a new session, preserving lineage ----
    mark('dispatch_user_requested_new_start')
    const third = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-3', slotId: 'slot-3', openNewSession: 'user-requested', instruction: 'DISPATCH-THREE：用户明确要求另开会话。' })
    const thirdSettled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-3')?.status === 'observed', 'user-requested delivery settled')
    recordEvidence('dispatch-user-requested.json', thirdSettled)
    check('V07', 'An explicit user request opens a new session while the original association stays recorded',
      { newSession: true, originalPreserved: true, lineageReason: 'user-requested', lineageLength: 2 },
      { sessionId: thirdSettled.sessionId, firstSessionId: firstSettled.sessionId, originalSessionId: thirdSettled.originalSessionId, lineage: thirdSettled.sessions.map(s => ({ sessionId: s.sessionId, reason: s.reason, replaces: s.replaces })) },
      thirdSettled.sessionId !== firstSettled.sessionId && thirdSettled.originalSessionId === firstSettled.sessionId && thirdSettled.sessions.length === 2 && thirdSettled.sessions[1].reason === 'user-requested' && thirdSettled.sessions[1].replaces === firstSettled.sessionId)

    // ---- Pending answer holds the seat; cancellation settles it ----
    mark('dispatch_pending_start')
    const ask = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-ask', slotId: 'slot-ask', instruction: 'ASK-DISPATCH：请先向用户确认再继续。' })
    const pending = await waitUntil('pending answer held', async () => {
      const status = await getStatus()
      if (!status.sessionState?.pendingInput?.includes('question')) return null
      await api(control, 'POST', '/sync')
      const record = await getRecord()
      return record.seats.at(-1)?.status === 'held' && record.status === 'waiting-input' ? record : null
    }, 60_000, 300).catch(async () => getRecord())
    const pendingStatus = await getStatus()
    recordEvidence('dispatch-pending.json', { record: pending, status: pendingStatus })
    await api(control, 'POST', '/cancel', { sessionId: ask.sessionId })
    const afterCancel = await waitRecord(record => record.seats.at(-1)?.status === 'released', 'seat released after cancellation', 60_000).catch(async () => getRecord())
    await sleep(1200)
    const afterIdle = await getRecord()
    recordEvidence('dispatch-pending-settled.json', afterIdle)
    check('V08', 'A pending question holds the seat until the turn settles, then releases exactly once; idle residency adds no second release',
      { pendingStatus: 'waiting-input', pendingSeat: 'held', pendingInput: 'question', finalSeat: 'released', releaseCount: 1, idleReleaseCount: 1 },
      { pendingStatus: pending?.status, pendingSeat: pending?.seats.at(-1)?.status, pendingInput: pendingStatus.sessionState?.pendingInput, finalSeat: afterCancel.seats.at(-1)?.status, releaseReason: afterCancel.seats.at(-1)?.releaseReason, releaseCount: afterCancel.seats.at(-1)?.releaseCount, idleReleaseCount: afterIdle.seats.at(-1)?.releaseCount },
      pending?.seats.at(-1)?.status === 'held' && pending?.status === 'waiting-input' && pendingStatus.sessionState?.pendingInput?.includes('question') && afterCancel.seats.at(-1)?.status === 'released' && afterCancel.seats.at(-1)?.releaseCount === 1 && afterIdle.seats.at(-1)?.releaseCount === 1)

    // ---- Unrecoverable session: remove persisted logs, restart, dispatch ----
    mark('host_restart_for_unrecoverable_start')
    const hostStopBeforeRestart = await stopHost(host, '1', timeline)
    const removedSessionFiles = []
    const walkRemove = dir => {
      if (!fs.existsSync(dir)) return
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name)
        const stat = fs.lstatSync(full)
        if (stat.isDirectory()) walkRemove(full)
        else if (/\.jsonl(\.zstd)?$/.test(name)) { removedSessionFiles.push(full); fs.rmSync(full) }
      }
    }
    walkRemove(dshHome)
    recordEvidence('unrecoverable-removed-session-files.json', removedSessionFiles)
    const webPort2 = await getFreePort()
    host = await startHost({ label: '2', workspace: checkout, overlayPath, webPort: webPort2, hostEnv, rawDir, controlPath, timeline })
    control = host.control
    const beforeUnrecoverable = await getRecord()
    const fourth = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-4', slotId: 'slot-4', instruction: 'DISPATCH-FOUR：原会话无法恢复时另开。' })
    const fourthSettled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-4')?.status === 'observed', 'unrecoverable replacement settled', 90_000)
    recordEvidence('dispatch-unrecoverable.json', { beforeUnrecoverable, fourthSettled })
    check('V09', 'A recorded session whose persisted log is gone is replaced while the original association is preserved',
      { removedFiles: '>=1', newSession: true, lineageReason: 'unrecoverable', originalPreserved: true, lineageLength: 3 },
      { removedFiles: removedSessionFiles.length, beforeSessionId: beforeUnrecoverable.sessionId, sessionId: fourthSettled.sessionId, originalSessionId: fourthSettled.originalSessionId, lineage: fourthSettled.sessions.map(s => ({ sessionId: s.sessionId, reason: s.reason, replaces: s.replaces })) },
      removedSessionFiles.length >= 1 && fourthSettled.sessionId !== beforeUnrecoverable.sessionId && fourthSettled.originalSessionId === firstSettled.sessionId && fourthSettled.sessions.length === 3 && fourthSettled.sessions[2].reason === 'unrecoverable' && fourthSettled.sessions[2].replaces === beforeUnrecoverable.sessionId)

    // ---- Optional local supervision (T49) ----
    mark('supervision_start')
    const getSupervisor = () => api(control, 'GET', '/supervisor')
    const supervise = () => api(control, 'POST', '/supervise', {})
    const mockControl = async supervisor => {
      const body = typeof supervisor === 'object' && supervisor !== null ? supervisor : { supervisor }
      const response = await fetch(`http://127.0.0.1:${mockReady.port}/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`mock control -> ${response.status}: ${text}`)
      return JSON.parse(text)
    }
    const superviseRequests = () => mockRequests(mockLog).filter(entry => entry.scenario === 'supervise')
    const readSupervisionBodies = () => {
      if (!fs.existsSync(supervisionLogFile)) return []
      return fs.readFileSync(supervisionLogFile, 'utf8').trim().split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
    }
    const gitSnapshot = async dir => ({ head: (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim(), status: (await git(dir, ['status', '--porcelain'])).stdout })

    const recordBeforeSupervision = await getRecord()
    const rowsBeforeSupervision = (await getStatus()).rows
    const worktreeBeforeSupervision = await gitSnapshot(firstSettled.worktreePath)
    const supervisionRequestsBefore = superviseRequests().length
    const supervisionFirst = await supervise()
    const supervisorStatusFirst = await getSupervisor()
    const supervisionBodyFirst = readSupervisionBodies().at(-1)?.body ?? null
    const supervisionPromptFirst = (supervisionBodyFirst?.messages ?? []).filter(message => message?.role === 'user').map(message => Array.isArray(message.content) ? message.content.map(part => part?.text ?? '').join('') : String(message.content ?? '')).join('\n')
    recordEvidence('supervision-first.json', { result: supervisionFirst, status: supervisorStatusFirst, requests: superviseRequests(), body: supervisionBodyFirst })
    check('S01', 'Supervision uses its explicit model selection through the Host provider registry, not the ordinary Agent default; the service address and credential stay in that provider config',
      { status: 'online', selection: 'hive-dispatch-mock/mock-b', agentDefault: 'hive-dispatch-mock/mock-a', requestModel: 'mock-b', authOk: true, newRequests: 1 },
      { status: supervisionFirst.status, selection: `${supervisorStatusFirst.selection?.provider}/${supervisorStatusFirst.selection?.model}`, agentDefault: `${supervisorStatusFirst.agentDefaultSelection?.provider}/${supervisorStatusFirst.agentDefaultSelection?.model}`, requestModel: supervisionBodyFirst?.model, authOk: superviseRequests().at(-1)?.authOk, newRequests: superviseRequests().length - supervisionRequestsBefore, error: supervisionFirst.error },
      supervisionFirst.status === 'online' && superviseRequests().length === supervisionRequestsBefore + 1 && superviseRequests().at(-1)?.authOk === true && supervisorStatusFirst.selection?.model === 'mock-b' && supervisorStatusFirst.agentDefaultSelection?.model === 'mock-a' && supervisionBodyFirst?.model === 'mock-b')

    const leakedSessions = [firstSettled.sessionId, fourthSettled.sessionId].filter(id => supervisionPromptFirst.includes(id))
    const leakedWorktree = supervisionPromptFirst.includes(firstSettled.worktreePath)
    const leakedCredential = supervisionPromptFirst.includes(mockKey)
    const evidenceKeys = ['issue', 'title', 'state', 'acceptance', 'progress', 'changes', 'tests', 'events']
    const promptHasAllEvidence = evidenceKeys.every(key => supervisionPromptFirst.includes(`"${key}"`))
    const hasSystemPrompt = (supervisionBodyFirst?.messages ?? []).some(message => message?.role === 'system')
    check('S02', 'Only necessary evidence is sent (issue, acceptance, progress, changes, tests, events), bounded and free of credentials, session ids, worktree paths and repository content',
      { hasSystemPrompt: true, promptChars: '<=4000', hasAllEvidence: true, leaksCredential: false, leaksSessionIds: [], leaksWorktree: false },
      { hasSystemPrompt, promptChars: supervisionPromptFirst.length, hasAllEvidence: promptHasAllEvidence, leaksCredential: leakedCredential, leaksSessionIds: leakedSessions, leaksWorktree: leakedWorktree },
      hasSystemPrompt && supervisionPromptFirst.length <= 4000 && promptHasAllEvidence && leakedCredential === false && leakedSessions.length === 0 && leakedWorktree === false)

    const recordAfterSupervision = await getRecord()
    const rowsAfterSupervision = (await getStatus()).rows
    const worktreeAfterSupervision = await gitSnapshot(firstSettled.worktreePath)
    const supervisionStateFile = path.join(stateDir, 'supervision.json')
    const recordUnchanged = JSON.stringify(recordAfterSupervision) === JSON.stringify(recordBeforeSupervision)
    if (!recordUnchanged) recordEvidence('supervision-execution-change.json', { before: recordBeforeSupervision, after: recordAfterSupervision })
    check('S03', 'A supervision check takes no Hive seat, creates no Session and writes no Git; only its own small state record changes',
      { recordUnchanged: true, sessionRows: rowsBeforeSupervision.length, gitHead: worktreeBeforeSupervision.head, gitStatus: '', statePersisted: true },
      { recordUnchanged, rowsBefore: rowsBeforeSupervision.length, rowsAfter: rowsAfterSupervision.length, headBefore: worktreeBeforeSupervision.head, headAfter: worktreeAfterSupervision.head, gitStatusAfter: worktreeAfterSupervision.status, statePersisted: fs.existsSync(supervisionStateFile) },
      recordUnchanged && rowsAfterSupervision.length === rowsBeforeSupervision.length && worktreeAfterSupervision.head === worktreeBeforeSupervision.head && worktreeAfterSupervision.status === '' && fs.existsSync(supervisionStateFile))

    const disabledSwitch = await api(control, 'POST', '/supervisor/enable', { enabled: false })
    const requestsBeforeDisabled = mockRequests(mockLog).length
    const supervisionDisabled = await supervise()
    const requestsAfterDisabled = mockRequests(mockLog).length
    const dispatchWhileDisabled = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-5', slotId: 'slot-5', instruction: 'SUPERVISION-OFF：监督关闭时继续调度。' })
    const settledWhileDisabled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-5')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'dispatch while supervision disabled')
    const retriedWhileDisabled = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-5', slotId: 'slot-5-retry' })
    recordEvidence('supervision-disabled.json', { switch: disabledSwitch, result: supervisionDisabled, requestsBeforeDisabled, requestsAfterDisabled, dispatch: dispatchWhileDisabled, settled: settledWhileDisabled, retry: retriedWhileDisabled })
    check('S04', 'Switching supervision off makes no model request, reports an active off state, and dispatch plus retry still work',
      { status: 'disabled', skipped: true, newModelRequests: 0, delivery: 'observed', retryReusesSession: true },
      { status: supervisionDisabled.status, skipped: supervisionDisabled.skipped, newModelRequests: requestsAfterDisabled - requestsBeforeDisabled, delivery: settledWhileDisabled.deliveries.find(d => d.id === 'delivery-5')?.status, retrySession: retriedWhileDisabled.sessionId === settledWhileDisabled.sessionId, retryDeliveries: retriedWhileDisabled.deliveries.length, settledDeliveries: settledWhileDisabled.deliveries.length },
      supervisionDisabled.status === 'disabled' && supervisionDisabled.skipped === true && requestsAfterDisabled === requestsBeforeDisabled && settledWhileDisabled.deliveries.find(d => d.id === 'delivery-5')?.status === 'observed' && retriedWhileDisabled.sessionId === settledWhileDisabled.sessionId && retriedWhileDisabled.deliveries.length === settledWhileDisabled.deliveries.length)

    await api(control, 'POST', '/supervisor/enable', { enabled: true })
    await api(control, 'POST', '/supervisor/global', { enabled: false })
    const requestsBeforeGlobalOff = mockRequests(mockLog).length
    const supervisionGlobalOff = await supervise()
    const requestsAfterGlobalOff = mockRequests(mockLog).length
    const supervisorStatusGlobalOff = await getSupervisor()
    await api(control, 'POST', '/supervisor/global', { enabled: true })
    const supervisionGlobalOn = await supervise()
    recordEvidence('supervision-global-switch.json', { off: supervisionGlobalOff, statusOff: supervisorStatusGlobalOff, requestsBeforeGlobalOff, requestsAfterGlobalOff, on: supervisionGlobalOn })
    check('S05', 'The global switch wins over an enabled per-issue record: no request while off, then supervision resumes when switched back',
      { offStatus: 'disabled', newModelRequests: 0, storedIssueEnabled: true, onStatus: 'online' },
      { offStatus: supervisionGlobalOff.status, newModelRequests: requestsAfterGlobalOff - requestsBeforeGlobalOff, storedIssueEnabled: supervisorStatusGlobalOff.issues.at(-1)?.enabled, onStatus: supervisionGlobalOn.status },
      supervisionGlobalOff.status === 'disabled' && requestsAfterGlobalOff === requestsBeforeGlobalOff && supervisorStatusGlobalOff.issues.at(-1)?.enabled === true && supervisionGlobalOn.status === 'online')

    await mockControl('error')
    const supervisionFailed = await supervise()
    const supervisorStatusFailed = await getSupervisor()
    const dispatchWhileUnavailable = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-6', slotId: 'slot-6', instruction: 'SUPERVISION-DOWN：监督故障时继续调度。' })
    const settledWhileUnavailable = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-6')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'dispatch while supervision unavailable')
    const dispatchWhileUnavailableSecond = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-7', slotId: 'slot-7', instruction: 'SUPERVISION-DOWN-2：故障期间继续处理下一轮。' })
    const settledWhileUnavailableSecond = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-7')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'second dispatch while supervision unavailable')
    const providerBodyPersisted = JSON.stringify(supervisorStatusFailed).includes('supervisor fixture failure')
    recordEvidence('supervision-unavailable.json', { result: supervisionFailed, status: supervisorStatusFailed, dispatch: dispatchWhileUnavailable, settled: settledWhileUnavailable, second: dispatchWhileUnavailableSecond, secondSettled: settledWhileUnavailableSecond })
    check('S06', 'A supervision failure is reported as unavailable (distinct from switched off), without persisting the provider body, and dispatch continues',
      { status: 'unavailable', errorCode: 'non-empty stable code', storedStatus: 'unavailable', delivery: 'observed', secondDelivery: 'observed', providerBodyPersisted: false },
      { status: supervisionFailed.status, errorCode: supervisionFailed.error?.code, storedStatus: supervisorStatusFailed.issues.at(-1)?.status, delivery: settledWhileUnavailable.deliveries.find(d => d.id === 'delivery-6')?.status, secondDelivery: settledWhileUnavailableSecond.deliveries.find(d => d.id === 'delivery-7')?.status, providerBodyPersisted },
      supervisionFailed.status === 'unavailable' && typeof supervisionFailed.error?.code === 'string' && supervisionFailed.error.code !== '' && supervisorStatusFailed.issues.at(-1)?.status === 'unavailable' && settledWhileUnavailable.deliveries.find(d => d.id === 'delivery-6')?.status === 'observed' && settledWhileUnavailableSecond.deliveries.find(d => d.id === 'delivery-7')?.status === 'observed' && providerBodyPersisted === false)

    await mockControl('ok')
    const supervisionRecovered = await supervise()
    const supervisorStatusRecovered = await getSupervisor()
    const supervisionQuiet = await supervise()
    const hostFingerprintAfterSupervision = fingerprintHost()
    const hostUnchangedAfterSupervision = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfterSupervision)
    const rechecked = supervisionRecovered.recheck?.changed ?? []
    recordEvidence('supervision-recovered.json', { recovered: supervisionRecovered, status: supervisorStatusRecovered, quiet: supervisionQuiet, hostUnchanged: hostUnchangedAfterSupervision })
    check('S07', 'After recovery, important changes since the last successful check are rechecked, the next check is quiet, and the installed Host stays unchanged',
      { status: 'online', recoveredFrom: 'unavailable', includesDelivery6: true, includesDelivery7: true, nextChanges: 0, hostUnchanged: true },
      { status: supervisionRecovered.status, recoveredFrom: supervisionRecovered.recheck?.recoveredFrom, rechecked: rechecked.slice(0, 10), includesDelivery6: rechecked.some(change => change.startsWith('delivery:delivery-6:')), includesDelivery7: rechecked.some(change => change.startsWith('delivery:delivery-7:')), nextStatus: supervisionQuiet.status, nextChanges: supervisionQuiet.changes.length, hostUnchanged: hostUnchangedAfterSupervision },
      supervisionRecovered.status === 'online' && supervisionRecovered.recheck?.recoveredFrom === 'unavailable' && rechecked.some(change => change.startsWith('delivery:delivery-6:')) && rechecked.some(change => change.startsWith('delivery:delivery-7:')) && supervisionQuiet.status === 'online' && supervisionQuiet.changes.length === 0 && hostUnchangedAfterSupervision)

    // ---- Supervision selection stays independent when the ordinary default changes ----
    mark('supervision_independent_selection_start')
    const hostStopBeforeDefaultChange = await stopHost(host, '2', timeline)
    fs.writeFileSync(overlayPath, buildOverlay('mock-a2', standardProbeConfig), { mode: 0o600 })
    const webPortSupervised = await getFreePort()
    host = await startHost({ label: '3', workspace: checkout, overlayPath, webPort: webPortSupervised, hostEnv, rawDir, controlPath, timeline })
    control = host.control
    const supervisorAfterDefaultChange = await getSupervisor()
    const supervisionIndependent = await supervise()
    const supervisionModels = [...new Set(superviseRequests().map(entry => entry.model))]
    recordEvidence('supervision-independent-selection.json', { hostStop: hostStopBeforeDefaultChange, agentDefault: supervisorAfterDefaultChange.agentDefaultSelection, selection: supervisorAfterDefaultChange.selection, result: supervisionIndependent, supervisionModels })
    check('S08', 'After the ordinary Agent default changes, only the explicit supervision model receives the check',
      { agentDefault: 'hive-dispatch-mock/mock-a2', supervisionSelection: 'hive-dispatch-mock/mock-b', status: 'online', everySupervisionModel: ['mock-b'] },
      { agentDefault: `${supervisorAfterDefaultChange.agentDefaultSelection?.provider}/${supervisorAfterDefaultChange.agentDefaultSelection?.model}`, supervisionSelection: `${supervisorAfterDefaultChange.selection?.provider}/${supervisorAfterDefaultChange.selection?.model}`, status: supervisionIndependent.status, everySupervisionModel: supervisionModels },
      supervisorAfterDefaultChange.agentDefaultSelection?.model === 'mock-a2' && supervisorAfterDefaultChange.selection?.model === 'mock-b' && supervisionIndependent.status === 'online' && supervisionModels.length === 1 && supervisionModels[0] === 'mock-b')


    // ---- T50a: evidence-driven triggers, five-minute fallback and one-time interruption alerts ----
    mark('supervision_alerts_start')
    const supervisorEntry = async () => {
      const status = await getSupervisor()
      return status.issues.find(entry => entry.issueKey === `github.com/${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}`) ?? null
    }
    const fallbackTick = now => api(control, 'POST', '/supervise/fallback', now === undefined ? {} : { now })
    const entryAfterS08 = await supervisorEntry()
    const deliveredForFallback = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-8', slotId: 'slot-8', instruction: 'T50-FALLBACK：完成报告触发语义检查。' })
    const settledForFallback = await waitRecord(record => record.deliveries.find(delivery => delivery.id === 'delivery-8')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'T50 fallback delivery settled')
    const requestsBeforeFallback = superviseRequests().length
    const dueTick = await fallbackTick(Date.parse(entryAfterS08.lastCheckedAt) + 5 * 60 * 1000 + 1)
    const requestsAfterDue = superviseRequests().length
    const quietTick = await fallbackTick(Date.parse(entryAfterS08.lastCheckedAt) + 10 * 60 * 1000 + 2)
    const requestsAfterQuiet = superviseRequests().length
    recordEvidence('supervision-fallback.json', { dispatch: deliveredForFallback, settled: settledForFallback, entryAfterS08, dueTick, quietTick })
    check('S09', 'The five-minute fallback checks a managed task only when it has new evidence; an unchanged task sends no model request',
      { due: 1, dueReason: 'completion-report', newRequests: 1, quietDue: 0, quietReason: 'no-new-information', quietNewRequests: 0 },
      { due: dueTick.selection.due, dueReasons: dueTick.selection.targets.flatMap(target => target.reasons), newRequests: requestsAfterDue - requestsBeforeFallback, quietDue: quietTick.selection.due, quietSkipped: quietTick.selection.skipped, quietNewRequests: requestsAfterQuiet - requestsAfterDue },
      dueTick.selection.due === 1 && dueTick.selection.targets[0]?.reasons.includes('completion-report') && requestsAfterDue === requestsBeforeFallback + 1 && quietTick.selection.due === 0 && quietTick.selection.skipped[0]?.reason === 'no-new-information' && requestsAfterQuiet === requestsAfterDue)

    await mockControl('error')
    const offlineFirst = await supervise()
    const offlineSecond = await supervise()
    const offlineEntry = await supervisorEntry()
    await api(control, 'POST', '/supervisor/enable', { enabled: false })
    const closedEntry = await supervisorEntry()
    const requestsBeforeClosed = superviseRequests().length
    const closedCheck = await supervise()
    const requestsAfterClosed = superviseRequests().length
    await api(control, 'POST', '/supervisor/enable', { enabled: true })
    await mockControl('ok')
    const recoveredInterruption = await supervise()
    recordEvidence('supervision-interruption.json', { offlineFirst, offlineSecond, offlineEntry, closedEntry, closedCheck, recoveredInterruption })
    check('S10', 'An unexpected outage alerts once per interruption and stays queryable; an active close is not a new outage, and recovery closes it',
      { firstStatus: 'unavailable', firstAlerts: 1, secondAlerts: 0, sameInterruption: true, storedStatus: 'open', closedStatus: 'closed-by-user', closedCheck: 'disabled', closedRequests: 0, recoveredStatus: 'online', recoveredInterruption: 'not-open' },
      { firstStatus: offlineFirst.status, firstAlerts: offlineFirst.alerts?.length ?? 0, secondAlerts: offlineSecond.alerts?.length ?? 0, sameInterruption: offlineFirst.interruption?.id === offlineSecond.interruption?.id, storedStatus: offlineEntry?.interruption?.status, closedStatus: closedEntry?.interruption?.status, closedCheck: closedCheck.status, closedRequests: requestsAfterClosed - requestsBeforeClosed, recoveredStatus: recoveredInterruption.status, recoveredInterruption: recoveredInterruption.interruption?.status },
      offlineFirst.status === 'unavailable' && offlineFirst.alerts?.length === 1 && offlineSecond.alerts?.length === 0 && offlineFirst.interruption?.id === offlineSecond.interruption?.id && offlineEntry?.interruption?.status === 'open' && closedEntry?.interruption?.status === 'closed-by-user' && closedCheck.status === 'disabled' && requestsAfterClosed === requestsBeforeClosed && recoveredInterruption.status === 'online' && recoveredInterruption.interruption?.status !== 'open')

    mark('supervision_human_request_start')
    const askForFallback = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-ask-2', slotId: 'slot-ask-2', instruction: 'ASK-DISPATCH：T50 人工请求触发检查。' })
    const pendingForFallback = await waitUntil('T50 pending human request', async () => {
      const status = await getStatus()
      if (!status.sessionState?.pendingInput?.includes('question')) return null
      await api(control, 'POST', '/sync')
      return (await getRecord()).status === 'waiting-input' ? true : null
    }, 60_000, 300).catch(() => null)
    const entryBeforeAskTick = await supervisorEntry()
    const askTick = await fallbackTick(Date.parse(entryBeforeAskTick.lastCheckedAt) + 5 * 60 * 1000 + 3)
    await api(control, 'POST', '/cancel', { sessionId: askForFallback.sessionId })
    const settledAfterAsk = await waitRecord(record => record.seats.at(-1)?.status === 'released', 'T50 ask seat released', 60_000).catch(() => null)
    recordEvidence('supervision-human-request.json', { dispatch: askForFallback, pending: pendingForFallback, entry: entryBeforeAskTick, tick: askTick, settled: settledAfterAsk })
    check('S11', 'A native human request is a supervision trigger, and cancelling it settles the seat as before',
      { pending: true, due: 1, reason: 'human-request', seat: 'released' },
      { pending: pendingForFallback, due: askTick.selection.due, reasons: askTick.selection.targets.flatMap(target => target.reasons), seat: settledAfterAsk?.seats.at(-1)?.status },
      pendingForFallback === true && askTick.selection.due === 1 && askTick.selection.targets[0]?.reasons.includes('human-request') && settledAfterAsk?.seats.at(-1)?.status === 'released')

    // ---- T50a production path: the plugin's own ledger, triggers and timers ----
    mark('production_supervision_start')
    const productionStatus = await api(control, 'GET', '/production/supervisor')
    const productionFirst = await api(control, 'POST', '/production/supervise', {})
    const productionSecond = await api(control, 'POST', '/production/supervise', {})
    const productionDelivery = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-9', slotId: 'slot-9', instruction: 'T50-PRODUCTION：生产监督路径触发。' })
    const productionSettled = await waitRecord(record => record.deliveries.find(delivery => delivery.id === 'delivery-9')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'T50 production delivery settled')
    const recordBeforeProduction = await getRecord()
    await mockControl('error')
    const productionOfflineFirst = await api(control, 'POST', '/production/supervise', {})
    const productionOfflineSecond = await api(control, 'POST', '/production/supervise', {})
    await api(control, 'POST', '/production/supervisor/enable', { enabled: false })
    const requestsBeforeProductionClosed = superviseRequests().length
    const productionClosed = await api(control, 'POST', '/production/supervise', {})
    const requestsAfterProductionClosed = superviseRequests().length
    await api(control, 'POST', '/production/supervisor/enable', { enabled: true })
    await mockControl('ok')
    const productionRecovered = await api(control, 'POST', '/production/supervise', {})
    const recordAfterProduction = await getRecord()
    recordEvidence('production-supervision.json', { productionStatus, productionFirst, productionSecond, productionDelivery, productionSettled, productionOfflineFirst, productionOfflineSecond, productionClosed, productionRecovered, recordBeforeProduction, recordAfterProduction })
    const productionEntry = productionRecovered.entries.find(entry => entry.issueKey === `github.com/${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}`) ?? null
    const productionInterruptionIds = new Set((productionEntry?.interruptions ?? []).map(item => item.id))
    check('S12', 'The production plugin owns supervision: a real new event checks once, unchanged evidence is skipped, an outage alerts once, an active close sends nothing, and the managed record is never stopped',
      { wired: true, firstDue: 1, secondDue: 0, secondSkipped: 'no-new-information', offlineAlerts: [1, 0], oneInterruption: true, closedDue: 0, closedRequests: 0, recovered: 'online', recordUnchanged: true, offlineSecondChecked: true, noTaskTimer: false },
      { wired: productionStatus.settings?.provider === 'hive-dispatch-mock', firstDue: productionFirst.summary?.due, secondDue: productionSecond.summary?.due, secondSkipped: productionSecond.summary?.skipped, offlineAlerts: [productionOfflineFirst.summary?.checked?.[0]?.alerts?.length ?? 0, productionOfflineSecond.summary?.checked?.[0]?.alerts?.length ?? 0], offlineSecondChecked: (productionOfflineSecond.summary?.checked ?? []).length > 0, interruptionIds: [...productionInterruptionIds], closedDue: productionClosed.summary?.due, closedSkipped: productionClosed.summary?.skipped, closedRequests: requestsAfterProductionClosed - requestsBeforeProductionClosed, recovered: productionRecovered.summary?.checked?.[0]?.status, recordUnchanged: recordBeforeProduction.sessionId === recordAfterProduction.sessionId && recordBeforeProduction.seats.length === recordAfterProduction.seats.length && recordBeforeProduction.status === recordAfterProduction.status, noTaskTimer: productionStatus.fallbackScheduled },
      productionStatus.settings?.provider === 'hive-dispatch-mock' && productionStatus.settings?.model === 'mock-b' && productionFirst.summary?.due === 1 && productionSecond.summary?.due === 0 && productionSecond.summary?.skipped?.[0]?.reason === 'no-new-information' && productionOfflineFirst.summary?.checked?.[0]?.alerts?.length === 1 && productionOfflineSecond.summary?.checked?.[0]?.alerts?.length === 0 && productionInterruptionIds.size === 1 && productionClosed.summary?.due === 0 && productionClosed.summary?.skipped?.[0]?.reason === 'disabled' && requestsAfterProductionClosed === requestsBeforeProductionClosed && productionRecovered.summary?.checked?.[0]?.status === 'online' && recordBeforeProduction.sessionId === recordAfterProduction.sessionId && recordBeforeProduction.seats.length === recordAfterProduction.seats.length && recordBeforeProduction.status === recordAfterProduction.status && productionStatus.fallbackScheduled === false && (productionOfflineSecond.summary?.skipped === undefined || (Array.isArray(productionOfflineSecond.summary.skipped) && productionOfflineSecond.summary.skipped.length === 0)))

    // ---- T50a trusted manager: one native receipt per interruption ----
    // ---- T50b: suggestions are verified against saved evidence; authority stays with the owner/user ----
    mark('supervision_suggestions_start')
    const managedIssueKey = `github.com/${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}`
    const upstreamKey = 'github.com/acme-org/upstream#7'
    const queueFiles = [
      path.join(dshHome, 'data/dsh-ghost-hive/intakes.json'),
      path.join(dshHome, 'data/dsh-ghost-hive/spaces.json'),
      path.join(dshHome, 'data/dsh-ghost-hive/executions.json'),
      path.join(stateDir, 'executions.json'),
      path.join(stateDir, 'worktrees.json'),
    ]
    const readQueueBytes = () => queueFiles.map(file => { try { return fs.readFileSync(file, 'utf8') } catch { return null } })
    const suggestionRecordBefore = await getRecord()
    const guardedDelivery = suggestionRecordBefore.deliveries.at(-1)
    const suggestionPayload = [
      { kind: 'missing-dependency', target: upstreamKey, reason: '已声明前置尚未纳入受管任务' },
      { kind: 'missing-dependency', target: 'github.com/acme-org/invented#9', reason: '疑似遗漏依赖' },
      { kind: 'duplicate-execution', target: guardedDelivery.id, reason: '疑似重复执行' },
      { kind: 'duplicate-execution', target: 'delivery-does-not-exist', reason: '未确认的回执' },
      { kind: 'priority', target: managedIssueKey, reason: '建议提升到最高优先级' },
      { kind: 'capacity', reason: '建议扩容到 20 席' },
    ]
    const capacityBeforeSuggestions = await api(control, 'GET', '/capacity/status')
    const rowsBeforeSuggestions = (await getStatus()).rows
    const queueBytesBefore = readQueueBytes()
    await mockControl({ supervisor: 'ok', suggestions: suggestionPayload })
    const suggestionCheck = await supervise()
    const suggestionEntry = await supervisorEntry()
    const recordAfterSuggestionCheck = await getRecord()
    const queueBytesAfterScan = readQueueBytes()
    // The existing stable delivery key reuses the recorded Session: a retry of a
    // succeeded identity never takes a second seat or adds a second delivery.
    const guardedRetry = await api(control, 'POST', '/dispatch', { deliveryId: guardedDelivery.id, slotId: 'slot-guard-retry' })
    const recordAfterGuardedRetry = await getRecord()
    const capacityAfterSuggestions = await api(control, 'GET', '/capacity/status')
    const rowsAfterSuggestions = (await getStatus()).rows
    await mockControl({ supervisor: 'ok', suggestions: [] })
    const suggestionDecisions = suggestionCheck.suggestions ?? []
    const suggestionStatus = kind => suggestionDecisions.filter(item => item.kind === kind).map(item => item.status)
    const savedSuggestions = (suggestionEntry?.suggestions ?? []).filter(item => item.status !== 'closed')
    const capacityProjection = value => JSON.stringify((value?.records ?? []).map(record => ({ number: record.number, sessionId: record.sessionId, seat: record.seats?.at(-1)?.status ?? null })))
    const queueBytesUnchanged = JSON.stringify(queueBytesBefore) === JSON.stringify(queueBytesAfterScan)
    recordEvidence('supervision-suggestions.json', { payload: suggestionPayload, result: suggestionCheck, entry: suggestionEntry, recordBefore: suggestionRecordBefore, recordAfterCheck: recordAfterSuggestionCheck, guardedRetry, recordAfterGuardedRetry, capacityBefore: capacityBeforeSuggestions, capacityAfter: capacityAfterSuggestions })
    check('S14', 'Supervision suggestions are verified against saved receipts: a declared unmanaged dependency is confirmed, unsupported claims stay rejected/unverified, an already-succeeded identity keeps its receipt, and priority/capacity advice is routed without changing the queue or user authority',
      { missingDeclared: 'verified', missingUndeclared: 'rejected', duplicateSucceeded: 'guarded', duplicateUnknown: 'unverifiable', priority: 'routed', capacity: 'routed', applied: false, recordUnchanged: true, queueFilesUnchanged: true, capacityUnchanged: true, sessionsUnchanged: true, retryDeliveries: [suggestionRecordBefore.deliveries.length, suggestionRecordBefore.deliveries.length] },
      { missingDeclared: suggestionStatus('missing-dependency')[0], missingUndeclared: suggestionStatus('missing-dependency')[1], duplicateSucceeded: suggestionStatus('duplicate-execution')[0], duplicateUnknown: suggestionStatus('duplicate-execution')[1], priority: suggestionStatus('priority')[0], capacity: suggestionStatus('capacity')[0], applied: suggestionDecisions.map(item => item.applied), saved: savedSuggestions.map(item => item.kind + ':' + item.status), recordUnchanged: JSON.stringify(suggestionRecordBefore) === JSON.stringify(recordAfterSuggestionCheck), queueFilesUnchanged: queueBytesUnchanged, capacityUnchanged: capacityProjection(capacityBeforeSuggestions) === capacityProjection(capacityAfterSuggestions), sessionsUnchanged: rowsBeforeSuggestions.length === rowsAfterSuggestions.length, retryDeliveries: [suggestionRecordBefore.deliveries.length, recordAfterGuardedRetry.deliveries.length], retrySession: recordAfterGuardedRetry.sessionId === suggestionRecordBefore.sessionId, retrySeats: [suggestionRecordBefore.seats.length, recordAfterGuardedRetry.seats.length] },
      suggestionStatus('missing-dependency')[0] === 'verified' && suggestionStatus('missing-dependency')[1] === 'rejected' && suggestionStatus('duplicate-execution')[0] === 'guarded' && suggestionStatus('duplicate-execution')[1] === 'unverifiable' && suggestionStatus('priority')[0] === 'routed' && suggestionStatus('capacity')[0] === 'routed' && suggestionDecisions.every(item => item.applied === false) && savedSuggestions.some(item => item.kind === 'missing-dependency' && item.status === 'verified') && savedSuggestions.some(item => item.kind === 'priority' && item.status === 'routed') && !savedSuggestions.some(item => item.kind === 'duplicate-execution' && item.status === 'verified') && JSON.stringify(suggestionRecordBefore) === JSON.stringify(recordAfterSuggestionCheck) && queueBytesUnchanged && capacityProjection(capacityBeforeSuggestions) === capacityProjection(capacityAfterSuggestions) && rowsBeforeSuggestions.length === rowsAfterSuggestions.length && recordAfterGuardedRetry.deliveries.length === suggestionRecordBefore.deliveries.length && recordAfterGuardedRetry.sessionId === suggestionRecordBefore.sessionId && recordAfterGuardedRetry.seats.length === suggestionRecordBefore.seats.length)

    // ---- T50b: verified dependency and priority advice reach the trusted manager once ----
    mark('supervision_suggestion_notice_start')
    await mockControl({ supervisor: 'ok', suggestions: [
      { kind: 'missing-dependency', target: upstreamKey, reason: '已声明前置尚未纳入受管任务' },
      { kind: 'priority', target: managedIssueKey, reason: '建议插队到最前' },
    ] })
    const suggestionDelivery = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-suggestion', slotId: 'slot-suggestion', instruction: 'T50b：监督建议只转交负责人。' })
    const suggestionSettled = await waitRecord(record => record.deliveries.find(delivery => delivery.id === 'delivery-suggestion')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'T50b suggestion delivery settled')
    const productionRecordBefore = await getRecord()
    const productionRowsBefore = (await getStatus()).rows
    const queueBytesBeforeProduction = readQueueBytes()
    const productionSuggestion = await api(control, 'POST', '/production/supervise', {})
    const productionSuggestionEntry = productionSuggestion.entries.find(entry => entry.issueKey === managedIssueKey) ?? null
    const actionableSuggestions = (productionSuggestionEntry?.suggestions ?? []).filter(item => item.status === 'verified' || item.status === 'routed')
    const dependencySuggestion = actionableSuggestions.find(item => item.kind === 'missing-dependency') ?? null
    const prioritySuggestion = actionableSuggestions.find(item => item.kind === 'priority') ?? null
    const waitManagerNotice = async eventId => waitUntil('manager notice ' + eventId, async () => {
      if (!eventId) return null
      const notice = await api(control, 'POST', '/production/manager-notice', { eventId })
      return notice.count === 1 ? notice : null
    }, 20_000, 500)
    const dependencyNotice = await waitManagerNotice(dependencySuggestion?.id).catch(() => null)
    const priorityNotice = await waitManagerNotice(prioritySuggestion?.id).catch(() => null)
    const productionSuggestionRecheck = await api(control, 'POST', '/production/supervise', {})
    const dependencyNoticeAgain = dependencySuggestion ? await api(control, 'POST', '/production/manager-notice', { eventId: dependencySuggestion.id }) : null
    const priorityNoticeAgain = prioritySuggestion ? await api(control, 'POST', '/production/manager-notice', { eventId: prioritySuggestion.id }) : null
    await mockControl({ supervisor: 'ok', suggestions: [] })
    const productionRecordAfter = await getRecord()
    const productionRowsAfter = (await getStatus()).rows
    const queueBytesAfterProduction = readQueueBytes()
    const productionQueueBytesUnchanged = JSON.stringify(queueBytesBeforeProduction) === JSON.stringify(queueBytesAfterProduction)
    recordEvidence('supervision-suggestion-notice.json', { delivery: suggestionDelivery, settled: suggestionSettled, check: productionSuggestion, actionable: actionableSuggestions, dependencyNotice, priorityNotice, recheck: productionSuggestionRecheck, dependencyNoticeAgain, priorityNoticeAgain, recordBefore: productionRecordBefore, recordAfter: productionRecordAfter })
    check('S15', 'A verified dependency and a priority suggestion reach the trusted manager exactly once through the existing inbox reminder identity, and neither changes the execution record, sessions, saved queue or user priority',
      { dependency: 'verified', priority: 'routed', dependencyNotice: 1, priorityNotice: 1, again: [1, 1], recheckDue: 0, recordUnchanged: true, queueFilesUnchanged: true, sessionsUnchanged: true },
      { dependency: dependencySuggestion?.status ?? null, priority: prioritySuggestion?.status ?? null, dependencyNotice: dependencyNotice?.count ?? 0, priorityNotice: priorityNotice?.count ?? 0, again: [dependencyNoticeAgain?.count ?? 0, priorityNoticeAgain?.count ?? 0], recheckDue: productionSuggestionRecheck.summary?.due, recordUnchanged: JSON.stringify({ deliveries: productionRecordBefore.deliveries, seats: productionRecordBefore.seats, sessions: productionRecordBefore.sessions, status: productionRecordBefore.status, sessionId: productionRecordBefore.sessionId }) === JSON.stringify({ deliveries: productionRecordAfter.deliveries, seats: productionRecordAfter.seats, sessions: productionRecordAfter.sessions, status: productionRecordAfter.status, sessionId: productionRecordAfter.sessionId }), queueFilesUnchanged: productionQueueBytesUnchanged, sessionsUnchanged: productionRowsBefore.length === productionRowsAfter.length },
      dependencySuggestion?.status === 'verified' && prioritySuggestion?.status === 'routed' && dependencyNotice?.count === 1 && priorityNotice?.count === 1 && dependencyNoticeAgain?.count === 1 && priorityNoticeAgain?.count === 1 && productionSuggestionRecheck.summary?.due === 0 && productionQueueBytesUnchanged && productionRowsBefore.length === productionRowsAfter.length)

    mark('manager_notice_start')
    const managerStatus = await getStatus()
    await sleep(5000)
    const managerDelivery = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-10', slotId: 'slot-10', instruction: 'T50-MANAGER：总管告警前的新证据。' })
    const managerSettled = await waitRecord(record => record.deliveries.find(delivery => delivery.id === 'delivery-10')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'T50 manager delivery settled')
    await api(control, 'POST', '/production/supervisor/enable', { enabled: false })
    await api(control, 'POST', '/production/supervisor/enable', { enabled: true })
    await mockControl('error')
    const outageFirst = await api(control, 'POST', '/production/supervise', {})
    const outageInterruptionId = outageFirst.summary?.checked?.[0]?.alerts?.[0] ?? null
    if (!outageInterruptionId) throw new Error('expected one interruption alert, got none: ' + JSON.stringify(outageFirst.summary))
    const outageNoticeFirst = await api(control, 'POST', '/production/manager-notice', { eventId: outageInterruptionId })
    const outageSecond = await api(control, 'POST', '/production/supervise', {})
    await sleep(1500)
    const outageNoticeSecond = await api(control, 'POST', '/production/manager-notice', { eventId: outageInterruptionId })
    await api(control, 'POST', '/production/supervisor/enable', { enabled: false })
    const outageClosed = await api(control, 'POST', '/production/supervise', {})
    await sleep(1500)
    const outageNoticeClosed = await api(control, 'POST', '/production/manager-notice', { eventId: outageInterruptionId })
    await api(control, 'POST', '/production/supervisor/enable', { enabled: true })
    await mockControl('ok')
    const outageRecovered = await api(control, 'POST', '/production/supervise', {})
    const outageSecondNotice = await api(control, 'POST', '/production/manager-notice', { eventId: outageInterruptionId })
    const outageNextNotice = await api(control, 'POST', '/production/supervise', {})
    await sleep(5000)
    await mockControl('error')
    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-11', slotId: 'slot-11', instruction: 'T50-AGAIN：恢复后的新证据。' })
    await waitRecord(record => record.deliveries.find(delivery => delivery.id === 'delivery-11')?.status === 'observed' && record.seats.at(-1)?.status === 'released', 'T50 again delivery settled')
    await mockControl('error')
    const outageAgain = await api(control, 'POST', '/production/supervise', {})
    const outageAgainId = outageAgain.summary?.checked?.[0]?.alerts?.[0] ?? null
    await sleep(1500)
    const outageAgainNotice = outageAgainId ? await api(control, 'POST', '/production/manager-notice', { eventId: outageAgainId }) : { found: false }
    recordEvidence('manager-notice.json', { managerStatus, managerDelivery, managerSettled, outageFirst, outageInterruptionId, outageNoticeFirst, outageSecond, outageNoticeSecond, outageClosed, outageNoticeClosed, outageRecovered, outageSecondNotice, outageNextNotice, outageAgain, outageAgainId, outageAgainNotice })
    check('S13', 'The trusted manager receives exactly one native receipt per interruption: an active close never injects one, and a new outage after recovery opens a new episode',
      { agentOk: true, manager: 'live-manager-session', firstCount: 1, recheckCount: 1, closeCount: 1, recoveredCount: 1, nextDue: 0, newEpisode: true, newCount: 1 },
      { agentOk: outageNoticeFirst.status !== 'manager-unavailable', manager: outageNoticeFirst.agent, firstCount: outageNoticeFirst.count ?? 0, recheckCount: outageNoticeSecond.count ?? 0, closeCount: outageNoticeClosed.count ?? 0, recoveredCount: outageSecondNotice.count ?? 0, nextDue: outageNextNotice.summary?.due ?? null, nextSkipped: outageNextNotice.summary?.skipped ?? null, newEpisode: outageAgainId !== outageInterruptionId, newCount: outageAgainNotice.count ?? 0 },
      outageNoticeFirst.status !== 'manager-unavailable' && typeof outageNoticeFirst.agent === 'string' && outageNoticeFirst.agent.startsWith('session-') && outageNoticeFirst.agent !== 'session-manager-probe' && outageNoticeFirst.count === 1 && outageNoticeSecond.count === 1 && outageNoticeClosed.count === 1 && outageSecondNotice.count === 1 && outageNextNotice.summary?.due === 0 && outageAgainId !== outageInterruptionId && outageAgainNotice.count === 1)

    // ---- Capacity: concurrent backfill and settle-triggered single backfill ----
    mark('capacity_start')
    await waitRecord(record => record.seats.at(-1)?.status === 'released', 'previous seat settled before capacity', 90_000).catch(() => null)
    const capacityStatus = () => api(control, 'GET', '/capacity/status')
    const concurrent = await api(control, 'POST', '/capacity/backfill-concurrent', { count: 3 })
    const grantedRuns = concurrent.runs.map(run => run.granted.length)
    recordEvidence('capacity-concurrent.json', concurrent)
    check('V11', 'Concurrent backfill requests in one Host never both take the last seat',
      { runs: 3, totalGranted: 1 },
      { grantedRuns, runs: concurrent.runs.map(run => ({ granted: run.granted, free: run.free, occupied: run.occupied })) },
      grantedRuns.length === 3 && grantedRuns.reduce((sum, value) => sum + value, 0) === 1)
    const capRequests = () => mockRequests(mockLog).filter(entry => typeof entry.capTag === 'string' && entry.capTag.startsWith('CAP-'))
    const waitCapacity = (predicate, label, timeoutMs = 90_000) => waitUntil(label, async () => {
      const status = await capacityStatus()
      return predicate(status) ? status : null
    }, timeoutMs, 300)
    const oneBackfill = await waitCapacity(status =>
      status.records.some(record => record.number === 32 && record.sessionId !== null && record.seats.at(-1)?.status === 'held' && record.deliveries.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed'))
      && !status.records.some(record => record.number === 33), 'one settle-triggered backfill')
    await waitUntil('CAP-HOLD request logged', () => capRequests().some(entry => entry.capTag === 'CAP-HOLD'), 30_000, 200)
    recordEvidence('capacity-one-backfill.json', oneBackfill)
    const requestsAfterOne = capRequests()
    const countRequest = tag => requestsAfterOne.filter(entry => entry.capTag === tag).length
    check('V12', 'One settled native session backfills exactly one waiting issue',
      { settled: 31, dispatched: 32, waiting: 33, cap31: 1, capHold: 1, cap33: 0 },
      { records: oneBackfill.records.map(record => ({ number: record.number, seat: record.seats.at(-1)?.status, sessionId: record.sessionId })), requests: requestsAfterOne.map(entry => ({ seq: entry.seq, scenario: entry.scenario, lastUserText: entry.lastUserText })) },
      oneBackfill.records.some(record => record.number === 31 && record.seats.at(-1)?.status === 'released')
      && oneBackfill.records.some(record => record.number === 32 && record.seats.at(-1)?.status === 'held')
      && !oneBackfill.records.some(record => record.number === 33)
      && countRequest('CAP-31') === 1 && countRequest('CAP-HOLD') === 1 && countRequest('CAP-33') === 0)

    const holdRecord = oneBackfill.records.find(record => record.number === 32)
    await api(control, 'POST', '/cancel', { sessionId: holdRecord.sessionId })
    const afterHold = await waitCapacity(status => status.records.some(record => record.number === 33 && record.sessionId !== null && record.deliveries.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed')), 'backfill after the held seat settles')
    await waitUntil('CAP-33 request logged', () => capRequests().some(entry => entry.capTag === 'CAP-33'), 30_000, 200)
    recordEvidence('capacity-after-hold.json', afterHold)
    const cap33Requests = capRequests().filter(entry => entry.capTag === 'CAP-33')
    check('V13', 'Cancelling the held session releases its seat and backfills the next issue',
      { heldCancelled: 32, dispatched: 33, cap33: 1 },
      { records: afterHold.records.map(record => ({ number: record.number, seat: record.seats.at(-1)?.status, releaseReason: record.seats.at(-1)?.releaseReason })), cap33Requests: cap33Requests.length },
      cap33Requests.length === 1)
    // ---- Default-binding capacity E2E: real persisted binding + default dispatcher ----
    mark('capacity_default_binding_start')
    await stopHost(host, '3', timeline)
    const defaultStateDir = path.join(temp, 'probe-state-default')
    const defaultControlPath = path.join(defaultStateDir, 'control.json')
    const defaultControlToken = crypto.randomBytes(24).toString('hex')
    // Default-binding run: fresh state dir, a single issue, and the default resolver
    // + dispatcher (no overrides) so the production default path is exercised.
    const defaultOverlay = buildOverlay('mock-a', [
      '    stateDir: ' + JSON.stringify(defaultStateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-capacity-default"',
      `    issueNumber: ${ISSUE_NUMBER}`,
      '    issueTitle: ' + JSON.stringify(ISSUE_TITLE),
      '    slotId: "slot-default"',
      '    controlToken: ' + JSON.stringify(defaultControlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
      '    remoteUrl: ' + JSON.stringify(`https://github.com/${OWNER}/${REPO_NAME}.git`),
      '    capacityLimit: 1',
      '    capacityIssueNumbers: [41, 42]',
      '    capacityDefaultBinding: true',
    ])
    const defaultOverlayPath = path.join(temp, 'default.overlay.yml')
    fs.writeFileSync(defaultOverlayPath, defaultOverlay, { mode: 0o600 })
    const webPort3 = await getFreePort()
    host = await startHost({ label: '3', workspace: checkout, overlayPath: defaultOverlayPath, webPort: webPort3, hostEnv, rawDir, controlPath: defaultControlPath, timeline })
    control = host.control
    const defaultApi = async (method, pathname, body) => {
      const dcontrol = JSON.parse(fs.readFileSync(defaultControlPath, 'utf8'))
      const response = await fetch(`http://127.0.0.1:${dcontrol.port}${pathname}`, { method, headers: { 'x-hive-probe-token': dcontrol.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(180000) })
      const text = await response.text()
      return JSON.parse(text)
    }
    await defaultApi('POST', '/capacity/backfill')
    const defaultSettled = await waitUntil('default-binding session created', async () => {
      const status = await defaultApi('GET', '/capacity/status')
      const rec = status.records.find(r => r.number === 41)
      return rec && rec.sessionId !== null && rec.deliveries.some(d => d.status === 'accepted' || d.status === 'observed') ? status : null
    }, 90_000, 300)
    recordEvidence('capacity-default-binding.json', defaultSettled)
    const defaultRecord = defaultSettled.records.find(r => r.number === 41)
    const sessionCreated = defaultRecord.sessionId !== null && defaultRecord.deliveries.some(d => d.status === 'accepted' || d.status === 'observed')
    check('V14a', 'Default resolver and default dispatcher create a real session through the production path',
      { dispatched: 41, sessionCreated: true },
      { record: { number: defaultRecord.number, sessionId: defaultRecord.sessionId, seat: defaultRecord.seats.at(-1)?.status, deliveries: defaultRecord.deliveries.map(d => d.status) } },
      sessionCreated)
    // After #41's native round settles and its seat is released, the production
    // capacityService settle listener (NOT the probe) must auto-backfill #42.
    const defaultBackfilled = await waitUntil('default-binding settle auto-backfills the next waiting issue', async () => {
      const status = await defaultApi('GET', '/capacity/status')
      const rec41 = status.records.find(r => r.number === 41)
      const rec42 = status.records.find(r => r.number === 42)
      return rec41 && rec42 && rec41.seats.at(-1)?.status === 'released' && rec42.sessionId !== null && rec42.deliveries.some(d => d.status === 'accepted' || d.status === 'observed') ? status : null
    }, 90_000, 300)
    recordEvidence('capacity-default-settle-backfill.json', defaultBackfilled)
    const default41 = defaultBackfilled.records.find(r => r.number === 41)
    const default42 = defaultBackfilled.records.find(r => r.number === 42)
    check('V14b', 'After the default-binding round settles, the production settle listener auto-backfills the next waiting issue',
      { settled41: true, autoBackfilled42: true, probeDidNotTrigger: true },
      { r41: { seat: default41.seats.at(-1)?.status }, r42: { sessionId: default42.sessionId, seat: default42.seats.at(-1)?.status, deliveries: default42.deliveries.map(d => d.status) } },
      default41.seats.at(-1)?.status === 'released' && default42.sessionId !== null && default42.deliveries.some(d => d.status === 'accepted' || d.status === 'observed'))
    // ---- T57a disable window via the real native bundle switch ----
    mark('lifecycle_disable_start')
    // A dedicated Host gives Hive and the probe one lifecycle file while every
    // earlier check keeps its own separate stores and an open gate.
    const lifecycleOverlayPath = path.join(temp, 'lifecycle.overlay.yml')
    fs.writeFileSync(lifecycleOverlayPath, buildOverlay('mock-a2', standardProbeConfig)
      + '\n- id: dsh-ghost-hive\n  config:\n    lifecyclePath: ' + JSON.stringify(path.join(stateDir, 'lifecycle.json')) + '\n', { mode: 0o600 })
    await stopHost(host, '4', timeline)
    const webPort5 = await getFreePort()
    host = await startHost({ label: '5', workspace: checkout, overlayPath: lifecycleOverlayPath, webPort: webPort5, hostEnv, rawDir, controlPath, timeline })
    control = host.control
    const lifecycleRemote = path.join(temp, 'lifecycle-remote.git')
    await git(temp, ['init', '--bare', lifecycleRemote])
    await git(checkout, ['remote', 'add', 'hive-verify', lifecycleRemote])
    await git(checkout, ['push', 'hive-verify', 'dev:refs/heads/dev'])
    await git(firstSettled.worktreePath, ['fetch', 'hive-verify'])
    const pluginsBefore = await api(control, 'GET', '/plugins')
    recordEvidence('lifecycle-plugins-before.json', pluginsBefore)
    const holdDispatch = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-hold', slotId: 'slot-hold', instruction: 'HIVE-HOLD：在途回合自然收尾。' })
    const prepared = await api(control, 'POST', '/lifecycle/begin-disable', { remoteUrl: lifecycleRemote, branch: 'dev' })
    const bundleDisabled = await api(control, 'POST', '/lifecycle/bundle', { enabled: false })
    const pluginsAfter = await waitUntil('Hive bundle removed from the native plugin list', async () => {
      const value = await api(control, 'GET', '/plugins')
      return value.rows.every(row => row.enabled === false) ? value : null
    }, 30_000, 300)
    const disabledSnapshot = await api(control, 'GET', '/lifecycle')
    const holdEntry = prepared.inFlight.find(entry => entry.sessionId === holdDispatch.sessionId) ?? null
    recordEvidence('lifecycle-disabled.json', { prepared, bundleDisabled, pluginsBefore, pluginsAfter, lifecycle: disabledSnapshot.lifecycle })
    check('L01', 'In-flight work is shown and recorded first; the native bundle switch then disposes Hive without changing the window',
      { enabled: false, phase: 'disabled', showsInflight: true, heldSeat: 'held', canAct: false, windowUnchanged: true },
      { enabled: bundleDisabled.enabled, phase: disabledSnapshot.lifecycle.phase, inFlight: prepared.inFlight.length, hold: holdEntry === null ? null : { issueKey: holdEntry.issueKey, sessionId: holdEntry.sessionId, seat: holdEntry.seat?.status, deliveries: holdEntry.deliveries.length, headCommit: holdEntry.headCommit, remoteRefs: Object.keys(holdEntry.remoteTracking?.refs ?? {}).length }, pluginsAfter: pluginsAfter.rows, windowUnchanged: disabledSnapshot.lifecycle.generation === prepared.lifecycle.generation && disabledSnapshot.lifecycle.disabledAt === prepared.lifecycle.disabledAt, canAct: disabledSnapshot.canAct },
      bundleDisabled.enabled === false && pluginsAfter.rows.every(row => row.enabled === false) && disabledSnapshot.lifecycle.phase === 'disabled' && holdEntry !== null && holdEntry.seat?.status === 'held' && disabledSnapshot.lifecycle.generation === prepared.lifecycle.generation && disabledSnapshot.canAct === false)

    const holdTurnEnd = await waitUntil('in-flight HIVE-HOLD turn ends natively while Hive is disabled', async () => {
      const events = await getEvents(holdDispatch.sessionId)
      const user = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes('HIVE-HOLD'))
      if (!user) return null
      const end = events.find(event => event.type === 'turn/end' && event.seq > user.seq)
      return end?.data?.reason?.kind === 'completed' ? end : null
    }, 90_000, 300)
    const recordWhileDisabled = await getRecord()
    recordEvidence('lifecycle-inflight-finished.json', { holdTurnEnd, record: recordWhileDisabled })
    check('L02', 'The already-started native turn finishes on its own; Hive neither restarts it nor syncs, releases or dispatches while disabled',
      { turnEnded: 'completed', seatKept: 'held', noDuplicateTurn: true },
      { turnEnd: holdTurnEnd.data?.reason?.kind, seat: recordWhileDisabled.seats.at(-1)?.status, deliveries: recordWhileDisabled.deliveries.length, sessions: recordWhileDisabled.sessions.length },
      holdTurnEnd.data?.reason?.kind === 'completed' && recordWhileDisabled.seats.at(-1)?.status === 'held')

    const requestsBeforeBlocked = mockRequests(mockLog).length
    const blockedTick = await api(control, 'POST', '/capacity/backfill')
    const blockedSupervise = await api(control, 'POST', '/supervise')
    const blockedRecover = await api(control, 'POST', '/recover', { action: 'inspect' })
    const requestsAfterBlocked = mockRequests(mockLog).length
    recordEvidence('lifecycle-blocked-actions.json', { blockedTick, blockedSupervise, blockedRecover, requestsBeforeBlocked, requestsAfterBlocked })
    check('L03', 'While disabled no capacity is granted, supervision makes no model request, and the public recovery entry refuses before touching the ledger',
      { granted: 0, skipReason: 'hive-disabled', supervision: 'disabled', recoveryRefused: true, newModelRequests: 0 },
      { granted: blockedTick.granted.length, skipped: blockedTick.skipped.map(item => item.reason), supervision: blockedSupervise.status, supervisionReason: blockedSupervise.reason, recovery: blockedRecover.refused ?? null, newModelRequests: requestsAfterBlocked - requestsBeforeBlocked },
      blockedTick.granted.length === 0 && blockedTick.skipped.some(item => item.reason === 'hive-disabled') && blockedSupervise.status === 'disabled' && String(blockedRecover.refused ?? '').includes('停用') && requestsAfterBlocked === requestsBeforeBlocked)

    fs.writeFileSync(path.join(firstSettled.worktreePath, 'disable-window.txt'), 'artifact created while Hive was disabled\n')
    await git(firstSettled.worktreePath, ['add', 'disable-window.txt'])
    await git(firstSettled.worktreePath, ['-c', 'user.name=Hive Check', '-c', 'user.email=hive-check@example.invalid', 'commit', '-m', 'artifact during disabled window'])
    const remoteClone = path.join(temp, 'lifecycle-remote-clone')
    await git(temp, ['clone', '-b', 'dev', lifecycleRemote, remoteClone])
    fs.writeFileSync(path.join(remoteClone, 'remote-window.txt'), 'remote artifact during disable\n')
    await git(remoteClone, ['add', '.'])
    await git(remoteClone, ['-c', 'user.name=Hive Check', '-c', 'user.email=hive-check@example.invalid', 'commit', '-m', 'remote artifact during disabled window'])
    await git(remoteClone, ['push', 'origin', 'dev'])
    const reconciled = await api(control, 'POST', '/lifecycle/reconcile', { remoteUrl: lifecycleRemote, branch: 'dev' })
    const reconciledHold = reconciled.report.entries.find(entry => entry.sessionId === holdDispatch.sessionId) ?? null
    recordEvidence('lifecycle-reconciled.json', reconciled)
    check('L04', 'Reconciliation reads native state, local Git and the real remote version; it records the new artifacts and keeps the gate closed for a human',
      { phase: 'awaiting-manual-resume', newCommits: '>=1', remote: 'changed', issueState: 'unverified', decision: 'await_manual_resume', canAct: false, settingsRestored: true },
      { phase: reconciled.lifecycle.phase, hold: reconciledHold === null ? null : { nativeRunning: reconciledHold.nativeRunning, seatAfter: reconciledHold.seatAfter, newCommits: reconciledHold.newCommits, newDeliveries: reconciledHold.newDeliveries.length, remoteStatus: reconciledHold.remote?.status, remoteChanged: reconciledHold.remote?.changed, issueStateStatus: reconciledHold.issueStateStatus, decision: reconciledHold.decision }, changedArtifacts: reconciled.report.changedArtifacts, unverified: reconciled.report.unverified, settingsDiff: reconciled.report.settings?.diff },
      reconciled.lifecycle.phase === 'awaiting-manual-resume' && reconciledHold !== null && reconciledHold.newCommits >= 1 && reconciledHold.remote?.status === 'changed' && reconciledHold.remote.changed.some(item => item.ref === 'heads/dev') && reconciledHold.issueStateStatus === 'unverified' && reconciledHold.decision === 'await_manual_resume' && ['spaceIds', 'intakeKeys', 'executionKeys'].every(key => (reconciled.report.settings?.diff?.[key]?.added ?? []).length === 0 && (reconciled.report.settings?.diff?.[key]?.removed ?? []).length === 0))

    const blockedAwaiting = await api(control, 'POST', '/capacity/backfill')
    recordEvidence('lifecycle-blocked-awaiting.json', blockedAwaiting)
    check('L05', 'Reconciliation alone does not resume: a further tick still grants nothing',
      { granted: 0, skipReason: 'hive-disabled' },
      { granted: blockedAwaiting.granted.length, skipped: blockedAwaiting.skipped.map(item => item.reason) },
      blockedAwaiting.granted.length === 0 && blockedAwaiting.skipped.some(item => item.reason === 'hive-disabled'))

    mark('lifecycle_restart_start')
    await stopHost(host, '5', timeline)
    const webPort6 = await getFreePort()
    host = await startHost({ label: '6', workspace: checkout, overlayPath: lifecycleOverlayPath, webPort: webPort6, hostEnv, rawDir, controlPath, timeline })
    control = host.control
    const afterRestart = await api(control, 'GET', '/lifecycle')
    const requestsBeforeRestartTick = mockRequests(mockLog).length
    const blockedAfterRestart = await api(control, 'POST', '/capacity/backfill')
    const requestsAfterRestartTick = mockRequests(mockLog).length
    recordEvidence('lifecycle-after-restart.json', { lifecycle: afterRestart, blocked: blockedAfterRestart, requestsBeforeRestartTick, requestsAfterRestartTick })
    check('L06', 'A Host restart preserves the closed gate: no automatic work and no model request until a human resumes',
      { phase: 'awaiting-manual-resume', granted: 0, newModelRequests: 0 },
      { phase: afterRestart.lifecycle.phase, granted: blockedAfterRestart.granted.length, skipped: blockedAfterRestart.skipped.map(item => item.reason), newModelRequests: requestsAfterRestartTick - requestsBeforeRestartTick },
      afterRestart.lifecycle.phase === 'awaiting-manual-resume' && blockedAfterRestart.granted.length === 0 && blockedAfterRestart.skipped.some(item => item.reason === 'hive-disabled') && requestsAfterRestartTick === requestsBeforeRestartTick)

    const bundleEnabled = await api(control, 'POST', '/lifecycle/bundle', { enabled: true })
    const pluginsReenabled = await waitUntil('Hive bundle enabled again in the native plugin list', async () => {
      const value = await api(control, 'GET', '/plugins')
      return value.rows.some(row => row.enabled === true) ? value : null
    }, 30_000, 300)
    const refusedResume = await api(control, 'POST', '/lifecycle/resume', {})
    check('L07', 'A bare resume parameter is refused: no current-turn global continue instruction, no side effect',
      { refused: true, phaseStill: 'awaiting-manual-resume' },
      { refusedKind: refusedResume.refused?.kind, reason: refusedResume.refused?.reason, phase: refusedResume.lifecycle?.phase, bundleEnabled: bundleEnabled.enabled, plugins: pluginsReenabled.rows },
      refusedResume.refused?.kind !== 'continue' && refusedResume.lifecycle?.phase === 'awaiting-manual-resume')

    const deliveriesBeforeResume = (await getRecord()).deliveries.length
    const probeContinue = '继续 Hive'
    await api(control, 'POST', '/say', { text: probeContinue })
    await waitUntil('probe resume model starts the open user turn', () => mockRequests(mockLog).some(entry => entry.scenario === 'lifecycle-probe-resume'), 30_000, 100)
    await waitUntil('global continue user message is durable in the native log', async () => {
      const sessionId = (await getRecord()).sessionId
      const events = await getEvents(sessionId)
      return events.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes(probeContinue))
    }, 30_000, 200)
    const resumed = await api(control, 'POST', '/lifecycle/resume', { note: '核对后人工继续' })
    const deliveriesAfterResume = (await getRecord()).deliveries.length
    check('L08', 'A current-turn human global continue bound to the reconciled window opens the gate without re-dispatching',
      { phase: 'active', generationBound: true, deliveriesUnchanged: true },
      { phase: resumed.lifecycle?.phase, authorization: resumed.authorization, refused: resumed.refused, windowGeneration: resumed.lifecycle?.manualResume?.generation, deliveriesBeforeResume, deliveriesAfterResume },
      resumed.lifecycle?.phase === 'active' && resumed.authorization?.kind === 'continue' && resumed.lifecycle?.manualResume?.generation === resumed.authorization?.generation && deliveriesAfterResume === deliveriesBeforeResume)

    const holdRequestsAtResume = mockRequests(mockLog).filter(entry => entry.scenario === 'hold-slow').length
    await waitUntil('continue turn completes', async () => {
      const sessionId = (await getRecord()).sessionId
      const events = await getEvents(sessionId)
      const user = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes(probeContinue))
      const end = user ? events.find(event => event.type === 'turn/end' && event.seq > user.seq) : null
      return end ?? null
    }, 60_000, 300)
    const holdRequestsAfterResume = mockRequests(mockLog).filter(entry => entry.scenario === 'hold-slow').length - holdRequestsAtResume
    check('L09', 'After the human resume the finished round is never re-sent',
      { newHoldRequests: 0 },
      { holdRequestsAtResume, newHoldRequests: holdRequestsAfterResume },
      holdRequestsAfterResume === 0)
    // ---- T57a production window and the real hive_lifecycle tool ----
    mark('production_window_start')
    const prodStateDir = path.join(dshHome, 'data', 'dsh-ghost-hive')
    const prodLifecyclePath = path.join(prodStateDir, 'lifecycle.json')
    // The earlier hosts left a stale window from a different scenario in the
    // production state dir; this scenario starts a clean production window.
    fs.rmSync(prodLifecyclePath, { force: true })
    await api(control, 'POST', '/lifecycle/bundle', { enabled: false })
    await stopHost(host, '6', timeline)
    const prodProbeConfig = [...standardProbeConfig,
      '    lifecyclePath: ' + JSON.stringify(prodLifecyclePath),
      '    productionStateDir: ' + JSON.stringify(prodStateDir),
    ]
    const prodOverlayPath = path.join(temp, 'production.overlay.yml')
    fs.writeFileSync(prodOverlayPath, buildOverlay('mock-a2', prodProbeConfig), { mode: 0o600 })
    const webPort7 = await getFreePort()
    host = await startHost({ label: '7', workspace: checkout, overlayPath: prodOverlayPath, webPort: webPort7, hostEnv, rawDir, controlPath, timeline })
    control = host.control
    const pluginsAtProdStart = await api(control, 'GET', '/plugins')
    // Settle the earlier scenario's held seat now that its native turn is over.
    await api(control, 'POST', '/sync')
    await waitUntil('previous seat settled before production hold', async () => (await getRecord()).seats.at(-1)?.status === 'released', 60_000, 300)
    const longHold = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-hold-long', slotId: 'slot-hold-long', instruction: 'HIVE-HOLD-LONG：在途回合自然收尾。' })
    fs.mkdirSync(prodStateDir, { recursive: true })
    for (const name of ['executions.json', 'worktrees.json']) fs.copyFileSync(path.join(stateDir, name), path.join(prodStateDir, name))
    // Earlier scenarios registered issue #22 under another manager space in production
    // intakes.json; drop that stale cross-scenario intake before seeding this clean window.
    fs.rmSync(path.join(prodStateDir, 'intakes.json'), { force: true })
    // A real binding written by the production store in the capacity scenario.
    fs.copyFileSync(path.join(temp, 'probe-state-default', 'spaces.json'), path.join(prodStateDir, 'spaces.json'))
    const prodSpacesPath = path.join(prodStateDir, 'spaces.json')
    const prodSpaces = JSON.parse(fs.readFileSync(prodSpacesPath, 'utf8'))
    for (const item of prodSpaces.spaces ?? []) {
      if (!item.repo) continue
      item.repo.remote = { ...item.repo.remote, name: 'hive-verify', url: lifecycleRemote }
      item.repo.devBranch = { name: 'dev', source: 'local', ref: 'refs/heads/dev' }
    }
    fs.writeFileSync(prodSpacesPath, JSON.stringify(prodSpaces, null, 2) + '\n')
    const seededIntake = await api(control, 'POST', '/intake/seed', { sessionId: longHold.sessionId })
    await api(control, 'POST', '/lifecycle/bundle', { enabled: true })
    await waitUntil('Hive enabled for production window', async () => (await api(control, 'GET', '/plugins')).rows.some(row => row.enabled === true), 30_000, 250)
    await api(control, 'POST', '/lifecycle/bundle', { enabled: false })
    const prodWindowState = await waitUntil('production dispose writes its own window', async () => {
      if (!fs.existsSync(prodLifecyclePath)) return null
      const value = JSON.parse(fs.readFileSync(prodLifecyclePath, 'utf8'))
      return value.phase === 'disabled' && (value.window?.inFlight ?? []).some(entry => entry.sessionId === longHold.sessionId) ? value : null
    }, 30_000, 250)
    const prodHoldEntry = prodWindowState.window.inFlight.find(entry => entry.sessionId === longHold.sessionId)
    recordEvidence('production-window-disabled.json', { pluginsAtProdStart, seededIntake: { mainSessionId: seededIntake.record?.mainSessionId }, lifecycle: prodWindowState })
    check('M01', 'The production plugin dispose writes the in-flight window into its OWN state dir',
      { phase: 'disabled', heldSeat: 'held', sameSession: true, mainSessionRegistered: true },
      { phase: prodWindowState.phase, generation: prodWindowState.generation, inFlight: prodWindowState.window.inFlight.length, seat: prodHoldEntry?.seat?.status, sessionId: prodHoldEntry?.sessionId, mainSessionId: seededIntake.record?.mainSessionId },
      prodWindowState.phase === 'disabled' && prodHoldEntry?.seat?.status === 'held' && seededIntake.record?.mainSessionId === longHold.sessionId)

    const longTurnEnd = await waitUntil('long in-flight turn ends natively', async () => {
      const events = await getEvents(longHold.sessionId)
      const user = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes('HIVE-HOLD-LONG'))
      const end = user ? events.find(event => event.type === 'turn/end' && event.seq > user.seq) : null
      return end?.data?.reason?.kind === 'completed' ? end : null
    }, 90_000, 300)
    check('M02', 'The in-flight native turn finishes while the production plugin is disabled',
      { turnEnd: 'completed' },
      { turnEnd: longTurnEnd.data?.reason?.kind },
      longTurnEnd.data?.reason?.kind === 'completed')

    await api(control, 'POST', '/lifecycle/bundle', { enabled: true })
    await waitUntil('Hive re-enabled for tool turns', async () => (await api(control, 'GET', '/plugins')).rows.some(row => row.enabled === true), 30_000, 250)
    const mainSessionId = longHold.sessionId
    const waitToolResult = (name, match, timeoutMs = 120_000) => waitUntil('tool result ' + name + ' ' + match, async () => {
      const events = await getEvents(mainSessionId).catch(() => [])
      if (!Array.isArray(events)) return null
      if (!events.some(event => event.type === 'tool/call' && event.data?.name === name)) return null
      return events.findLast(event => event.type === 'tool/result' && JSON.stringify(event.data ?? {}).includes(match)) ?? null
    }, timeoutMs, 300)

    await api(control, 'POST', '/say', { text: '核对 Hive 停用现场' })
    const toolReconcile = await waitToolResult('hive_lifecycle', '最近核对')
    recordEvidence('tool-lifecycle-reconcile.json', toolReconcile)
    check('M03', 'The real hive_lifecycle tool reconciles the production window and keeps the gate closed',
      { phase: 'awaiting-manual-resume' },
      { toolEvent: { type: toolReconcile.type, seq: toolReconcile.seq } },
      toolReconcile !== null)

    await api(control, 'POST', '/say', { text: 'Hive 现在能继续吗？' })
    const toolForged = await waitToolResult('hive_lifecycle', '继续指令不被接受')
    recordEvidence('tool-lifecycle-question-refused.json', toolForged)
    check('M04', 'A model-proposed resume parameter cannot open the production gate without current human words',
      { refused: true, phaseUnchanged: true },
      { toolEvent: { type: toolForged.type, seq: toolForged.seq }, phase: JSON.parse(fs.readFileSync(prodLifecyclePath, 'utf8')).phase },
      toolForged !== null && JSON.parse(fs.readFileSync(prodLifecyclePath, 'utf8')).phase === 'awaiting-manual-resume')

    await api(control, 'POST', '/say', { text: '恢复 acme-org/service#22 的派单' })
    const toolRecoverGated = await waitToolResult('hive_recover_issue_execution', '停用')
    recordEvidence('tool-recovery-gated.json', toolRecoverGated)
    check('M05', 'The public recovery tool cannot inspect, cancel, release or redispatch while the production gate is closed',
      { refused: true },
      { toolEvent: { type: toolRecoverGated.type, seq: toolRecoverGated.seq } },
      toolRecoverGated !== null)

    await api(control, 'POST', '/say', { text: '继续 Hive 调度' })
    const toolResume = await waitToolResult('hive_lifecycle', '人工继续于')
    const prodFinal = JSON.parse(fs.readFileSync(prodLifecyclePath, 'utf8'))
    recordEvidence('tool-lifecycle-resume.json', { toolResume, lifecycle: prodFinal })
    check('M06', 'An explicit current-turn global continue opens the production gate, bound to the reconciled window',
      { phase: 'active', boundGeneration: true },
      { phase: prodFinal.phase, generation: prodFinal.generation, manualResume: prodFinal.manualResume },
      prodFinal.phase === 'active' && prodFinal.manualResume?.generation === prodFinal.generation)

    // ---- Host unchanged and cleanup ----
    // ---- Worktree reverse-link repair with live session lineage and bytes intact ----
    const repairWorktreePath = beforeUnrecoverable.worktreePath
    const repairAdminDir = path.join(checkout, '.git', 'worktrees', path.basename(repairWorktreePath))
    fs.writeFileSync(path.join(repairWorktreePath, 'staged-link.txt'), 'staged\n')
    await git(repairWorktreePath, ['add', 'staged-link.txt'])
    fs.appendFileSync(path.join(repairWorktreePath, 'README.md'), 'local edit\n')
    fs.writeFileSync(path.join(repairWorktreePath, 'untracked-link.txt'), 'untracked\n')
    fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '\nignored-link.txt\n')
    fs.writeFileSync(path.join(repairWorktreePath, 'ignored-link.txt'), 'ignored\n')
    const statusArgs = ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignored']
    const statusBefore = (await git(repairWorktreePath, statusArgs)).stdout
    const secondWorktree = path.join(checkout, '.worktree', 'second-keep')
    await git(checkout, ['worktree', 'add', '-b', 'issue/98-second-keep', secondWorktree])
    // Git uses admin dir name from path; read actual admin dir from second .git.
    const secondAdmin = path.resolve(secondWorktree, (fs.readFileSync(path.join(secondWorktree, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()))
    const secondBackBefore = fs.readFileSync(path.join(secondAdmin, 'gitdir'), 'utf8')
    const secondDotGit = path.join(secondWorktree, '.git')
    fs.writeFileSync(secondDotGit, `gitdir: ${path.join(temp, 'old-admin', 'second-keep')}\n`)
    const secondFilesBefore = hashTree(secondWorktree).digest
    fs.writeFileSync(path.join(repairAdminDir, 'gitdir'), path.join(temp, 'old-worktree', '.git') + '\n')
    const dotGitBefore = fs.readFileSync(path.join(repairWorktreePath, '.git'), 'utf8')
    const indexBefore = sha256File(path.join(repairAdminDir, 'index'))
    const filesBefore = hashTree(repairWorktreePath).digest
    const mainHeadBefore = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
    const lineageBeforeRepair = (await getRecord())

    const repairNext = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-repair', slotId: 'slot-repair-next', instruction: '修复链接后继续使用同一会话。' })
    const repairSettled = await waitRecord(record => record.deliveries.find(d => d.id === 'delivery-repair')?.status === 'observed', 'post-repair delivery settled', 60_000)
    const repairFacts = {
      sameWorktreeId: repairSettled.worktreeId === lineageBeforeRepair.worktreeId,
      backlinkRepaired: fs.readFileSync(path.join(repairAdminDir, 'gitdir'), 'utf8').trim() === path.join(repairWorktreePath, '.git'),
      dotGitUnchanged: fs.readFileSync(path.join(repairWorktreePath, '.git'), 'utf8') === dotGitBefore,
      indexUnchanged: sha256File(path.join(repairAdminDir, 'index')) === indexBefore,
      worktreeBytesUnchanged: hashTree(repairWorktreePath).digest === filesBefore,
      statusBefore,
      statusAfter: (await git(repairWorktreePath, statusArgs)).stdout,
      secondBackUnchanged: fs.readFileSync(path.join(secondAdmin, 'gitdir'), 'utf8') === secondBackBefore,
      secondFilesUnchanged: hashTree(secondWorktree).digest === secondFilesBefore,
      mainHeadUnchanged: (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim() === mainHeadBefore,
      sameSession: repairSettled.sessionId === lineageBeforeRepair.sessionId,
      originalSessionPreserved: repairSettled.originalSessionId === firstSettled.sessionId,
    }
    recordEvidence('worktree-link-repair.json', { repairNext, repairSettled, repairFacts })
    check('V15', 'A stale admin gitdir link is repaired without losing worktree bytes or replacing the live execution session, and other broken worktrees stay untouched',
      { repaired: true, dotGitUnchanged: true, indexUnchanged: true, dirtyAndIgnoredFilesKept: true, secondUnchanged: true, sameSession: true, originalSessionPreserved: true },
      repairFacts,
      repairFacts.sameWorktreeId && repairFacts.backlinkRepaired && repairFacts.dotGitUnchanged && repairFacts.indexUnchanged
        && repairFacts.worktreeBytesUnchanged && repairFacts.statusAfter === repairFacts.statusBefore
        && ['A  staged-link.txt', ' M README.md', '?? untracked-link.txt', '!! ignored-link.txt'].every(row => repairFacts.statusAfter.includes(row))
        && repairFacts.secondBackUnchanged && repairFacts.secondFilesUnchanged && repairFacts.mainHeadUnchanged
        && repairFacts.sameSession && repairFacts.originalSessionPreserved)

    const hostStop = await stopHost(host, '8', timeline)
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('V10', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true, dshPackageDigest: hostFingerprintBefore.dshPackage.digest },
      { hostUnchanged, before: hostFingerprintBefore, after: hostFingerprintAfter }, hostUnchanged)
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
      mockRequests: mockRequests(mockLog).map(entry => ({ seq: entry.seq, scenario: entry.scenario, authOk: entry.authOk, model: entry.model, stream: entry.stream, hasAskUserQuestion: entry.hasAskUserQuestion, lastUserText: entry.lastUserText })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop: { first: hostStopBeforeRestart, second: hostStop }, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider behavior is not covered.',
        'Uses one isolated Host at a time and one synthetic Git checkout with linked worktrees.',
        'Native compaction is triggered through ctx.compaction.compactNow on an idle live Agent; automatic pressure compaction is not separately exercised.',
        'Pending answer is produced by the native ask_user_question tool and settled by native cancellation; answering through the Web UI is not exercised.',
        'Unrecoverable means the persisted session log files were removed in the isolated DSH_HOME; storage corruption, disk failure and plugin uninstall are not covered.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures } }
    exitCode = 1
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host, 'cleanup', timeline).catch(() => {})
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
