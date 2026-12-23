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
  const content = event?.data?.message?.content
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
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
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
    const ownerSettled = await waitExchange('ex-owner', record => record.status === 'reply-routed', 'owner reply routed')
    const ownerIds = requestIds(await getEvents(setup.ownerSessionId))
    const aOwnerIds = requestIds(await getEvents(executorA.sessionId))
    recordEvidence('exchange-owner.json', { owner, record: ownerSettled.record, ownerIds, aOwnerIds })
    check('V06', 'An executor exchanges with the repository owner directly and the owner reply routes back to the executor',
      { requestToOwner: 'hive:exchange:ex-owner', replyToA: 'hive:exchange-reply:ex-owner' },
      { requestToOwner: ownerIds.includes('hive:exchange:ex-owner'), replyToA: aOwnerIds.includes('hive:exchange-reply:ex-owner') },
      ownerIds.includes('hive:exchange:ex-owner') && aOwnerIds.includes('hive:exchange-reply:ex-owner'))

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
