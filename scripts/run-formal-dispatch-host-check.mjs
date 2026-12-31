#!/usr/bin/env node
// #144 real isolated DSH Host proof: formal dispatch through the built-in
// message channel, with no user automation rule and no browser/page connected.
// Uses the installed DSH Host, the production Hive plugin from this worktree, a
// disposable profile/Git checkout/state dir, and the loopback model stub only.
// No production config, remote or desktop state is touched; temp is removed.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-start-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const PROFILE = 'hive-formal-dispatch-144'
const REPO_KEY = 'github.com/acme/repo'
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
  await git(checkout, ['config', 'user.name', 'Hive 144 Probe'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# #144 isolated formal dispatch probe\n')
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
  return { child, exit, getExit: () => exitInfo, logPath, control, url: 'http://127.0.0.1:' + webPort }
}
async function stopHost(host) {
  if (!host || host.getExit() !== null) return
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(5000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); await host.exit }
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-formal-dispatch-144-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'state')
  const rawDir = path.join(temp, 'raw')
  const workspaceRoot = path.join(temp, 'workspace')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const controlPath = path.join(temp, 'probe-control.json')
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const hookPath = path.join(temp, 'resolve-hook.mjs')
  const holdFile = path.join(temp, 'hold-user-start.flag')
  const dispatchHoldFile = path.join(temp, 'hold-execution-dispatch.flag')
  const mockReady = path.join(temp, 'mock-ready.json')
  const mockLog = path.join(rawDir, 'mock-requests.jsonl')
  for (const dir of [dshHome, userHome, documents, stateDir, rawDir, workspaceRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const evidence = { checks: [], tempRemoved: false, pageClientsUsed: 0, mockRequests: [], executions: [] }
  let host = null; let mock = null; let exitCode = 1
  const browser = process.env.HIVE_FORMAL_DISPATCH_BROWSER
  const session = 'hive144-' + crypto.randomUUID()
  const runBrowser = (...args) => execFileAsync(browser, ['--session', session, ...args], { timeout: 30000 })
  const tabs = async () => (await fetch('http://127.0.0.1:39227/json/list', { signal: AbortSignal.timeout(3000) })).json()
  let pageOpen = false
  async function closePage() {
    await runBrowser('close')
    pageOpen = false
    await waitUntil('isolated tab closed', async () => !(await tabs()).some(tab => tab.url.startsWith(host.url + '/')), 5000, 100)
    evidence.closedBeforeAuthorization = true
  }
  const check = (id, description, pass, details = null) => {
    evidence.checks.push({ id, description, pass: Boolean(pass), details })
    process.stdout.write((pass ? 'PASS ' : 'FAIL ') + id + ' ' + description + '\n')
    if (!pass) throw new Error('check failed: ' + id + ' ' + description)
  }
  const mockEntries = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean) : []
  const dispatchEntries = number => mockEntries().filter(entry => entry.event === 'request' && entry.issueNumber === number)
  const readState = name => JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'))
  const executionOf = number => (readState('executions.json').executions ?? []).find(record => record.repoKey === REPO_KEY && record.number === number) ?? null
  try {
    check('H00', 'Installed DSH Node/CLI binaries are available', fs.existsSync(NODE) && fs.existsSync(CLI), { NODE, CLI })
    const checkout = await initFixture(workspaceRoot)
    // Persist a single-seat default in the THROWAWAY state dir; no UI/config write outside temp.
    fs.writeFileSync(path.join(stateDir, 'capacity.json'), JSON.stringify({ version: 1, defaultCapacity: 1, defaultReviewCapacity: 2, paused: false }, null, 2) + '\n', { mode: 0o600 })
    const controlToken = crypto.randomBytes(24).toString('hex')
    const mockKey = 'probe-144-' + crypto.randomBytes(12).toString('hex')
    const hostEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
      DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh'), DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED',
      HIVE_START_MOCK_KEY: mockKey, GIT_TERMINAL_PROMPT: '0', GITHUB_TOKEN: '', GH_TOKEN: '',
    }
    // Isolated module resolution hook for the installed Host's packages. No
    // node_modules symlink is created in the worktree or left behind.
    fs.writeFileSync(hookPath, [
      "import { registerHooks } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      "const resources = " + JSON.stringify(RESOURCES),
      "const anchor = pathToFileURL(resources + '/package.json').href",
      "registerHooks({ resolve(specifier, context, nextResolve) {",
      "  if (specifier.startsWith('@deepseek-ai/')) { try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: anchor }) } }",
      "  return nextResolve(specifier, context)",
      "} })",
      '',
    ].join('\n'))
    hostEnv.NODE_OPTIONS = '--import=' + pathToFileURL(hookPath).href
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
    fs.writeFileSync(dispatchHoldFile, 'hold\n')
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
      const response = await fetch('http://127.0.0.1:' + control.port + route, {
        method, headers: { 'x-hive-probe-token': control.token, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(45_000),
      })
      const value = await response.json()
      if (!response.ok) throw new Error('probe ' + method + ' ' + route + ' ' + response.status + ': ' + JSON.stringify(value))
      return value
    }
    const ping = await waitUntil('production Hive/probe loaded', async () => { const value = await call('GET', '/ping'); return value.entryLoaded ? value : null }, 30_000, 200)
    check('H01', 'Isolated real Host boots with the production plugin and built-in capacity/message channel (no rule installed)', ping.ok && ping.entryLoaded, { pid: ping.pid, profile: PROFILE })
    const status = () => call('GET', '/status')
    const s0 = await call('POST', '/seed-space', { workspacePath: checkout, resumeIsolated: true })
    const initial = await status()
    check('H02', 'Empty queue with full/committed state has zero executions and zero formal-dispatch model requests', initial.integrationsReady !== false && initial.executions.length === 0 && mockEntries().length === 0, { executions: initial.executions.length, mockEntries: mockEntries().length, spaceId: s0.space.id })

    if (browser) {
      await tabs()
      pageOpen = true
      await runBrowser('open', host.url)
      await waitUntil('isolated Web client rendered', async () => (await runBrowser('snapshot', '-i')).stdout.includes('button'), 15000, 250)
      const loaded = (await tabs()).some(tab => tab.url.startsWith(host.url + '/'))
      check('WEB', 'Isolated Web client active before first intake', loaded)
      evidence.pageClientsUsed = 1
    }
    // Submit first order via a real native user turn. Manual default means it is
    // unauthorized until the user's real /hive-start-auth command; no dispatch yet.
    fs.writeFileSync(holdFile, 'hold\n')
    const user12 = await call('POST', '/start-user-turn', { workspacePath: checkout, text: '接管 acme/repo#12 并开工。' })
    const open12 = await waitUntil('issue 12 real user turn open', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user12.sessionId))).events
      const hasUser = events.some(event => event.type === 'user/message' && (event.data?.role === 'user' || event.data?.source?.kind === 'user'))
      const ended = events.some(event => event.type === 'turn/end')
      return hasUser && !ended ? events : null
    }, 20_000, 100)
    const intake12 = await call('POST', '/seed-intake', { spaceId: s0.space.id, sessionId: user12.sessionId, number: 12 })
    const beforeEnd = await status()
    check('H03', 'Open real user turn and pending intake never dispatch formally', open12.length > 0 && intake12.turnClosed === false && beforeEnd.executions.length === 0 && dispatchEntries(12).length === 0, { source: intake12.source, executions: beforeEnd.executions.length })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('issue 12 real turn/end observed', async () => (await call('GET', '/events?sessionId=' + encodeURIComponent(user12.sessionId))).events.some(event => event.type === 'turn/end'), 20_000, 100)
    const pending12 = await waitUntil('manual authorization pending', async () => {
      const current = await status()
      return current.preview?.skipped?.some(item => item.key === REPO_KEY + '#12' && item.reason === 'authorization-confirmation-required') ? current : null
    }, 20_000, 150)
    await sleep(250)
    check('H04', 'Submitted first order without explicit authorization waits and never mis-dispatches', pending12.executions.length === 0 && dispatchEntries(12).length === 0, { skipped: pending12.preview?.skipped?.filter(item => item.key === REPO_KEY + '#12'), dispatchRequests: dispatchEntries(12).length })

    if (pageOpen) await closePage()
    // No custom automation rule exists. A real command grants full start policy;
    // the production Host then launches the first order by itself.
    const setFull = await call('POST', '/run-command', { workspacePath: checkout, line: '/hive-start-auth set global full' })
    check('H05', 'Real native command persists full authorization (no custom rule or test tick involved)', setFull.found === true && setFull.kind === 'success' && /full/.test(setFull.text ?? ''), { kind: setFull.kind, text: setFull.text })
    const firstRequest = await waitUntil('issue 12 real execution model request', () => dispatchEntries(12)[0] ?? null, 45_000, 100)
    const started12 = await waitUntil('issue 12 execution held', async () => {
      const current = await status()
      const execution = current.executions.find(record => record.number === 12)
      const accepted = execution?.deliveries?.some(delivery => delivery.status === 'accepted' || delivery.status === 'observed')
      return execution?.sessionId && accepted ? current : null
    }, 45_000, 150)
    const checkWorkspace = (snapshot, number) => {
      const row = snapshot.executions.find(record => record.number === number)
      const policy = row?.sandbox
      const worktree = path.join(checkout, '.worktree', `issue-${number}`)
      check(`ROOT${number}`, 'Executor belongs to the repository workspace with its own worktree write root',
        snapshot.workspaceCount === initial.workspaceCount && row?.workspaceId === s0.workspace.id
        && policy?.mode === 'workspace-write' && policy.workspaceRoot === worktree && row.worktreePath === worktree
        && !(policy.additionalWritableRoots ?? []).some(root => root === checkout || root.startsWith(checkout + path.sep)),
        { workspaceId: row?.workspaceId, workspaceCount: snapshot.workspaceCount, root: policy?.workspaceRoot })
    }
    checkWorkspace(started12, 12)
    const exec12 = executionOf(12)
    check('H06', 'Page closed (zero browser clients): first formal dispatch reaches the real execution model turn and keeps its native seat held', firstRequest.event === 'request' && firstRequest.issueNumber === 12 && firstRequest.holdDispatch === true && exec12?.seats?.at(-1)?.status === 'held' && exec12?.deliveries?.length === 1 && exec12.deliveries[0].eventId === 'formal-dispatch:' + REPO_KEY + '#12:start:1', { url: host.url, pageClientsUsed: evidence.pageClientsUsed, firstRequest, execution: { sessionId: exec12?.sessionId, delivery: exec12?.deliveries?.[0], seat: exec12?.seats?.at(-1) } })

    // Submit second order while the first still occupies the only seat. It is
    // authorized and ready, yet must wait for capacity; duplicate events do not resend.
    fs.writeFileSync(holdFile, 'hold\n')
    const user13 = await call('POST', '/start-user-turn', { workspacePath: checkout, sessionId: user12.sessionId, text: '接管 acme/repo#13 并开工。' })
    await waitUntil('issue 13 real user turn open', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user13.sessionId))).events
      const userIndex = events.findLastIndex(event => event.type === 'user/message')
      return userIndex >= 0 && !events.slice(userIndex + 1).some(event => event.type === 'turn/end') ? events : null
    }, 20_000, 100)
    await call('POST', '/seed-intake', { spaceId: s0.space.id, sessionId: user13.sessionId, number: 13 })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('issue 13 user turn ended', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(user13.sessionId))).events
      const userIndex = events.findLastIndex(event => event.type === 'user/message')
      return userIndex >= 0 && events.slice(userIndex + 1).some(event => event.type === 'turn/end')
    }, 20_000, 100)
    await sleep(500)
    const queued = await status()
    check('H07', 'Authorized second order stays queued while the only seat is held (no mis-dispatch, duplicate event no resend)', queued.executions.filter(record => record.number === 12).length === 1 && queued.executions.filter(record => record.number === 13).length === 0 && dispatchEntries(12).length === 1 && dispatchEntries(13).length === 0, { executions: queued.executions.map(record => ({ number: record.number, seat: record.seats?.at(-1)?.status })), requests: mockEntries().filter(entry => entry.event === 'request').map(entry => ({ issueNumber: entry.issueNumber, holdDispatch: entry.holdDispatch })), skipped: queued.preview?.skipped?.filter(item => item.key === REPO_KEY + '#13') })

    // Duplicate event: a further real turn in the same bound source session ends
    // and nudges authorization/capacity again while order 12 is still held.
    const dupTurn = await call('POST', '/start-user-turn', { workspacePath: checkout, sessionId: user12.sessionId, text: '复核当前队列状态。' })
    await waitUntil('duplicate source turn ended', async () => {
      const events = (await call('GET', '/events?sessionId=' + encodeURIComponent(dupTurn.sessionId))).events
      const userIndex = events.findLastIndex(event => event.type === 'user/message')
      return userIndex >= 0 && events.slice(userIndex + 1).some(event => event.type === 'turn/end')
    }, 20_000, 100)
    await sleep(700)
    const afterDuplicate = await status()
    check('H08', 'Repeated source event does not re-dispatch first order or bypass occupied capacity', afterDuplicate.executions.filter(record => record.number === 12).length === 1 && afterDuplicate.executions.filter(record => record.number === 13).length === 0 && dispatchEntries(12).length === 1 && dispatchEntries(13).length === 0, { requests: mockEntries().filter(entry => entry.event === 'request').map(entry => entry.issueNumber) })

    // Releasing the real held model turn lets native settle release seat 12.
    // Production settle->backfill then sends order 13 once, with no page action.
    fs.rmSync(dispatchHoldFile, { force: true })
    await waitUntil('issue 12 real request released', () => mockEntries().some(entry => entry.event === 'dispatch-released' && entry.issueNumber === 12), 30_000, 100)
    const secondRequest = await waitUntil('issue 13 backfill model request', () => dispatchEntries(13)[0] ?? null, 45_000, 100)
    await waitUntil('issue 13 execution settled and seat released', () => {
      const rec = executionOf(13)
      return rec?.seats?.at(-1)?.status === 'released' ? rec : null
    }, 45_000, 150)
    await sleep(800)
    const finalExec12 = executionOf(12)
    const finalExec13 = executionOf(13)
    checkWorkspace(await status(), 13)
    const requests = mockEntries().filter(entry => entry.event === 'request')
    check('H09', 'After first order completes and frees capacity, second order auto-backfills once in the real Host', secondRequest.issueNumber === 13 && finalExec12.seats.at(-1).status === 'released' && finalExec13.seats.at(-1).status === 'released' && finalExec13.deliveries.length === 1 && finalExec13.deliveries[0].eventId === 'formal-dispatch:' + REPO_KEY + '#13:start:1', { request13: secondRequest, seat12: finalExec12.seats.at(-1).status, seat13: finalExec13.seats.at(-1).status, delivery13: finalExec13.deliveries[0] })
    check('H10', 'No duplicate formal dispatch: exactly one real execution-model request per order after release', dispatchEntries(12).length === 1 && dispatchEntries(13).length === 1 && requests.filter(entry => entry.issueNumber !== null).length === 2, { executionRequests: requests.filter(entry => entry.issueNumber !== null).map(entry => ({ issueNumber: entry.issueNumber, holdDispatch: entry.holdDispatch })), dispatch12: dispatchEntries(12).length, dispatch13: dispatchEntries(13).length })
    evidence.mockRequests = requests
    evidence.executions = [finalExec12, finalExec13].map(record => ({ number: record.number, sessionId: record.sessionId, deliveries: record.deliveries, seats: record.seats }))
    evidence.finalPolicy = (await status()).policy?.policy?.global ?? null
    exitCode = 0
  } catch (error) {
    process.stderr.write((error?.stack ?? String(error)) + '\n')
    evidence.error = String(error?.message ?? error)
  } finally {
    if (pageOpen) await closePage().catch(error => { process.stderr.write(String(error)) })
    if (host) await stopHost(host)
    if (mock) { try { mock.kill('SIGTERM') } catch { /* already gone */ } }
    fs.rmSync(temp, { recursive: true, force: true })
    evidence.tempRemoved = !fs.existsSync(temp)
  }
  const outPath = process.env.HIVE_FORMAL_DISPATCH_EVIDENCE ?? ''
  if (outPath) fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
  process.stdout.write('EVIDENCE ' + JSON.stringify({ checks: evidence.checks.map(c => ({ id: c.id, pass: c.pass })), tempRemoved: evidence.tempRemoved, pageClientsUsed: evidence.pageClientsUsed }) + '\n')
  process.exit(exitCode)
}

main().catch(error => { process.stderr.write((error?.stack ?? String(error)) + '\n'); process.exit(1) })
