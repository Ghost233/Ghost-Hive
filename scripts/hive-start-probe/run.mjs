#!/usr/bin/env node
// #104 real isolated DSH Host proof. No plugin install and no test tick:
// - a real native /hive-start-auth command (commands.execute) confirms/rejects/configures;
// - real native user turns end through sessionController + loopback model;
// - production capacity refills exactly once from Host events/command hooks.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const PROBE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(PROBE_DIR, '../..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-start-probe'
const REPO_KEY = 'github.com/acme/repo'
const KEY12 = REPO_KEY + '#12'
const KEY13 = REPO_KEY + '#13'
const KEY14 = REPO_KEY + '#14'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}
async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 150) {
  const end = Date.now() + timeoutMs; let last = null
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}
async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }
async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout, { recursive: true })
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Probe'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# #104 isolated probe\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  await git(checkout, ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'])
  return fs.realpathSync(checkout)
}
async function startHost({ checkout, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: checkout, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''; let exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  let control = null
  await waitUntil('isolated Host startup', async () => {
    if (exitInfo !== null) throw new Error('Host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout.slice(-1000) + '\n' + stderr.slice(-1000))
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return control !== null
  }, 45_000, 200)
  return { child, exit, getExit: () => exitInfo, logPath, control }
}
async function stopHost(host) {
  if (!host || host.getExit() !== null) return
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(5000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); await host.exit }
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-real-host-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'state')
  const rawDir = path.join(temp, 'raw')
  const workspaceRoot = path.join(temp, 'workspace')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const controlPath = path.join(temp, 'probe-control.json')
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const holdFile = path.join(temp, 'hold-user-start.flag')
  const dispatchHoldFile = path.join(temp, 'hold-execution-dispatch.flag')
  const mockReady = path.join(temp, 'mock-ready.json')
  const mockLog = path.join(rawDir, 'mock-requests.jsonl')
  for (const dir of [dshHome, userHome, documents, stateDir, rawDir, workspaceRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const evidence = { checks: [], temp: null, mockDispatch: {}, policyHistory: [] }
  let host = null; let mock = null; let exitCode = 1
  const check = (id, description, pass, details = null) => {
    evidence.checks.push({ id, description, pass: Boolean(pass), details })
    process.stdout.write((pass ? 'PASS ' : 'FAIL ') + id + ' ' + description + '\n')
    if (!pass) throw new Error('check failed: ' + id + ' ' + description)
  }
  const mockEntries = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean) : []
  const dispatchCount = number => mockEntries().filter(entry => entry.event === 'request' && entry.issueNumber === number).length
  try {
    evidence.temp = temp
    check('H00', 'Installed DSH Node/CLI binaries are available', fs.existsSync(NODE) && fs.existsSync(CLI), { NODE, CLI })
    const checkout = await initFixture(workspaceRoot)
    const controlToken = crypto.randomBytes(24).toString('hex')
    const mockKey = 'probe-start-' + crypto.randomBytes(12).toString('hex')
    const hostEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
      DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED',
      HIVE_START_MOCK_KEY: mockKey, GIT_TERMINAL_PROMPT: '0', GITHUB_TOKEN: '', GH_TOKEN: '',
    }
    // Isolated profile only: symlinks into this checkout, never npm install or user profile writes.
    await execFileAsync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: checkout, env: hostEnv, maxBuffer: 16 * 1024 * 1024 })
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-start-probe'] = 'file:' + PROBE_DIR
    manifest.dsh.profile.bundles ??= []
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-start-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-start-probe'), 'dir')

    mock = spawn(NODE, [path.join(PROBE_DIR, 'mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog, '--hold-file', holdFile, '--hold-dispatch-file', dispatchHoldFile], { cwd: temp, env: { PATH: hostEnv.PATH, HOME: userHome, TMPDIR: '/tmp', HIVE_START_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    const mockProcessLog = path.join(rawDir, 'mock-process.log')
    mock.stdout.on('data', chunk => fs.appendFileSync(mockProcessLog, chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(mockProcessLog, chunk))
    const mockInfo = await waitUntil('loopback model ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } }, 10_000, 100)
    const webPort = await getFreePort()
    const overlay = [
      '- id: agent-default-model', '  config:', '    provider: "hive-start-mock"', '    model: "mock-start"',
      '- id: session-title-llm', '  disabled: true',
      '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + JSON.stringify(stateDir),
      '- id: hive-start-probe', '  config:',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    controlPath: ' + JSON.stringify(controlPath),
      '    stateDir: ' + JSON.stringify(stateDir),
      '- insert:',
      '    - id: llm-pi-ai-hive-start-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-start-mock"',
      '        displayName: "Hive Start Mock"',
      '        apiKeyEnv: "HIVE_START_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: "mock-start"',
      '            name: "Mock Start"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    const control = host.control
    const call = async (method, route, body = null) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${route}`, {
        method, headers: { 'x-hive-probe-token': control.token, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(45_000),
      })
      const value = await response.json()
      if (!response.ok) throw new Error(`probe ${method} ${route} ${response.status}: ${JSON.stringify(value)}`)
      return value
    }
    const ping = await waitUntil('production Hive/probe loaded', async () => { const value = await call('GET', '/ping'); return value.entryLoaded ? value : null }, 30_000, 200)
    check('H01', 'Isolated real Host boots with production plugin, registered command, and event-driven capacity hook', ping.ok && ping.entryLoaded, { pid: ping.pid })
    const status = () => call('GET', '/status')
    const s0 = await call('POST', '/seed-space', { workspacePath: checkout })
    check('H02', 'Production space is bound to fresh isolated Git repository', s0.space?.repo?.remote?.owner === 'acme' && s0.space?.repo?.devBranch?.name === 'dev', { spaceId: s0.space.id, workspaceId: s0.workspace.id })
    const initial = await status()
    check('H03', 'Real capacity service exposes authorization nudge and starts with no executions', initial.integrationReady === true && initial.executions.length === 0, { policy: initial.policy?.policy?.global ?? null })

    // --- Manual mode: real open user turn -> seed bound intake -> real turn/end -> pending only. ---
    fs.writeFileSync(holdFile, 'hold\n')
    const user12 = await call('POST', '/start-user-turn', { workspacePath: checkout, text: '接管 acme/repo#12 并开工。' })
    const open12 = await waitUntil('issue 12 real user turn open', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user12.sessionId))).events
      const hasUser = events.some(event => event.type === 'user/message' && event.data?.role === 'user')
      const ended = events.some(event => event.type === 'turn/end')
      return hasUser && !ended ? events : null
    }, 20_000, 100)
    const intake12 = await call('POST', '/seed-intake', { spaceId: s0.space.id, sessionId: user12.sessionId, number: 12 })
    check('H04', 'Real native user turn is open and bound intake carries exact userSeq/turnSeq (no permission from model text)', open12.length > 0 && intake12.turnClosed === false && Number.isSafeInteger(intake12.source?.userSeq) && Number.isSafeInteger(intake12.source?.turnSeq), { source: intake12.source, requestId: user12.requestId })
    const beforeEnd = await status()
    check('H05', 'While real user turn is open, no execution or model dispatch is started', beforeEnd.executions.length === 0 && dispatchCount(12) === 0, { executions: beforeEnd.executions.length, dispatches: dispatchCount(12) })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('issue 12 real turn/end observed', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user12.sessionId))).events
      return events.some(event => event.type === 'turn/end')
    }, 20_000, 100)
    const pending12 = await waitUntil('event-driven manual authorization pending', async () => {
      const current = await status()
      const skipped = current.preview?.skipped?.find(item => item.key === KEY12 && item.reason === 'authorization-confirmation-required')
      return skipped ? current : null
    }, 20_000, 150)
    await sleep(400)
    const pendingStable = await status()
    check('H06', 'After real turn/end, Host automatically evaluates to manual pending (no test tick) and dispatches nothing', pendingStable.executions.length === 0 && dispatchCount(12) === 0 && pending12.preview?.skipped?.some(item => item.key === KEY12 && item.detail === 'manual-confirmation-required'), { skipped: pendingStable.preview?.skipped?.filter(item => item.key === KEY12), dispatches: dispatchCount(12) })

    // --- Actual native slash command confirmation triggers production backfill. ---
    const confirm = await call('POST', '/run-command', { workspacePath: checkout, line: '/hive-start-auth confirm ' + KEY12 })
    check('H07', 'Real registered native /hive-start-auth command records user confirmation', confirm.found === true && confirm.kind === 'success' && /用户确认开工/.test(confirm.text ?? ''), { kind: confirm.kind, text: confirm.text })
    const started12 = await waitUntil('issue 12 auto-dispatched after confirmation', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 12)
      const accepted = execution?.deliveries?.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed')
      return execution?.sessionId && accepted ? current : null
    }, 45_000, 150)
    await waitUntil('issue 12 authorization history persisted', async () => (await status()).policy?.history?.some(entry => entry.issueKey === KEY12 && entry.decision?.reason === 'user-confirmed'), 15_000, 100)
    await waitUntil('issue 12 native execution task ran once', async () => dispatchCount(12) >= 1, 30_000, 100)
    await sleep(1500)
    const after12 = await status()
    const exec12 = after12.executions.find(record => record.number === 12)
    const history12 = after12.policy?.history?.filter(entry => entry.issueKey === KEY12) ?? []
    check('H08', 'Confirmation alone auto-refills once through production capacity (no test tick): native session accepted, model dispatch once, one authorization audit', Boolean(exec12?.sessionId) && exec12.deliveries.length === 1 && dispatchCount(12) === 1 && history12.length === 1 && history12[0].decision?.reason === 'user-confirmed', { sessionId: exec12?.sessionId, deliveries: exec12?.deliveries, dispatches: dispatchCount(12), history: history12.map(entry => ({ issueKey: entry.issueKey, fingerprint: entry.fingerprint, reason: entry.decision?.reason, at: entry.at })), manualDecision: after12.policy?.manualDecisions?.[KEY12] ?? null })
    check('H09', 'User confirmation is consumed once and recorded as used; host did not re-ask or duplicate', Boolean(after12.policy?.manualDecisions?.[KEY12]?.usedAt) && after12.policy?.manualDecisions?.[KEY12]?.decision === 'approved' && after12.policy?.history?.length === 1, { manualDecisions: after12.policy?.manualDecisions ?? null, historyLength: after12.policy?.history?.length ?? 0 })

    // --- Full mode configured by real command: turn/end alone auto-refills exactly once. ---
    const setFull = await call('POST', '/run-command', { workspacePath: checkout, line: '/hive-start-auth set global full' })
    check('H10', 'Real registered native command switches persisted policy to full authorization', setFull.found === true && setFull.kind === 'success' && /full/.test(setFull.text ?? ''), { kind: setFull.kind, text: setFull.text })
    await sleep(700)
    fs.writeFileSync(holdFile, 'hold\n')
    // Same real main session owns the space; a new native user turn binds the next start.
    const user13 = await call('POST', '/start-user-turn', { workspacePath: checkout, sessionId: user12.sessionId, text: '接管 acme/repo#13 并开工。' })
    const open13 = await waitUntil('issue 13 real user turn open', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user13.sessionId))).events
      const userIndex = events.findLastIndex(event => event.type === 'user/message' && event.data?.role === 'user')
      const ended = userIndex >= 0 && events.slice(userIndex + 1).some(event => event.type === 'turn/end')
      return userIndex >= 0 && !ended ? events : null
    }, 20_000, 100)
    const intake13 = await call('POST', '/seed-intake', { spaceId: s0.space.id, sessionId: user13.sessionId, number: 13 })
    const before13End = await status()
    check('H11', 'Full preset is effective for a new bound source, but open real user turn still blocks auto-start', open13.length > 0 && intake13.turnClosed === false && before13End.policy?.policy?.global?.mode === 'full' && !before13End.executions.some(record => record.number === 13) && dispatchCount(13) === 0, { mode: before13End.policy?.policy?.global?.mode, source: intake13.source, dispatches: dispatchCount(13) })
    fs.rmSync(holdFile, { force: true })
    const started13 = await waitUntil('issue 13 auto-dispatched after turn/end under full', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 13)
      const accepted = execution?.deliveries?.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed')
      return execution?.sessionId && accepted ? current : null
    }, 45_000, 150)
    await waitUntil('issue 13 authorization history persisted', async () => (await status()).policy?.history?.some(entry => entry.issueKey === KEY13 && entry.decision?.reason === 'full-authorization'), 15_000, 100)
    await waitUntil('issue 13 native execution task ran once', async () => dispatchCount(13) >= 1, 30_000, 100)
    await sleep(1500)
    const after13 = await status()
    const exec13 = after13.executions.find(record => record.number === 13)
    const history13 = after13.policy?.history?.filter(entry => entry.issueKey === KEY13) ?? []
    check('H12', 'Real turn/end under full policy auto-refills once without confirmation or test tick; policy history records full authorization', Boolean(exec13?.sessionId) && exec13.deliveries.length === 1 && dispatchCount(13) === 1 && history13.length === 1 && history13[0].decision?.reason === 'full-authorization' && !after13.policy?.manualDecisions?.[KEY13], { sessionId: exec13?.sessionId, deliveries: exec13?.deliveries, dispatches: dispatchCount(13), history: history13.map(entry => ({ issueKey: entry.issueKey, reason: entry.decision?.reason, mode: entry.decision?.mode, at: entry.at })) })
    evidence.mockDispatch = { 12: dispatchCount(12), 13: dispatchCount(13) }
    evidence.policyHistory = (after13.policy?.history ?? []).map(entry => ({ issueKey: entry.issueKey, reason: entry.decision?.reason, mode: entry.decision?.mode, at: entry.at }))
    evidence.executions = after13.executions.map(record => ({ number: record.number, sessionId: record.sessionId, worktreePath: record.worktreePath, deliveries: record.deliveries, seats: record.seats }))
    evidence.loopbackRequests = mockEntries().map(entry => ({ event: entry.event, issueNumber: entry.issueNumber, isStartRequest: entry.isStartRequest, holdStart: entry.holdStart }))

    // --- #108: tighten authorization while a real native execution turn is in flight. ---
    // The loopback model keeps the real execution round open; the real command
    // tightens full -> manual. Production must record draining (not stopped) while
    // the turn is open, then verify the native turn/end receipt before reporting
    // a safe-point stop. Work already committed in the worktree is never rolled back.
    fs.writeFileSync(dispatchHoldFile, 'hold execution\n')
    fs.writeFileSync(holdFile, 'hold\n')
    const user14 = await call('POST', '/start-user-turn', { workspacePath: checkout, sessionId: user12.sessionId, text: '接管 acme/repo#14 并开工。' })
    await waitUntil('issue 14 real user turn open', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user14.sessionId))).events
      const userIndex = events.findLastIndex(event => event.type === 'user/message' && event.data?.role === 'user')
      const ended = userIndex >= 0 && events.slice(userIndex + 1).some(event => event.type === 'turn/end')
      return userIndex >= 0 && !ended ? events : null
    }, 20_000, 100)
    const intake14 = await call('POST', '/seed-intake', { spaceId: s0.space.id, sessionId: user14.sessionId, number: 14 })
    fs.rmSync(holdFile, { force: true })
    const running14 = await waitUntil('issue 14 real execution turn held in flight', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 14)
      const held = execution?.seats?.at(-1)?.status === 'held'
      const delivered = execution?.deliveries?.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed')
      if (!execution?.sessionId || !held || !delivered || dispatchCount(14) < 1) return null
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(execution.sessionId))).events
      const openTurn = events.some(event => event.type === 'turn/start') && !events.some(event => event.type === 'turn/end')
      return openTurn ? { current, execution, events } : null
    }, 45_000, 150)
    const worktree14 = running14.execution.worktreePath
    const artifact14 = path.join(worktree14, 'in-flight-artifact.txt')
    fs.writeFileSync(artifact14, 'committed while authorized round was in flight\n')
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Hive Probe', GIT_AUTHOR_EMAIL: 'hive@example.test', GIT_COMMITTER_NAME: 'Hive Probe', GIT_COMMITTER_EMAIL: 'hive@example.test' }
    await execFileAsync('git', ['-C', worktree14, 'add', 'in-flight-artifact.txt'], { env: gitEnv })
    await execFileAsync('git', ['-C', worktree14, 'commit', '-m', 'in-flight work before tightening'], { env: gitEnv })
    const headBefore = (await git(worktree14, ['rev-parse', 'HEAD'])).stdout.trim()
    const branchBefore = (await git(worktree14, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
    check('H13', 'Real isolated Host holds an authorized execution round in flight with a committed worktree artifact and one dispatch', Boolean(running14.execution.sessionId) && running14.execution.deliveries.length === 1 && dispatchCount(14) === 1 && running14.events.some(event => event.type === 'turn/start') && !running14.events.some(event => event.type === 'turn/end') && running14.execution.seats.at(-1).status === 'held' && branchBefore !== 'HEAD', { sessionId: running14.execution.sessionId, branch: branchBefore, head: headBefore, dispatches: dispatchCount(14), intakeSource: intake14.source, modelRequests: mockEntries().filter(entry => entry.issueNumber === 14) })

    const tighten14 = await call('POST', '/run-command', { workspacePath: checkout, line: '/hive-start-auth set global manual' })
    check('H14', 'Real native slash command tightens persisted authorization from full to manual', tighten14.found === true && tighten14.kind === 'success' && /manual/.test(tighten14.text ?? ''), { kind: tighten14.kind, text: tighten14.text })
    const draining14 = await waitUntil('issue 14 draining stop intent recorded', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 14)
      const stop = execution?.authorizationStop
      return stop?.active === true && stop.phase === 'draining' ? current : null
    }, 20_000, 100)
    await sleep(400)
    const during14 = await status()
    const exp14During = during14.executions.find(record => record.number === 14)
    const nativeDuring = (await call('GET', '/events?sessionId=' + encodeURIComponent(exp14During.sessionId))).events
    const stillOpen = nativeDuring.some(event => event.type === 'turn/start') && !nativeDuring.some(event => event.type === 'turn/end')
    const artifactDuring = fs.existsSync(artifact14) ? fs.readFileSync(artifact14, 'utf8') : null
    const headDuring = (await git(worktree14, ['rev-parse', 'HEAD'])).stdout.trim()
    check('H15', 'While the real native turn is still open, tightening reports draining (not stopped), keeps the seat held, preserves the committed artifact and starts no further dispatch', exp14During.authorizationStop?.active === true && exp14During.authorizationStop.phase === 'draining' && exp14During.authorizationStop.stopped === false && exp14During.authorizationStop.stoppedAt === null && exp14During.autoResendBlocked === true && exp14During.seats.at(-1)?.status === 'held' && stillOpen && artifactDuring === 'committed while authorized round was in flight\n' && headDuring === headBefore && dispatchCount(14) === 1, { stop: exp14During.authorizationStop, seat: exp14During.seats.at(-1), nativeTurnOpen: stillOpen, head: headDuring, artifactPreserved: artifactDuring !== null, dispatches: dispatchCount(14) })

    fs.rmSync(dispatchHoldFile, { force: true })
    const stopped14 = await waitUntil('issue 14 verified safe-point stop after real turn/end', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 14)
      return execution?.authorizationStop?.stopped === true && execution.authorizationStop.phase === 'stopped-safe-point' ? current : null
    }, 30_000, 150)
    const exp14Stopped = stopped14.executions.find(record => record.number === 14)
    const nativeAfter = (await call('GET', '/events?sessionId=' + encodeURIComponent(exp14Stopped.sessionId))).events
    const nativeEnd = nativeAfter.findLast(event => event.type === 'turn/end') ?? null
    const artifactAfter = fs.existsSync(artifact14) ? fs.readFileSync(artifact14, 'utf8') : null
    const headAfter = (await git(worktree14, ['rev-parse', 'HEAD'])).stdout.trim()
    const branchAfter = (await git(worktree14, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
    const receipt14 = exp14Stopped.authorizationStop?.nativeReceipt ?? null
    const delivery14 = exp14Stopped.deliveries[0] ?? null
    check('H16', 'At the next safe point the verified stop cites the real native turn/end receipt; seat released, committed artifact and HEAD unchanged, no rollback or duplicate dispatch', exp14Stopped.authorizationStop?.stopped === true && exp14Stopped.authorizationStop.phase === 'stopped-safe-point' && exp14Stopped.authorizationStop.stoppedAt !== null && nativeEnd !== null && receipt14?.lastEnd?.seq === nativeEnd.seq && receipt14?.lastEnd?.kind === nativeEnd.data?.reason?.kind && delivery14?.endSeq === nativeEnd.seq && delivery14?.status !== 'rejected' && exp14Stopped.seats.at(-1)?.status === 'released' && artifactAfter === 'committed while authorized round was in flight\n' && headAfter === headBefore && branchAfter === branchBefore && dispatchCount(14) === 1 && exp14Stopped.deliveries.length === 1, { stop: exp14Stopped.authorizationStop, nativeEnd, delivery: delivery14, seat: exp14Stopped.seats.at(-1), headBefore, headAfter, branchBefore, branchAfter, artifactPreserved: artifactAfter !== null, dispatches: dispatchCount(14) })

    const relax14 = await call('POST', '/run-command', { workspacePath: checkout, line: '/hive-start-auth set global full' })
    await sleep(1800)
    const afterRelax14 = await status()
    const exp14Relaxed = afterRelax14.executions.find(record => record.number === 14)
    const headRelaxed = (await git(worktree14, ['rev-parse', 'HEAD'])).stdout.trim()
    check('H17', 'Relaxing authorization after a verified stop neither resumes the stopped task nor rolls back its work', relax14.found === true && relax14.kind === 'success' && exp14Relaxed.authorizationStop?.active === true && exp14Relaxed.authorizationStop.stopped === true && exp14Relaxed.authorizationStop.phase === 'stopped-safe-point' && exp14Relaxed.autoResendBlocked === true && dispatchCount(14) === 1 && exp14Relaxed.deliveries.length === 1 && exp14Relaxed.seats.at(-1)?.status === 'released' && headRelaxed === headBefore && fs.existsSync(artifact14), { command: relax14.kind, stop: exp14Relaxed.authorizationStop, dispatches: dispatchCount(14), deliveries: exp14Relaxed.deliveries.length, head: headRelaxed, mode: afterRelax14.policy?.policy?.global?.mode })

    evidence.mockDispatch = { 12: dispatchCount(12), 13: dispatchCount(13), 14: dispatchCount(14) }
    evidence.policyHistory = (afterRelax14.policy?.history ?? []).map(entry => ({ issueKey: entry.issueKey, reason: entry.decision?.reason, mode: entry.decision?.mode, at: entry.at }))
    evidence.executions = afterRelax14.executions.map(record => ({ number: record.number, sessionId: record.sessionId, worktreePath: record.worktreePath, deliveries: record.deliveries, seats: record.seats, authorizationStop: record.authorizationStop ?? null }))
    evidence.loopbackRequests = mockEntries().map(entry => ({ event: entry.event, issueNumber: entry.issueNumber, isStartRequest: entry.isStartRequest, holdStart: entry.holdStart, holdDispatch: entry.holdDispatch }))
    exitCode = 0
  } catch (error) {
    evidence.error = String(error?.stack ?? error?.message ?? error)
    process.stderr.write(evidence.error + '\n')
  } finally {
    await stopHost(host)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(200) }
    if (process.argv.includes('--keep-temp')) { process.stdout.write('TEMP ' + temp + '\n') } else { fs.rmSync(temp, { recursive: true, force: true }); evidence.temp = null }
  }
  process.stdout.write('HOST_EVIDENCE_JSON ' + JSON.stringify(evidence) + '\n')
  process.exit(exitCode)
}

main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1) })
