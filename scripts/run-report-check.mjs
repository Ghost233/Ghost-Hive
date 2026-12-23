#!/usr/bin/env node
import os from 'node:os'
// Isolated end-to-end verification for Ghost-Hive #69 (T52a): on-demand space
// work reports. Real installed DSH Host, production intake/execution stores, the
// probe report endpoints and a loopback OpenAI-completions stub. Statistics must
// come from real records of exactly one space and range; the Qwen4 summary uses
// the explicit local supervision selection and degrades to statistics-only with
// an exact notice and a retry, never another model.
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
const PROFILE = 'hive-report-probe'
const RANGE = { from: '2026-12-21T01:30:00.000Z', to: '2026-12-21T08:00:00.000Z' }
const NOTICE = 'Qwen4 不可用，当前仅显示基础统计'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence-report'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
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

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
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

function seedStores(stateDir) {
  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const alpha = spaceStore.createSpace({ name: 'Alpha 空间', homeRepoMode: false })
  const beta = spaceStore.createSpace({ name: 'Beta 空间', homeRepoMode: false })
  const alphaKey = 'github.com/acme-org/service-alpha'
  const betaKey = 'github.com/acme-org/service-beta'
  const intake = ({ space, repoKey, number, activity, closed = false, closedAt = null }) => ({
    id: 'intake-' + space.id + '-' + number,
    spaceId: space.id,
    spaceName: space.name,
    mainSessionId: 'session-main-' + space.id,
    repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(), number,
    url: 'https://github.com/acme-org/x/issues/' + number,
    title: '工单 ' + number + ' @ ' + space.name,
    issueState: closed ? 'CLOSED' : 'OPEN',
    issueUpdatedAt: closedAt,
    issueClosedAt: closedAt,
    parentKey: null,
    bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T01:00:00.000Z', sessionId: 'session-main-' + space.id, model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T02:00:00.000Z', sessionId: 'session-main-' + space.id, model: null },
    activity,
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T03:00:00.000Z',
  })
  const intakes = [
    intake({ space: alpha, repoKey: alphaKey, number: 40, closed: true, closedAt: '2026-12-21T04:00:00.000Z', activity: [
      { type: 'takeover', at: '2026-12-21T01:00:00.000Z' },
      { type: 'start-requested', at: '2026-12-21T02:00:00.000Z' },
      { type: 'progress-query', at: '2026-12-21T03:00:00.000Z' },
    ] }),
    intake({ space: alpha, repoKey: alphaKey, number: 41, activity: [{ type: 'takeover', at: '2026-12-20T23:00:00.000Z' }, { type: 'progress-query', at: '' }] }),
    intake({ space: beta, repoKey: betaKey, number: 40, activity: [{ type: 'progress-query', at: '2026-12-21T03:30:00.000Z' }] }),
  ]
  const execution = ({ space, repoKey, number }) => ({
    id: 'execution-report-' + space.id,
    spaceId: space.id,
    repoKey, number,
    issueKey: repoKey + '#' + number,
    dispatchId: 'dispatch-report-' + space.id,
    status: 'settled',
    sessionId: 'session-exec-' + space.id,
    originalSessionId: 'session-exec-' + space.id,
    sessions: [{ sessionId: 'session-exec-' + space.id, openedAt: '2026-12-21T04:30:00.000Z', reason: 'initial', replaces: null }],
    compaction: { count: 1, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
    seats: [
      { id: 'seat-released-' + space.id, slotId: 'slot-2', status: 'released', deliveryId: 'delivery-released-' + space.id, acquiredAt: '2026-12-21T08:30:00.000Z', releasedAt: '2026-12-21T09:00:00.000Z', releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 1, evidence: null },
      { id: 'seat-held-' + space.id, slotId: 'slot-1', status: 'held', deliveryId: 'delivery-held-' + space.id, acquiredAt: '2026-12-21T05:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null },
    ],
    deliveries: [
      { id: 'delivery-observed-' + space.id, sessionId: 'session-exec-' + space.id, requestedAt: '2026-12-21T05:00:10.000Z', acceptedAt: '2026-12-21T05:00:20.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null },
      { id: 'delivery-rejected-' + space.id, sessionId: 'session-exec-' + space.id, requestedAt: '2026-12-21T06:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'rejected', error: 'rejected' },
      { id: 'delivery-unknown-' + space.id, sessionId: 'session-exec-' + space.id, requestedAt: '2026-12-21T07:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: 'unknown' },
    ],
  })
  const executions = [execution({ space: alpha, repoKey: alphaKey, number: 40 }), execution({ space: beta, repoKey: betaKey, number: 40 })]
  fs.writeFileSync(path.join(stateDir, 'intakes.json'), JSON.stringify({ version: 1, intakes }, null, 2) + '\n', { mode: 0o600 })
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify({ version: 1, executions }, null, 2) + '\n', { mode: 0o600 })
  return { alpha, beta, alphaKey, betaKey }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-report-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-report-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-report-check-')) throw new Error('unexpected temp path ' + temp)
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
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-dispatch-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-dispatch-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')
    const checkout = fs.realpathSync(workspace)
    fixture = { ...seedStores(stateDir), checkout }
    recordEvidence('fixture-inputs.json', {
      range: RANGE,
      spaces: JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')),
      intakes: JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')),
      executions: JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')),
    })
    const modelLines = (id, name) => [
      '          - id: ' + JSON.stringify(id),
      '            name: ' + JSON.stringify(name),
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
    ]
    const overlay = [
      '# Temporary overlay generated by scripts/run-report-check.mjs. Never copied to the daily profile.',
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
      '    slotId: "slot-report"',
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
      ...modelLines('mock-a', 'Mock A'),
      ...modelLines('mock-b', 'Mock B'),
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    const webPort = await getFreePort()
    host = await startHost({ label: '1', workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const control = host.control
    const mockControl = async patch => {
      const response = await fetch('http://127.0.0.1:' + mockReady.port + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
      const text = await response.text()
      if (!response.ok) throw new Error('mock control -> ' + response.status + ': ' + text)
      return JSON.parse(text)
    }
    const statsPath = (spaceId, range = RANGE) => '/report/stats?spaceId=' + encodeURIComponent(spaceId) + '&from=' + encodeURIComponent(range.from) + '&to=' + encodeURIComponent(range.to)
    const alphaStats = (await api(control, 'GET', statsPath(fixture.alpha.id))).stats
    recordEvidence('report-stats-alpha.json', alphaStats)
    const expectedLanes = { activity: 1, action: 2, major: 3, delivery: 1, system: 0 }
    check('R01', 'Statistics come from real intake and native receipt events, bounded by the explicit range',
      { issues: 2, issuesInRange: 1, events: 7, lanes: expectedLanes, deliveries: { accepted: 0, observed: 1, rejected: 1, unknown: 1 }, seats: { held: 1, released: 0, duplicateReleases: 0 } },
      { issues: alphaStats.totals.issues, issuesInRange: alphaStats.totals.issuesInRange, events: alphaStats.totals.events, lanes: alphaStats.totals.lanes, deliveries: alphaStats.totals.deliveries, seats: alphaStats.totals.seats },
      alphaStats.totals.issues === 2 && alphaStats.totals.issuesInRange === 1 && alphaStats.totals.events === 7
        && JSON.stringify(alphaStats.totals.lanes) === JSON.stringify(expectedLanes)
        && JSON.stringify(alphaStats.totals.deliveries) === JSON.stringify({ accepted: 0, observed: 1, rejected: 1, unknown: 1 })
        && JSON.stringify(alphaStats.totals.seats) === JSON.stringify({ held: 1, released: 0, duplicateReleases: 0 }))
    const narrowRange = { from: RANGE.from, to: '2026-12-21T05:00:00.000Z' }
    const narrowStats = (await api(control, 'GET', statsPath(fixture.alpha.id, narrowRange))).stats
    check('R02', 'The range end is exclusive: the 05:00 seat reservation is not counted',
      { lastEventAt: '2026-12-21T04:00:00.000Z', seatsHeld: 0 },
      { lastEventAt: narrowStats.issues[0]?.lastEventAt, seatsHeld: narrowStats.totals.seats.held },
      narrowStats.issues[0]?.lastEventAt === '2026-12-21T04:00:00.000Z' && narrowStats.totals.seats.held === 0)
    const betaStats = (await api(control, 'GET', statsPath(fixture.beta.id))).stats
    check('R03', 'Another space is excluded and counted, never mixed into the selected report',
      { alphaOnlyKeys: true, betaOnlyKeys: true, alphaExcluded: { intakes: 1, executions: 1 }, betaEvents: 5, alphaMentionsBeta: false },
      { alphaKeys: alphaStats.issues.map(row => row.issueKey), betaKeys: betaStats.issues.map(row => row.issueKey), alphaExcluded: alphaStats.source.excluded, betaEvents: betaStats.totals.events, alphaMentionsBeta: JSON.stringify(alphaStats).includes(fixture.beta.id) },
      alphaStats.issues.every(row => row.issueKey.startsWith(fixture.alphaKey + '#')) && betaStats.issues.every(row => row.issueKey.startsWith(fixture.betaKey + '#'))
        && alphaStats.source.excluded.intakes === 1 && alphaStats.source.excluded.executions === 1 && betaStats.totals.events === 5 && !JSON.stringify(alphaStats).includes(fixture.beta.id))
    const requestSummary = () => api(control, 'POST', '/report/summary', { spaceId: fixture.alpha.id, from: RANGE.from, to: RANGE.to })
    const reportRequests = () => readJsonLines(reportLog)
    const online = await requestSummary()
    const onlineRequest = reportRequests().at(-1)
    recordEvidence('report-summary-online.json', online)
    check('R04', 'The Qwen4 summary uses the explicit local supervision selection, not the ordinary Agent default',
      { status: 'online', model: 'hive-dispatch-mock/mock-b', requestModel: 'mock-b', summaryNonEmpty: true },
      { status: online.summary.status, model: online.summary.model ? online.summary.model.provider + '/' + online.summary.model.model : null, requestModel: onlineRequest?.body?.model ?? null, summaryChars: online.summary.summary?.length ?? 0 },
      online.summary.status === 'online' && online.summary.model?.model === 'mock-b' && onlineRequest?.body?.model === 'mock-b' && (online.summary.summary ?? '').length > 0)
    await mockControl({ report: 'error' })
    const beforeFailure = reportRequests().length
    const failed = await requestSummary()
    const failedRequests = reportRequests().slice(beforeFailure)
    const statsKept = JSON.stringify(failed.stats.totals) === JSON.stringify(alphaStats.totals) && JSON.stringify(failed.stats.issues) === JSON.stringify(alphaStats.issues)
    recordEvidence('report-summary-unavailable.json', failed)
    check('R05', 'When the model is unavailable the complete statistics stay and the exact notice offers a retry',
      { status: 'unavailable', notice: NOTICE, retryable: true, statsKept: true, modelRequests: 1, requestModel: 'mock-b' },
      { status: failed.summary.status, notice: failed.summary.notice, retryable: failed.summary.retryable, statsKept, modelRequests: failedRequests.length, requestModel: failedRequests.at(-1)?.body?.model ?? null, errorCode: failed.summary.error?.code ?? null },
      failed.summary.status === 'unavailable' && failed.summary.notice === NOTICE && failed.summary.retryable === true && statsKept && failedRequests.length === 1 && failedRequests.at(-1)?.body?.model === 'mock-b')
    const retryFailed = await requestSummary()
    const allReportModels = [...new Set(reportRequests().map(entry => entry.body?.model).filter(Boolean))]
    recordEvidence('report-summary-retry-failed.json', retryFailed)
    check('R06', 'A repeated failure keeps statistics and the notice, and never switches to another or paid model',
      { status: 'unavailable', noticeKept: true, statsKept: true, models: ['mock-b'] },
      { status: retryFailed.summary.status, noticeKept: retryFailed.summary.notice === NOTICE, statsKept: JSON.stringify(retryFailed.stats.totals) === JSON.stringify(alphaStats.totals), models: allReportModels },
      retryFailed.summary.status === 'unavailable' && retryFailed.summary.notice === NOTICE && JSON.stringify(retryFailed.stats.totals) === JSON.stringify(alphaStats.totals) && allReportModels.length === 1 && allReportModels[0] === 'mock-b')
    await mockControl({ report: 'ok' })
    const recovered = await requestSummary()
    recordEvidence('report-summary-recovered.json', recovered)
    check('R07', 'An explicit regenerate after recovery produces the summary on the same local model',
      { status: 'online', model: 'mock-b', statsKept: true },
      { status: recovered.summary.status, model: recovered.summary.model?.model ?? null, statsKept: JSON.stringify(recovered.stats.totals) === JSON.stringify(alphaStats.totals) },
      recovered.summary.status === 'online' && recovered.summary.model?.model === 'mock-b' && JSON.stringify(recovered.stats.totals) === JSON.stringify(alphaStats.totals))
    let unknownError = null
    try { await api(control, 'GET', statsPath('space-missing')) } catch (error) { unknownError = error.message }
    check('R08', 'An unknown space is rejected instead of producing an empty report',
      { errorIncludes: '空间不存在' },
      { error: unknownError },
      typeof unknownError === 'string' && unknownError.includes('空间不存在'))
    const nativeTurn = body => api(control, 'POST', '/report/native-turn', body)
    const nativeOnline = await nativeTurn({ spaceId: fixture.alpha.id, from: RANGE.from, to: RANGE.to })
    const nativeText = nativeOnline.results.map(item => item.text).join('\n')
    const modelRequests = () => readJsonLines(mockLog).filter(entry => entry.event === 'request')
    const reportModels = [...new Set(modelRequests().filter(entry => entry.scenario === 'report').map(entry => entry.model))]
    const agentModels = [...new Set(modelRequests().filter(entry => entry.scenario !== 'report').map(entry => entry.model))]
    recordEvidence('report-native-tool-online.json', nativeOnline)
    check('R11', 'The real hive_space_work_report tool runs in a native session turn, authorized by workspace membership, and summarizes with the explicit local model',
      { toolText: '工作报告 + Qwen4', access: 'workspace', reportModels: ['mock-b'], agentModels: ['mock-a'] },
      { textExcerpt: nativeText.slice(0, 300), reportModels, agentModels },
      nativeText.includes('工作报告 · Alpha 空间') && nativeText.includes('空间授权：绑定工作区成员') && nativeText.includes('Qwen4 总结')
        && reportModels.length === 1 && reportModels[0] === 'mock-b' && agentModels.includes('mock-a'))
    await mockControl({ report: 'error' })
    const beforeOffline = reportRequests().length
    const nativeOffline = await nativeTurn({ spaceId: fixture.alpha.id, from: RANGE.from, to: RANGE.to })
    const offlineText = nativeOffline.results.map(item => item.text).join('\n')
    const offlineRequests = reportRequests().slice(beforeOffline)
    recordEvidence('report-native-tool-unavailable.json', nativeOffline)
    check('R12', 'The native tool keeps basic statistics with the exact notice when the model fails, and requests the same model once',
      { notice: NOTICE, hasStats: true, requests: 1, model: 'mock-b' },
      { hasNotice: offlineText.includes(NOTICE), hasStats: offlineText.includes('事件 7'), requests: offlineRequests.length, models: [...new Set(offlineRequests.map(entry => entry.body?.model))] },
      offlineText.includes(NOTICE) && offlineText.includes('事件 7') && offlineRequests.length === 1 && offlineRequests[0]?.body?.model === 'mock-b')
    await mockControl({ report: 'ok' })
    const beforeWrongSpace = reportRequests().length
    const wrongSpace = await nativeTurn({ spaceId: fixture.beta.id, from: RANGE.from, to: RANGE.to })
    const wrongText = wrongSpace.results.map(item => item.text).join('\n')
    recordEvidence('report-native-tool-wrong-space.json', wrongSpace)
    check('R13', 'A guessed other space id from an authorized session is refused with no statistics and no report-model request',
      { denied: true, noStats: true, newReportRequests: 0 },
      { textExcerpt: wrongText.slice(0, 200), denied: wrongText.includes('不属于空间'), noStats: !wrongText.includes('工作报告') && !wrongText.includes('Qwen4'), newReportRequests: reportRequests().length - beforeWrongSpace },
      wrongText.includes('不属于空间') && !wrongText.includes('工作报告') && !wrongText.includes('Qwen4') && reportRequests().length === beforeWrongSpace)
    const otherWorkspace = path.join(temp, 'other-workspace')
    fs.mkdirSync(otherWorkspace, { recursive: true })
    const beforeUnaffiliated = reportRequests().length
    const unaffiliated = await nativeTurn({ spaceId: fixture.alpha.id, from: RANGE.from, to: RANGE.to, workspacePath: otherWorkspace })
    const unaffiliatedText = unaffiliated.results.map(item => item.text).join('\n')
    recordEvidence('report-native-tool-unaffiliated.json', unaffiliated)
    check('R14', 'A session outside every workspace bound to the space is refused even with the correct space id',
      { denied: true, noStats: true, newReportRequests: 0 },
      { textExcerpt: unaffiliatedText.slice(0, 200), denied: unaffiliatedText.includes('不属于空间'), noStats: !unaffiliatedText.includes('工作报告') && !unaffiliatedText.includes('Qwen4'), newReportRequests: reportRequests().length - beforeUnaffiliated },
      unaffiliatedText.includes('不属于空间') && !unaffiliatedText.includes('工作报告') && !unaffiliatedText.includes('Qwen4') && reportRequests().length === beforeUnaffiliated)
    const hostStop = await stopHost(host, '1', timeline)
    host = null
    check('R09', 'Host exits gracefully on SIGTERM', { code: 0 }, hostStop, hostStop.code === 0)
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('R10', 'Installed Host tree and existing daily desktop profile stay byte-identical',
      { hostUnchanged: true, dshPackageDigest: hostFingerprintBefore.dshPackage.digest },
      { hostUnchanged, dshPackageDigest: hostFingerprintAfter.dshPackage.digest },
      hostUnchanged)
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
    fixture: fixture === null ? null : { alpha: fixture.alpha.id, beta: fixture.beta.id, alphaKey: fixture.alphaKey, betaKey: fixture.betaKey, range: RANGE },
    timeline,
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  process.stdout.write('report check ' + (passed ? 'PASSED' : 'FAILED') + ' (' + (checks.length - failures.length) + '/' + checks.length + ')\n')
  return passed ? 0 : 1
}

process.exitCode = await main()
