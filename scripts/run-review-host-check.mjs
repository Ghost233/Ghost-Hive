#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T30 (independent review and fix re-review).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic Git
// checkout, loads local Hive bundles through a temporary --patch overlay, replaces
// only the model route with a loopback OpenAI-completions stub, and exercises the
// real native session controller, Agent tool/event loop, lineage, persistence and
// the T19 dispatch path for the fix delivery.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openReviewStore } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { reviewMergeGate } from '../plugin/dsh-ghost-hive/lib/review.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-review-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-review-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 36
const ISSUE_TITLE = 'Independent review and fix re-review'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/review-host'), keepTemp: false }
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
    signal: AbortSignal.timeout(300_000),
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# review host fixture\n')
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-review-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-review-host-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-review-host-')) throw new Error(`unexpected temp path ${temp}`)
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
      '# Temporary overlay generated by scripts/run-review-host-check.mjs. Never copied to the daily profile.',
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
      '    spaceId: "space-review-probe"',
      `    issueNumber: ${ISSUE_NUMBER}`,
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
    check('H01', 'Installed DSH version boots with an isolated temporary profile and the Hive bundles load',
      { cli: installedManifest.version, dshHome, issueKey: `${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}` },
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, dshHome: status0.dshHome, pid: status0.pid, hostPid: host.child.pid, issueKey: status0.issueKey },
      cliVersion === installedManifest.version && status0.ok === true && status0.dshHome === dshHome && status0.pid === host.child.pid)

    mark('executor_dispatch_start')
    const dispatched = await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-1', slotId: 'slot-1', instruction: 'CANDIDATE-1：实现工单并运行测试。' })
    const executorEvents = await api(control, 'GET', `/events?sessionId=${encodeURIComponent(dispatched.sessionId)}`)
    recordEvidence('executor-dispatch.json', { record: dispatched, events: executorEvents })
    const runResult = executorEvents.filter(event => event.type === 'tool/result')
      .map(event => { try { return JSON.parse((event.data?.message?.content ?? []).map(part => part?.text ?? '').join('')) } catch { return null } })
      .find(value => value?.command)
    check('H02', 'The executor is one real native session in the issue worktree and a real test command ran there',
      { session: true, cwd: 'worktree', seat: 'released', testExit: 1, headStable: true },
      { sessionId: dispatched.sessionId, worktreePath: dispatched.worktreePath, seat: dispatched.seats.at(-1)?.status, runResult },
      Boolean(dispatched.sessionId) && dispatched.seats.at(-1)?.status === 'released' && runResult?.exitCode === 1 && runResult?.headStable === true && runResult?.head === await git(dispatched.worktreePath, ['rev-parse', 'HEAD']))

    mark('review_chain_start')
    const scenario = await api(control, 'POST', '/review/start', {})
    recordEvidence('review-scenario.json', scenario)
    const sideRow = scenario.rows.find(row => row.sessionId === scenario.sideSessionId)
    const reviewerRow = scenario.rows.find(row => row.sessionId === scenario.reviewerSessionId)
    check('H03', 'Reviewer independence is proven from Host lineage: a side fork of the executor is rejected, an unrelated native session is accepted',
      { sideParent: scenario.executorSessionId, negativeCode: 'REVIEWER_NOT_INDEPENDENT', reviewerParent: null, lineageCheckedFromHost: true },
      { sideRow, reviewerRow, negative: scenario.negativeLineageStart, independence: scenario.started.independence },
      sideRow?.parentSessionId === scenario.executorSessionId && scenario.negativeLineageStart.code === 'REVIEWER_NOT_INDEPENDENT' && (reviewerRow?.parentSessionId ?? null) === null && scenario.started.independence.lineageCheckedFromHost === true)

    const round1 = scenario.final.rounds[0]
    const round2 = scenario.final.rounds[1]
    check('H04', 'Round one is a real Agent-tool review that blocks four problem classes, with test exit codes from native session events',
      { verdict: 'fail', categories: 4, nativeSession: scenario.executorSessionId, nativeHead: 'round candidate', exit: 1 },
      { verdict: round1?.verdict, categories: round1?.findings.map(item => item.category), tests: round1?.tests },
      round1?.verdict === 'fail' && JSON.stringify(round1.findings.map(item => item.category).sort()) === JSON.stringify(['invalid-test', 'over-restriction', 'regression', 'requirement-omission'].sort()) && round1.tests[0]?.exitCode === 1 && round1.tests[0]?.native.sessionId === scenario.executorSessionId && round1.tests[0]?.native.head === round1.candidateCommit)

    const finalExecution = (await api(control, 'GET', '/status')).record
    const fixDelivery = finalExecution.deliveries.find(item => item.id === 'fix-1')
    const fixPrompt = scenario.executorEvents.find(event => event.type === 'user/message' && event.rpcId === fixDelivery?.id && event.seq === fixDelivery?.userSeq && event.text?.includes('review=' + scenario.final.id + ' ') && event.text.includes('executor=' + scenario.executorSessionId + ']'))
    const fixTools = scenario.executorEvents.filter(event => event.seq > fixPrompt?.seq && event.seq < fixDelivery?.endSeq && event.type === 'tool/call' && ['hive_probe_apply_fix', 'hive_probe_run_command'].includes(event.name)).map(event => event.name)
    check('H05', 'The failed round is handed to the ORIGINAL executor session through the T19 dispatch path, which commits and reruns tests',
      { fixRequest: 'accepted|observed', delivery: 'observed', sameSession: true, fixPromptSeen: true, fixTools: ['hive_probe_apply_fix', 'hive_probe_run_command'] },
      { fixRequest: round1?.fixRequest, fixDelivery: fixDelivery && { id: fixDelivery.id, sessionId: fixDelivery.sessionId, status: fixDelivery.status, endKind: fixDelivery.endKind }, fixPrompt: fixPrompt?.text, fixTools, currentSession: finalExecution.sessionId },
      ['accepted', 'observed'].includes(round1?.fixRequest?.status) && fixDelivery?.status === 'observed' && fixDelivery?.sessionId === scenario.executorSessionId && Boolean(fixPrompt) && fixTools.includes('hive_probe_apply_fix') && fixTools.includes('hive_probe_run_command') && finalExecution.sessionId === scenario.executorSessionId)

    const isDescendant = (await execChecked('git', ['-C', dispatched.worktreePath, 'merge-base', '--is-ancestor', dispatched.baseCommit, round2.candidateCommit])).code === 0
    check('H06', 'The fixed commit is a new descendant of the start point; its native test run passes and round two releases without merge authority',
      { newCommit: true, descendant: true, nativeHead: 'round 2 candidate', exit: 0, verdict: 'pass', status: 'passed', mergeAuthorized: false },
      { candidate1: round1.candidateCommit, candidate2: round2?.candidateCommit, descendant: isDescendant, test: round2?.tests[0], verdict: round2?.verdict, status: scenario.final.status, mergeAuthorized: scenario.final.mergeAuthorized, gate: reviewMergeGate(scenario.final) },
      round2?.candidateCommit !== round1.candidateCommit && isDescendant && round2.tests[0]?.exitCode === 0 && round2.tests[0]?.native.head === round2.candidateCommit && round2.verdict === 'pass' && scenario.final.status === 'passed' && scenario.final.mergeAuthorized === false && reviewMergeGate(scenario.final).allowed === false)

    const repeated = await api(control, 'POST', '/review/repeat-fix', {})
    recordEvidence('repeat-fix.json', repeated)
    check('H07', 'Re-requesting the already accepted fix key does not deliver the instruction again',
      { resent: false, deliverCalled: false },
      repeated,
      repeated.resent === false && repeated.deliverCalled === false)

    const persisted = openReviewStore(path.join(stateDir, 'reviews.json')).list()
    recordEvidence('reviews-persisted.json', persisted)
    check('H08', 'The review record reloads from disk with two rounds, a passed status and no merge authority',
      { reviews: 1, rounds: 2, status: 'passed', mergeAuthorized: false },
      persisted.map(item => ({ id: item.id, status: item.status, rounds: item.rounds.map(round => ({ round: round.round, verdict: round.verdict, tests: round.tests.length })), mergeAuthorized: item.mergeAuthorized })),
      persisted.length === 1 && persisted[0].rounds.length === 2 && persisted[0].status === 'passed' && persisted[0].mergeAuthorized === false)

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('H09', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true, dshPackageDigest: hostFingerprintBefore.dshPackage.digest },
      { hostUnchanged, before: hostFingerprintBefore, after: hostFingerprintAfter }, hostUnchanged)

    const hostStop = await stopHost(host, '1', timeline)
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')])
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false }
    }
    const requests = mockRequests(mockLog)
    recordEvidence('mock-requests.json', requests)
    check('H10', 'The deterministic stub served the whole executor/reviewer tool chain, not a hand-written verdict',
      { scenarios: ['executor-candidate', 'executor-candidate-test', 'review-round-1', 'review-request-fix', 'executor-fix', 'executor-fix-test', 'review-resubmit', 'review-round-2', 'review-final'] },
      { scenarios: requests.map(item => item.scenario), toolNames: [...new Set(requests.flatMap(item => item.toolNames ?? []))].filter(name => name.startsWith('hive_')) },
      ['review-round-1', 'review-request-fix', 'review-resubmit', 'review-round-2', 'executor-fix'].every(name => requests.some(item => item.scenario === name)))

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
        'The executor and reviewer are real native DSH sessions driven through the real Agent tool/event loop; the deterministic stub decides which probe tools to call.',
        'The fix delivery reuses the T19 dispatch path and waits for native settlement; no real GitHub remote is contacted.',
        'Review passing is not merge authorization: the record keeps mergeAuthorized false.',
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
