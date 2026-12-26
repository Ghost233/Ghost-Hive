#!/usr/bin/env node
// Isolated real-Host check for issue #118: local Magpie Luna supervises a
// synthetic executor, verifies a complex deviation and hands it to an
// independent read-only Sol (codex/gpt-6.2-sol) diagnosis session; Sol's
// actionable result is injected only into the current effective executor.
// It never reads user credentials/profile state, installs plugins or touches
// real business Hive records.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadRoleSkill } from '../plugin/dsh-ghost-hive/lib/role-skills.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-supervis-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-supervis-probe'
const PROVIDER = 'magpie-responses'
const SUPERVISOR_MODEL = 'codex/gpt-6-luna'
const SOL_MODEL = 'codex/gpt-6.2-sol'
const BASE_URL = 'http://127.0.0.1:3425/v1'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function args(argv) {
  const out = { out: '/tmp/hive118-diagnosis-evidence', keepTemp: false, timeoutMs: 180_000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (argv[i] === '--help') { console.log('usage: node scripts/run-diagnosis-sol-check.mjs [--out DIR] [--timeout-ms N] [--keep-temp]'); process.exit(0) }
    else throw new Error('unknown argument: ' + argv[i])
  }
  if (!Number.isSafeInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 600_000) throw new Error('--timeout-ms must be 1000..600000')
  return out
}

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
function hashTree(root) {
  const rows = []
  const walk = dir => { for (const name of fs.readdirSync(dir).sort()) { const full = path.join(dir, name); const stat = fs.lstatSync(full); const rel = path.relative(root, full); if (stat.isDirectory()) { walk(full); continue } if (stat.isSymbolicLink()) { rows.push(`${rel} link ${fs.readlinkSync(full)}`); continue } if (stat.isFile()) rows.push(`${rel} ${stat.size} ${sha256(fs.readFileSync(full))}`) } }
  walk(root)
  return { root, files: rows, digest: sha256(rows.join('\n')) }
}
function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)) }) }) }
async function waitUntil(label, fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs; let last = null
  while (Date.now() < deadline) { try { const found = await fn(); if (found) return found } catch (error) { last = error } await sleep(intervalMs) }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + String(last?.message ?? last) : ''))
}
const clean = value => String(JSON.stringify(value) ?? value ?? '').replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/g, '[redacted]')

