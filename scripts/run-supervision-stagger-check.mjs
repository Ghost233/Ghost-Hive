#!/usr/bin/env node
// End-to-end isolated Host check for issue #117: two synthetic continuously
// active targets are inspected by real local Magpie GPT-6 Luna supervisor
// sessions on staggered five-minute slots. Normal active work is rechecked,
// valid waits/completion stop checking without repeated analysis, and the
// remaining running target keeps independent checks. Only temp state is used.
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
const PROFILE = 'hive-supervis-stagger-probe'
const PROVIDER = 'magpie-responses'
const MODEL = 'codex/gpt-6-luna'
const BASE_URL = 'http://127.0.0.1:3425/v1'
const INTERVAL = 5 * 60 * 1000
const HALF = INTERVAL / 2
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function args(argv) {
  const out = { out: '/tmp/hive117-luna-evidence', keepTemp: false, timeoutMs: 180_000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (argv[i] === '--help') { console.log('usage: node scripts/run-supervision-stagger-check.mjs [--out DIR] [--timeout-ms N] [--keep-temp]'); process.exit(0) }
    else throw new Error('unknown argument: ' + argv[i])
  }
  if (!Number.isSafeInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 600_000) throw new Error('--timeout-ms must be 1000..600000')
  return out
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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive117-host-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const hiveStateDir = path.join(temp, 'hive-state')
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const targets = [21, 22].map(number => {
    const dir = path.join(temp, 'synthetic-target-' + number)
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(dir, 'src/checkout.js'), 'export function checkoutTotal(items) { return items.reduce((sum, item) => sum + item.price, 0) }\n')
    return { number, repoKey: 'github.com/synthetic/hive-117', branch: 'synthetic/issue-' + number, path: dir, requirement: 'REQ-117-' + number + ': checkoutTotal must sum every item price in the cart.\nREQ-117-READONLY: Supervision only reports findings and never edits files, approvals, or permissions.\n' }
  })
  for (const dir of [dshHome, userHome, workspace, documents, stateDir, hiveStateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const nowIso = new Date().toISOString()
  const worktreeRegistrations = targets.map(target => ({
    id: 'synthetic-worktree-' + target.number, spaceId: 'synthetic-space-' + target.number, repoKey: target.repoKey, number: target.number,
    path: fs.realpathSync(target.path), repoIdentity: path.join(temp, 'synthetic-repo-' + target.number + '.git'), branch: target.branch,
    baseRef: 'HEAD', baseCommit: '0'.repeat(40), status: 'ready', creation: { completed: true },
    initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null }, lastError: null,
    createdAt: nowIso, updatedAt: nowIso,
  }))
  fs.writeFileSync(path.join(hiveStateDir, 'worktrees.json'), JSON.stringify({ version: 1, worktrees: worktreeRegistrations }, null, 2) + '\n', { mode: 0o600 })
  const controlToken = crypto.randomBytes(24).toString('hex')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential',
  }
  const evidenceOut = { startedAt: new Date().toISOString(), provider: PROVIDER, model: MODEL, baseURL: BASE_URL, options, checks: [], failure: null, host: null, rounds: [] }
  const output = () => { fs.mkdirSync(options.out, { recursive: true }); fs.writeFileSync(path.join(options.out, 'evidence.json'), JSON.stringify(evidenceOut, null, 2) + '\n') }
  const record = (id, pass, detail) => { evidenceOut.checks.push({ id, pass: Boolean(pass), detail }); console.log((pass ? 'PASS' : 'FAIL') + ' ' + id + ': ' + clean(detail).slice(0, 280)) }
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
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-supervis-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-supervis-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-supervis-probe'), 'dir')
    const overlay = [
      '# Temporary isolated overlay for issue #117. Never copied to the user profile.',
      '- id: agent-default-model', '  config:', '    provider: ' + JSON.stringify(PROVIDER), '    model: ' + JSON.stringify(MODEL),
      '- id: session-title-llm', '  disabled: true',
      '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
      '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + JSON.stringify(hiveStateDir), '    supervisorProvider: ' + JSON.stringify(PROVIDER), '    supervisorModel: ' + JSON.stringify(MODEL), '    supervisorTimeoutMs: ' + options.timeoutMs, '    supervisorConcurrency: 1',
      '- id: hive-supervis-probe', '  config:', '    stateDir: ' + JSON.stringify(stateDir), '    workspacePath: ' + JSON.stringify(targets[0].path), '    controlToken: ' + JSON.stringify(controlToken), '    targets:', ...targets.map(target => '      - path: ' + JSON.stringify(target.path) + '\n        number: ' + target.number + '\n        repoKey: ' + JSON.stringify(target.repoKey) + '\n        branch: ' + JSON.stringify(target.branch) + '\n        title: ' + JSON.stringify('Deliver checkout total #' + target.number) + '\n        requirement: ' + JSON.stringify(target.requirement)),
      '- insert:', '    - id: llm-pi-ai-hive-magpie-luna', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', '        provider: ' + JSON.stringify(PROVIDER), '        displayName: "Local Magpie via loopback gateway"', '        apiKeyEnv: "HIVE_MAGPIE_PLACEHOLDER"', '        api: "openai-responses"', '        baseURL: ' + JSON.stringify(BASE_URL), '        models:', '          - id: ' + JSON.stringify(MODEL), '            name: "GPT-6 Luna · Magpie (local)"', '            contextWindow: 1000000', '            maxTokens: 16384', '            input: ["text", "image"]', '            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high', '              xhigh: xhigh', '              max: max', '            compat:', '              supportsStrictMode: true',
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
      const response = await fetch('http://127.0.0.1:' + control.port + pathname, { method, headers: { 'x-hive-probe-token': controlToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout((options.timeoutMs * 2) + 30_000) })
      const value = await response.json()
      if (!response.ok) throw new Error(pathname + ' HTTP ' + response.status + ': ' + clean(value))
      return value
    }
    const status = await call('GET', '/status')
    evidenceOut.wired = status.hasSupervisionSessions === true
    if (!evidenceOut.wired) throw new Error('production supervision service was not registered')
    const prepared = await call('POST', '/prepare-stagger', {})
    evidenceOut.targets = prepared.targets.map(target => ({ targetSessionId: target.targetSessionId, workspaceId: target.workspaceId, workspacePath: target.workspacePath, issueKey: target.task.record.issueKey }))
    const tasks = prepared.targets.map(target => target.task)
    const T0 = Date.parse('2026-12-26T12:00:00.000Z')
    const entriesByKey = entries => Object.fromEntries(entries.map(entry => [entry.issueKey, entry]))
    const keyA = tasks[0].record.issueKey
    const keyB = tasks[1].record.issueKey
    const scan = async (label, at, origin = 'fallback') => {
      const started = Date.now()
      const value = await call('POST', '/scan', { tasks, now: at, origin })
      const elapsedMs = Date.now() - started
      const row = { label, at, origin, elapsedMs, due: value.scan.due, checked: value.scan.checked.map(item => ({ issueKey: item.issueKey, status: item.status, reason: item.reason, triggers: item.triggers, native: item.native })), skipped: value.scan.skipped, entries: entriesByKey(value.entries), settings: value.settings }
      evidenceOut.rounds.push(row)
      return row
    }

    const r1 = await scan('stagger-first', T0)
    record('S1 first due active target checked online by production scan', r1.checked.length === 1 && r1.checked[0].issueKey === keyA && r1.checked[0].status === 'online' && ['aligned', 'deviation'].includes(r1.checked[0].native?.status), r1.checked)
    record('S1 second active target gets its distinct staggered slot and is not checked yet', r1.skipped.some(item => item.issueKey === keyB && item.reason === 'not-due') && r1.entries[keyA].nextDueAt === T0 + INTERVAL && r1.entries[keyB].nextDueAt === T0 + HALF, { skipped: r1.skipped, entries: r1.entries })
    record('S1 real local Luna supervisor used in read-only mode', (() => {
      const native = r1.checked[0]?.native
      return native?.sessionId && native.sessionId !== prepared.targets[0].targetSessionId
    })(), r1.checked[0]?.native)
    const supervisorCapture = await call('GET', '/events?sessionId=' + encodeURIComponent(r1.checked[0]?.native?.sessionId ?? ''))
    evidenceOut.firstSupervisor = { selection: supervisorCapture.selection, eventTypes: supervisorCapture.events.map(event => event.type) }
    record('S1 first supervisor selects real Magpie Luna and read-only preset', supervisorCapture.selection?.provider === PROVIDER && supervisorCapture.selection?.model === MODEL && supervisorCapture.events.some(event => event.type === 'permission/preset' && event.data?.preset === 'read-only'), { selection: supervisorCapture.selection, presets: supervisorCapture.events.filter(event => event.type === 'permission/preset').map(event => event.data) })

    const r2 = await scan('stagger-second', T0 + HALF)
    record('S2 second active target checked at its half-period slot', r2.checked.length === 1 && r2.checked[0].issueKey === keyB && r2.checked[0].status === 'online' && r2.skipped.some(item => item.issueKey === keyA && item.reason === 'not-due'), { checked: r2.checked, skipped: r2.skipped })
    record('S2 stagger phases persist across the two targets', r2.entries[keyA].nextDueAt === T0 + INTERVAL && r2.entries[keyB].nextDueAt === T0 + INTERVAL + HALF && r2.entries[keyA].checks === 1 && r2.entries[keyB].checks === 1, r2.entries)

    const r3 = await scan('periodic-unchanged', T0 + INTERVAL)
    record('S3 normal unchanged active target is rechecked on its next cycle', r3.checked.length === 1 && r3.checked[0].issueKey === keyA && r3.checked[0].status === 'online' && r3.checked[0].triggers.includes('periodic-active') && r3.skipped.some(item => item.issueKey === keyB && item.reason === 'not-due'), { checked: r3.checked, skipped: r3.skipped })
    record('S3 unchanged active target advanced to its next staggered slot', r3.entries[keyA].nextDueAt === T0 + 2 * INTERVAL && r3.entries[keyA].checks === 2, r3.entries)

    tasks[0].record.status = 'waiting-input'
    const r4 = await scan('waiting-user', T0 + INTERVAL + HALF)
    record('S4 waiting for user is not re-analyzed while the running target continues', r4.checked.length === 1 && r4.checked[0].issueKey === keyB && r4.checked[0].status === 'online' && r4.skipped.some(item => item.issueKey === keyA && item.reason === 'waiting-user') && r4.entries[keyA].checks === 2 && r4.entries[keyB].checks === 2, { checked: r4.checked.map(item => ({ issueKey: item.issueKey, status: item.status })), skipped: r4.skipped, entries: r4.entries })

    tasks[0].record.status = 'active'
    tasks[0].intake.issueState = 'CLOSED'
    const r5 = await scan('completed-stop', T0 + 2 * INTERVAL)
    record('S5 completed target stops checking even though due', r5.checked.length === 0 && r5.skipped.some(item => item.issueKey === keyA && item.reason === 'completed'), { checked: r5.checked, skipped: r5.skipped })
    const r6 = await scan('running-independent', T0 + 2 * INTERVAL + HALF)
    record('S6 remaining running target keeps its independent cycle while completed target stays stopped', r6.checked.length === 1 && r6.checked[0].issueKey === keyB && r6.checked[0].status === 'online' && r6.skipped.some(item => item.issueKey === keyA && item.reason === 'completed') && r6.entries[keyA].checks === 2 && r6.entries[keyB].checks === 3, { checked: r6.checked.map(item => ({ issueKey: item.issueKey, status: item.status })), skipped: r6.skipped, entries: r6.entries })

    tasks[1].intake.bodyExcerpt = ''
    const r7 = await scan('failure-path', T0 + 3 * INTERVAL + HALF)
    record('S7 production failure path records unavailable without marking normal', r7.checked.length === 1 && r7.checked[0].issueKey === keyB && r7.checked[0].status === 'unavailable' && r7.checked[0].reason === 'trusted-requirement-missing' && r7.checked[0].native === null && r7.entries[keyB].checks === 4, { checked: r7.checked, entries: r7.entries })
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
