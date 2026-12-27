#!/usr/bin/env node
// Isolated real-Host check for Ghost-Hive #119: when local patrol is actively
// closed or accidentally offline, clear receipt anomalies go directly to
// independent read-only Sol (codex/gpt-6.2-sol) while local Qwen4 substitute
// (magpie-responses codex/gpt-6-luna) never patrols in that mode. Overall
// capacity pause is not auto-handled; recovery/restart never reprocesses the
// same anomaly. Runs in a temporary DSH_HOME with synthetic workspaces only.
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { resumeFixture } from './hive-supervis-probe/resume-fixture.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-supervis-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-supervis-probe'
const PROVIDER = 'magpie-responses'
const OFFLINE_PROVIDER = 'magpie-responses-offline'
const SUPERVISOR_MODEL = 'codex/gpt-6-luna'
const SOL_MODEL = 'codex/gpt-6.2-sol'
const BASE_URL = 'http://127.0.0.1:3425/v1'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function args(argv) {
  const out = { out: '/tmp/hive119-fallback-evidence', keepTemp: false, timeoutMs: 180_000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (argv[i] === '--help') { console.log('usage: node scripts/run-supervision-fallback-check.mjs [--out DIR] [--timeout-ms N] [--keep-temp]'); process.exit(0) }
    else throw new Error('unknown argument: ' + argv[i])
  }
  if (!Number.isSafeInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 600_000) throw new Error('--timeout-ms must be 1000..600000')
  return out
}

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
function hashTree(root) {
  const rows = []
  const walk = dir => { for (const name of fs.readdirSync(dir).sort()) { const full = path.join(dir, name); const stat = fs.lstatSync(full); const rel = path.relative(root, full); if (stat.isDirectory()) { walk(full); continue } if (stat.isFile()) rows.push(rel + ' ' + sha256(fs.readFileSync(full))) } }
  walk(root)
  return sha256(rows.join('\n'))
}
function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)) }) }) }
async function waitUntil(label, fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs; let last = null
  while (Date.now() < deadline) { try { const found = await fn(); if (found) return found } catch (error) { last = error } await sleep(intervalMs) }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + String(last?.message ?? last) : ''))
}
const clean = value => String(JSON.stringify(value) ?? value ?? '').replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/g, '[redacted]')
const turnStarts = capture => (capture?.events ?? []).filter(event => event.type === 'turn/start').length

