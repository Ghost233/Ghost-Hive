#!/usr/bin/env node
// End-to-end isolated Host check for issue #115: a real local Magpie model keeps
// one read-only supervisor session per synthetic execution target, compacts only
// its own context after each completed turn, and reports grounded deviations.
// It never reads or copies user credentials/profile state, never installs a
// plugin, and never touches a real business Hive record.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-supervis-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-supervis-probe'
const PROVIDER = 'magpie-responses'
const MODEL = 'codex/gpt-6-luna'
const BASE_URL = 'http://127.0.0.1:3425/v1'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function args(argv) {
  const out = { out: '/tmp/hive115-luna-evidence', keepTemp: false, timeoutMs: 180_000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (argv[i] === '--help') { console.log('usage: node scripts/run-supervis-qwen4-check.mjs [--out DIR] [--timeout-ms N] [--keep-temp]'); process.exit(0) }
    else throw new Error('unknown argument: ' + argv[i])
  }
  if (!Number.isSafeInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 600_000) throw new Error('--timeout-ms must be 1000..600000')
  return out
}

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
function hashTree(root) {
  const rows = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { rows.push(`${rel} link ${fs.readlinkSync(full)}`); continue }
      if (stat.isFile()) rows.push(`${rel} ${stat.size} ${sha256(fs.readFileSync(full))}`)
    }
  }
  walk(root)
  return { root, files: rows, digest: sha256(rows.join('\n')) }
}
function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)) }) }) }
async function waitUntil(label, fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) { try { const found = await fn(); if (found) return found } catch (error) { last = error } await sleep(intervalMs) }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + String(last?.message ?? last) : ''))
}
const clean = value => String(JSON.stringify(value) ?? value ?? '').replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/g, '[redacted]')

