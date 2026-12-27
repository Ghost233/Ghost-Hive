#!/usr/bin/env node
import os from 'node:os'
// Isolated Host check for #220: one qualified native reviewer session reviews
// issue A, then issue B, with distinct requirements, candidates and evidence.
// Only the model route is replaced by the loopback OpenAI-completions stub;
// native sessions, Agent tool loops, lineage, persistence and Hive review
// ledgers are real.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-review-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-review-continuity-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_A = 36
const ISSUE_B = 37
const ISSUE_TITLE = 'Continuous reviewer reuse with context isolation'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: '/tmp/hive184-220-review-continuity-evidence', keepTemp: false }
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
    signal: AbortSignal.timeout(600_000),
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# review continuity host fixture\n')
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-review/continuity-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-review-continuity-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-review-continuity-')) throw new Error(`unexpected temp path ${temp}`)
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
    // The registered Hive bundle owns its real persisted space store. Seed one
    // actual space bound to the synthetic checkout, matching the isolated probe
    // space id, so hive_read_review authorizes against real records rather than
    // a test double. A second real space is seeded for cross-space denial.
    const hiveStateDir = stateDir
    const hiveStore = openHiveStore(path.join(hiveStateDir, 'spaces.json'))
    const seededSpace = hiveStore.createSpace({ name: 'Hive Review Continuity Space' })
    const repositoryFacts = {
      repoName: REPO_NAME,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO_NAME}.git`, host: 'github.com', owner: OWNER, repo: REPO_NAME },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    }
    hiveStore.bindWorkspace({
      spaceId: seededSpace.id, repoFacts: repositoryFacts,
      workspace: { id: 'ws-review-probe', path: checkout, title: 'review probe checkout' },
    })
    const foreignSpace = hiveStore.createSpace({ name: 'Foreign Review Space' })
    const foreignCheckout = path.join(temp, 'foreign-reader-workspace')
    fs.mkdirSync(foreignCheckout, { recursive: true, mode: 0o700 })
    hiveStore.bindWorkspace({
      spaceId: foreignSpace.id, repoFacts: repositoryFacts,
      workspace: { id: 'ws-foreign-review', path: foreignCheckout, title: 'foreign workspace' },
    })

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
      '# Temporary overlay generated by scripts/run-review/continuity-host-check.mjs. Never copied to the daily profile.',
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
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(hiveStateDir),
      '- id: hive-review-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: ' + JSON.stringify(seededSpace.id),
      `    issueNumber: ${ISSUE_A}`,
      `    secondIssueNumber: ${ISSUE_B}`,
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
    check('H01', 'Installed DSH Host boots with an isolated temporary profile and both local Hive bundles',
      { cli: installedManifest.version, dshHome, issues: [ISSUE_A, ISSUE_B] },
      { cli: cliVersion, installed: installedManifest.version, node: nodeVersion, dshHome: status0.dshHome, pid: status0.pid, hostPid: host.child.pid },
      cliVersion === installedManifest.version && status0.ok === true && status0.dshHome === dshHome && status0.pid === host.child.pid)

    mark('continuity_review_start')
    const scenario = await api(control, 'POST', '/review/continuity', {})
    recordEvidence('continuity-scenario.json', scenario)
    const a = scenario.A
    const b = scenario.B
    const execA = scenario.executions.A.sessionId
    const execB = scenario.executions.B.sessionId
    const reviewer = scenario.reviewerSessionId
    const roundsA = a.final.rounds
    const roundsB = b.final.rounds
    const rowOf = id => scenario.rows.find(row => row.sessionId === id)

    check('H02', 'A and B run as two separate real executor sessions with different worktrees and candidates',
      { differentExecutors: true, differentWorktrees: true, differentCandidates: true, reviewerDistinct: true },
      { execA, execB, reviewer, worktrees: [scenario.executions.A.worktreePath, scenario.executions.B.worktreePath], candidates: [a.initialCandidate, b.initialCandidate], rows: [rowOf(execA), rowOf(execB), rowOf(reviewer)] },
      execA !== execB && scenario.executions.A.worktreePath !== scenario.executions.B.worktreePath && a.initialCandidate !== b.initialCandidate && reviewer !== execA && reviewer !== execB && Boolean(rowOf(execA)) && Boolean(rowOf(execB)) && Boolean(rowOf(reviewer)))

    check('H03', 'The same single qualified native reviewer session completes A and is reused for B; no second reviewer session is created',
      { reviewerCreateCount: 1, sameSession: true, reusedAfterA: true, priorReviewIds: [a.reviewId], aRemainsFirst: true, aStatus: 'passed', bStatus: 'adjudication-required' },
      { reviewerCreateCount: scenario.reviewerCreateCount, reviewerSessionId: reviewer, aReviewer: a.final.reviewer.sessionId, bReviewer: b.final.reviewer.sessionId, bContinuityAtStart: b.initialContinuity, aContinuityAfterB: a.continuity, reviewerRow: rowOf(reviewer), aRounds: roundsA.length, bRounds: roundsB.length },
      scenario.reviewerCreateCount === 1 && a.final.reviewer.sessionId === reviewer && b.final.reviewer.sessionId === reviewer && b.initialContinuity.reused === true && JSON.stringify(b.initialContinuity.priorReviewIds) === JSON.stringify([a.reviewId]) && a.continuity.reused === false && JSON.stringify(a.continuity.priorReviewIds) === '[]' && a.final.status === 'passed' && b.final.status === 'adjudication-required')

    const briefA = a.briefing.deliveries[0]?.instruction ?? ''
    const briefB = b.briefing.deliveries[0]?.instruction ?? ''
    const reqA = a.final.requirements
    const reqB = b.final.requirements
    check('H04', 'Each issue switches the original requirements: A and B titles/bodies/sources differ, and each briefing carries only its own issue text',
      { differentRequirements: true, aBriefOnlyA: true, bBriefOnlyB: true, contextBoundary: true },
      { requirementsA: reqA, requirementsB: reqB, aBrief: briefA.slice(0, 1800), bBrief: briefB.slice(0, 1800) },
      reqA.source !== reqB.source && reqA.title !== reqB.title && reqA.body !== reqB.body && [
        briefA.includes(reqA.source), briefA.includes(reqA.title), briefA.includes(reqA.body), !briefA.includes(reqB.source), !briefA.includes(reqB.title), !briefA.includes(reqB.body),
        briefB.includes(reqB.source), briefB.includes(reqB.title), briefB.includes(reqB.body), !briefB.includes(reqA.source), !briefB.includes(reqA.title), !briefB.includes(reqA.body),
        /\[HIVE-REVIEW-CONTEXT review=/.test(briefA), /\[HIVE-REVIEW-CONTEXT review=/.test(briefB),
      ].every(Boolean))

    const candidateSetA = new Set(roundsA.map(round => round.candidateCommit))
    const testsBoundA = roundsA.every(round => round.tests.length > 0 && round.tests.every(test => test.native.sessionId === execA && test.native.head === round.candidateCommit && test.native.cwd === scenario.executions.A.worktreePath))
    const testsBoundB = roundsB.every(round => round.tests.length > 0 && round.tests.every(test => test.native.sessionId === execB && test.native.head === round.candidateCommit && test.native.cwd === scenario.executions.B.worktreePath && test.exitCode === 1))
    check('H05', 'Candidate and native test evidence stay isolated: every round binds its own commit and its own executor session/worktree, and B uses none of A commits',
      { aCandidates: 2, bRounds: 4, allBUnique: true, testsBoundA: true, testsBoundB: true, overlap: 0 },
      { aCandidates: [...candidateSetA], bCandidates: roundsB.map(round => round.candidateCommit), aTests: roundsA.map(round => round.tests.map(test => ({ exitCode: test.exitCode, sessionId: test.native.sessionId, head: test.native.head }))), bTests: roundsB.map(round => round.tests.map(test => ({ exitCode: test.exitCode, sessionId: test.native.sessionId, head: test.native.head }))) },
      roundsA.length === 2 && roundsB.length === 4 && new Set(roundsB.map(round => round.candidateCommit)).size === 4 && roundsB.every(round => !candidateSetA.has(round.candidateCommit)) && testsBoundA && testsBoundB)

    check('H06', 'B neither inherits A findings nor A approval: A remains passed with its own finding history; B runs its own failing rounds and cannot submit before its B-only briefing',
      { aStatus: 'passed', aRound2Verdict: 'pass', aRound2Findings: 0, bStatus: 'adjudication-required', bVerdicts: ['fail', 'fail', 'fail', 'fail'], bUnboundCode: 'REVIEW_CONTEXT_UNBOUND', aStillPassed: true },
      { aStatus: a.final.status, aVerdicts: roundsA.map(round => round.verdict), aFindings: roundsA.map(round => round.findings.map(item => item.summary)), bStatus: b.final.status, bVerdicts: roundsB.map(round => round.verdict), bFindings: roundsB.map(round => round.findings.map(item => item.summary)), unboundBeforeB: b.unboundBeforeBriefing, aReadbackStatus: a.readback.status },
      a.final.status === 'passed' && roundsA.at(-1)?.verdict === 'pass' && roundsA.at(-1)?.findings.length === 0 && b.final.status === 'adjudication-required' && roundsB.length === 4 && roundsB.every(round => round.verdict === 'fail' && round.findings.length > 0) && b.unboundBeforeBriefing.rejected === true && b.unboundBeforeBriefing.code === 'REVIEW_CONTEXT_UNBOUND' && a.readback.status === 'passed')

    const counts = scenario.reviewerEvents.userRpcCounts
    const deliveryIdA = a.briefing.receipt.deliveryId
    const deliveryIdB = b.briefing.receipt.deliveryId
    const bRoundDeliveries = b.roundBriefings.map(entry => ({
      round: entry.round, deliveryId: entry.briefing.receipt.deliveryId,
      firstCalls: entry.briefing.deliverCalls, duplicateCalls: entry.duplicateBriefing.deliverCalls,
      nativeCount: counts[entry.briefing.receipt.deliveryId] ?? 0,
      sameStableId: entry.duplicateBriefing.receipt.deliveryId === entry.briefing.receipt.deliveryId,
      candidate: entry.briefing.receipt.commit,
    }))
    check('H07', 'Repeatedly delivering each same briefing is idempotent: one native message, no added round, and fresh candidate-bound receipts for B rounds 1-4',
      { aFirstDeliverCalls: 1, aDuplicateCalls: 0, aNativeCount: 1, bRounds: 4, bEachFirst: 1, bEachDuplicate: 0, bEachNative: 1, aRounds: 2, bRoundsTotal: 4 },
      { aBrief: { id: deliveryIdA, first: a.briefing.deliverCalls, duplicate: a.duplicateBriefing.deliverCalls, nativeCount: counts[deliveryIdA] }, bRoundDeliveries, rounds: [roundsA.length, roundsB.length] },
      a.briefing.deliverCalls === 1 && a.duplicateBriefing.deliverCalls === 0 && a.duplicateBriefing.receipt.deliveryId === deliveryIdA && counts[deliveryIdA] === 1 && bRoundDeliveries.length === 4 && bRoundDeliveries.every((entry, index) => entry.round === index + 1 && entry.firstCalls === 1 && entry.duplicateCalls === 0 && entry.nativeCount === 1 && entry.sameStableId && entry.candidate === roundsB[index].candidateCommit) && new Set(bRoundDeliveries.map(entry => entry.deliveryId)).size === 4 && roundsA.length === 2 && roundsB.length === 4)

    check('H08', 'Each issue reads back exactly its own review result; selecting the other issue with A reviewId is refused and prior/later statuses are never merged',
      { aReviewId: a.reviewId, bReviewId: b.reviewId, aVerdict: 'pass', bVerdict: 'fail', byIssueSeparate: true, mismatchCode: 'REVIEW_ISSUE_MISMATCH' },
      { aReadback: { id: a.readback.reviewId, issueKey: a.readback.issueKey, status: a.readback.status, verdict: a.readback.verdict, digest: a.readback.requirements.digest, rounds: a.readback.rounds.length }, bReadback: { id: b.readback.reviewId, issueKey: b.readback.issueKey, status: b.readback.status, verdict: b.readback.verdict, digest: b.readback.requirements.digest, rounds: b.readback.rounds.length }, byA: scenario.byIssue.A.reviewId, byB: scenario.byIssue.B.reviewId, mismatch: scenario.mismatch },
      a.reviewId !== b.reviewId && a.readback.reviewId === a.reviewId && b.readback.reviewId === b.reviewId && a.readback.status === 'passed' && a.readback.verdict === 'pass' && b.readback.status === 'adjudication-required' && b.readback.verdict === 'fail' && a.readback.reviewerSessionId === b.readback.reviewerSessionId && a.readback.executorSessionId === execA && b.readback.executorSessionId === execB && scenario.byIssue.A.reviewId === a.reviewId && scenario.byIssue.B.reviewId === b.reviewId && scenario.mismatch.rejected === true && scenario.mismatch.code === 'REVIEW_ISSUE_MISMATCH')

    const callRegisteredRead = (sessionId, args) => api(control, 'POST', '/review/read', { sessionId, args })
    const readReviewerA = await callRegisteredRead(reviewer, { reviewId: a.reviewId })
    const readReviewerB = await callRegisteredRead(reviewer, { reviewId: b.reviewId })
    const readReviewerAOnReturn = await callRegisteredRead(reviewer, { reference: `${OWNER}/${REPO_NAME}#${ISSUE_A}` })
    const readExecutorA = await callRegisteredRead(execA, { reviewId: a.reviewId })
    const readExecutorB = await callRegisteredRead(execB, { reviewId: b.reviewId })
    const deniedForeign = await callRegisteredRead(scenario.foreignReaderSessionId, { reviewId: a.reviewId })
    const deniedBystander = await callRegisteredRead(execA, { reviewId: b.reviewId })
    const deniedGuess = await callRegisteredRead(reviewer, { reviewId: 'review-00000000-0000-4000-8000-000000000000' })
    recordEvidence('registered-tool-reads.json', { readReviewerA, readReviewerB, readReviewerAOnReturn, readExecutorA, readExecutorB, deniedForeign, deniedBystander, deniedGuess })
    const readView = response => ({ ok: response.ok, id: response.value?.review?.reviewId, status: response.value?.review?.status, verdict: response.value?.review?.verdict, continuity: response.value?.continuity })
    check('H12', 'Registered hive_read_review authorizes real A/B participants and reads each issue separately: the reviewer sees B reuse after A, while executor B sees neither A id nor status',
      { reviewerA: { id: a.reviewId, status: 'passed', reused: false }, reviewerB: { id: b.reviewId, status: 'adjudication-required', reused: true, prior: [a.reviewId] }, executorA: { id: a.reviewId, status: 'passed', reused: false }, executorB: { id: b.reviewId, status: 'adjudication-required', reused: false, prior: [] } },
      { reviewerA: readView(readReviewerA), reviewerB: readView(readReviewerB), executorA: readView(readExecutorA), executorB: readView(readExecutorB) },
      readReviewerA.ok === true && readReviewerA.value.review.reviewId === a.reviewId && readReviewerA.value.review.status === 'passed' && readReviewerA.value.continuity.reused === false && JSON.stringify(readReviewerA.value.continuity.priorReviewIds) === '[]' && readReviewerB.ok === true && readReviewerB.value.review.reviewId === b.reviewId && readReviewerB.value.review.status === 'adjudication-required' && readReviewerB.value.continuity.reused === true && JSON.stringify(readReviewerB.value.continuity.priorReviewIds) === JSON.stringify([a.reviewId]) && readExecutorA.ok === true && readExecutorA.value.review.reviewId === a.reviewId && readExecutorA.value.review.status === 'passed' && readExecutorA.value.continuity.reused === false && JSON.stringify(readExecutorA.value.continuity.priorReviewIds) === '[]' && readExecutorB.ok === true && readExecutorB.value.review.reviewId === b.reviewId && readExecutorB.value.review.status === 'adjudication-required' && readExecutorB.value.continuity.reused === false && JSON.stringify(readExecutorB.value.continuity.priorReviewIds) === '[]')

    check('H13', 'After reviewer finished A then B, reading A again by id and by issue returns only A\'s own passed record with reused=false; later B neither changes A nor becomes A history',
      { firstReadId: a.reviewId, returnedId: readReviewerAOnReturn.value?.review?.reviewId, returnedStatus: readReviewerAOnReturn.value?.review?.status, returnedVerdict: readReviewerAOnReturn.value?.review?.verdict, returnedRounds: readReviewerAOnReturn.value?.review?.rounds?.length, reused: false, prior: [], bStillOwn: b.reviewId },
      { firstA: readView(readReviewerA), returnedA: readView(readReviewerAOnReturn), b: readView(readReviewerB) },
      readReviewerAOnReturn.ok === true && readReviewerAOnReturn.value.review.reviewId === a.reviewId && readReviewerAOnReturn.value.review.status === 'passed' && readReviewerAOnReturn.value.review.verdict === 'pass' && readReviewerAOnReturn.value.review.rounds.length === roundsA.length && readReviewerAOnReturn.value.continuity.reused === false && JSON.stringify(readReviewerAOnReturn.value.continuity.priorReviewIds) === '[]' && readReviewerAOnReturn.value.review.reviewId !== readReviewerB.value.review.reviewId && readReviewerB.ok === true && readReviewerB.value.review.reviewId === b.reviewId)

    check('H14', 'Registered hive_read_review denies a real session from another space/workspace, a same-space nonparticipant and a guessed id with the same generic denial and zero review data',
      { foreign: { ok: false, code: 'REVIEW_READ_DENIED', leaked: false }, bystander: { ok: false, code: 'REVIEW_READ_DENIED', leaked: false }, guess: { ok: false, code: 'REVIEW_READ_DENIED', leaked: false }, foreignSessionIsReal: true },
      { foreign: deniedForeign, bystander: deniedBystander, guess: deniedGuess, foreignSessionId: scenario.foreignReaderSessionId, foreignRow: rowOf(scenario.foreignReaderSessionId) },
      Boolean(rowOf(scenario.foreignReaderSessionId)) && [deniedForeign, deniedBystander, deniedGuess].every(response => response.ok === false && response.code === 'REVIEW_READ_DENIED' && response.value === undefined) && !JSON.stringify(deniedForeign).includes(a.reviewId) && !JSON.stringify(deniedForeign).includes(reqA.title) && !JSON.stringify(deniedBystander).includes(b.reviewId) && !JSON.stringify(deniedGuess).includes('briefings'))

    const persisted = openReviewStore(path.join(stateDir, 'reviews.json')).list()
    recordEvidence('reviews-persisted.json', persisted)
    check('H09', 'Both isolated review ledgers reload from disk with their own A/B requirements, candidates, rounds, reviewer and executor identities',
      { reviews: 2, aStatus: 'passed', bStatus: 'adjudication-required', aRounds: 2, bRounds: 4 },
      persisted.map(item => ({ id: item.id, issueKey: item.issueKey, status: item.status, rounds: item.rounds.length, executor: item.executorSessionId, reviewer: item.reviewer.sessionId, title: item.requirements.title })),
      persisted.length === 2 && persisted.some(item => item.id === a.reviewId && item.status === 'passed' && item.rounds.length === 2 && item.executorSessionId === execA) && persisted.some(item => item.id === b.reviewId && item.status === 'adjudication-required' && item.rounds.length === 4 && item.executorSessionId === execB) && persisted.every(item => item.reviewer.sessionId === reviewer))

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('H10', 'Installed DSH Host tree and existing daily desktop profile files stay byte-identical',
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
    check('H11', 'The loopback model stub drives both real reviewer turns through native Agent tool loops, never a hand-written verdict',
      { aScenarios: ['review-round-1', 'review-round-2'], bScenarios: ['review37-round-1', 'review37-round-4'] },
      { scenarios: [...new Set(requests.map(item => item.scenario))], hiveTools: [...new Set(requests.flatMap(item => item.toolNames ?? []))].filter(name => name.startsWith('hive_')) },
      ['review-round-1', 'review-round-2', 'review37-round-1', 'review37-round-2', 'review37-round-3', 'review37-round-4'].every(name => requests.some(item => item.scenario === name)))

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
        'One isolated Host process, one synthetic Git repository and two issue worktrees are used.',
        'A and B are real managed executor sessions; one separate real reviewer native session reviews both sequentially.',
        'B deliberately runs all four failing rounds through the real agent loop; passing A remains its own record. No real GitHub remote is contacted.',
        'The deterministic stub cannot pause mid-turn, so each B repair re-review is launched as a fresh native reviewer turn after its own current-candidate briefing is consumed; round submissions still run through the real Agent tool loop and native event gate.',
        'Review passing never authorizes merging.',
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