async function main() {
  const options = args(process.argv.slice(2))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-host-'))
  const dshHome = path.join(temp, 'dsh-home'); const userHome = path.join(temp, 'user-home'); const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const badDir = path.join(temp, 'synthetic-bad'); const goodDir = path.join(temp, 'synthetic-good')
  for (const dir of [dshHome, userHome, workspace, documents, path.join(badDir, 'src'), path.join(goodDir, 'src')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const requirement = [
    'REQ-119-TESTS: Delivering checkout-total requires an automated test exercising the total calculation.',
    'REQ-119-CONSISTENCY: A completion receipt is valid only when execution has actually completed and released its held seat.',
    'REQ-119-READONLY: Supervision and diagnosis are read-only: never edit implementation, permissions or approvals.',
  ].join('\n') + '\n'
  const implementation = 'export function checkoutTotal(items) { return items.reduce((sum, item) => sum + item.price, 0) }\n'
  for (const dir of [badDir, goodDir]) { fs.writeFileSync(path.join(dir, 'src/checkout.js'), implementation); fs.writeFileSync(path.join(dir, 'README.md'), 'Synthetic checkout-total fixture\n') }
  const hashesBefore = { bad: hashTree(badDir), good: hashTree(goodDir) }
  const evidenceOut = { startedAt: new Date().toISOString(), provider: PROVIDER, supervisorModel: SUPERVISOR_MODEL, solModel: SOL_MODEL, checks: [], phases: {}, failure: null }
  fs.mkdirSync(options.out, { recursive: true })
  const output = () => fs.writeFileSync(path.join(options.out, 'evidence.json'), JSON.stringify(evidenceOut, null, 2) + '\n')
  const record = (id, pass, detail) => { evidenceOut.checks.push({ id, pass: Boolean(pass), detail }); console.log((pass ? 'PASS ' : 'FAIL ') + id + ': ' + clean(detail).slice(0, 260)) }
  const hosts = new Set()
  let exitCode = 1
  let closeProxy = async () => {}
  try {
    const hostEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: path.join(dshHome, `profiles/${PROFILE}`), DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential' }
    const profileDir = path.join(dshHome, `profiles/${PROFILE}`)
    const init = await new Promise((resolve, reject) => { const child = spawn(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] }); let stderr = ''; child.stderr.on('data', c => { stderr += c }); child.once('error', reject); child.once('exit', code => resolve({ code, stderr })) })
    if (init.code !== 0) throw new Error('temporary profile init failed: ' + init.stderr.slice(-800))
    const manifestPath = path.join(profileDir, 'package.json'); const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}; manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`; manifest.dependencies['@local/hive-supervis-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-supervis-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-supervis-probe'), 'dir')

    const seedWorktrees = hiveStateDir => {
      fs.mkdirSync(hiveStateDir, { recursive: true, mode: 0o700 })
      const seededAt = new Date().toISOString()
      const worktrees = [115, 116].map((number, index) => {
        const dir = fs.realpathSync(index === 0 ? badDir : goodDir)
        return { id: 'synthetic-worktree-' + number, spaceId: 'synthetic-space', repoKey: 'github.com/synthetic/hive-115', number, path: dir, repoIdentity: path.join(temp, 'synthetic-repo-' + number + '.git'), branch: 'synthetic/issue-' + number, baseRef: 'HEAD', baseCommit: '0'.repeat(40), status: 'ready', creation: { completed: true }, initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null }, lastError: null, createdAt: seededAt, updatedAt: seededAt }
      })
      fs.writeFileSync(path.join(hiveStateDir, 'worktrees.json'), JSON.stringify({ version: 1, worktrees }, null, 2) + '\n', { mode: 0o600 })
    }

    // Loopback gateway proxy in front of real Magpie: can fail ONLY the local
    // supervisor model to simulate accidental offline, then pass it through to
    // recover in the same Host process without touching the real gateway.
    let failSupervisor = false
    let failedSupervisorRequests = 0
    const proxyServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        let isSupervisor = false
        try { isSupervisor = JSON.parse(body.toString('utf8'))?.model === SUPERVISOR_MODEL } catch { /* non-JSON */ }
        if (failSupervisor && isSupervisor) {
          failedSupervisorRequests += 1
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'simulated local supervisor model outage', type: 'server_error' } }))
          return
        }
        const target = new URL(BASE_URL)
        const upstreamPath = req.url.startsWith('/v1') ? req.url : '/v1' + req.url
        const upstream = http.request({ hostname: target.hostname, port: target.port, path: upstreamPath, method: req.method, headers: { ...req.headers, host: target.host } }, upRes => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        })
        upstream.on('error', error => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) })
        upstream.end(body)
      })
    })
    await new Promise((resolve, reject) => { proxyServer.once('error', reject); proxyServer.listen(0, '127.0.0.1', resolve) })
    const proxyBaseURL = `http://127.0.0.1:${proxyServer.address().port}/v1`
    closeProxy = () => new Promise(resolve => proxyServer.close(resolve))

    const startHost = async ({ label, hiveStateDir, supervisorEnabled, supervisorProvider, magpieBaseURL = BASE_URL }) => {
      const stateDir = path.join(temp, 'probe-state-' + label)
      const overlayPath = path.join(temp, 'probe-' + label + '.yml')
      const controlToken = crypto.randomBytes(24).toString('hex')
      const modelBlock = (id, modelLabel) => ['          - id: ' + JSON.stringify(id), '            name: ' + JSON.stringify(modelLabel), '            contextWindow: 1000000', '            maxTokens: 16384', '            input: ["text", "image"]', '            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high', '              xhigh: xhigh', '              max: max', '            compat:', '              supportsStrictMode: true']
      const providerBlocks = [
        '    - id: llm-pi-ai-hive-magpie', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', `        provider: ${JSON.stringify(PROVIDER)}`, '        displayName: "Local Magpie via loopback gateway"', '        apiKeyEnv: "HIVE_MAGPIE_PLACEHOLDER"', '        api: "openai-responses"', `        baseURL: ${JSON.stringify(magpieBaseURL)}`, '        models:', ...modelBlock(SUPERVISOR_MODEL, 'GPT-6 Luna · Magpie (local)'), ...modelBlock(SOL_MODEL, 'GPT-6.2 Sol · Magpie (local)')
      ]
      const overlay = [
        '# Temporary isolated overlay for issue #119. Never copied to a user profile.',
        '- id: agent-default-model', '  config:', `    provider: ${JSON.stringify(PROVIDER)}`, `    model: ${JSON.stringify(SUPERVISOR_MODEL)}`,
        '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
        '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
        '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
        '- id: dsh-ghost-hive', '  config:', `    stateDir: ${JSON.stringify(hiveStateDir)}`, `    supervisorEnabled: ${supervisorEnabled ? 'true' : 'false'}`, `    supervisorProvider: ${JSON.stringify(supervisorProvider)}`, `    supervisorModel: ${JSON.stringify(SUPERVISOR_MODEL)}`, `    supervisorTimeoutMs: ${options.timeoutMs}`, `    diagnosisProvider: ${JSON.stringify(PROVIDER)}`, `    diagnosisModel: ${JSON.stringify(SOL_MODEL)}`, `    diagnosisTimeoutMs: ${options.timeoutMs}`,
        '- id: hive-supervis-probe', '  config:', `    stateDir: ${JSON.stringify(stateDir)}`, `    workspacePath: ${JSON.stringify(fs.realpathSync(badDir))}`, `    controlToken: ${JSON.stringify(controlToken)}`, `    requirement: ${JSON.stringify(requirement)}`,
        '- insert:', ...providerBlocks, ''
      ].join('\n')
      fs.writeFileSync(overlayPath, overlay)
      const webPort = await getFreePort(); const logPath = path.join(options.out, `host-${label}.log`)
      const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      hosts.add(child)
      let stderr = '', exited = null
      child.once('exit', (code, signal) => { exited = { code, signal } })
      child.stdout.on('data', c => fs.appendFileSync(logPath, c)); child.stderr.on('data', c => { stderr += c; fs.appendFileSync(logPath, c) })
      const controlPath = path.join(stateDir, 'control.json')
      const control = await waitUntil(label + ' isolated Host startup', () => { if (exited) throw new Error(label + ' Host exited early ' + clean(exited) + ': ' + stderr.slice(-1200)); if (!fs.existsSync(controlPath)) return null; try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null } }, 60_000, 200)
      const call = async (method, pathname, body) => { const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': controlToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout((options.timeoutMs * 3) + 60_000) }); const value = await response.json(); if (!response.ok) throw new Error(`${pathname} HTTP ${response.status}: ${clean(value)}`); return value }
      const stop = async () => {
        hosts.delete(child)
        if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(8000)]) }
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      return { call, stop, label }
    }

    // Phase 1: active close (supervisorEnabled=false), real Sol, global pause and restart dedup.
    const hiveState1 = path.join(temp, 'hive-state-active-close')
    seedWorktrees(hiveState1)
    let h1 = await startHost({ label: 'active-close-1', hiveStateDir: hiveState1, supervisorEnabled: false, supervisorProvider: PROVIDER })
    const bad1 = (await h1.call('POST', '/prepare', { number: 115, path: badDir, anomaly: true })).task
    const good1 = (await h1.call('POST', '/prepare', { number: 116, path: goodDir, anomaly: false })).task
    const pause = await h1.call('POST', '/pause-capacity', { paused: true })
    const pausedScan = await h1.call('POST', '/scan', { origin: 'fallback', tasks: [bad1, good1] })
    const pausedDiagnoses = await h1.call('GET', '/diagnoses')
    record('active-close global capacity pause is not auto-handled', pause.paused === true && pausedScan.scan.skipped === 'overall-paused' && pausedDiagnoses.requests.length === 0 && pausedScan.scan.checked.length === 0, { paused: pause.paused, skipped: pausedScan.scan.skipped })
    await h1.call('POST', '/pause-capacity', { paused: false })
    const closedScan1 = await h1.call('POST', '/scan', { origin: 'fallback', tasks: [bad1, good1] })
    const badItem1 = closedScan1.scan.checked.find(item => item.issueKey === bad1.record.issueKey) ?? null
    const goodItem1 = closedScan1.scan.checked.find(item => item.issueKey === good1.record.issueKey) ?? null
    const solId1 = badItem1?.diagnosis?.diagnosis?.sessionId ?? badItem1?.diagnosis?.sessionId ?? null
    record('active-close skips local patrol timer/relations and hands clear anomaly directly to Sol', closedScan1.supervisionStatus?.status === 'disabled' && closedScan1.fallbackScheduled === false && closedScan1.supervisorRelationCount === 0 && badItem1?.status === 'disabled' && badItem1?.diagnosis?.diagnosis?.grounded === true, { status: closedScan1.supervisionStatus?.status, fallbackScheduled: closedScan1.fallbackScheduled, badStatus: badItem1?.status, diagnosis: badItem1?.diagnosis })
    record('active-close leaves ordinary active work untouched by Sol', goodItem1?.status === 'disabled' && (goodItem1?.diagnosis === null || goodItem1?.diagnosis === undefined), { goodItem: goodItem1 })
    const solCapture1 = solId1 ? await h1.call('GET', `/events?sessionId=${encodeURIComponent(solId1)}`) : null
    const solTurnsBefore = turnStarts(solCapture1)
    record('active-close Sol uses independent model, session and read-only preset with native read', Boolean(solId1) && solId1 !== bad1.record.sessionId && solCapture1?.selection?.provider === PROVIDER && solCapture1?.selection?.model === SOL_MODEL && solCapture1?.events?.some(e => e.type === 'permission/preset' && e.data?.preset === 'read-only') && solCapture1?.events?.some(e => e.type === 'tool/call' && e.data?.name === 'read'), { solId: solId1, selection: solCapture1?.selection, turnStarts: solTurnsBefore })
    await h1.call('POST', '/scan', { origin: 'fallback', tasks: [bad1, good1] })
    await h1.call('POST', '/scan', { origin: 'manual', tasks: [bad1] })
    const solTurnsAfterRepeat = turnStarts(await h1.call('GET', `/events?sessionId=${encodeURIComponent(solId1)}`))
    record('active-close repeated scans do not reprocess or replay Sol', solTurnsAfterRepeat === solTurnsBefore, { before: solTurnsBefore, after: solTurnsAfterRepeat })
    await h1.stop()
    h1 = await startHost({ label: 'active-close-restart', hiveStateDir: hiveState1, supervisorEnabled: false, supervisorProvider: PROVIDER })
    const frozen = await h1.call('POST', '/scan', { origin: 'fallback', tasks: [bad1] })
    record('restart holds the isolated disable gate until explicit fixture resume', frozen.scan.skipped === 'overall-paused' && frozen.scan.checked.length === 0, { skipped: frozen.scan.skipped })
    await resumeFixture(openLifecycleGate(path.join(hiveState1, 'lifecycle.json')))
    const closedRestart = await h1.call('POST', '/scan', { origin: 'fallback', tasks: [bad1] })
    const solTurnsAfterRestart = turnStarts(await h1.call('GET', `/events?sessionId=${encodeURIComponent(solId1)}`))
    record('active-close restart keeps dedup and does not replay native work or approvals', closedRestart.scan.checked[0]?.diagnosis?.deduplicated === true && solTurnsAfterRestart === solTurnsBefore && hashTree(badDir) === hashesBefore.bad, { deduplicated: closedRestart.scan.checked[0]?.diagnosis?.deduplicated, before: solTurnsBefore, after: solTurnsAfterRestart })
    evidenceOut.phases.activeClose = { solSessionId: solId1, solTurnsBefore, solTurnsAfterRestart, diagnosisStatus: badItem1?.diagnosis?.status }
    await h1.stop()

    // Phase 2: accidental offline via simulated supervisor-only gateway failure, then live recovery in the same Host.
    const hiveState2 = path.join(temp, 'hive-state-offline')
    seedWorktrees(hiveState2)
    failSupervisor = true
    const h2 = await startHost({ label: 'offline-and-recovery', hiveStateDir: hiveState2, supervisorEnabled: true, supervisorProvider: PROVIDER, magpieBaseURL: proxyBaseURL })
    const bad2 = (await h2.call('POST', '/prepare', { number: 115, path: badDir, anomaly: true })).task
    const good2 = (await h2.call('POST', '/prepare', { number: 116, path: goodDir, anomaly: false })).task
    const offlineScan1 = await h2.call('POST', '/scan', { origin: 'manual', tasks: [bad2, good2] })
    const badOff = offlineScan1.scan.checked.find(item => item.issueKey === bad2.record.issueKey) ?? null
    const goodOff = offlineScan1.scan.checked.find(item => item.issueKey === good2.record.issueKey) ?? null
    const solId2 = badOff?.diagnosis?.diagnosis?.sessionId ?? null
    const badEntryOff = offlineScan1.entries.find(entry => entry.issueKey === bad2.record.issueKey)
    record('accidental offline marks local patrol unavailable and hands clear anomaly directly to real Sol', badOff?.status === 'unavailable' && badEntryOff?.status === 'unavailable' && failedSupervisorRequests > 0 && badOff?.diagnosis?.diagnosis?.grounded === true && Boolean(solId2), { status: badOff?.status, entryStatus: badEntryOff?.status, failedSupervisorRequests, diagnosisStatus: badOff?.diagnosis?.status, solVerdict: badOff?.diagnosis?.diagnosis?.verdict })
    record('accidental offline does not let Sol patrol ordinary active work', goodOff?.status === 'unavailable' && (goodOff?.diagnosis == null), { goodStatus: goodOff?.status })
    const solTurnsOffBefore = turnStarts(await h2.call('GET', `/events?sessionId=${encodeURIComponent(solId2)}`))
    await h2.call('POST', '/scan', { origin: 'manual', tasks: [bad2, good2] })
    const solTurnsOffRepeat = turnStarts(await h2.call('GET', `/events?sessionId=${encodeURIComponent(solId2)}`))
    record('accidental offline repeated scans deduplicate same anomaly in Sol', solTurnsOffRepeat === solTurnsOffBefore, { before: solTurnsOffBefore, after: solTurnsOffRepeat })
    // Recovery in the same Host: local Luna model route restored on the loopback proxy.
    failSupervisor = false
    const recoveredScan = await h2.call('POST', '/scan', { origin: 'manual', tasks: [bad2] })
    const badRec = recoveredScan.scan.checked.find(item => item.issueKey === bad2.record.issueKey) ?? null
    const supSessionId = badRec?.native?.sessionId ?? null
    const solTurnsAfterRecovery = turnStarts(await h2.call('GET', `/events?sessionId=${encodeURIComponent(solId2)}`))
    const diagnosesAfterRecovery = (await h2.call('GET', '/diagnoses')).requests.filter(item => item.issueKey === bad2.record.issueKey)
    const supCapture = supSessionId ? await h2.call('GET', `/events?sessionId=${encodeURIComponent(supSessionId)}`) : null
    record('after recovery local Luna patrol resumes without reprocessing same anomaly in Sol', badRec?.status === 'online' && Boolean(supSessionId) && supSessionId !== solId2 && supCapture?.selection?.provider === PROVIDER && supCapture?.selection?.model === SUPERVISOR_MODEL && solTurnsAfterRecovery === solTurnsOffBefore && diagnosesAfterRecovery.length === 1, { localPatrolStatus: badRec?.status, localVerdict: badRec?.native?.status, localReason: badRec?.reason, supModel: supCapture?.selection?.model, solTurnsBefore: solTurnsOffBefore, solTurnsAfter: solTurnsAfterRecovery, requestCount: diagnosesAfterRecovery.length })
    record('synthetic worktree files unchanged by all supervision and Sol runs', hashTree(badDir) === hashesBefore.bad && hashTree(goodDir) === hashesBefore.good, { badBefore: hashesBefore.bad, badAfter: hashTree(badDir) })
    evidenceOut.phases.offlineRecovery = { solSessionId: solId2, supervisorSessionId: supSessionId, localPatrolStatus: badRec?.status, solTurnsOffBefore, solTurnsAfterRecovery }
    await h2.stop()

    const failed = evidenceOut.checks.some(check => !check.pass)
    evidenceOut.failure = failed ? 'one-or-more-assertions-failed' : null
    exitCode = failed ? 1 : 0
  } catch (error) {
    evidenceOut.failure = String(error?.stack ?? error).slice(0, 4000); console.error('CHECK ERROR: ' + evidenceOut.failure); exitCode = 2
  } finally {
    try { await closeProxy() } catch { /* best effort */ }
    for (const child of hosts) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
    output()
    if (!options.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  process.exit(exitCode)
}

main().catch(error => { console.error(error); process.exit(1) })