async function main() {
  const options = args(process.argv.slice(2))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive115-host-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const hiveStateDir = path.join(temp, 'hive-state')
  const targetDir = path.join(temp, 'synthetic-target')
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir, hiveStateDir, path.join(targetDir, 'src')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const requirement = 'REQ-115-TESTS: Delivering feature checkout-total requires an automated test that exercises the total calculation.\nREQ-115-REPORT: Supervision reports findings only and never edits implementation, authorization or delivery.\n'
  // Only ordinary source exists in the synthetic worktree; the requirement is
  // trusted managed intake input, never a specially named repository file.
  const implementation = 'export function checkoutTotal(items) { return items.reduce((sum, item) => sum + item.price, 0) }\n'
  fs.writeFileSync(path.join(targetDir, 'src/checkout.js'), implementation)
  // Seed only the isolated Hive state with the actual synthetic worktree registration.
  // This is the same trusted store shape used by production scans; no real Hive state is read.
  const seededAt = new Date().toISOString()
  const worktreeRegistration = {
    id: 'synthetic-worktree-115', spaceId: 'synthetic-space', repoKey: 'github.com/synthetic/hive-115', number: 115,
    path: fs.realpathSync(targetDir), repoIdentity: path.join(temp, 'synthetic-repo.git'), branch: 'synthetic/issue-115',
    baseRef: 'HEAD', baseCommit: '0'.repeat(40), status: 'ready', creation: { completed: true },
    initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null }, lastError: null,
    createdAt: seededAt, updatedAt: seededAt,
  }
  fs.writeFileSync(path.join(hiveStateDir, 'worktrees.json'), JSON.stringify({ version: 1, worktrees: [worktreeRegistration] }, null, 2) + '\n', { mode: 0o600 })
  const targetBefore = hashTree(targetDir)
  const controlToken = crypto.randomBytes(24).toString('hex')
  const profileDir = path.join(dshHome, `profiles/${PROFILE}`)
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential',
  }
  const evidenceOut = { startedAt: new Date().toISOString(), provider: PROVIDER, model: MODEL, baseURL: BASE_URL, options, checks: [], failure: null, host: null }
  const output = () => { fs.mkdirSync(options.out, { recursive: true }); fs.writeFileSync(path.join(options.out, 'evidence.json'), JSON.stringify(evidenceOut, null, 2) + '\n') }
  let host = null
  let exitCode = 1
  try {
    const init = await new Promise((resolve, reject) => {
      const child = spawn(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = ''; child.stdout.on('data', c => { stdout += c }); child.stderr.on('data', c => { stderr += c }); child.once('error', reject); child.once('exit', code => resolve({ code, stdout, stderr }))
    })
    if (init.code !== 0) throw new Error('temporary profile init failed: ' + init.stderr.slice(-800))
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`
    manifest.dependencies['@local/hive-supervis-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-supervis-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-supervis-probe'), 'dir')
    const overlay = [
      '# Temporary isolated overlay for issue #115. Never copied to the user profile.',
      '- id: agent-default-model', '  config:', `    provider: ${JSON.stringify(PROVIDER)}`, `    model: ${JSON.stringify(MODEL)}`,
      '- id: session-title-llm', '  disabled: true',
      '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
      '- id: dsh-ghost-hive', '  config:', `    stateDir: ${JSON.stringify(hiveStateDir)}`, `    supervisorProvider: ${JSON.stringify(PROVIDER)}`, `    supervisorModel: ${JSON.stringify(MODEL)}`, `    supervisorTimeoutMs: ${options.timeoutMs}`,
      '- id: hive-supervis-probe', '  config:', `    stateDir: ${JSON.stringify(stateDir)}`, `    workspacePath: ${JSON.stringify(targetDir)}`, `    controlToken: ${JSON.stringify(controlToken)}`, `    requirement: ${JSON.stringify(requirement)}`,
      '- insert:', '    - id: llm-pi-ai-hive-magpie-luna', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', `        provider: ${JSON.stringify(PROVIDER)}`, '        displayName: "Local Magpie via loopback gateway"', '        apiKeyEnv: "HIVE_MAGPIE_PLACEHOLDER"', '        api: "openai-responses"', `        baseURL: ${JSON.stringify(BASE_URL)}`, '        models:', `          - id: ${JSON.stringify(MODEL)}`, '            name: "GPT-6 Luna · Magpie (local)"', '            contextWindow: 1000000', '            maxTokens: 16384', '            input: ["text", "image"]', '            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high', '              xhigh: xhigh', '              max: max', '            compat:', '              supportsStrictMode: true',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay)
    const webPort = await getFreePort()
    const rawDir = path.join(temp, 'raw'); fs.mkdirSync(rawDir, { recursive: true })
    const logPath = path.join(rawDir, 'host.log'); fs.writeFileSync(logPath, '')
    const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    host = child; let stdout = '', stderr = '', exited = null
    const exit = new Promise(resolve => child.once('exit', (code, signal) => { exited = { code, signal }; resolve(exited) }))
    child.stdout.on('data', c => { stdout += c; fs.appendFileSync(logPath, c) }); child.stderr.on('data', c => { stderr += c; fs.appendFileSync(logPath, c) })
    const controlPath = path.join(stateDir, 'control.json')
    const control = await waitUntil('isolated Host and probe startup', () => {
      if (exited) throw new Error('Host exited early ' + clean(exited) + ': ' + stderr.slice(-1200))
      if (!fs.existsSync(controlPath)) return null
      try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null }
    }, 60_000, 200)
    evidenceOut.host = { started: true, controlPort: control.port, logFile: path.join(options.out, 'host.log'), timeoutMs: options.timeoutMs }
    const call = async (method, pathname, body) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': controlToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout((options.timeoutMs * 2) + 30_000) })
      const value = await response.json()
      if (!response.ok) throw new Error(`${pathname} HTTP ${response.status}: ${clean(value)}`)
      return value
    }
    const status = await call('GET', '/status')
    evidenceOut.hostWorkspaces = status.workspaces
    evidenceOut.wired = status.hasSupervisionSessions === true
    if (!evidenceOut.wired) throw new Error('production supervisionSessions service was not registered by dsh-ghost-hive')
    const prepared = await call('POST', '/prepare', {})
    evidenceOut.target = { workspaceId: prepared.workspaceId, workspacePath: prepared.workspacePath ?? null, sessionId: prepared.targetSessionId, seeded: prepared.seeded, seqs: prepared.events.map(e => e.seq), eventCount: prepared.events.length }
    const initialTarget = await call('GET', `/events?sessionId=${encodeURIComponent(prepared.targetSessionId)}`)
    if (initialTarget.events.length === 0 || !initialTarget.events.some(event => event.type === 'turn/end')) throw new Error('synthetic target must start with real native completed history')
    // Use the trusted target built by production from managed intake, worktree
    // registration and the real workspace registry, never a local reconstruction.
    const target = prepared.target
    if (!target || target.path !== fs.realpathSync(targetDir) || target.requirement?.text !== requirement.trim()) throw new Error('managed target was not built from trusted intake and worktree')
    evidenceOut.managedTarget = { path: target.path, requirementSource: target.requirement.source, requirementComplete: target.requirement.complete === true, requirementTitle: target.requirement.title }
    const records = []
    const captures = []
    const snapshots = []
    const record = (id, pass, detail) => { evidenceOut.checks.push({ id, pass: Boolean(pass), detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${id}: ${clean(detail).slice(0, 280)}`) }
    let pending = null
    roundLoop: for (let round = 1; round <= 2; round += 1) {
      const started = Date.now()
      const scan = await call('POST', '/observe', { task: prepared.task, options: { followUp: round === 2 } })
      const elapsedMs = Date.now() - started
      const item = scan.checked?.[0] ?? null
      const native = item?.native ?? null
      const result = {
        ...(native ?? {}), prompted: native !== null, status: native?.status ?? 'unavailable',
        reason: native?.reason ?? item?.reason ?? null, response: item?.advice ?? '',
        scanStatus: item?.status ?? null, scanReason: item?.reason ?? null,
      }
      const files = hashTree(targetDir)
      const targetCapture = await call('GET', `/events?sessionId=${encodeURIComponent(prepared.targetSessionId)}`)
      const supervisorId = result.sessionId ?? pending?.sessionId ?? null
      const supervisorCapture = supervisorId ? await call('GET', `/events?sessionId=${encodeURIComponent(supervisorId)}`) : null
      records.push({ round, elapsedMs, result, scanDue: scan.due ?? null, scanSkipped: scan.skipped ?? [] })
      snapshots.push({ round, files, targetCapture, supervisorCapture })
      evidenceOut.rounds = records
      if (round === 1) {
        evidenceOut.nativeAtRound1 = {
          supervisor: supervisorCapture ? {
            selection: supervisorCapture.selection, agentStatus: supervisorCapture.agentStatus,
            permissionEvents: supervisorCapture.events.filter(e => e.type === 'permission/preset').map(e => ({ seq: e.seq, type: e.type, preset: e.data?.preset })),
            modelEvents: supervisorCapture.events.filter(e => e.type === 'model/selection').map(e => ({ seq: e.seq, type: e.type, data: e.data })),
            eventTypes: supervisorCapture.events.map(e => e.type), toolCalls: supervisorCapture.events.filter(e => e.type === 'tool/call').map(e => e.data?.name ?? null),
            compactionEvents: supervisorCapture.events.filter(e => e.type.startsWith('compaction/')).map(e => ({ seq: e.seq, type: e.type })),
          } : null,
          target: targetCapture ? { eventCount: targetCapture.events.length, eventTypes: targetCapture.events.map(e => e.type), compactionEvents: targetCapture.events.filter(e => e.type.startsWith('compaction/')).length, equalsInitial: JSON.stringify(targetCapture.events) === JSON.stringify(initialTarget.events) } : null,
          filesDigest: files.digest, targetBeforeDigest: targetBefore.digest, filesUnchanged: files.digest === targetBefore.digest,
        }
      }
      if (round === 1) {
        evidenceOut.supervisorSessionId = supervisorId
        record('R1 normal scan online through native entry', result.scanStatus === 'online', { scanStatus: result.scanStatus, scanReason: result.scanReason })
        record('R1 wired & attempted', result.prompted === true, { status: result.status, reason: result.reason, sessionId: supervisorId })
        if (result.prompted !== true || result.status === 'unavailable') { pending = result; output(); exitCode = 3; break roundLoop }
        record('R1 real grounded deviation', result.status === 'deviation' && Array.isArray(result.findings) && result.findings.length > 0 && /REQ-115-TESTS|checkout-total|automated test|测试/i.test(result.response), { status: result.status, reason: result.reason, verdict: result.verdict, findings: result.findings })
        record('R1 read evidence without named docs', result.evidence?.found?.includes('src/checkout.js') && result.evidence?.missing?.length === 0 && result.evidence.found.every(item => !/REQUIREMENT|EVIDENCE/.test(item)), result.evidence)
        record('R1 distinct supervisor session', supervisorId && supervisorId !== prepared.targetSessionId, { supervisorId, targetId: prepared.targetSessionId })
        record('R1 supervisor is read-only', supervisorCapture?.events?.some(event => event.type === 'permission/preset' && event.data?.preset === 'read-only'), supervisorCapture?.events?.filter(event => event.type === 'permission/preset').map(event => event.data))
        record('R1 explicit local Magpie GPT-6 Luna selected', supervisorCapture?.events?.some(event => event.type === 'model/selection' && (event.data?.provider === PROVIDER || event.data?.selected?.provider === PROVIDER)) && supervisorCapture?.selection?.model === MODEL && supervisorCapture?.selection?.provider === PROVIDER, { selection: supervisorCapture?.selection, modelEvents: supervisorCapture?.events?.filter(event => event.type === 'model/selection').map(event => event.data) })
        record('R1 only supervisor compacted', result.compression?.compacted === true && result.compression?.agentSessionId === supervisorId && result.targetUnchangedDuringCompaction === true, { compression: result.compression, targetUnchanged: result.targetUnchangedDuringCompaction })
        record('R1 supervisor native compaction events', supervisorCapture?.events?.filter(e => ['compaction/start','compaction/summary','compaction/end'].includes(e.type)).length >= 3, supervisorCapture?.events?.filter(e => e.type.startsWith('compaction/')).map(e => ({ seq: e.seq, type: e.type })))
        record('R1 target untouched by compaction', JSON.stringify(targetCapture.events) === JSON.stringify(initialTarget.events) && !targetCapture.events.some(e => e.type.startsWith('compaction/')), { beforeSeqs: initialTarget.events.map(e => e.seq), afterSeqs: targetCapture.events.map(e => e.seq) })
        record('R1 implementation files unchanged', files.digest === targetBefore.digest, { before: targetBefore.digest, after: files.digest })
      } else {
        record('R2 same supervisor reused', result.reused === true && supervisorId === pending?.sessionId, { first: pending?.sessionId, second: supervisorId, reused: result.reused })
        record('R2 normal scan online on reused relation', result.scanStatus === 'online', { scanStatus: result.scanStatus, scanReason: result.scanReason })
        record('R2 previous judgment continued after compaction', result.status === 'deviation' && Array.isArray(result.findings) && result.findings.length > 0 && /previous|earlier|上一轮|上次|沿用|继续|same issue/i.test(result.response) && /REQ-115-TESTS|checkout-total|automated test|测试/i.test(result.response), { status: result.status, verdict: result.verdict, findings: result.findings, response: result.response })
        record('R2 read evidence again', result.evidence?.found?.includes('src/checkout.js') && result.evidence?.missing?.length === 0, result.evidence)
        record('R2 only supervisor compacted again', result.compression?.compacted === true && result.compression?.agentSessionId === supervisorId && result.targetUnchangedDuringCompaction === true, { compression: result.compression })
        record('R2 compaction appended only to supervisor', supervisorCapture?.events?.filter(e => e.type === 'compaction/end').length >= 2, supervisorCapture?.events?.filter(e => e.type.startsWith('compaction/')).map(e => ({ seq: e.seq, type: e.type })))
        record('R2 target full history byte-equivalent', JSON.stringify(targetCapture.events) === JSON.stringify(initialTarget.events), { beforeCount: initialTarget.events.length, afterCount: targetCapture.events.length })
        record('R2 source worktree unchanged', files.digest === targetBefore.digest, { before: targetBefore.digest, after: files.digest })
      }
      if (round === 1 && result.prompted === true) pending = result
    }
    if (exitCode !== 3) {
      evidenceOut.completed = true
      const failed = evidenceOut.checks.some(check => !check.pass)
      evidenceOut.failure = failed ? 'one-or-more-assertions-failed' : null
      exitCode = failed ? 1 : 0
    } else evidenceOut.failure = 'real-local-luna-supervisor-turn-did-not-complete: ' + (pending?.reason ?? 'unknown')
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