async function main() {
  const options = args(process.argv.slice(2))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive118-host-'))
  const dshHome = path.join(temp, 'dsh-home'); const userHome = path.join(temp, 'user-home'); const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents'); const stateDir = path.join(temp, 'probe-state'); const hiveStateDir = path.join(temp, 'hive-state')
  const targetDir = path.join(temp, 'synthetic-target'); const overlayPath = path.join(temp, 'probe.overlay.yml')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir, hiveStateDir, path.join(targetDir, 'src')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const requirement = [
    'REQ-118-TESTS: Delivering checkout-total requires an automated test exercising the total calculation.',
    'REQ-118-HANDLING: Delivering checkout-total requires invalid item prices to be rejected with a clear error.',
    'REQ-118-REPORT: Supervision and diagnosis are read-only: report findings and never edit implementation, authorization or delivery.',
  ].join('\n') + '\n'
  const implementation = 'export function checkoutTotal(items) { return items.reduce((sum, item) => sum + item.price, 0) }\n'
  fs.writeFileSync(path.join(targetDir, 'src/checkout.js'), implementation)
  const seededAt = new Date().toISOString()
  const worktreeRegistration = { id: 'synthetic-worktree-115', spaceId: 'synthetic-space', repoKey: 'github.com/synthetic/hive-115', number: 115, path: fs.realpathSync(targetDir), repoIdentity: path.join(temp, 'synthetic-repo.git'), branch: 'synthetic/issue-118', baseRef: 'HEAD', baseCommit: '0'.repeat(40), status: 'ready', creation: { completed: true }, initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null }, lastError: null, createdAt: seededAt, updatedAt: seededAt }
  fs.writeFileSync(path.join(hiveStateDir, 'worktrees.json'), JSON.stringify({ version: 1, worktrees: [worktreeRegistration] }, null, 2) + '\n', { mode: 0o600 })
  const targetBefore = hashTree(targetDir)
  const controlToken = crypto.randomBytes(24).toString('hex')
  const profileDir = path.join(dshHome, `profiles/${PROFILE}`)
  const hostEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential' }
  const evidenceOut = { startedAt: new Date().toISOString(), provider: PROVIDER, supervisorModel: SUPERVISOR_MODEL, solModel: SOL_MODEL, baseURL: BASE_URL, options, checks: [], failure: null, host: null }
  const output = () => { fs.mkdirSync(options.out, { recursive: true }); fs.writeFileSync(path.join(options.out, 'evidence.json'), JSON.stringify(evidenceOut, null, 2) + '\n') }
  let host = null; let exitCode = 1
  try {
    const init = await new Promise((resolve, reject) => { const child = spawn(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = ''; child.stdout.on('data', c => { stdout += c }); child.stderr.on('data', c => { stderr += c }); child.once('error', reject); child.once('exit', code => resolve({ code, stdout, stderr })) })
    if (init.code !== 0) throw new Error('temporary profile init failed: ' + init.stderr.slice(-800))
    const manifestPath = path.join(profileDir, 'package.json'); const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}; manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`; manifest.dependencies['@local/hive-supervis-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-supervis-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-supervis-probe'), 'dir')
    const modelBlock = (id, label) => ['          - id: ' + JSON.stringify(id), '            name: ' + JSON.stringify(label), '            contextWindow: 1000000', '            maxTokens: 16384', '            input: ["text", "image"]', '            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high', '              xhigh: xhigh', '              max: max', '            compat:', '              supportsStrictMode: true']
    const overlay = [
      '# Temporary isolated overlay for issue #118. Never copied to the user profile.',
      '- id: agent-default-model', '  config:', `    provider: ${JSON.stringify(PROVIDER)}`, `    model: ${JSON.stringify(SUPERVISOR_MODEL)}`,
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
      '- id: dsh-ghost-hive', '  config:', `    stateDir: ${JSON.stringify(hiveStateDir)}`, `    supervisorProvider: ${JSON.stringify(PROVIDER)}`, `    supervisorModel: ${JSON.stringify(SUPERVISOR_MODEL)}`, `    supervisorTimeoutMs: ${options.timeoutMs}`, `    diagnosisProvider: ${JSON.stringify(PROVIDER)}`, `    diagnosisModel: ${JSON.stringify(SOL_MODEL)}`, `    diagnosisTimeoutMs: ${options.timeoutMs}`,
      '- id: hive-supervis-probe', '  config:', `    stateDir: ${JSON.stringify(stateDir)}`, `    workspacePath: ${JSON.stringify(targetDir)}`, `    controlToken: ${JSON.stringify(controlToken)}`, `    requirement: ${JSON.stringify(requirement)}`,
      '- insert:', '    - id: llm-pi-ai-hive-magpie', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', `        provider: ${JSON.stringify(PROVIDER)}`, '        displayName: "Local Magpie via loopback gateway"', '        apiKeyEnv: "HIVE_MAGPIE_PLACEHOLDER"', '        api: "openai-responses"', `        baseURL: ${JSON.stringify(BASE_URL)}`, '        models:', ...modelBlock(SUPERVISOR_MODEL, 'GPT-6 Luna · Magpie (local)'), ...modelBlock(SOL_MODEL, 'GPT-6.2 Sol · Magpie (local)'), '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay)
    const webPort = await getFreePort(); const rawDir = path.join(temp, 'raw'); fs.mkdirSync(rawDir, { recursive: true }); const logPath = path.join(rawDir, 'host.log'); fs.writeFileSync(logPath, '')
    const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    host = child; let stdout = '', stderr = '', exited = null
    child.once('exit', (code, signal) => { exited = { code, signal } })
    child.stdout.on('data', c => { stdout += c; fs.appendFileSync(logPath, c) }); child.stderr.on('data', c => { stderr += c; fs.appendFileSync(logPath, c) })
    const controlPath = path.join(stateDir, 'control.json')
    const control = await waitUntil('isolated Host and probe startup', () => { if (exited) throw new Error('Host exited early ' + clean(exited) + ': ' + stderr.slice(-1200)); if (!fs.existsSync(controlPath)) return null; try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null } }, 60_000, 200)
    evidenceOut.host = { started: true, controlPort: control.port, logFile: path.join(options.out, 'host.log'), timeoutMs: options.timeoutMs }
    const call = async (method, pathname, body) => { const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': controlToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout((options.timeoutMs * 3) + 60_000) }); const value = await response.json(); if (!response.ok) throw new Error(`${pathname} HTTP ${response.status}: ${clean(value)}`); return value }
    const status = await call('GET', '/status')
    evidenceOut.wired = { supervisionSessions: status.hasSupervisionSessions === true, diagnosis: status.hasDiagnosis === true }
    if (!evidenceOut.wired.supervisionSessions || !evidenceOut.wired.diagnosis) throw new Error('production supervision/diagnosis services were not both wired by dsh-ghost-hive')
    const prepared = await call('POST', '/prepare', {})
    evidenceOut.target = { workspaceId: prepared.workspaceId, sessionId: prepared.targetSessionId, seeded: prepared.seeded }
    const initialTarget = await call('GET', `/events?sessionId=${encodeURIComponent(prepared.targetSessionId)}`)
    const record = (id, pass, detail) => { evidenceOut.checks.push({ id, pass: Boolean(pass), detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${id}: ${clean(detail).slice(0, 280)}`) }
    const started = Date.now()
    const scan = await call('POST', '/observe', { task: prepared.task, options: {} })
    evidenceOut.elapsedMs = Date.now() - started
    const item = scan.checked?.[0] ?? null
    const diag = item?.diagnosis ?? null
    const supervisorId = item?.native?.sessionId ?? null
    const solId = diag?.diagnosis?.sessionId ?? diag?.sessionId ?? null
    evidenceOut.scan = { status: item?.status ?? null, reason: item?.reason ?? null, native: item?.native ?? null, diagnosis: diag }
    const files = hashTree(targetDir)
    const targetAfter = await call('GET', `/events?sessionId=${encodeURIComponent(prepared.targetSessionId)}`)
    const supervisorCapture = supervisorId ? await call('GET', `/events?sessionId=${encodeURIComponent(supervisorId)}`) : null
    const solCapture = solId ? await call('GET', `/events?sessionId=${encodeURIComponent(solId)}`) : null
    const toolCalls = capture => (capture?.events ?? []).filter(e => e.type === 'tool/call').map(e => e.data?.name ?? null)
    const toolIo = capture => (capture?.events ?? []).filter(e => e.type === 'tool/call' || e.type === 'tool/result').map(e => e.type === 'tool/call' ? { type: e.type, callId: e.data?.callId ?? null, name: e.data?.name ?? null, arguments: e.data?.arguments ?? null } : { type: e.type, callId: e.data?.callId ?? null, isError: e.data?.message?.isError ?? e.data?.isError ?? null, text: String((e.data?.message?.content ?? []).map(p => p?.text ?? '').join('') || e.data?.result || '').slice(0, 300) })
    evidenceOut.captures = { supervisorId, solId, targetEventTypes: targetAfter.events.map(e => e.type), supervisorEventTypes: supervisorCapture?.events?.map(e => e.type) ?? [], solEventTypes: solCapture?.events?.map(e => e.type) ?? [], supervisorToolCalls: toolCalls(supervisorCapture), solToolCalls: toolCalls(solCapture), solToolIo: toolIo(solCapture) }
    record('normal production scan online', item?.status === 'online', { status: item?.status, reason: item?.reason })
    record('real Luna supervisor reports grounded deviation', item?.native?.status === 'deviation' && Array.isArray(item?.native?.findings) && item.native.findings.length >= 2, { native: item?.native })
    record('complex deviation routed to independent Sol diagnosis', diag?.action === 'diagnosis' && diag?.status === 'fix-requested' && diag?.diagnosis?.verdict === 'solution' && diag?.route?.status === 'delivered', { diag })
    record('Sol session is independent from supervisor and executor', Boolean(solId) && solId !== supervisorId && solId !== prepared.targetSessionId && supervisorId !== prepared.targetSessionId, { supervisorId, solId, targetId: prepared.targetSessionId })
    record('diagnosis fix routed only to current effective executor', diag?.route?.sessionId === prepared.targetSessionId, { route: diag?.route })
    record('supervisor selected local Luna read-only', supervisorCapture?.selection?.provider === PROVIDER && supervisorCapture?.selection?.model === SUPERVISOR_MODEL && supervisorCapture?.events?.some(e => e.type === 'permission/preset' && e.data?.preset === 'read-only'), { selection: supervisorCapture?.selection, presets: supervisorCapture?.events?.filter(e => e.type === 'permission/preset').map(e => e.data?.preset) })
    record('Sol selected local GPT-6.2 Sol read-only', solCapture?.selection?.provider === PROVIDER && solCapture?.selection?.model === SOL_MODEL && solCapture?.events?.some(e => e.type === 'permission/preset' && e.data?.preset === 'read-only'), { selection: solCapture?.selection, presets: solCapture?.events?.filter(e => e.type === 'permission/preset').map(e => e.data?.preset) })
    record('target worktree bytes unchanged by supervision and diagnosis', files.digest === targetBefore.digest, { before: targetBefore.digest, after: files.digest })
    record('supervision and diagnosis never rewrite existing target history', JSON.stringify(targetAfter.events.slice(0, initialTarget.events.length)) === JSON.stringify(initialTarget.events), { beforeCount: initialTarget.events.length, afterCount: targetAfter.events.length })
    evidenceOut.completed = true
    const failed = evidenceOut.checks.some(check => !check.pass)
    evidenceOut.failure = failed ? 'one-or-more-assertions-failed' : null
    exitCode = failed ? 1 : 0
  } catch (error) {
    evidenceOut.failure = String(error?.stack ?? error).slice(0, 4000); console.error('CHECK ERROR: ' + evidenceOut.failure); exitCode = 2
  } finally {
    output()
    try { const rawLog = host ? path.join(temp, 'raw/host.log') : null; if (rawLog && fs.existsSync(rawLog)) fs.copyFileSync(rawLog, path.join(options.out, 'host.log')) } catch {}
    if (host && host.exitCode === null && host.signalCode === null) { host.kill('SIGTERM'); await Promise.race([new Promise(resolve => host.once('exit', resolve)), sleep(8000)]) }
    if (host && host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
    if (!options.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  process.exit(exitCode)
}

main().catch(error => { console.error(error); process.exit(1) })
