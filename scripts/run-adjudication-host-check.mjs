#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T31 (independent adjudication).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic
// Git checkout, loads local Hive bundles through a temporary --patch overlay,
// replaces only the model route with a loopback OpenAI-completions stub, and
// exercises the real native session controller, Agent tool/event loop, lineage,
// persistence, the T19 dispatch path and the T30 review ledger up to the
// stopped loop: a third-party adjudicator then distinguishes misjudgment from
// a missed fix with evidence, without ever releasing, merging or resetting.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openReviewStore } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { reviewMergeGate } from '../plugin/dsh-ghost-hive/lib/review.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-review-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-adjudication-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 37
const ISSUE_TITLE = 'Independent adjudication after third failed review'
const TEST_COMMAND = 'node --test tests/feature.test.mjs'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/adjudication-host'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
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

async function api(control, method, pathname, body, timeoutMs = 300_000) {
  const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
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
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# adjudication host fixture\n')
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
      if (exitInfo !== null) throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stdout}\n${stderr}`)
      if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
      if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
      return url !== null && control !== null
    }, 45_000, 200)
  } catch (error) {
    child.kill('SIGTERM')
    await Promise.race([exit, sleep(5000)])
    if (exitInfo === null) child.kill('SIGKILL')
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

function textOfEvent(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function runsOf(events) {
  const calls = new Map()
  const runs = []
  for (const event of events) {
    if (event.type === 'tool/call') {
      calls.set(event.data.callId, { name: event.data.name, args: JSON.parse(event.data.arguments ?? '{}') })
    } else if (event.type === 'tool/result') {
      const call = calls.get(event.data.message?.toolCallId)
      if (!call || call.name !== 'hive_probe_run_command') continue
      const content = Array.isArray(event.data.message.content) ? event.data.message.content.map(part => part?.text ?? '').join('') : String(event.data.message.content ?? '')
      const value = JSON.parse(content)
      runs.push({ seq: event.seq, command: value.command, exitCode: value.exitCode, head: value.head, headStable: value.headStable })
    }
  }
  return runs
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-adjudication-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-adjudication-host-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-adjudication-host-')) throw new Error(`unexpected temp path ${temp}`)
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
    HIVE_REVIEW_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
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
    manifest.dependencies['@local/hive-review-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-review-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-review-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-review-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_REVIEW_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-adjudication-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-review-mock"',
      '    model: "mock-review"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-review-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-adjudication-probe"',
      `    issueNumber: ${ISSUE_NUMBER}`,
      `    secondIssueNumber: ${ISSUE_NUMBER + 1}`,
      '    issueTitle: ' + JSON.stringify(ISSUE_TITLE),
      '    slotId: "slot-1"',
      '    controlToken: ' + JSON.stringify(controlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
      '    remoteUrl: ' + JSON.stringify(`https://github.com/${OWNER}/${REPO_NAME}.git`),
      '- insert:',
      '    - id: llm-pi-ai-hive-review-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-review-mock"',
      '        displayName: "Hive Review Mock"',
      '        apiKeyEnv: "HIVE_REVIEW_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify(`http://127.0.0.1:${mockReady.port}/v1`),
      '        models:',
      '          - id: "mock-review"',
      '            name: "Mock Review"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ label: '1', workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-initial.json', status0)
    check('J01', 'Installed DSH version boots with an isolated temporary profile and the Hive bundles load',
      { cli: installedManifest.version, dshHome, issueKey: `${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}` },
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, dshHome: status0.dshHome, pid: status0.pid, hostPid: host.child.pid, issueKey: status0.issueKey },
      cliVersion === installedManifest.version && status0.ok === true && status0.dshHome === dshHome && status0.pid === host.child.pid)

    mark('adjudication_scenario_1_start')
    const scenario1 = await api(control, 'POST', '/adjudication/run', {}, 600_000)
    recordEvidence('adjudication-run-1.json', scenario1)
    mark('adjudication_scenario_1_done')

    const review1 = scenario1.review
    const adjudication1 = scenario1.adjudication
    recordEvidence('adjudicator-events-1.json', await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario1.adjudicatorSessionId)}`))
    const executorEvents1 = await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario1.executorSessionId)}`)
    recordEvidence('executor-events-1.json', executorEvents1)
    const executorRuns1 = runsOf(executorEvents1)
    const firstCandidate = review1.rounds[0].candidateCommit
    const firstRun = executorRuns1.find(run => run.command === TEST_COMMAND && run.head === firstCandidate)
    check('J02', 'The executor is one real native session; the broken candidate ran the real test there and failed',
      { session: true, exit: 1, headStable: true, head: 'round 1 candidate', seat: 'released' },
      { executorSessionId: scenario1.executorSessionId, firstCandidate, firstRun, seat: (await api(control, 'GET', '/status')).record.seats.at(-1)?.status },
      Boolean(scenario1.executorSessionId) && firstRun?.exitCode === 1 && firstRun?.headStable === true && firstCandidate !== review1.baseCommit)

    const roundsOk = review1.rounds.length === 4 && review1.rounds.every(round => round.verdict === 'fail'
      && round.tests.length > 0 && round.tests.every(test => test.exitCode !== 0 && test.native.sessionId === scenario1.executorSessionId && test.native.head === round.candidateCommit))
    check('J03', 'The independent reviewer ran the initial review plus three repair re-reviews, all failed on native evidence, and the loop stopped',
      { rounds: 4, allFail: true, nativeBound: true, status: 'adjudication-required', release: false },
      { status: review1.status, rounds: review1.rounds.map(round => ({ round: round.round, verdict: round.verdict, exit: round.tests[0]?.exitCode, nativeHead: round.tests[0]?.native.head })), mergeAuthorized: review1.mergeAuthorized },
      roundsOk && review1.status === 'adjudication-required' && review1.mergeAuthorized === false && reviewMergeGate(review1).allowed === false)

    check('J04', 'Adjudicator independence is proven from Host lineage: forks of BOTH the executor and the reviewer are rejected against the active auto-created adjudicator',
      { executorFork: 'ADJUDICATOR_NOT_INDEPENDENT', reviewerFork: 'ADJUDICATOR_NOT_INDEPENDENT', lineageCheckedFromHost: true },
      { negatives: scenario1.negativesAdjudicator, independence: scenario1.independence },
      scenario1.negativesAdjudicator?.['executor-fork'] === 'ADJUDICATOR_NOT_INDEPENDENT' && scenario1.negativesAdjudicator?.['reviewer-fork'] === 'ADJUDICATOR_NOT_INDEPENDENT' && scenario1.independence?.lineageCheckedFromHost === true)

    check('J12', 'After the fourth failed round the adjudication handoff automatically created one read-only adjudicator in the reviewed repo, delivered the pinned briefing once, and the active adjudicator cannot be replaced or duplicated',
      { autoHandled: true, createdSession: true, adjudicatorId: adjudication1.id, briefingAccepted: true, replacementRejected: 'ADJUDICATION_ALREADY_ACTIVE', reused: true, briefPrompts: 1 },
      { auto: scenario1.autoArrangement, adjudicatorSessionId: scenario1.adjudicatorSessionId, storedAdjudicatorId: adjudication1.adjudicator.sessionId, briefings: adjudication1.briefings?.map(item => ({ sessionId: item.sessionId, outcome: item.outcome, deliveryId: item.deliveryId })), replacement: scenario1.replacementAttempt, repeat: scenario1.repeatArrangement, prompts: scenario1.adjudicationPromptCount },
      scenario1.autoArrangement?.status === 'handled' && scenario1.autoArrangement?.createdSession === true
        && scenario1.autoArrangement?.adjudicationId === adjudication1.id
        && scenario1.autoArrangement?.adjudicatorSessionId === scenario1.adjudicatorSessionId
        && adjudication1.adjudicator.sessionId === scenario1.adjudicatorSessionId
        && adjudication1.briefings?.at(-1)?.outcome === 'accepted'
        && adjudication1.briefings?.filter(item => item.outcome === 'accepted').length === 1
        && scenario1.replacementAttempt?.code === 'ADJUDICATION_ALREADY_ACTIVE'
        && scenario1.repeatArrangement?.createdSession === false && scenario1.repeatArrangement?.reused === true
        && scenario1.repeatArrangement?.adjudicatorSessionId === scenario1.adjudicatorSessionId
        && scenario1.adjudicationPromptCount?.before === 1 && scenario1.adjudicationPromptCount?.after === 1
        && scenario1.independence?.lineageCheckedFromHost === true)

    const adjToolCall = scenario1.adjudicatorEvents.find(event => event.type === 'tool/call' && event.name === 'hive_adjudication_submit')
    check('J05', 'The adjudicator session concluded misjudgment through a real Agent tool call with ledger-referenced correction basis; the review stays stopped with no release and no merge authority',
      { status: 'concluded', conclusion: 'misjudged', items: 2, toolCall: true, reviewStatus: 'adjudication-required', rounds: 4 },
      { status: adjudication1.status, conclusion: adjudication1.conclusion, items: adjudication1.items.map(item => ({ round: item.round, findingId: item.findingId })), toolCall: Boolean(adjToolCall), reviewStatus: review1.status, rounds: review1.rounds.length, mergeAuthorized: adjudication1.mergeAuthorized, releaseAuthorized: adjudication1.releaseAuthorized },
      adjudication1.status === 'concluded' && adjudication1.conclusion === 'misjudged' && adjudication1.items.length === 2
        && adjudication1.items.every(item => review1.rounds[item.round - 1]?.findings.some(finding => finding.id === item.findingId))
        && Boolean(adjToolCall) && review1.status === 'adjudication-required' && review1.rounds.length === 4
        && adjudication1.mergeAuthorized === false && adjudication1.releaseAuthorized === false)

    mark('adjudication_reconcile_after_scenario_1')
    const reconciled = await api(control, 'POST', '/adjudication/reconcile', {})
    recordEvidence('adjudication-reconcile-after-1.json', reconciled)
    check('J13', 'A restart/resume reconciliation pass rechecks stopped reviews without replacing or resending to an already handled adjudicator',
      { checked: 1, status: 'already-concluded', noNewSessions: true, briefingCountsUnchanged: true },
      { result: reconciled.result, beforeRows: reconciled.beforeRows.length, afterRows: reconciled.afterRows.length, before: reconciled.before, after: reconciled.after },
      reconciled.result?.ok === true && reconciled.result?.checked === 1 && reconciled.result?.items?.[0]?.status === 'already-concluded'
        && JSON.stringify(reconciled.beforeRows) === JSON.stringify(reconciled.afterRows)
        && JSON.stringify(reconciled.before) === JSON.stringify(reconciled.after))

    mark('adjudication_scenario_2_start')
    const scenario2 = await api(control, 'POST', '/adjudication/return-fix', {}, 600_000)
    recordEvidence('adjudication-run-2.json', scenario2)
    mark('adjudication_scenario_2_done')

    const review2 = scenario2.review
    const adjudication2 = scenario2.adjudication
    const executorEvents2 = await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario2.executorSessionId)}`)
    recordEvidence('executor-events-2.json', executorEvents2)
    const returnPrompt = executorEvents2.find(event => event.type === 'user/message' && /HIVE-ADJUDICATION-RETURN/.test(textOfEvent(event)))
    const finalRecord = (await api(control, 'GET', '/status')).record
    const returnDelivery = finalRecord.deliveries.find(item => item.id === `return-missed-fix-${ISSUE_NUMBER}`)
    check('J06', 'The missed fix returns to the ORIGINAL executor session through the real dispatch path; the native receipt settles the return and the review rounds are not reset',
      { status: 'returned', delivery: 'observed|accepted', sameSession: true, returnPrompt: true, rounds: 4 },
      { status: adjudication2.status, delivery: adjudication2.delivery, nativeDelivery: returnDelivery && { id: returnDelivery.id, sessionId: returnDelivery.sessionId, status: returnDelivery.status }, returnPrompt: Boolean(returnPrompt), reviewStatus: review2.status, rounds: review2.rounds.length, mergeAuthorized: adjudication2.mergeAuthorized },
      adjudication2.status === 'returned' && adjudication2.delivery?.sessionId === scenario2.executorSessionId
        && ['observed', 'accepted'].includes(adjudication2.delivery?.outcome)
        && returnDelivery?.sessionId === scenario2.executorSessionId && ['observed', 'accepted'].includes(returnDelivery?.status)
        && Boolean(returnPrompt) && review2.status === 'adjudication-required' && review2.rounds.length === 4 && adjudication2.mergeAuthorized === false)

    mark('adjudication_scenario_3_start')
    const scenario3 = await api(control, 'POST', '/adjudication/infeasible', {}, 600_000)
    recordEvidence('adjudication-run-3.json', scenario3)
    mark('adjudication_scenario_3_done')
    recordEvidence('adjudicator-events-3.json', await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario3.adjudicatorSessionId)}`))
    const ownerEvents = await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario3.ownerSessionId)}`)
    recordEvidence('owner-events.json', ownerEvents)
    const ownerReceipt = ownerEvents.find(event => event.type === 'user/message' && /HIVE-ADJUDICATION-HANDOFF/.test(textOfEvent(event)) && /conclusion=infeasible/.test(textOfEvent(event)))
    check('J10', 'The infeasible conclusion hands off to the REGISTERED repository owner session of the same space; the native receipt lands in that session log',
      { status: 'escalated', routedTo: 'repo-owner', handoff: 'delivered', receipt: true, noMerge: true },
      { status: scenario3.adjudication.status, routedTo: scenario3.adjudication.routedTo, handoff: scenario3.adjudication.handoff, ownerSessionId: scenario3.ownerSessionId, receipt: Boolean(ownerReceipt), mergeAuthorized: scenario3.adjudication.mergeAuthorized, releaseAuthorized: scenario3.adjudication.releaseAuthorized },
      scenario3.adjudication.status === 'escalated' && scenario3.adjudication.conclusion === 'infeasible'
        && scenario3.adjudication.routedTo.role === 'repo-owner' && scenario3.adjudication.handoff?.status === 'delivered'
        && scenario3.adjudication.handoff?.sessionId === scenario3.ownerSessionId && Boolean(ownerReceipt)
        && scenario3.adjudication.mergeAuthorized === false && scenario3.adjudication.releaseAuthorized === false)

    mark('adjudication_scenario_4_start')
    const scenario4 = await api(control, 'POST', '/adjudication/ambiguous', {}, 600_000)
    recordEvidence('adjudication-run-4.json', scenario4)
    mark('adjudication_scenario_4_done')
    const coordinatorEvents = await api(control, 'GET', `/events?sessionId=${encodeURIComponent(scenario4.coordinatorSessionId)}`)
    recordEvidence('coordinator-events.json', coordinatorEvents)
    const coordinatorReceipt = coordinatorEvents.find(event => event.type === 'user/message' && /HIVE-ADJUDICATION-HANDOFF/.test(textOfEvent(event)) && /conclusion=ambiguous/.test(textOfEvent(event)))
    check('J11', 'The ambiguous conclusion hands off to the coordinator main session of the issue; the native receipt lands in that session log',
      { status: 'escalated', routedTo: 'coordinator', handoff: 'delivered', receipt: true },
      { status: scenario4.adjudication.status, routedTo: scenario4.adjudication.routedTo, handoff: scenario4.adjudication.handoff, coordinatorSessionId: scenario4.coordinatorSessionId, receipt: Boolean(coordinatorReceipt) },
      scenario4.adjudication.status === 'escalated' && scenario4.adjudication.conclusion === 'ambiguous'
        && scenario4.adjudication.routedTo.role === 'coordinator' && scenario4.adjudication.handoff?.status === 'delivered'
        && scenario4.adjudication.handoff?.sessionId === scenario4.coordinatorSessionId && Boolean(coordinatorReceipt)
        && scenario4.issueKey === `github.com/${OWNER}/${REPO_NAME}#${ISSUE_NUMBER + 1}`
        && scenario4.executorSessionId !== scenario1.executorSessionId
        && scenario4.review.worktreePath !== scenario1.review.worktreePath)

    mark('eligibility_scenario_start')
    const eligibility = await api(control, 'POST', '/eligibility/run', {}, 600_000)
    recordEvidence('eligibility-run.json', eligibility)
    mark('eligibility_scenario_done')
    const reviewRefusalCodes = Object.fromEntries(Object.entries(eligibility.refusedReview).map(([key, value]) => [key, value.code]))
    check('J14', 'After a real user-requested executor replacement, formal review refuses the current and former developers and both developers temporary subagents from Host parent links, while the legal reviewer then performs four real review rounds',
      { currentExecutor: 'REVIEWER_NOT_INDEPENDENT', formerExecutor: 'REVIEWER_NOT_INDEPENDENT', formerHelper: 'REVIEWER_NOT_INDEPENDENT', currentHelper: 'REVIEWER_NOT_INDEPENDENT', legalRounds: 4, legalToolCall: true, mergeAuthorized: false },
      { refused: reviewRefusalCodes, retainedSessionIds: eligibility.retainedSessionIds, oldHelperId: eligibility.oldHelperId, newHelperId: eligibility.newHelperId, legalReviewer: eligibility.legalReview.sessionId, legalStatus: eligibility.legalReview.final.status, legalRounds: eligibility.legalReview.final.rounds.length, toolCalls: eligibility.legalReview.toolCalls.slice(0, 30), mergeAuthorized: eligibility.legalReview.final.mergeAuthorized },
      ['currentExecutor', 'formerExecutor', 'formerHelper', 'currentHelper'].every(key => eligibility.refusedReview[key]?.code === 'REVIEWER_NOT_INDEPENDENT')
        && eligibility.retainedSessionIds.includes(eligibility.previousExecutorId) && eligibility.retainedSessionIds.includes(eligibility.currentExecutorId)
        && eligibility.rows.find(row => row.sessionId === eligibility.oldHelperId)?.parentSessionId === eligibility.previousExecutorId
        && eligibility.rows.find(row => row.sessionId === eligibility.newHelperId)?.parentSessionId === eligibility.currentExecutorId
        && eligibility.legalReview.sessionId !== eligibility.previousExecutorId && eligibility.legalReview.sessionId !== eligibility.currentExecutorId
        && eligibility.legalReview.toolCalls.includes('hive_review_submit')
        && eligibility.legalReview.final.status === 'adjudication-required' && eligibility.legalReview.final.rounds.length === 4
        && eligibility.legalReview.final.rounds.every(round => round.verdict === 'fail' && round.tests.length > 0 && round.tests.every(test => test.native?.sessionId === eligibility.currentExecutorId && test.native?.head === round.candidateCommit))
        && eligibility.legalReview.final.mergeAuthorized === false)

    const adjudicationRefusalCodes = Object.fromEntries(Object.entries(eligibility.refusedAdjudicator).map(([key, value]) => [key, value.code]))
    check('J15', 'Adjudication refuses both current and former developers and their helper subagents, plus the earlier and current formal reviewers and a reviewer helper, without registering any forbidden adjudication',
      { currentExecutor: 'ADJUDICATOR_NOT_INDEPENDENT', formerExecutor: 'ADJUDICATOR_NOT_INDEPENDENT', formerHelper: 'ADJUDICATOR_NOT_INDEPENDENT', currentHelper: 'ADJUDICATOR_NOT_INDEPENDENT', priorFormalReviewer: 'ADJUDICATOR_NOT_INDEPENDENT', currentFormalReviewer: 'ADJUDICATOR_NOT_INDEPENDENT', priorReviewerHelper: 'ADJUDICATOR_NOT_INDEPENDENT' },
      { refused: adjudicationRefusalCodes, priorFormalReviewerId: eligibility.priorFormalReviewerId, priorReviewerHelperId: eligibility.priorReviewerHelperId, legalReviewerId: eligibility.legalReview.sessionId, priorHelperParent: eligibility.rows.find(row => row.sessionId === eligibility.priorReviewerHelperId)?.parentSessionId ?? null },
      ['currentExecutor', 'formerExecutor', 'formerHelper', 'currentHelper', 'priorFormalReviewer', 'currentFormalReviewer', 'priorReviewerHelper'].every(key => eligibility.refusedAdjudicator[key]?.code === 'ADJUDICATOR_NOT_INDEPENDENT')
        && Object.values(eligibility.refusedAdjudicator).every(item => typeof item.message === 'string' && item.message.includes(item.sessionId))
        && eligibility.rows.find(row => row.sessionId === eligibility.priorReviewerHelperId)?.parentSessionId === eligibility.priorFormalReviewerId)

    check('J16', 'Refusals do not consume the legal arrangement: a fresh independent adjudicator is opened, runs a real read-only adjudication tool call and records undecidable without releasing or merging',
      { status: 'undecidable', conclusion: 'undecidable', toolCall: true, reviewStatus: 'adjudication-required', reviewRounds: 4, mergeAuthorized: false, releaseAuthorized: false },
      { adjudicatorSessionId: eligibility.legalAdjudication.sessionId, status: eligibility.legalAdjudication.final.status, conclusion: eligibility.legalAdjudication.final.conclusion, toolCalls: eligibility.legalAdjudication.toolCalls, reviewStatus: eligibility.legalReview.final.status, reviewRounds: eligibility.legalReview.final.rounds.length, mergeAuthorized: eligibility.legalAdjudication.final.mergeAuthorized, releaseAuthorized: eligibility.legalAdjudication.final.releaseAuthorized },
      eligibility.legalAdjudication.sessionId !== eligibility.priorFormalReviewerId && eligibility.legalAdjudication.sessionId !== eligibility.legalReview.sessionId
        && eligibility.legalAdjudication.toolCalls.includes('hive_adjudication_submit')
        && eligibility.legalAdjudication.final.status === 'undecidable' && eligibility.legalAdjudication.final.conclusion === 'undecidable'
        && eligibility.legalAdjudication.final.items.length === 1 && eligibility.legalAdjudication.final.items[0].round === 4
        && eligibility.legalAdjudication.final.mergeAuthorized === false && eligibility.legalAdjudication.final.releaseAuthorized === false
        && eligibility.legalReview.final.status === 'adjudication-required' && eligibility.legalReview.final.rounds.length === 4)

    const persistedReviews = openReviewStore(path.join(stateDir, 'reviews.json')).list()
    const persistedAdjudications = openAdjudicationStore(path.join(stateDir, 'adjudications.json')).list()
    recordEvidence('reviews-persisted.json', persistedReviews)
    recordEvidence('adjudications-persisted.json', persistedAdjudications)
    check('J07', 'Reviews and adjudications reload from disk: five stopped reviews retain four rounds, one earlier formal review passed in one round, conclusions concluded/returned/escalated/undecidable, handoffs delivered, never merge- or release-authorized',
      { reviews: 6, stoppedReviews: 5, passedHistoricalReviews: 1, adjudications: 5 },
      {
        reviews: persistedReviews.map(item => ({ status: item.status, rounds: item.rounds.length, mergeAuthorized: item.mergeAuthorized })),
        adjudications: persistedAdjudications.map(item => ({ status: item.status, conclusion: item.conclusion, handoff: item.handoff?.status ?? null, mergeAuthorized: item.mergeAuthorized, releaseAuthorized: item.releaseAuthorized })),
      },
      persistedReviews.length === 6 && persistedReviews.every(item => item.mergeAuthorized === false)
        && persistedReviews.filter(item => item.status === 'adjudication-required' && item.rounds.length === 4).length === 5
        && persistedReviews.filter(item => item.status === 'passed' && item.rounds.length === 1).length === 1
        && persistedAdjudications.length === 5 && persistedAdjudications.some(item => item.status === 'concluded' && item.conclusion === 'misjudged')
        && persistedAdjudications.some(item => item.status === 'returned' && item.conclusion === 'missed-fix')
        && persistedAdjudications.filter(item => item.status === 'escalated').length === 2
        && persistedAdjudications.filter(item => item.status === 'undecidable' && item.conclusion === 'undecidable').length === 1
        && persistedAdjudications.filter(item => item.handoff?.status === 'delivered').length === 2
        && persistedAdjudications.every(item => item.mergeAuthorized === false && item.releaseAuthorized === false))

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('J08', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true },
      { hostUnchanged, beforeDigest: hostFingerprintBefore.dshPackage.digest, afterDigest: hostFingerprintAfter.dshPackage.digest }, hostUnchanged)

    const hostStop = await stopHost(host, '1', timeline)
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')])
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false }
    }
    const requests = mockRequests(mockLog)
    recordEvidence('mock-requests.json', requests)
    const expectedScenarios = ['executor-broken-candidate', 'executor-broken-candidate-test', `review${ISSUE_NUMBER}-round-1`, `review${ISSUE_NUMBER}-round-4`, `review${ISSUE_NUMBER}-request-fix-1`, `review${ISSUE_NUMBER}-request-fix-3`, `review${ISSUE_NUMBER + 1}-round-1`, `review${ISSUE_NUMBER + 1}-round-4`, `review${ISSUE_NUMBER + 1}-request-fix-1`, 'adjudicate-misjudged', 'adjudicate-missed-fix', 'executor-broken-fix', 'executor-return-fix', 'executor-refresh', 'adjudicate-infeasible', 'adjudicate-ambiguous', 'handoff-received']
    check('J09', 'The deterministic stub served the whole executor/reviewer/adjudicator tool chain, not a hand-written verdict',
      { scenarios: expectedScenarios },
      { scenarios: requests.map(item => item.scenario), toolNames: [...new Set(requests.flatMap(item => item.toolNames ?? []))].filter(name => name.startsWith('hive_')) },
      expectedScenarios.every(name => requests.some(item => item.scenario === name)))

    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version, node: nodeVersion },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      mockRequests: requests.map(entry => ({ seq: entry.seq, scenario: entry.scenario, authOk: entry.authOk, model: entry.model, toolCount: entry.toolCount })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider reasoning is not covered.',
        'One local Host process, one synthetic Git checkout and one issue worktree are used.',
        'The executor, reviewer and adjudicator are real native DSH sessions driven through the real Agent tool/event loop; the deterministic stub decides which probe tools to call.',
        'The missed-fix return reuses the T19 dispatch path and waits for native settlement; no real GitHub remote is contacted.',
        'The fourth failed review round automatically schedules one independent read-only adjudicator through the shared Host coordinator; independence, non-replacement and a read-only reconciliation pass are checked without widening J04.',
        'Adjudication never releases the result, never authorizes a merge, never changes the requirements and never resets the review rounds; infeasible/ambiguous escalations are recorded in the ledger only.',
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
