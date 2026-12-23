#!/usr/bin/env node
import os from 'node:os'
// Isolated end-to-end verification for Ghost-Hive #70 (T52b): OPTIONAL periodic
// space work reports. Real installed DSH Host (three launches, two restarts),
// production stores, a loopback OpenAI-completions stub and an injected clock.
// Default is OFF: nothing is generated or sent without an explicit native user
// turn enabling the space. A report runs only when the interval is due AND new
// derived activity exists; zero activity sends nothing; disabling stops every
// proactive trigger; the report facts and Qwen4 degradation are the exact T52a
// paths; a sealed-but-unverified send is never repeated after a restart.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-dispatch-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-periodic-probe'
const NOTICE = 'Qwen4 不可用，当前仅显示基础统计'
const PREFIX = '[HIVE-PERIODIC-REPORT] '
const MIN = 60_000
const HOUR = 3600_000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const iso = ms => new Date(ms).toISOString()

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence-periodic-report'), keepTemp: false, skipRegression: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--skip-regression') result.skipRegression = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function hashTree(root) {
  const entries = []
  let totalBytes = 0
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { entries.push(rel + '\0link\0' + fs.readlinkSync(full)); continue }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      entries.push(rel + '\0' + stat.size + '\0' + sha256File(full))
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

async function waitUntil(label, check, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function waitForFile(file, timeoutMs, label) {
  return waitUntil(label, () => {
    if (!fs.existsSync(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }, timeoutMs, 120)
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function startHost({ label, workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  const redact = text => text.replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1[redacted]')
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on('line', line => fs.appendFileSync(logPath, redact(line) + '\n'))
  }
  child.stdout.on('data', chunk => { stdout += chunk.toString() })
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const startedAt = Date.now()
  let url = null
  let control = null
  await waitUntil('host ' + label + ' startup', async () => {
    if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + redact(stdout) + '\n' + redact(stderr))
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return url !== null && control !== null
  }, 45_000, 200)
  timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_ready', detail: { pid: child.pid, url: url.replace(/token=.*/, 'token=<redacted>'), controlPort: control.port, startupMs: Date.now() - startedAt } })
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
    timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_stopped', detail: { ...killed, forcedKill: true, stopMs: Date.now() - startedAt } })
    return { ...killed, forcedKill: true }
  }
  timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_stopped', detail: { ...result, forcedKill: false, stopMs: Date.now() - startedAt } })
  return { ...result, forcedKill: false }
}

async function api(control, method, pathname, body, timeoutMs = 60_000) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800)); error.body = parsed; throw error }
  return parsed
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

/** Fixture windows are relative to the real check start so the run is deterministic. */
function seedStores(stateDir, S) {
  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const alpha = spaceStore.createSpace({ name: 'Alpha 空间', homeRepoMode: false })
  const beta = spaceStore.createSpace({ name: 'Beta 空间', homeRepoMode: false })
  const alphaKey = 'github.com/acme-org/service-alpha'
  const betaKey = 'github.com/acme-org/service-beta'
  const execution = {
    id: 'execution-alpha-40',
    spaceId: alpha.id,
    repoKey: alphaKey, number: 40,
    issueKey: alphaKey + '#40',
    dispatchId: 'dispatch-periodic-alpha',
    status: 'settled',
    sessionId: 'session-exec-alpha',
    originalSessionId: 'session-exec-alpha',
    sessions: [{ sessionId: 'session-exec-alpha', openedAt: iso(S + HOUR), reason: 'initial', replaces: null }],
    compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
    seats: [
      { id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'delivery-1', acquiredAt: iso(S + HOUR), releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null },
    ],
    deliveries: [
      { id: 'delivery-1', sessionId: 'session-exec-alpha', requestedAt: iso(S + HOUR + 10_000), acceptedAt: iso(S + HOUR + 600_000), userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null },
      { id: 'delivery-2', sessionId: 'session-exec-alpha', requestedAt: iso(S + 3 * HOUR + 40 * MIN), acceptedAt: iso(S + 3 * HOUR + 40 * MIN), userSeq: 2, turn: 2, endSeq: 4, endKind: 'completed', status: 'accepted', error: null },
    ],
  }
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify({ version: 1, executions: [execution] }, null, 2) + '\n', { mode: 0o600 })
  return { alpha, beta, alphaKey, betaKey }
}

