#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T28 (direct executor/owner exchange).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic Git
// checkout, loads the local Hive bundle plus the existing T19 probe through a
// temporary --patch overlay, and replaces only the model route with a loopback
// OpenAI-completions stub. Sessions, inbox, turns, logs and persistence are the
// real native services.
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
const PROFILE = 'hive-exchange-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence-exchange'), keepTemp: false }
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
function hashTree(rootPath) {
  const entries = []
  let totalBytes = 0
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(rootPath, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { entries.push(`${rel}\0link\0${fs.readlinkSync(full)}`); continue }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      entries.push(`${rel}\0${stat.size}\0${sha256File(full)}`)
    }
  }
  walk(rootPath)
  return { root: rootPath, fileCount: entries.length, totalBytes, digest: sha256(entries.join('\n')) }
}
function fingerprintHost() {
  const hostPackage = hashTree(INSTALL_DIR)
  const home = os.homedir()
  const profileFiles = ['package.json', 'cordis.patch.yml', 'cordis.yml']
    .map(name => path.join(home, '.dsh/profiles/desktop', name))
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
async function api(control, method, pathname, body, timeout = 180_000) {
  const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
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
  } catch (error) { return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 } }
}
async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }
async function initFixture(rootPath) {
  const checkout = path.join(rootPath, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# exchange fixture\n')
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
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return url !== null && control !== null
  }, 45_000, 200)
  timeline.push({ at: new Date().toISOString(), step: 'host_ready', detail: { pid: child.pid, url: url.replace(/token=.*/, 'token=<redacted>'), controlPort: control.port, startupMs: Date.now() - startedAt } })
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr }
}
async function stopHost(host, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); const killed = await host.exit; timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...killed, forcedKill: true } }); return { ...killed, forcedKill: true } }
  timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...result, forcedKill: false } })
  return { ...result, forcedKill: false }
}

