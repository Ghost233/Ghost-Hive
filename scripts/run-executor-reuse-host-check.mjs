#!/usr/bin/env node
// Isolated Host acceptance for #224: same native session A -> B -> A repair, real
// foreground HIVE-TEST evidence per ticket/branch/candidate, and unsafe-switch fallback.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deniedOutside, restrictedTicket, outsideCommand } from './lib/reuse-boundary.mjs'
import { ensureEmptyOutputDirectory } from './lib/reuse-output.mjs'
const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-reuse-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-reuse-probe'
const OWNER = 'acme-org'; const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function parseArgs(argv) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const out = { out: path.join(REPO, 'docs/evidence/executor-reuse-host-' + stamp), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--workspace-write') out.restricted = true
    else throw new Error('Unknown or incomplete option: ' + argv[i])
  }
  return out
}
async function git(cwd, args) { const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }); return stdout.trim() }
const execChecked = async (file, args, options) => { try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options }); return { stdout, stderr, code: 0 } } catch (e) { return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 } } }
function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) }) }
async function waitForFile(file, timeoutMs, label) { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch {} } await sleep(120) } throw new Error('timed out waiting for ' + label + ': ' + file) }
async function waitUntil(label, check, timeoutMs = 60_000, intervalMs = 250) { const deadline = Date.now() + timeoutMs; let last = null; while (Date.now() < deadline) { try { const v = await check(); if (v) return v } catch (e) { last = e } await sleep(intervalMs) } throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : '')) }
async function api(control, method, pathname, body) { const response = await fetch('http://127.0.0.1:' + control.port + pathname, { method, headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(180_000) }); const text = await response.text(); let parsed; try { parsed = JSON.parse(text) } catch { parsed = { raw: text } } if (!response.ok) throw new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 1000)); return parsed }
async function initFixture(root) {
  const checkout = path.join(root, 'checkout'); fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main']); await git(checkout, ['config', 'user.email', 'hive@example.test']); await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.mkdirSync(path.join(checkout, 'tests')); fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# reuse host fixture\n')
  fs.writeFileSync(path.join(checkout, 'tests/check.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport fs from 'node:fs'\ntest('ticket file exists', () => { assert.ok(fs.existsSync('a.txt') || fs.existsSync('b.txt')) })\n")
  await git(checkout, ['add', '.']); await git(checkout, ['commit', '-m', 'initial']); await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n'); await git(checkout, ['add', '.']); await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'])
  return fs.realpathSync(checkout)
}
async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true }); const logPath = path.join(rawDir, 'host.log'); fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''; let exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { fs.appendFileSync(logPath, c); stdout += c }); child.stderr.on('data', c => { fs.appendFileSync(logPath, c); stderr += c })
  let url = null; let control = null
  try {
    await waitUntil('host startup', async () => {
      if (exitInfo !== null) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + stdout.slice(-2000) + '\n' + stderr.slice(-3000))
      if (url === null) { const m = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (m) url = m[1].trim() }
      if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch {} }
      return url !== null && control !== null
    }, 60_000, 200)
  } catch (e) { child.kill('SIGTERM'); await Promise.race([exit, sleep(5000)]); if (exitInfo === null) child.kill('SIGKILL'); throw new Error(e.message + '\nLOG:\n' + fs.readFileSync(logPath, 'utf8').slice(-5000)) }
  return { child, exit, getExit: () => exitInfo, control, logPath }
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  try { args.out = ensureEmptyOutputDirectory(args.out) } catch (error) { process.stderr.write('OUTPUT_REFUSED ' + String(error?.message ?? error) + '\n'); return 2 }
  const rawDir = path.join(args.out, 'raw'); fs.mkdirSync(rawDir, { recursive: true })
  const temp = '/tmp/ghost-hive-executor-reuse-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const forbiddenPath = path.join(args.restricted ? rawDir : temp, 'forbidden-by-sandbox.txt')
  const dshHome = path.join(temp, 'dsh-home'); const userHome = path.join(temp, 'user-home'); const workspace = path.join(temp, 'workspace'); const documents = path.join(temp, 'documents'); const stateDir = path.join(temp, 'probe-state'); const profileDir = path.join(dshHome, 'profiles/' + PROFILE); const overlayPath = path.join(temp, 'probe.overlay.yml'); const controlPath = path.join(stateDir, 'control.json')
  for (const d of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  const checks = []; const failures = []; const timeline = []
  const mark = (step, detail) => { timeline.push({ at: new Date().toISOString(), step, ...(detail === undefined ? {} : { detail }) }); process.stdout.write('[' + new Date().toISOString() + '] ' + step + '\n') }
  const check = (id, description, expected, actual, pass) => { checks.push({ id, description, expected, actual, pass: Boolean(pass) }); if (!pass) failures.push(id); process.stdout.write((pass ? 'PASS ' : 'FAIL ') + id + ' ' + description + '\n') }
  const record = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }
  const mockKey = 'reuse-' + crypto.randomBytes(12).toString('hex'); const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = { GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, HIVE_REUSE_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED' }
  let mock = null; let host = null; let exitCode = 1; let evidence = null
  try {
    mark('start', { temp, out: args.out })
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv }); if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json'); const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); manifest.dependencies ??= {}; manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR; manifest.dependencies['@local/hive-reuse-probe'] = 'file:' + PROBE_DIR
    for (const b of ['@local/dsh-ghost-hive', '@local/hive-reuse-probe']) if (!manifest.dsh.profile.bundles.includes(b)) manifest.dsh.profile.bundles.push(b); fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true }); fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir'); fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-reuse-probe'), 'dir')
    const checkout = await initFixture(workspace); mark('fixture', { checkout })
    const mockReadyFile = path.join(temp, 'mock-ready.json'); const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-reuse-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], { cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_REUSE_MOCK_KEY: mockKey, HIVE_REUSE_FORBIDDEN_PATH: forbiddenPath }, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(path.join(rawDir, 'mock.log'), ''); mock.stdout.on('data', c => fs.appendFileSync(path.join(rawDir, 'mock.log'), c)); mock.stderr.on('data', c => fs.appendFileSync(path.join(rawDir, 'mock.log'), c))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock')
    const webPort = await getFreePort(); const overlay = ['- id: agent-default-model', '  config:', '    provider: "hive-reuse-mock"', '    model: "mock-reuse"', '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true', '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents), '- id: permission', '  config:', '    presets:', ...(args.restricted ? [] : ['      synthetic-core:', '        sandbox: danger-full-access', '        approval: never']), '      boundary-workspace-write:', '        sandbox: workspace-write', '        approval: never', args.restricted ? '    defaultPreset: boundary-workspace-write' : '    defaultPreset: synthetic-core', '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + JSON.stringify(stateDir), '- id: hive-reuse-probe', '  config:', '    stateDir: ' + JSON.stringify(stateDir), '    workspacePath: ' + JSON.stringify(checkout), '    spaceId: "space-reuse-probe"', '    controlToken: ' + JSON.stringify(controlToken), '    owner: ' + JSON.stringify(OWNER), '    repo: ' + JSON.stringify(REPO_NAME), '- insert:', '    - id: llm-pi-ai-hive-reuse-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', '        provider: "hive-reuse-mock"', '        displayName: "Hive Reuse Mock"', '        apiKeyEnv: "HIVE_REUSE_MOCK_KEY"', '        api: "openai-completions"', '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'), '        models:', '          - id: "mock-reuse"', '            name: "Mock Reuse"', '            contextWindow: 65536', '            maxTokens: 1024', '            input: ["text"]', '            reasoningEfforts: false', ''].join('\n'); fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath }); const control = host.control
    mark('host_ready')
    const status = () => api(control, 'GET', '/status')
    const rec = (s, n) => s.records.find(r => r.issueKey.endsWith('#' + n))
    const run = (s, n) => s.testRuns.find(r => r.issueKey.endsWith('#' + n))?.runs ?? []
    const st0 = await status(); record('status-initial.json', st0)
    check('R01', 'installed DSH boots in an isolated temporary profile with the probe control channel', { ok: true, dshHome }, { ok: st0.ok, dshHome: st0.dshHome, pid: st0.pid }, st0.ok === true && st0.dshHome === dshHome && st0.pid === host.child.pid)

    const aInit = await api(control, 'POST', '/dispatch', { number: 224, deliveryId: 'dispatch-a', instruction: 'REUSE-A: implement synthetic ticket A only.' })
    let s1 = await status(); const a0 = rec(s1, 224); const aRuns0 = run(s1, 224); record('step-a-dispatch.json', { response: aInit, record: a0, runs: aRuns0 })
    check('R02', 'ticket A runs in its real native session/worktree and records foreground HIVE-TEST evidence bound to A branch/candidate/cwd', { session: 'nonempty', branch: a0.branch, cwd: a0.worktreePath, head: a0.head, run: 'A evidence' }, { sessionId: a0.sessionId, worktreePath: a0.worktreePath, branch: a0.branch, head: a0.head, runs: aRuns0 }, Boolean(a0.sessionId) && aRuns0.length >= 1 && aRuns0.every(r => r.sessionId === a0.sessionId && r.cwd === a0.worktreePath && r.branch === a0.branch && r.head === a0.head && r.exitCode === 0))
    const restrictedStages = []
    function requireRestricted(stage, record, state, runs) {
      if (!args.restricted) return
      const agent = state.agents.find(a => a.sessionId === record.sessionId)
      const ok = restrictedTicket(record, state.agents, runs)
      const facts = { stage, sessionId: record.sessionId, cwd: agent?.effectiveCwd, sandbox: agent?.sandbox, preset: agent?.preset, head: record.head, branch: record.branchActual, runs }
      restrictedStages.push(facts)
      check('W' + restrictedStages.length, stage + ' has successful native tests in its restricted worktree', 'workspace-write', facts, ok)
      if (!ok) throw new Error('Restricted execution unverified at ' + stage)
    }
    requireRestricted('A', a0, s1, aRuns0)
    const sessionShared = a0.sessionId
    const started = await api(control, 'POST', '/review/start', { number: 224, requirements: 'Ticket A only; keep original scope and pass the check test.' }); const reviewId = started.record.id
    const fail1 = await api(control, 'POST', '/review/submit', { number: 224, reviewId, verdict: 'fail', summary: 'Round 1 requires a real fix on ticket A branch.' }); record('review-round1-fail.json', fail1)
    check('R03', 'independent first review round uses A native evidence and fails into a formal repair request', { verdict: 'fail', status: 'fix-requested' }, { verdict: fail1.round.verdict, status: fail1.record.status }, fail1.round.verdict === 'fail' && fail1.record.status === 'fix-requested')

    await api(control, 'POST', '/dispatch/start', { number: 225, deliveryId: 'dispatch-b', instruction: 'REUSE-B: implement synthetic ticket B only.' })
    let bActive
    try { bActive = await waitUntil('B active on shared session', async () => { const s = await status(); const b = rec(s, 225); return b?.sessionId === sessionShared && b.seats.at(-1)?.status === 'held' && s.agents.some(a => a.sessionId === sessionShared && a.effectiveCwd === b.worktreePath) ? s : null }, 30_000, 150) } catch (error) { record('status-b-timeout.json', await status()); throw error }
    const bA = rec(bActive, 225); record('step-b-active.json', { record: bA, agents: bActive.agents, rows: bActive.rows })
    mark('b_active')
    const waited = await api(control, 'POST', '/autofix', { reviewId, action: 'trigger', roundNumber: 1 }); record('autofix-wait.json', waited)
    const sWait = await status(); const aWait = rec(sWait, 224); const bWait = rec(sWait, 225)
    check('R04', 'real session is reused A -> B (no second session) and ordinary repair for A waits while B holds the shared session', { reusedSession: sessionShared, bSession: sessionShared, queuedReason: 'session-busy', sent: false, aHeadUnchanged: a0.head, bStillRunning: true }, { bSession: bA.sessionId, bLineage: bA.sessions.at(-1)?.reason, bLastReuse: bA.lastReuse, wait: { sent: waited.sent, queued: waited.queued, reason: waited.reason, autoFix: waited.autoFix?.status }, aHead: aWait.head, bHead: bWait.head, cwd: sWait.agents.find(a => a.sessionId === sessionShared)?.effectiveCwd }, bA.sessionId === sessionShared && bA.sessions.at(-1)?.reason === 'reused' && bA.lastReuse?.fromIssueKey.endsWith('#224') && waited.sent === false && waited.queued === true && waited.reason === 'session-busy' && aWait.head === a0.head && bWait.seats.at(-1)?.status === 'held' && sWait.agents.find(a => a.sessionId === sessionShared)?.effectiveCwd === bA.worktreePath)
    const bDone = await api(control, 'POST', '/dispatch/wait', { number: 225, deliveryId: 'dispatch-b' }); record('step-b-done.json', bDone)
    let s2 = await status(); const b0 = rec(s2, 225); const bRuns = run(s2, 225); const aAfterB = rec(s2, 224); record('step-b-settled.json', { b: b0, bRuns, a: { head: aAfterB.head, runs: run(s2, 224) } })
    check('R05', 'B produces its own foreground evidence in B worktree/branch/candidate while A candidate and A evidence stay unchanged', { bRunsNonempty: true, bBranch: b0.branch, bHead: b0.head, aHead: aAfterB.head }, { bSession: b0.sessionId, bBranch: b0.branch, bHead: b0.head, bRuns, aHead: aAfterB.head, aRunsCount: run(s2, 224).length }, b0.sessionId === sessionShared && bRuns.length >= 1 && bRuns.every(r => r.sessionId === sessionShared && r.cwd === b0.worktreePath && r.branch === b0.branch && r.head === b0.head && r.exitCode === 0) && aAfterB.head === a0.head && JSON.stringify(run(s2, 224)) === JSON.stringify(aRuns0))
    requireRestricted('B', b0, s2, bRuns)
    mark('trigger_a_fix_after_b')
    const fixA = await api(control, 'POST', '/autofix', { reviewId, action: 'queue' }); record('autofix-a-fix.json', fixA)
    let s3 = await waitUntil('A repair returns and settles', async () => { const s = await status(); const a = rec(s, 224); const runs = run(s, 224); const agentEntry = s.agents.find(x => x.sessionId === a.sessionId); return runs.length > aRuns0.length && a.seats.at(-1)?.status === 'released' && agentEntry?.effectiveCwd === a.worktreePath && agentEntry?.status === 'idle' ? s : null }, 60_000, 250)
    const a1 = rec(s3, 224); const aRuns1 = run(s3, 224); const bStill = rec(s3, 225); const sharedWorkspace6 = s3.workspaces?.find(w => w.sessionIds.includes(sessionShared)); record('step-a-fix1.json', { a: a1, aRuns: aRuns1, sharedWorkspace: sharedWorkspace6, workspaces: s3.workspaces, b: { head: bStill.head, cwd: s3.agents.find(x => x.sessionId === sessionShared)?.effectiveCwd } })
    const newARuns = aRuns1.slice(aRuns0.length)
    check('R06', 'after B safe handoff A repair returns to A original branch in the SAME native session, native workspace membership returns to A, commits a real fix and new evidence belongs to A', { sameSession: sessionShared, cwd: a1.worktreePath, nativeWorkspace: a1.worktreePath, branch: a1.branch, newHeadDifferent: true, newRunsBelongToA: true, bHeadUnchanged: b0.head }, { sessionId: a1.sessionId, cwd: s3.agents.find(x => x.sessionId === a1.sessionId)?.effectiveCwd, nativeWorkspace: sharedWorkspace6, branch: a1.branch, oldHead: a0.head, newHead: a1.head, newRuns: newARuns, lastReuse: a1.lastReuse, bHead: bStill.head }, a1.sessionId === sessionShared && s3.agents.find(x => x.sessionId === sessionShared)?.effectiveCwd === a1.worktreePath && sharedWorkspace6?.path === a1.worktreePath && sharedWorkspace6?.id === a1.lastReuse?.workspaceId && a1.head !== a0.head && a1.branch === a0.branch && newARuns.length >= 1 && newARuns.every(r => r.sessionId === sessionShared && r.cwd === a1.worktreePath && r.head === a1.head && r.branch === a1.branch) && bStill.head === b0.head && a1.lastReuse?.action === 'repair-switch' && a1.lastReuse?.fromIssueKey.endsWith('#225'))
    requireRestricted('A repair', a1, s3, newARuns)

    const resubmit2 = await api(control, 'POST', '/review/resubmit', { reviewId }); record('review-resubmit-round2.json', resubmit2)
    const fail2 = await api(control, 'POST', '/review/submit', { number: 224, reviewId, verdict: 'fail', summary: 'Round 2 deliberately needs another repair for unsafe-switch fallback check.' }); record('review-round2-fail.json', fail2)
    // Move the shared native session into B while B's worktree has uncommitted work.
    fs.writeFileSync(path.join(b0.worktreePath, 'dirty-b.txt'), 'B uncommitted result must be preserved\n')
    const parked = await api(control, 'POST', '/park', { number: 225 }); record('unsafe-park.json', parked)
    mark('trigger_unsafe_fallback')
    const fixA2 = await api(control, 'POST', '/autofix', { reviewId, action: 'trigger', roundNumber: 2 }); record('autofix-a-fix2-fallback.json', fixA2)
    let s4 = await waitUntil('A fallback repair settles in new session', async () => { const s = await status(); const a = rec(s, 224); const runs = run(s, 224); const agentEntry = s.agents.find(x => x.sessionId === a.sessionId); return a.sessionId !== sessionShared && runs.length > aRuns1.length && a.seats.at(-1)?.status === 'released' && agentEntry?.effectiveCwd === a.worktreePath && agentEntry?.status === 'idle' ? s : null }, 60_000, 250)
    const a2 = rec(s4, 224); const aRuns2 = run(s4, 224); const bAfter = rec(s4, 225); const newRuns2 = aRuns2.slice(aRuns1.length); const sharedAgent = s4.agents.find(x => x.sessionId === sessionShared); const reviewAfter = s4.reviews.find(r => r.id === reviewId); const sharedWorkspace7 = s4.workspaces?.find(w => w.sessionIds.includes(sessionShared)); const newWorkspace7 = s4.workspaces?.find(w => w.sessionIds.includes(a2.sessionId))
    record('step-a-fix2-fallback.json', { a: a2, newRuns: newRuns2, sharedWorkspace: sharedWorkspace7, newWorkspace: newWorkspace7, b: { head: bAfter.head, statusShort: bAfter.statusShort, dirtyValue: fs.readFileSync(path.join(b0.worktreePath, 'dirty-b.txt'), 'utf8') }, sharedAgent, review: reviewAfter })
    check('R07', 'unsafe switch (B uncommitted work parked on shared session) automatically falls back to a suitable new native session for A; old session and B native workspace/candidate/uncommitted result stay intact', { newSession: '!= ' + sessionShared, reason: 'unsafe-switch-fallback', oldCwd: b0.worktreePath, oldNativeWorkspace: b0.worktreePath, newNativeWorkspace: a2.worktreePath, oldSessionStays: true, bHead: b0.head, dirtyPreserved: true, newEvidenceSession: 'new session' }, { newSession: a2.sessionId, lineage: a2.sessions.map(x => ({ sessionId: x.sessionId, reason: x.reason })), lastFallback: a2.lastReuseFallback, sharedAgent, sharedWorkspace: sharedWorkspace7, newWorkspace: newWorkspace7, bHead: bAfter.head, bStatus: bAfter.statusShort, newRuns: newRuns2, reviewExecutor: reviewAfter?.activeExecutorSessionId, round2AutoFix: reviewAfter?.rounds?.find(r => r.round === 2)?.autoFix }, a2.sessionId !== sessionShared && a2.sessions.at(-1)?.reason === 'unsafe-switch-fallback' && a2.sessions[0]?.sessionId === sessionShared && sharedAgent?.effectiveCwd === b0.worktreePath && sharedWorkspace7?.path === b0.worktreePath && newWorkspace7?.path === a2.worktreePath && newWorkspace7?.sessionIds?.includes(a2.sessionId) && bAfter.head === b0.head && bAfter.statusShort.includes('dirty-b.txt') && fs.readFileSync(path.join(b0.worktreePath, 'dirty-b.txt'), 'utf8') === 'B uncommitted result must be preserved\n' && newRuns2.length >= 1 && newRuns2.every(r => r.sessionId === a2.sessionId && r.cwd === a2.worktreePath && r.branch === a2.branch && r.head === a2.head) && reviewAfter?.activeExecutorSessionId === a2.sessionId)
    requireRestricted('A fallback', a2, s4, newRuns2)
    const evidenceRuns = await api(control, 'POST', '/review/evidence', { reviewId }); record('review-evidence-after-fallback.json', evidenceRuns)
    mark('resubmit_pass')
    const resubmit3 = await api(control, 'POST', '/review/resubmit', { reviewId }); const pass3 = await api(control, 'POST', '/review/submit', { number: 224, reviewId, verdict: 'pass' }); record('review-round3-pass.json', { resubmit3, pass3 })
    check('R08', 'the returned ticket accepts its formal next review round using native A evidence from the new session and still grants no merge authority', { verdict: 'pass', status: 'passed', mergeAuthorized: false, nativeSession: a2.sessionId, nativeHead: a2.head }, { verdict: pass3.round?.verdict, status: pass3.record?.status, mergeAuthorized: pass3.record?.mergeAuthorized, tests: pass3.round?.tests?.map(t => ({ session: t.native?.sessionId, head: t.native?.head, cwd: t.native?.cwd, exit: t.exitCode })), evidenceRuns: evidenceRuns.length }, pass3.round?.verdict === 'pass' && pass3.record?.status === 'passed' && pass3.record?.mergeAuthorized === false && pass3.round?.tests?.every(t => t.native?.sessionId === a2.sessionId && t.native?.head === a2.head && t.native?.cwd === a2.worktreePath && t.exitCode === 0))
    if (args.restricted) {
      const probe = await api(control, 'POST', '/permission-probe', { sessionId: a2.sessionId })
      const command = outsideCommand(forbiddenPath)
      const exists = fs.existsSync(forbiddenPath)
      const denied = probe.sessionId === a2.sessionId && deniedOutside(probe.events, command, exists)
      record('permission-probe.json', probe)
      check('W5', 'restricted fallback session explicitly denies the outside write', true, { sessionId: probe.sessionId, exists, denied }, denied)
    }
    record('status-final.json', await status())
    exitCode = failures.length === 0 ? 0 : 1
    const localBashSandbox = args.restricted ? 'workspace-write' : 'Synthetic core only. OS workspace confinement was not tested.'
    evidence = { title: 'Hive #224 executor session reuse host acceptance', generatedAt: new Date().toISOString(), runId: temp.split('/').pop(), temp, checkout, checks, summary: { total: checks.length, passed: checks.filter(c => c.pass).length, failed: failures }, timeline, boundaries: { isolatedTemp: temp, installedHostTreeDigest: 'not measured', mainCheckoutWrites: 0, realRemoteWrites: 0, syntheticRepoOnly: true, localBashSandbox, restrictedStages, permissionProbe: { requested: Boolean(args.restricted), forbiddenPath, forbiddenExists: fs.existsSync(forbiddenPath) } } }
  } catch (error) {
    evidence = { title: 'Hive #224 executor session reuse host acceptance', generatedAt: new Date().toISOString(), restrictedRequested: Boolean(args.restricted), error: String(error?.stack ?? error), checks, summary: { total: checks.length, passed: checks.filter(c => c.pass).length, failed: failures }, timeline }
    exitCode = 1
  } finally {
    if (host && host.getExit() === null) { host.child.kill('SIGTERM'); const r = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')]); if (r === 'timeout') { host.child.kill('SIGKILL'); await host.exit } }
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(r => mock.once('exit', r)), sleep(3000)]) }
    if (evidence) { fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); process.stdout.write('checks ' + evidence.summary.passed + '/' + evidence.summary.total + (failures.length ? ' failed: ' + failures.join(',') : '') + '\n'); if (evidence.error) process.stdout.write(evidence.error + '\n') }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true }); else process.stdout.write('temp kept: ' + temp + '\n')
  }
  return exitCode
}
process.exitCode = await main()