/** Seeded between host launches once the REAL manager session id is known. */
function seedIntakes(stateDir, S, mainSessionId, alpha, beta, alphaKey, betaKey) {
  const intake = ({ space, repoKey, number, activity }) => ({
    id: 'intake-' + space.id + '-' + number,
    spaceId: space.id,
    spaceName: space.name,
    mainSessionId,
    repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(), number,
    url: 'https://github.com/acme-org/x/issues/' + number,
    title: '工单 ' + number + ' @ ' + space.name,
    issueState: 'OPEN',
    issueUpdatedAt: null,
    issueClosedAt: null,
    parentKey: null,
    labels: [],
    bodyExcerpt: '正文',
    bodyTruncated: false,
    takeover: { state: 'taken-over', takenOverAt: iso(S - 2 * HOUR), sessionId: mainSessionId, model: null },
    startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    activity,
    createdAt: iso(S - 2 * HOUR),
    updatedAt: iso(S - 2 * HOUR),
  })
  const intakes = [
    intake({ space: alpha, repoKey: alphaKey, number: 40, activity: [{ type: 'takeover', at: iso(S - 2 * HOUR) }] }),
    intake({ space: alpha, repoKey: alphaKey, number: 41, activity: [
      { type: 'takeover', at: iso(S - 2 * HOUR) },
      { type: 'progress-query', at: iso(S + HOUR + 30 * MIN) },
      { type: 'progress-query', at: iso(S + 4 * HOUR + 45 * MIN) },
      { type: 'progress-query', at: iso(S + 5 * HOUR + 45 * MIN) },
    ] }),
    intake({ space: beta, repoKey: betaKey, number: 40, mainSessionId: 'session-main-beta-fictional', activity: [{ type: 'progress-query', at: iso(S + HOUR + 15 * MIN) }] }),
  ]
  fs.writeFileSync(path.join(stateDir, 'intakes.json'), JSON.stringify({ version: 1, intakes }, null, 2) + '\n', { mode: 0o600 })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-periodic-report-check.mjs [--out <dir>] [--keep-temp] [--skip-regression]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-periodic-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-periodic-check-')) throw new Error('unexpected temp path ' + temp)
  const S = Date.now()
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const timeline = []
  const t0 = Date.now()
  const mark = (step, detail) => { timeline.push({ at: new Date().toISOString(), elapsedMs: Date.now() - t0, step, ...(detail === undefined ? {} : { detail }) }); process.stdout.write('[' + (Date.now() - t0) + 'ms] ' + step + '\n') }
  const checks = []
  const failures = []
  const check = (id, description, expected, actual, pass) => { checks.push({ id, description, expected, actual, pass: Boolean(pass) }); if (!pass) failures.push(id); mark('check_' + id, { pass: Boolean(pass) }) }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }
  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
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
  let manager = null
  let fixture = null
  try {
    const hostFingerprintBefore = fingerprintHost()
    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    const reportLog = path.join(rawDir, 'report-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-dispatch-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--report-log', reportLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR;
    manifest.dependencies['@local/hive-dispatch-probe'] = 'file:' + PROBE_DIR;
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-dispatch-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')
    const checkout = fs.realpathSync(workspace)
    fixture = seedStores(stateDir, S)
    recordEvidence('fixture-inputs-phase1.json', {
      checkStart: iso(S),
      relativeWindows: {
        preEnableActivity: iso(S - 2 * HOUR),
        activityA1_seatHeld: iso(S + HOUR),
        activityA1_observed: iso(S + HOUR + 600_000),
        activityA2_progressQuery: iso(S + HOUR + 30 * MIN),
        activityA3_accepted: iso(S + 3 * HOUR + 40 * MIN),
        activityA4_progressQuery: iso(S + 4 * HOUR + 45 * MIN),
        activityA5_postDisable: iso(S + 5 * HOUR + 45 * MIN),
        betaActivity: iso(S + HOUR + 15 * MIN),
      },
      spaces: JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')),
      executions: JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')),
    })
    const overlay = [
      '# Temporary overlay generated by scripts/run-periodic-report-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-dispatch-mock"',
      '    model: "mock-a"',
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
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '    supervisorTimeoutMs: 15000',
      '- id: hive-dispatch-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: ' + JSON.stringify(fixture.alpha.id),
      '    slotId: "slot-periodic"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    supervisorEnabled: true',
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '    supervisorTimeoutMs: 15000',
      '- insert:',
      '    - id: llm-pi-ai-hive-dispatch-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-dispatch-mock"',
      '        displayName: "Hive Dispatch Mock"',
      '        apiKeyEnv: "HIVE_DISPATCH_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-a"',
      '            name: "Mock A"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '          - id: "mock-b"',
      '            name: "Mock B"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    const mockControl = async patch => {
      const response = await fetch('http://127.0.0.1:' + mockReady.port + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
      const text = await response.text()
      if (!response.ok) throw new Error('mock control -> ' + response.status + ': ' + text)
      return JSON.parse(text)
    }
    const reportRequests = () => readJsonLines(reportLog)
    const reportModels = () => [...new Set(reportRequests().map(entry => entry.body?.model).filter(Boolean))]

    // ---- host #1: bind the space and create the REAL manager main session ----
    host = await startHost({ label: '1', workspace: checkout, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, timeline })
    manager = await api(host.control, 'POST', '/periodic/prepare-manager', {})
    recordEvidence('manager-session.json', manager)
    check('P01', 'A real native manager session is created inside the bound space workspace',
      { hasSession: true, spaceBound: true },
      { sessionId: manager.sessionId, spaceId: manager.spaceId, workspaceId: manager.workspaceId },
      typeof manager.sessionId === 'string' && manager.sessionId !== '' && typeof manager.workspaceId === 'string' && manager.workspaceId !== '')
    const stop1 = await stopHost(host, '1', timeline)
    host = null
    check('P02', 'Host #1 exits gracefully on SIGTERM', { code: 0 }, stop1, stop1.code === 0 && stop1.forcedKill === false)

    // ---- reseed intakes with the REAL main session id, then host #2 ----
    seedIntakes(stateDir, S, manager.sessionId, fixture.alpha, fixture.beta, fixture.alphaKey, fixture.betaKey)
    recordEvidence('fixture-inputs.json', {
      checkStart: iso(S), mainSessionId: manager.sessionId, betaMainSessionId: 'session-main-beta-fictional',
      spaces: JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')),
      intakes: JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')),
      executions: JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')),
    })
    host = await startHost({ label: '2', workspace: checkout, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, timeline })
    const woke = await api(host.control, 'POST', '/periodic/ensure-agent', { sessionId: manager.sessionId, wake: true })
    mark('manager_agent_ready', woke)

    const envelopesOf = async () => {
      const events = await api(host.control, 'GET', '/events?sessionId=' + encodeURIComponent(manager.sessionId))
      const list = Array.isArray(events) ? events : []
      return list.flatMap(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted : [])
    }
    const periodicEnvelopes = async () => {
      const messages = await envelopesOf()
      return messages.filter(message => message.source?.kind === 'hive-periodic-report' && Array.isArray(message.content)
        && message.content.some(block => typeof block.text === 'string' && block.text.startsWith(PREFIX)))
    }
    const parseEnvelope = message => {
      const block = message.content.find(item => typeof item.text === 'string' && item.text.startsWith(PREFIX))
      return JSON.parse(block.text.slice(PREFIX.length))
    }

    // ---- default OFF: a tick with nothing enabled does nothing at all ----
    const beforeAny = reportRequests().length
    const defaultTick = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 15 * MIN) })
    const defaultEnvelopes = await periodicEnvelopes()
    check('P03', 'Default OFF: a tick before any explicit enable triggers nothing',
      { results: [], reportModelRequests: 0, envelopes: 0 },
      { results: defaultTick.results, reportModelRequests: reportRequests().length - beforeAny, envelopes: defaultEnvelopes.length },
      Array.isArray(defaultTick.results) && defaultTick.results.length === 0 && reportRequests().length === beforeAny && defaultEnvelopes.length === 0)

    // ---- an unauthorized session cannot enable (no config persisted) ----
    const otherWorkspace = path.join(temp, 'other-workspace')
    fs.mkdirSync(otherWorkspace, { recursive: true })
    const denied = await api(host.control, 'POST', '/periodic/native-configure-turn', { instruction: '为空间 ' + fixture.alpha.id + ' 启用周期报告，每 60 分钟。', args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 }, workspacePath: otherWorkspace })
    const deniedText = denied.results.map(item => item.text).join('\n')
    const deniedStatus = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-configure-denied.json', denied)
    check('P04', 'A session outside every workspace bound to the space cannot enable periodic reports',
      { denied: true, noConfig: true },
      { textExcerpt: deniedText.slice(0, 200), denied: deniedText.includes('不属于空间'), spaces: Object.keys(deniedStatus.spaces) },
      deniedText.includes('不属于空间') && Object.keys(deniedStatus.spaces).length === 0)

    // ---- T52b hardening: a model-fabricated enable during discussion is refused with zero writes ----
    const fabricated = await api(host.control, 'POST', '/periodic/native-configure-turn', {
      instruction: '我们讨论一下要不要启用周期报告，先不要改任何配置。',
      args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 },
    })
    const fabricatedText = fabricated.results.map(item => item.text).join('\n')
    const statusAfterFabricated = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-configure-fabricated.json', fabricated)
    check('P20', 'A model-fabricated enable during ordinary discussion is refused with zero writes',
      { refused: true, reason: 'no-direct-intent', noConfig: true },
      { textExcerpt: fabricatedText.slice(0, 240), refused: /未形成明确|不授权|拒绝执行|没有直接/.test(fabricatedText), spaces: Object.keys(statusAfterFabricated.spaces) },
      /未形成明确|不授权|拒绝执行|没有直接/.test(fabricatedText) && Object.keys(statusAfterFabricated.spaces).length === 0)

    // ---- args must match the real instruction: an invented interval is refused with zero writes ----
    const mismatch = await api(host.control, 'POST', '/periodic/native-configure-turn', {
      instruction: '为空间 ' + fixture.alpha.id + ' 启用周期报告，每 30 分钟。',
      args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 },
    })
    const mismatchText = mismatch.results.map(item => item.text).join('\n')
    const statusAfterMismatch = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-configure-mismatch.json', mismatch)
    check('P21', 'Tool args that do not match the real user instruction (invented interval) are refused with zero writes',
      { refused: true, reason: 'interval-mismatch', noConfig: true },
      { textExcerpt: mismatchText.slice(0, 240), refused: mismatchText.includes('不一致'), spaces: Object.keys(statusAfterMismatch.spaces) },
      mismatchText.includes('不一致') && Object.keys(statusAfterMismatch.spaces).length === 0)

    // ---- explicit enable through the REAL native tool ----
    const enabled = await api(host.control, 'POST', '/periodic/native-configure-turn', { instruction: '为空间 ' + fixture.alpha.id + ' 启用周期报告，每 60 分钟。', args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 } })
    const enabledText = enabled.results.map(item => item.text).join('\n')
    const statusAfterEnable = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-status-after-enable.json', statusAfterEnable)
    check('P05', 'The space manager explicitly enables periodic reports in a real native turn (default was OFF)',
      { textHasEnabled: true, alphaEnabled: true, interval: 60, betaUnconfigured: true, version: 1 },
      { textExcerpt: enabledText.slice(0, 200), alpha: statusAfterEnable.spaces[fixture.alpha.id] ?? null, beta: statusAfterEnable.spaces[fixture.beta.id] ?? null, version: statusAfterEnable.version },
      enabledText.includes('已启用周期工作报告') && statusAfterEnable.spaces[fixture.alpha.id]?.enabled === true
      && statusAfterEnable.spaces[fixture.alpha.id]?.intervalMinutes === 60 && !statusAfterEnable.spaces[fixture.beta.id])

    // ---- T52b hardening: the status tool cannot be used to read another space ----
    const crossStatus = await api(host.control, 'POST', '/periodic/native-status-turn', {
      tool: 'hive_periodic_report_status',
      instruction: '查看空间 ' + fixture.beta.id + ' 的周期报告状态。',
      args: { spaceId: fixture.beta.id },
    })
    const crossStatusText = crossStatus.results.map(item => item.text).join('\n')
    recordEvidence('periodic-status-cross-space.json', crossStatus)
    check('P22', 'An authorized alpha session asking for the OTHER space status is refused before anything is read (zero leak)',
      { refused: true, mentionsAlpha: false },
      { textExcerpt: crossStatusText.slice(0, 240), refused: crossStatusText.includes('不属于空间'), mentionsAlphaLedger: /delivered|周期报告台账/.test(crossStatusText) },
      crossStatusText.includes('不属于空间') && !/delivered|周期报告台账/.test(crossStatusText))

    // ---- omitted spaceId lists only the authorized spaces ----
    const omittedStatus = await api(host.control, 'POST', '/periodic/native-status-turn', {
      tool: 'hive_periodic_report_status',
      instruction: '看一下我有哪些空间开了周期报告。',
      args: {},
    })
    const omittedStatusText = omittedStatus.results.map(item => item.text).join('\n')
    recordEvidence('periodic-status-omitted.json', omittedStatus)
    check('P23', 'With spaceId omitted the status tool lists only spaces the caller is authorized for (no beta leak)',
      { listsAlpha: true, noBeta: true },
      { textExcerpt: omittedStatusText.slice(0, 300), listsAlpha: omittedStatusText.includes(fixture.alpha.id), noBeta: !omittedStatusText.includes('space-beta') && !omittedStatusText.includes('Beta 空间') },
      omittedStatusText.includes(fixture.alpha.id) && !omittedStatusText.includes('space-beta') && !omittedStatusText.includes('Beta 空间'))

    // ---- not due yet: no model call ----
    const beforeNotDue = reportRequests().length
    const notDue = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 45 * MIN) })
    check('P06', 'Before the interval is due, a tick calls no report model',
      { outcome: 'not-due', reportModelRequests: 0 },
      { outcome: notDue.results?.[0]?.outcome, reportModelRequests: reportRequests().length - beforeNotDue },
      notDue.results?.[0]?.outcome === 'not-due' && reportRequests().length === beforeNotDue)

    // ---- due + NEW activity: one report generated and delivered to the manager ----
    const tick1 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 2 * HOUR) })
    const envelopes1 = await periodicEnvelopes()
    const envelope1 = envelopes1.length > 0 ? parseEnvelope(envelopes1.at(-1)) : null
    recordEvidence('periodic-envelope-first.json', envelope1)
    check('P07', 'A due tick WITH new activity generates exactly one report from the real records and delivers it to the manager session',
      { outcome: 'delivered', newEvents: 3, issuesInRange: 2, lanes: { activity: 1, action: 0, major: 1, delivery: 1, system: 0 }, summary: 'online', reportModels: ['mock-b'], envelopes: 1 },
      {
        outcome: tick1.results?.[0]?.outcome, newEvents: envelope1?.newEvents, issuesInRange: envelope1?.totals?.issuesInRange,
        lanes: envelope1?.totals?.lanes, summary: envelope1?.summary?.status, reportModels: reportModels(), envelopes: envelopes1.length,
        envelopeRange: envelope1?.range ?? null,
      },
      tick1.results?.[0]?.outcome === 'delivered' && envelope1 !== null && envelope1.newEvents === 3 && envelope1.totals.issuesInRange === 2
      && JSON.stringify(envelope1.totals.lanes) === JSON.stringify({ activity: 1, action: 0, major: 1, delivery: 1, system: 0 })
      && envelope1.summary.status === 'online' && envelopes1.length === 1 && reportModels().length === 1 && reportModels()[0] === 'mock-b')

    // ---- pre-enable activity is never re-digested; the range starts at the enable instant ----
    check('P08', 'The first report range starts at the enable instant: pre-enable takeover activity stays excluded',
      { afterEnable: true, mentionsPreEnableTakeover: false },
      { from: envelope1?.from ?? null, enableInstant: statusAfterEnable.spaces[fixture.alpha.id]?.enabledAt ?? null, firstIssueFirstEvent: null },
      envelope1 !== null && typeof envelope1.from === 'string' && envelope1.from >= statusAfterEnable.spaces[fixture.alpha.id].enabledAt)

    // ---- reentrant: repeating the same tick does not duplicate anything ----
    const beforeRepeat = reportRequests().length
    const repeat = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 2 * HOUR) })
    const envelopesAfterRepeat = await periodicEnvelopes()
    check('P09', 'The same tick instant is reentrant: no second model call and no duplicate delivery',
      { outcome: 'not-due', newReportRequests: 0, envelopes: 1 },
      { outcome: repeat.results?.[0]?.outcome, newReportRequests: reportRequests().length - beforeRepeat, envelopes: envelopesAfterRepeat.length },
      repeat.results?.[0]?.outcome === 'not-due' && reportRequests().length === beforeRepeat && envelopesAfterRepeat.length === 1)

    // ---- due but ZERO new activity: no report, no model call, cursor unchanged ----
    const beforeSkip = reportRequests().length
    const tick2 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 3 * HOUR) })
    const statusAfterSkip = await api(host.control, 'GET', '/periodic/status')
    const envelopesAfterSkip = await periodicEnvelopes()
    check('P10', 'A due tick with NO new activity sends nothing: no empty report, no model call, cursor stays',
      { outcome: 'skipped-no-activity', newReportRequests: 0, envelopes: 1, lastOutcome: 'skipped-no-activity', cursorKept: true },
      {
        outcome: tick2.results?.[0]?.outcome, newReportRequests: reportRequests().length - beforeSkip, envelopes: envelopesAfterSkip.length,
        lastOutcome: statusAfterSkip.spaces[fixture.alpha.id]?.lastOutcome,
        cursor: statusAfterSkip.spaces[fixture.alpha.id]?.cursor, expectedCursor: iso(S + 2 * HOUR),
      },
      tick2.results?.[0]?.outcome === 'skipped-no-activity' && reportRequests().length === beforeSkip && envelopesAfterSkip.length === 1
      && statusAfterSkip.spaces[fixture.alpha.id]?.lastOutcome === 'skipped-no-activity'
      && statusAfterSkip.spaces[fixture.alpha.id]?.cursor === iso(S + 2 * HOUR))

    // ---- model failure: statistics delivered with the exact T52a notice, same model only ----
    await mockControl({ report: 'error' })
    const beforeFail = reportRequests().length
    const tick3 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 4 * HOUR + 30 * MIN) })
    const envelopes3 = await periodicEnvelopes()
    const envelope3 = envelopes3.length > 1 ? parseEnvelope(envelopes3.at(-1)) : null
    recordEvidence('periodic-envelope-degraded.json', envelope3)
    check('P11', 'When the report model fails, the periodic report still delivers the statistics with the exact notice on the same explicit model',
      { outcome: 'delivered', summaryStatus: 'unavailable', notice: NOTICE, newEvents: 1, requestsDelta: 1, models: ['mock-b'] },
      {
        outcome: tick3.results?.[0]?.outcome, summaryStatus: envelope3?.summary?.status, notice: envelope3?.summary?.notice,
        newEvents: envelope3?.newEvents, requestsDelta: reportRequests().length - beforeFail, models: reportModels(),
        totals: envelope3?.totals ?? null,
      },
      tick3.results?.[0]?.outcome === 'delivered' && envelope3 !== null && envelope3.summary.status === 'unavailable'
      && envelope3.summary.notice === NOTICE && envelope3.newEvents === 1 && reportRequests().length - beforeFail === 1 && reportModels().length === 1 && reportModels()[0] === 'mock-b')

    // ---- recovery: next period with activity summarizes online again ----
    await mockControl({ report: 'ok' })
    const tick4 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 5 * HOUR + 30 * MIN) })
    const envelopes4 = await periodicEnvelopes()
    const envelope4 = envelopes4.length > 2 ? parseEnvelope(envelopes4.at(-1)) : null
    check('P12', 'After recovery, the next period with new activity summarizes online again on the same model',
      { outcome: 'delivered', summaryStatus: 'online', newEvents: 1, envelopes: 3, models: ['mock-b'] },
      { outcome: tick4.results?.[0]?.outcome, summaryStatus: envelope4?.summary?.status, newEvents: envelope4?.newEvents, envelopes: envelopes4.length, models: reportModels() },
      tick4.results?.[0]?.outcome === 'delivered' && envelope4 !== null && envelope4.summary.status === 'online' && envelope4.newEvents === 1 && envelopes4.length === 3 && reportModels().length === 1 && reportModels()[0] === 'mock-b')

    // ---- explicit disable: every proactive trigger stops immediately ----
    const disabled = await api(host.control, 'POST', '/periodic/native-configure-turn', { instruction: '关闭空间 ' + fixture.alpha.id + ' 的周期报告。', args: { spaceId: fixture.alpha.id, enabled: false } })
    const disabledText = disabled.results.map(item => item.text).join('\n')
    const beforeDisabledTick = reportRequests().length
    const envelopesBeforeDisabledTick = (await periodicEnvelopes()).length
    const tick5 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 6 * HOUR + 30 * MIN) })
    const envelopesAfterDisabledTick = await periodicEnvelopes()
    const statusAfterDisable = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-status-after-disable.json', statusAfterDisable)
    check('P13', 'Disabling stops every proactive trigger: a later tick with pending new activity calls no model and sends nothing',
      { textHasDisabled: true, enabled: false, results: [], newReportRequests: 0, envelopesUnchanged: true },
      {
        textExcerpt: disabledText.slice(0, 160), enabled: statusAfterDisable.spaces[fixture.alpha.id]?.enabled,
        results: tick5.results, newReportRequests: reportRequests().length - beforeDisabledTick,
        envelopesBefore: envelopesBeforeDisabledTick, envelopesAfter: envelopesAfterDisabledTick.length,
      },
      disabledText.includes('已关闭') && statusAfterDisable.spaces[fixture.alpha.id]?.enabled === false
      && Array.isArray(tick5.results) && tick5.results.length === 0 && reportRequests().length === beforeDisabledTick
      && envelopesAfterDisabledTick.length === envelopesBeforeDisabledTick)

    // ---- restart: the versioned ledger survives; nothing is re-sent ----
    const stop2 = await stopHost(host, '2', timeline)
    host = null
    check('P14', 'Host #2 exits gracefully on SIGTERM', { code: 0 }, stop2, stop2.code === 0 && stop2.forcedKill === false)
    host = await startHost({ label: '3', workspace: checkout, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, timeline })
    const statusAfterRestart = await api(host.control, 'GET', '/periodic/status')
    recordEvidence('periodic-status-after-restart.json', statusAfterRestart)
    const beforeRestartTick = reportRequests().length
    const envelopesBeforeRestart = await periodicEnvelopes()
    const tick6 = await api(host.control, 'POST', '/periodic/tick', { now: iso(S + 7 * HOUR + 30 * MIN) })
    const envelopesAfterRestart = await periodicEnvelopes()
    const runs = statusAfterRestart.runs ?? []
    check('P15', 'After a host restart the versioned ledger keeps configs, cursors and runs, and no report is re-sent',
      {
        version: 1, enabled: false, cursor: iso(S + 5 * HOUR + 30 * MIN), runs: 4,
        deliveredRuns: 3, noResend: true, tickNoop: true,
      },
      {
        version: statusAfterRestart.version,
        enabled: statusAfterRestart.spaces[fixture.alpha.id]?.enabled,
        cursor: statusAfterRestart.spaces[fixture.alpha.id]?.cursor,
        runs: runs.length, deliveredRuns: runs.filter(run => run.status === 'delivered').length,
        newReportRequests: reportRequests().length - beforeRestartTick,
        envelopesBefore: envelopesBeforeRestart.length, envelopesAfter: envelopesAfterRestart.length,
        tickResults: tick6.results,
      },
      statusAfterRestart.version === 1 && statusAfterRestart.spaces[fixture.alpha.id]?.enabled === false
      && statusAfterRestart.spaces[fixture.alpha.id]?.cursor === iso(S + 5 * HOUR + 30 * MIN)
      && runs.length === 4 && runs.filter(run => run.status === 'delivered').length === 3
      && reportRequests().length === beforeRestartTick && envelopesAfterRestart.length === envelopesBeforeRestart.length
      && Array.isArray(tick6.results) && tick6.results.length === 0)

    // ---- space isolation: the other space was never configured or reported ----
    check('P16', 'The other space is never configured, triggered or mentioned in any delivered envelope',
      { betaRuns: 0, alphaEnvelopesOnly: true },
      {
        betaSpaces: statusAfterRestart.spaces[fixture.beta.id] ?? null,
        betaRuns: runs.filter(run => run.spaceId === fixture.beta.id).length,
        envelopeMentionsBeta: envelopesAfterRestart.some(message => JSON.stringify(message).includes('space-beta') || JSON.stringify(message).includes('Beta 空间')),
      },
      !statusAfterRestart.spaces[fixture.beta.id] && runs.filter(run => run.spaceId === fixture.beta.id).length === 0
      && !envelopesAfterRestart.some(message => JSON.stringify(message).includes('space-beta') || JSON.stringify(message).includes('Beta 空间')))

    // ---- shutdown race at the real Host: disable during an in-flight blocked summary ----
    const reEnable = await api(host.control, 'POST', '/periodic/native-configure-turn', {
      instruction: '为空间 ' + fixture.alpha.id + ' 启用周期报告，每 60 分钟。',
      args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 },
    })
    const reEnableText = reEnable.results.map(item => item.text).join('\n')
    const statusRe = await api(host.control, 'GET', '/periodic/status')
    const cursorAfterReEnable = statusRe.spaces[fixture.alpha.id]?.cursor ?? null
    const runsBeforeRace = statusRe.runs.length
    const requestsBeforeRace = reportRequests().length
    const envelopesBeforeRace = (await periodicEnvelopes()).length
    await mockControl({ report: 'block' })
    const raceTickPromise = api(host.control, 'POST', '/periodic/tick', { now: iso(S + 9 * HOUR) }, 120_000)
    await waitUntil('blocked report model request', () => {
      const count = reportRequests().length
      return count > requestsBeforeRace ? count : null
    }, 30_000, 200)
    const raceDisable = await api(host.control, 'POST', '/periodic/native-configure-turn', {
      instruction: '关闭空间 ' + fixture.alpha.id + ' 的周期报告。',
      args: { spaceId: fixture.alpha.id, enabled: false },
    })
    const midStatus = await api(host.control, 'GET', '/periodic/status')
    const midEnvelopes = await periodicEnvelopes()
    await mockControl({ report: 'ok' })
    const raceResults = await raceTickPromise
    const statusAfterRace = await api(host.control, 'GET', '/periodic/status')
    const envelopesAfterRace = await periodicEnvelopes()
    recordEvidence('periodic-race-shutdown.json', {
      reEnableText: reEnableText.slice(0, 200), raceDisableText: raceDisable.results.map(item => item.text).join('\n').slice(0, 200),
      raceResults: raceResults.results, cursorAfterReEnable, runsBeforeRace, requestsBeforeRace, envelopesBeforeRace,
      midRuns: midStatus.runs.length, midEnvelopes: midEnvelopes.length,
      afterRuns: statusAfterRace.runs.length, afterEnvelopes: envelopesAfterRace.length, afterCursor: statusAfterRace.spaces[fixture.alpha.id]?.cursor ?? null,
    })
    check('P24', 'Disabling mid-summary cancels the in-flight run at the real Host: model started, then disabled, then released — zero native inject and nothing registered',
      { reEnabled: true, outcome: 'cancelled-disabled', modelRequestsDelta: 1, midRunsUnchanged: true, afterRunsDelta: 0, envelopesDelta: 0, cursorKept: true, disabled: true },
      {
        reEnabled: reEnableText.includes('已启用'), outcome: raceResults.results?.[0]?.outcome,
        modelRequestsDelta: reportRequests().length - requestsBeforeRace,
        midRunsUnchanged: midStatus.runs.length === runsBeforeRace && midEnvelopes.length === envelopesBeforeRace,
        afterRunsDelta: statusAfterRace.runs.length - runsBeforeRace, envelopesDelta: envelopesAfterRace.length - envelopesBeforeRace,
        cursorKept: statusAfterRace.spaces[fixture.alpha.id]?.cursor === cursorAfterReEnable,
        disabled: statusAfterRace.spaces[fixture.alpha.id]?.enabled === false,
      },
      reEnableText.includes('已启用') && raceResults.results?.[0]?.outcome === 'cancelled-disabled'
      && reportRequests().length - requestsBeforeRace === 1
      && midStatus.runs.length === runsBeforeRace && midEnvelopes.length === envelopesBeforeRace
      && statusAfterRace.runs.length === runsBeforeRace && envelopesAfterRace.length === envelopesBeforeRace
      && statusAfterRace.spaces[fixture.alpha.id]?.cursor === cursorAfterReEnable
      && statusAfterRace.spaces[fixture.alpha.id]?.enabled === false)
    const stop3 = await stopHost(host, '3', timeline)
    host = null
    check('P17', 'Host #3 exits gracefully on SIGTERM', { code: 0 }, stop3, stop3.code === 0 && stop3.forcedKill === false)
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = hostFingerprintBefore.dshPackage.digest === hostFingerprintAfter.dshPackage.digest
      && JSON.stringify(hostFingerprintBefore.resourcesManifest) === JSON.stringify(hostFingerprintAfter.resourcesManifest)
    const profileBefore = JSON.stringify(hostFingerprintBefore.existingDesktopProfileFiles)
    const profileAfter = JSON.stringify(hostFingerprintAfter.existingDesktopProfileFiles)
   recordEvidence('daily-profile-fingerprints.json', { before: hostFingerprintBefore.existingDesktopProfileFiles, after: hostFingerprintAfter.existingDesktopProfileFiles, note: 'The isolated hosts run with a temporary DSH_HOME and HOME, so they have no write path to the daily desktop profile; the live GUI may still rewrite cordis.patch.yml asynchronously (session state autosave), which is recorded here rather than treated as a violation.' })
    check('P18', 'The installed Host package tree, resources manifest and daily desktop profile stay byte-identical',
      { hostUnchanged: true, dshPackageDigest: hostFingerprintBefore.dshPackage.digest, profileChangedDuringRun: false },
      { hostUnchanged, dshPackageDigest: hostFingerprintAfter.dshPackage.digest, profileChangedDuringRun: profileBefore !== profileAfter },
      hostUnchanged && profileBefore === profileAfter)

   if (!args.skipRegression) {
     mark('regression_report_check_start')
      const reportOut = path.join(outDir, 'report-regression')
      const regression = await execChecked(process.execPath, [path.join(REPO, 'scripts/run-report-check.mjs'), '--out', reportOut], { cwd: REPO, env: { ...process.env }, timeout: 600_000 })
      const reportEvidencePath = path.join(reportOut, 'evidence.json')
      const regressionEvidence = fs.existsSync(reportEvidencePath) ? JSON.parse(fs.readFileSync(reportEvidencePath, 'utf8')) : null
      recordEvidence('report-regression-evidence.json', regressionEvidence)
      const strictPass = regression.code === 0 && regressionEvidence?.passed === true
      check('P19', 'Regression: the T52a on-demand report check passes with matching environment fingerprints',
        { strictPass: true },
        { strictPass, exitCode: regression.code, failures: regressionEvidence?.failures ?? null },
        strictPass)
      mark('regression_report_check_done', { exitCode: regression.code, strictPass })
    }
  } finally {
    if (host !== null) await stopHost(host, 'cleanup', timeline).catch(() => {})
    if (mock !== null && mock.exitCode === null) mock.kill('SIGTERM')
  }
  const passed = failures.length === 0
  const evidence = {
    runId,
    generatedAt: new Date().toISOString(),
    passed,
    checks,
    failures,
    fixture: { checkStart: iso(S), alpha: fixture?.alpha?.id ?? null, beta: fixture?.beta?.id ?? null, managerSessionId: manager?.sessionId ?? null, intervalMinutes: 60 },
    timeline,
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  process.stdout.write('periodic report check ' + (passed ? 'PASSED' : 'FAILED') + ' (' + (checks.length - failures.length) + '/' + checks.length + ')\n')
  return passed ? 0 : 1
}

process.exitCode = await main()