function eventText(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  if (typeof content === 'string') return content
  return (Array.isArray(content) ? content : []).filter(block => block?.type === 'text').map(block => block.text).join('')
}
function requestIds(events) {
  const ids = []
  for (const event of events) {
    if (typeof event?.data?.source?.rpcId === 'string') ids.push(event.data.source.rpcId)
    for (const item of Array.isArray(event?.data?.inserted) ? event.data.inserted : []) if (typeof item?.source?.rpcId === 'string') ids.push(item.source.rpcId)
  }
  return ids
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-exchange-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const { ensureEmptyOutputDirectory } = await import('./lib/reuse-output.mjs')
  const outDir = ensureEmptyOutputDirectory(args.out)
  const rawDir = path.join(outDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-exchange-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-exchange-check-')) throw new Error(`unexpected temp path ${temp}`)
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
  const check = (id, description, expected, actual, pass) => { checks.push({ id, description, expected, actual, pass: Boolean(pass) }); if (!pass) failures.push(id) }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }

  const mockKey = `probe-${crypto.randomBytes(12).toString('hex')}`
  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    HIVE_EXCHANGE_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let exitCode = 1
  let evidence = null
  try {
    mark('run_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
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
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-exchange-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], { cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_EXCHANGE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-exchange-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-exchange-mock"',
      '    model: "mock-exchange"',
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
      '- id: hive-dispatch-probe',
      '  config:',
      '    exchange: true',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-exchange-probe"',
      '    issueNumber: 34',
      '    issueTitle: "Exchange probe"',
      '    slotId: "exchange-slot-probe"',
      '    controlToken: ' + JSON.stringify(controlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
      '    remoteUrl: ' + JSON.stringify(`https://github.com/${OWNER}/${REPO_NAME}.git`),
      '- insert:',
      '    - id: llm-pi-ai-hive-exchange-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-exchange-mock"',
      '        displayName: "Hive Exchange Mock"',
      '        apiKeyEnv: "HIVE_EXCHANGE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify(`http://127.0.0.1:${mockReady.port}/v1`),
      '        models:',
      '          - id: "mock-exchange"',
      '            name: "Mock Exchange"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const control = host.control
    const getStatus = () => api(control, 'GET', '/status')
    const getExchangeStatus = () => api(control, 'GET', '/exchange/status')
    const getEvents = sessionId => api(control, 'GET', `/events?sessionId=${encodeURIComponent(sessionId)}`)
    const submit = body => api(control, 'POST', '/exchange', body)
    const status = await getStatus()
    recordEvidence('host-status-initial.json', status)
    const setup = await api(control, 'POST', '/exchange/setup')
    recordEvidence('exchange-setup.json', setup)
    const executorA = setup.executors.find(item => item.number === 34)
    const executorB = setup.executors.find(item => item.number === 35)
    check('V01', 'The existing T19 probe boots a real isolated Host and creates two executor sessions, an owner and a manager from managed records',
      { hostOk: true, dshHome, executors: 2, owner: true, manager: true },
      { hostOk: status.ok === true, dshHome: status.dshHome, executors: setup.executors.map(item => item.ticket), ownerSessionId: setup.ownerSessionId, managerSessionId: setup.managerSessionId },
      status.ok === true && status.dshHome === dshHome && setup.executors.length === 2 && Boolean(setup.ownerSessionId) && Boolean(setup.managerSessionId))

    const waitExchange = (id, predicate, label, timeoutMs = 90_000) => waitUntil(label, async () => {
      const current = await api(control, 'GET', '/exchange/status')
      const record = current.exchanges.find(item => item.exchangeId === id)
      return record && predicate(record, current) ? { record, current } : null
    }, timeoutMs, 300)

    // ---- Direct executor-to-executor version and evidence exchange ----
    mark('direct_exchange_start')
    const direct = await submit({ exchangeId: 'ex-a2b', fromSessionId: executorA.sessionId, target: executorB.sessionId, kind: 'integration', message: '请核对接口版本 v2。', version: { branch: 'issue/34', commit: 'abc123', worktreePath: executorA.worktreePath }, evidence: [{ command: 'node --test tests/exchange.test.mjs', exitCode: 0, summary: '7 pass' }] })
    const directSettled = await waitExchange('ex-a2b', record => record.status === 'reply-routed', 'direct exchange reply routed')
    const aEvents = await getEvents(executorA.sessionId)
    const bEvents = await getEvents(executorB.sessionId)
    const aIds = requestIds(aEvents)
    const bIds = requestIds(bEvents)
    recordEvidence('exchange-direct.json', { direct, record: directSettled.record, aIds, bIds, aTexts: aEvents.map(eventText).filter(Boolean), bTexts: bEvents.map(eventText).filter(Boolean) })
    check('V02', 'One executor exchanges version and integration evidence directly with another executor; the reply routes back to the origin session bound to the same ticket',
      { requestToB: 'hive:exchange:ex-a2b', replyToA: 'hive:exchange-reply:ex-a2b', ticket: `${OWNER}/${REPO_NAME}#34`, noManagerRelay: true },
      { requestToB: bIds.includes('hive:exchange:ex-a2b'), replyToA: aIds.includes('hive:exchange-reply:ex-a2b'), ticket: (JSON.parse(aEvents.map(eventText).find(text => text.includes('[HIVE-EXCHANGE-REPLY]'))?.slice('[HIVE-EXCHANGE-REPLY] '.length) ?? '{}')).ticket, managerGotRequest: (await getEvents(setup.managerSessionId)).some(event => requestIds([event]).includes('hive:exchange:ex-a2b')) },
      bIds.includes('hive:exchange:ex-a2b') && aIds.includes('hive:exchange-reply:ex-a2b') && !(await getEvents(setup.managerSessionId)).some(event => requestIds([event]).includes('hive:exchange:ex-a2b')))

    // ---- Concurrent exchanges in both directions ----
    mark('concurrent_exchange_start')
    const [a2b, b2a] = await Promise.all([
      submit({ exchangeId: 'ex-c-a2b', fromSessionId: executorA.sessionId, target: executorB.sessionId, kind: 'integration', message: '并发 A→B' }),
      submit({ exchangeId: 'ex-c-b2a', fromSessionId: executorB.sessionId, target: executorA.sessionId, kind: 'integration', message: '并发 B→A' }),
    ])
    const [settledA2B, settledB2A] = await Promise.all([
      waitExchange('ex-c-a2b', record => record.status === 'reply-routed', 'concurrent A→B routed'),
      waitExchange('ex-c-b2a', record => record.status === 'reply-routed', 'concurrent B→A routed'),
    ])
    const aAfter = requestIds(await getEvents(executorA.sessionId))
    const bAfter = requestIds(await getEvents(executorB.sessionId))
    recordEvidence('exchange-concurrent.json', { a2b, b2a, settledA2B: settledA2B.record, settledB2A: settledB2A.record, aAfter, bAfter })
    check('V03', 'Concurrent replies never cross: A receives only the reply for its own exchange and B only the reply for its own',
      { aHasOwnReply: true, aLacksPeerReply: true, bHasOwnReply: true, bLacksPeerReply: true },
      { aHasOwnReply: aAfter.includes('hive:exchange-reply:ex-c-a2b'), aLacksPeerReply: !aAfter.includes('hive:exchange-reply:ex-c-b2a'), bHasOwnReply: bAfter.includes('hive:exchange-reply:ex-c-b2a'), bLacksPeerReply: !bAfter.includes('hive:exchange-reply:ex-c-a2b') },
      aAfter.includes('hive:exchange-reply:ex-c-a2b') && !aAfter.includes('hive:exchange-reply:ex-c-b2a') && bAfter.includes('hive:exchange-reply:ex-c-b2a') && !bAfter.includes('hive:exchange-reply:ex-c-a2b'))

    // ---- Contract change traces back to the original ticket ----
    mark('contract_exchange_start')
    const contract = await submit({ exchangeId: 'ex-contract', fromSessionId: executorA.sessionId, target: executorB.sessionId, kind: 'contract-change', message: '字段需要从 v1 改为 v2。', contractChange: { field: 'payload.version', from: 'v1', to: 'v2', reason: '兼容性' } })
    const contractSettled = await waitExchange('ex-contract', record => record.status === 'reply-routed' && record.contract?.status === 'accepted', 'contract accepted')
    const intakes = (await getStatus()).intakes
    const intake34 = intakes.find(item => item.number === 34)
    recordEvidence('exchange-contract.json', { contract, record: contractSettled.record, intake34 })
    check('V04', 'A contract change stays traced to the original ticket in both the exchange record and the ticket intake activity',
      { originalTicket: `${OWNER}/${REPO_NAME}#34`, status: 'accepted', trace: 'intake-activity', recorded: true, accepted: true },
      { originalTicket: contractSettled.record.contract?.originalTicket, status: contractSettled.record.contract?.status, trace: contractSettled.record.contract?.trace, recorded: intake34?.activity?.some(item => item.type === 'exchange-contract-change-recorded' && item.detail?.exchangeId === 'ex-contract'), accepted: intake34?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-contract') },
      contractSettled.record.contract?.originalTicket === `${OWNER}/${REPO_NAME}#34` && contractSettled.record.contract?.status === 'accepted' && contractSettled.record.contract?.trace === 'intake-activity' && intake34?.activity?.some(item => item.type === 'exchange-contract-change-recorded' && item.detail?.exchangeId === 'ex-contract') === true && intake34?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-contract') === true)

    // ---- Out-of-scope write is escalated, never delivered, and changes no permission ----
    mark('scope_exchange_start')
    const workspacesBefore = (await getStatus()).workspaces
    const bEventsBefore = await getEvents(executorB.sessionId)
    const scope = await submit({ exchangeId: 'ex-scope', fromSessionId: executorA.sessionId, target: executorB.sessionId, kind: 'scope-request', message: '请写到对方工作树之外。', requestedWrites: [path.join(temp, 'outside/out.txt')] })
    const scopeSettled = await waitExchange('ex-scope', record => record.status === 'escalated', 'scope escalation recorded')
    await sleep(1500)
    const bEventsAfter = await getEvents(executorB.sessionId)
    const managerEvents = await getEvents(setup.managerSessionId)
    const workspacesAfter = (await getStatus()).workspaces
    recordEvidence('exchange-scope.json', { scope, record: scopeSettled.record, bRequestIdsBefore: requestIds(bEventsBefore), bRequestIdsAfter: requestIds(bEventsAfter), managerIds: requestIds(managerEvents), workspacesBefore, workspacesAfter })
    check('V05', 'An out-of-scope write request is escalated to the manager instead of the receiver, and no workspace or permission changes',
      { escalated: true, delivered: false, receiverGotRequest: false, managerGotEscalation: true, workspacesUnchanged: true, permissionEvents: 0 },
      { escalated: scopeSettled.record.escalation !== null, delivered: scopeSettled.record.delivered, receiverGotRequest: requestIds(bEventsAfter).includes('hive:exchange:ex-scope'), managerGotEscalation: requestIds(managerEvents).includes('hive:exchange-escalate:ex-scope'), workspacesUnchanged: JSON.stringify(workspacesBefore) === JSON.stringify(workspacesAfter), permissionEvents: bEventsAfter.slice(bEventsBefore.length).filter(event => event.type === 'sandbox/mode' || event.type === 'permission/preset').length },
      scopeSettled.record.escalation !== null && scopeSettled.record.delivered === false && !requestIds(bEventsAfter).includes('hive:exchange:ex-scope') && requestIds(managerEvents).includes('hive:exchange-escalate:ex-scope') && JSON.stringify(workspacesBefore) === JSON.stringify(workspacesAfter) && bEventsAfter.slice(bEventsBefore.length).filter(event => event.type === 'sandbox/mode' || event.type === 'permission/preset').length === 0)

    // ---- Owner exchange ----
    mark('owner_exchange_start')
    const owner = await submit({ exchangeId: 'ex-owner', fromSessionId: executorA.sessionId, target: 'owner', message: '模块边界怎么定？' })
    await waitUntil('owner running', () => fs.existsSync(mockLog) && fs.readFileSync(mockLog, 'utf8').includes('"exchangeId":"ex-owner"'), 10000, 25)
    const burst = await Promise.all([executorA, executorB].map(executor => submit({
      exchangeId: 'batch-' + executor.number, fromSessionId: executor.sessionId, target: 'owner', kind: 'integration',
      message: '核对工单 ' + executor.number, version: { commit: 'rev' + executor.number },
      evidence: [{ command: 'node --test', exitCode: 0, summary: 'evidence-' + executor.number }],
    })))
    const batch = await Promise.all([34, 35].map(number => waitExchange('batch-' + number, record => record.status === 'reply-routed', 'batch reply ' + number, 20000)))
    const batchId = batch[0].record.coalesceBatch?.requestId
    const ownerEvents = await getEvents(setup.ownerSessionId)
    const batchTurns = ownerEvents.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === batchId)
    // The inbox insertion and its later user/message share the same request ID.
    // Count actual input turns, so a duplicate turn still fails this check.
    const replies = await Promise.all([executorA, executorB].map(executor => waitUntil('reply input ' + executor.number, async () => {
      const turns = (await getEvents(executor.sessionId)).filter(event => event.type === 'user/message' && event.data?.source?.rpcId?.startsWith('hive:exchange-reply:batch-'))
      return turns.length ? turns.map(event => ({ requestId: event.data.source.rpcId, text: eventText(event) })) : null
    }, 20000, 100)))
    const payload = batchTurns.map(eventText).join('\n')
    const validBatch = Boolean(batchId) && batchTurns.length === 1 && batch[1].record.coalesceBatch?.requestId === batchId
      && [34, 35].every((n, i) => burst[i].delivered === false && payload.includes('rev' + n) && payload.includes('evidence-' + n)
        && replies[i].length === 1 && replies[i][0].text.includes('evidence-accepted:核对工单 ' + n) && replies[i][0].requestId === 'hive:exchange-reply:batch-' + n)
    recordEvidence('busy-owner-batch.json', { burst, batchId, batchTurns, replies, records: batch.map(item => item.record) })
    check('V14', 'Two tickets share one native owner turn and each reply returns only to its own executor',
      { turns: 1, routed: 2 }, { turns: batchTurns.length, batchId, replies }, validBatch)
    const ownerSettled = await waitExchange('ex-owner', record => record.status === 'reply-routed', 'owner reply routed')
    const ownerIds = requestIds(await getEvents(setup.ownerSessionId))
    const aOwnerIds = requestIds(await getEvents(executorA.sessionId))
    recordEvidence('exchange-owner.json', { owner, record: ownerSettled.record, ownerIds, aOwnerIds })
    check('V06', 'An executor exchanges with the repository owner directly and the owner reply routes back to the executor',
      { requestToOwner: 'hive:exchange:ex-owner', replyToA: 'hive:exchange-reply:ex-owner' },
      { requestToOwner: ownerIds.includes('hive:exchange:ex-owner'), replyToA: aOwnerIds.includes('hive:exchange-reply:ex-owner') },
      ownerIds.includes('hive:exchange:ex-owner') && aOwnerIds.includes('hive:exchange-reply:ex-owner'))

    // ---- Owner verifies a public contract with a concrete reference ----
    mark('owner_contract_verification_start')
    const ownerContract = await submit({
      exchangeId: 'ex-owner-contract', fromSessionId: executorA.sessionId, target: 'owner', kind: 'contract-change',
      message: '请核对订单响应公共契约是否允许 total 改为整数。',
      evidence: [{ command: 'rg "total" docs/public-api.md', exitCode: 0, summary: '现约定为 string' }],
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '统一金额单位' },
    })
    const ownerContractSettled = await waitExchange('ex-owner-contract', record => record.status === 'reply-routed' && record.contract?.status === 'accepted', 'owner contract verified')
    const ownerContractIntake = (await getStatus()).intakes.find(item => item.number === 34)
    recordEvidence('exchange-owner-contract.json', { ownerContract, record: ownerContractSettled.record, intake: ownerContractIntake })
    check('V08', 'The owner directly verifies a public contract, answers the original executor, and records the public reference on the intake',
      { status: 'accepted', verifiedBy: setup.ownerSessionId, contractRef: 'docs/public-api.md#orders', acceptedTrace: true },
      { status: ownerContractSettled.record.contract?.status, verifiedBy: ownerContractSettled.record.contract?.verifiedBy?.sessionId, contractRef: ownerContractSettled.record.contract?.contractRef, acceptedTrace: ownerContractIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-owner-contract' && item.detail?.contractRef === 'docs/public-api.md#orders') },
      ownerContractSettled.record.contract?.status === 'accepted' && ownerContractSettled.record.contract?.verifiedBy?.sessionId === setup.ownerSessionId && ownerContractSettled.record.contract?.verifiedBy?.role === 'owner' && ownerContractSettled.record.contract?.contractRef === 'docs/public-api.md#orders' && ownerContractIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-owner-contract' && item.detail?.contractRef === 'docs/public-api.md#orders') === true)

    // ---- Owner classifies an internal implementation detail as not a contract ----
    mark('implementation_note_start')
    await submit({
      exchangeId: 'ex-internal-note', fromSessionId: executorA.sessionId, target: 'owner', kind: 'contract-change',
      message: '[MOCK-INTERNAL] 讨论重试间隔的内部实现细节。',
      contractChange: { field: 'retry delay', from: 'fixed 1s', to: 'exponential backoff', contractRef: 'docs/public-api.md#errors', reason: '内部重试调整' },
    })
    const internalSettled = await waitExchange('ex-internal-note', record => record.status === 'reply-routed' && record.contract?.status === 'implementation-only', 'internal note classified')
    const internalIntake = (await getStatus()).intakes.find(item => item.number === 34)
    recordEvidence('exchange-internal-note.json', { record: internalSettled.record, intake: internalIntake })
    check('V09', 'An owner-classified internal implementation detail stays implementation-only and never becomes an accepted contract',
      { status: 'implementation-only', scope: 'internal-implementation', acceptedTrace: false, classifiedTrace: true },
      { status: internalSettled.record.contract?.status, scope: internalSettled.record.contract?.scope, acceptedTrace: internalIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-internal-note'), classifiedTrace: internalIntake?.activity?.some(item => item.type === 'exchange-implementation-note-classified' && item.detail?.exchangeId === 'ex-internal-note') },
      internalSettled.record.contract?.status === 'implementation-only' && internalSettled.record.contract?.scope === 'internal-implementation' && internalIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-internal-note') === false && internalIntake?.activity?.some(item => item.type === 'exchange-implementation-note-classified' && item.detail?.exchangeId === 'ex-internal-note') === true)

    // ---- Public contract disagreement is preserved and adjudicated by the manager within authority ----
    mark('contract_dispute_start')
    await submit({
      exchangeId: 'ex-dispute', fromSessionId: executorA.sessionId, target: 'owner', kind: 'contract-change',
      message: '[MOCK-REJECT] 请核对公共契约是否允许 total 改为整数。',
      evidence: [{ command: 'rg "total" src/orders.js', exitCode: 0, summary: '调用端按整数解析' }],
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '统一金额单位' },
    })
    const disputeSettled = await waitExchange('ex-dispute', record => record.status === 'adjudicated' && record.adjudication?.deliveries?.filter(item => item.delivered).length === 2, 'dispute adjudicated to both sides')
    const disputeIntake = (await getStatus()).intakes.find(item => item.number === 34)
    const disputeStatus = (await getExchangeStatus()).exchanges.find(item => item.exchangeId === 'ex-dispute')
    const managerDisputeIds = requestIds(await getEvents(setup.managerSessionId))
    const aDisputeIds = requestIds(await getEvents(executorA.sessionId))
    const ownerDisputeIds = requestIds(await getEvents(setup.ownerSessionId))
    recordEvidence('exchange-dispute.json', { record: disputeStatus, escalations: (await getExchangeStatus()).escalations.filter(item => item.exchangeId === 'ex-dispute'), intake: disputeIntake, managerDisputeIds, aDisputeIds, ownerDisputeIds })
    check('V10', 'A rejected public contract keeps both sides evidence, escalates to the manager, and the within-authority ruling returns to both sessions',
      { proposerEvidence: 1, responderEvidence: 1, responderVerdict: 'rejected', managerEscalated: true, decision: 'accepted', resolvedBy: setup.managerSessionId, originNotified: true, targetNotified: true, acceptedTrace: true },
      { proposerEvidence: disputeStatus?.dispute?.positions?.proposer?.evidence?.length, responderEvidence: disputeStatus?.dispute?.positions?.responder?.evidence?.length, responderVerdict: disputeStatus?.dispute?.positions?.responder?.verdict, managerEscalated: managerDisputeIds.includes('hive:exchange-escalate:ex-dispute'), decision: disputeStatus?.dispute?.resolution?.decision, resolvedBy: disputeStatus?.contract?.resolvedBy, originNotified: aDisputeIds.includes('hive:exchange-adjudication:ex-dispute:origin'), targetNotified: ownerDisputeIds.includes('hive:exchange-adjudication:ex-dispute:target'), acceptedTrace: disputeIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-dispute' && item.detail?.resolvedBy === setup.managerSessionId) },
      disputeStatus?.dispute?.positions?.proposer?.evidence?.length === 1 && disputeStatus?.dispute?.positions?.responder?.evidence?.length === 1 && disputeStatus?.dispute?.positions?.responder?.verdict === 'rejected' && managerDisputeIds.includes('hive:exchange-escalate:ex-dispute') && disputeStatus?.dispute?.resolution?.decision === 'accepted' && disputeStatus?.contract?.resolvedBy === setup.managerSessionId && aDisputeIds.includes('hive:exchange-adjudication:ex-dispute:origin') && ownerDisputeIds.includes('hive:exchange-adjudication:ex-dispute:target') && disputeIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-dispute' && item.detail?.resolvedBy === setup.managerSessionId) === true)

    // ---- The manager refers a dispute beyond authority to the user ----
    mark('manager_user_referral_start')
    await submit({
      exchangeId: 'ex-user-referral', fromSessionId: executorA.sessionId, target: 'owner', kind: 'contract-change',
      message: '[MOCK-REJECT] 请核对公共契约金额格式。',
      contractChange: { field: 'orders response total', from: 'string', to: 'decimal-string', contractRef: 'docs/public-api.md#orders', reason: '[MOCK-USER-REFERRAL] 公共契约版本与业务取舍' },
    })
    const referralSettled = await waitExchange('ex-user-referral', record => record.dispute?.status === 'awaiting-user' && record.escalation?.disposition === 'user', 'dispute referred to user')
    const referralIntake = (await getStatus()).intakes.find(item => item.number === 34)
    recordEvidence('exchange-user-referral.json', { record: referralSettled.record, escalations: (await getExchangeStatus()).escalations.filter(item => item.exchangeId === 'ex-user-referral'), intake: referralIntake })
    check('V11', 'A dispute beyond manager authority is referred to the user without resolving the contract and records the user decision requirement',
      { dispute: 'awaiting-user', contractStatus: 'rejected', disposition: 'user', targetRole: 'user', escalationStatus: 'awaiting-user', userDecisionTrace: true, acceptedTrace: false },
      { dispute: referralSettled.record.dispute?.status, contractStatus: referralSettled.record.contract?.status, disposition: referralSettled.record.escalation?.disposition, targetRole: referralSettled.record.escalation?.targetRole, escalationStatus: referralSettled.record.escalation?.status, userDecisionTrace: referralIntake?.activity?.some(item => item.type === 'exchange-user-decision-required' && item.detail?.exchangeId === 'ex-user-referral'), acceptedTrace: referralIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-user-referral') },
      referralSettled.record.dispute?.status === 'awaiting-user' && referralSettled.record.contract?.status === 'rejected' && referralSettled.record.escalation?.disposition === 'user' && referralSettled.record.escalation?.targetRole === 'user' && referralSettled.record.escalation?.status === 'awaiting-user' && referralIntake?.activity?.some(item => item.type === 'exchange-user-decision-required' && item.detail?.exchangeId === 'ex-user-referral') === true && referralIntake?.activity?.some(item => item.type === 'exchange-contract-change-accepted' && item.detail?.exchangeId === 'ex-user-referral') === false)

    // ---- A proposal that changes requirements goes directly to the user, never to the manager or receiver ----
    mark('beyond_authority_proposal_start')
    const ownerBeforeBeyond = requestIds(await getEvents(setup.ownerSessionId))
    const managerBeforeBeyond = requestIds(await getEvents(setup.managerSessionId))
    const beyond = await submit({
      exchangeId: 'ex-beyond-proposal', fromSessionId: executorA.sessionId, target: 'owner', kind: 'contract-change',
      message: '这项公共契约调整会改变原需求验收范围。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '改变验收范围', changesRequirements: true },
    })
    await sleep(1000)
    const beyondExchangeStatus = await getExchangeStatus()
    const beyondSettled = beyondExchangeStatus.exchanges.find(item => item.exchangeId === 'ex-beyond-proposal')
    const beyondStatus = await getStatus()
    const ownerAfterBeyond = requestIds(await getEvents(setup.ownerSessionId))
    const managerAfterBeyond = requestIds(await getEvents(setup.managerSessionId))
    const beyondIntake = beyondStatus.intakes.find(item => item.number === 34)
    recordEvidence('exchange-beyond-authority.json', { submitted: beyond, record: beyondSettled, escalations: beyondExchangeStatus.escalations.filter(item => item.exchangeId === 'ex-beyond-proposal'), ownerBeforeBeyond, ownerAfterBeyond, managerBeforeBeyond, managerAfterBeyond, intake: beyondIntake })
    check('V12', 'A contract proposal beyond manager authority goes directly to the user, never to the receiver or manager, and preserves the pending proposal',
      { escalated: true, delivered: false, disposition: 'user', userDecisionTrace: true, ownerNotPrompted: true, managerNotPrompted: true },
      { escalated: beyond.escalated, delivered: beyond.delivered, disposition: beyondSettled?.escalation?.disposition, userDecisionTrace: beyondIntake?.activity?.some(item => item.type === 'exchange-user-decision-required' && item.detail?.exchangeId === 'ex-beyond-proposal'), ownerNotPrompted: !ownerAfterBeyond.slice(ownerBeforeBeyond.length).some(id => id?.includes('ex-beyond-proposal')), managerNotPrompted: !managerAfterBeyond.slice(managerBeforeBeyond.length).some(id => id?.includes('ex-beyond-proposal')) },
      beyond.escalated === true && beyond.delivered === false && beyondSettled?.escalation?.disposition === 'user' && beyondSettled?.contract?.status === 'pending' && beyondIntake?.activity?.some(item => item.type === 'exchange-user-decision-required' && item.detail?.exchangeId === 'ex-beyond-proposal') === true && !ownerAfterBeyond.slice(ownerBeforeBeyond.length).some(id => id?.includes('ex-beyond-proposal')) && !managerAfterBeyond.slice(managerBeforeBeyond.length).some(id => id?.includes('ex-beyond-proposal')))

    // ---- The production Hive inbox exposes awaiting-user contract disputes from the real exchange ledger ----
    mark('user_visible_inbox_projection_start')
    const productionSnapshot = await api(control, 'GET', '/production/joint-snapshot')
    const pendingInbox = Array.isArray(productionSnapshot.inbox?.pending) ? productionSnapshot.inbox.pending : []
    const referralRow = pendingInbox.find(item => String(item.id).includes('ex-user-referral'))
    const beyondRow = pendingInbox.find(item => String(item.id).includes('ex-beyond-proposal'))
    const referralEvidence = (referralRow?.major?.evidence ?? []).join('\n')
    const beyondEvidence = (beyondRow?.major?.evidence ?? []).join('\n')
    recordEvidence('exchange-inbox-awaiting-user.json', { pending: pendingInbox.filter(item => item.type === 'contract-dispute-awaiting-user'), referralRow, beyondRow })
    check('V13', 'The production Hive inbox pending projection shows both sides evidence and beyond-authority reasons for awaiting-user disputes, without making them decidable there',
      { referralVisible: true, proposerEvidence: true, responderEvidence: true, referralReason: true, beyondReason: true, referralDecisionEligible: false, beyondDecisionEligible: false },
      { referralVisible: Boolean(referralRow && beyondRow), proposerEvidence: referralEvidence.includes('提案方 ' + setup.executors.find(item => item.number === 34).sessionId), responderEvidence: referralEvidence.includes('接收方 ' + setup.ownerSessionId), referralReason: referralEvidence.includes('越权原因（主管转交用户）') && referralEvidence.includes('超出主管授权'), beyondReason: beyondEvidence.includes('越权原因（超出主管授权）') && beyondEvidence.includes('改变原需求或验收范围'), referralDecisionEligible: referralRow?.decisionEligible === true, beyondDecisionEligible: beyondRow?.decisionEligible === true },
      Boolean(referralRow && beyondRow) && referralRow.spaceId === referralSettled.record.spaceId && beyondRow.spaceId === referralSettled.record.spaceId && referralEvidence.includes('提案方 ' + setup.executors.find(item => item.number === 34).sessionId) && referralEvidence.includes('接收方 ' + setup.ownerSessionId) && referralEvidence.includes('接收方证据：') && referralEvidence.includes('越权原因（主管转交用户）') && referralEvidence.includes('超出主管授权') && beyondEvidence.includes('越权原因（超出主管授权）') && beyondEvidence.includes('改变原需求或验收范围') && referralRow?.decisionEligible === false && beyondRow?.decisionEligible === false && (referralRow?.options?.length ?? 0) === 0 && (beyondRow?.options?.length ?? 0) === 0)

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('V07', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true, dshPackageDigest: hostFingerprintBefore.dshPackage.digest },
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
      versions: { dsh: cliVersion, node: nodeVersion },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider behavior is not covered.',
        'Executor sessions and execution records are created by the probe from registered workspaces; GitHub takeover and real issue fetching are not exercised.',
        'Permission scope is observed through session sandbox events and workspace state, not by attempting a denied write.',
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
