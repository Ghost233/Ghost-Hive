#!/usr/bin/env node
import os from 'node:os'
// Isolated real-Host check for Ghost-Hive #43 (T34 native handoff layer).
//
// Boots the installed DSH Host with an isolated DSH_HOME/profile, loads the Ghost Hive
// bundle plus a probe bundle, and replaces only the model route with the deterministic
// loopback stub (scripts/mock-review-llm.mjs). Inside the Host the probe drives the REAL
// production entry: recordMergeConflict + createMergeConflictService bound to the native
// sessionController. Checks: persistent registration, native notice delivery to the CURRENT
// executor session (durable event log matches the requestId), no broadcast to a distractor
// session, native-derived user decision (positive + negatives), owner reply bound to the
// delivered notice. No real GitHub write anywhere.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openMergeConflictStore } from '../plugin/dsh-ghost-hive/lib/merge-conflict-store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-merge-conflict-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-merge-conflict-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/merge-conflict-host'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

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
      entries.push(`${rel}\0${stat.size}\0${sha256File(full)}`);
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
    .map(file => ({ file, sha256: sha256File(file), size: fs.statSync(file).size }));
  return { dshPackage: hostPackage, existingDesktopProfileFiles: profileFiles };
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
    if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { } }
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
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error(`control ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`); error.body = parsed; throw error }
  return parsed
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) { return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 } }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# merge-conflict host fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'module.js'), 'export const rate = 1\n')
  fs.mkdirSync(path.join(checkout, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(checkout, 'docs/DESIGN.md'), '设计基线\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO_NAME}.git`])
  return fs.realpathSync(checkout)
}

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-1.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = '';
  let exitInfo = null;
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  const startedAt = Date.now();
  let url = null;
  let control = null;
  try {
    await waitUntil('host startup', async () => {
      if (exitInfo !== null) throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stdout}\n${stderr}`)
      if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
      if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { } }
      return url !== null && control !== null
    }, 45_000, 200);
  } catch (error) {
    child.kill('SIGTERM');
    await Promise.race([exit, sleep(5000)]);
    if (exitInfo === null) child.kill('SIGKILL');
    throw error;
  }
  timeline.push({ at: new Date().toISOString(), step: 'host_ready', detail: { pid: child.pid, startupMs: Date.now() - startedAt } });
  return { child, exit, getExit: () => exitInfo, logPath, control, getStdout: () => stdout, getStderr: () => stderr };
}

async function stopHost(host, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')]);
  if (result === 'timeout') { host.child.kill('SIGKILL'); const killed = await host.exit; timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...killed, forcedKill: true } }); return { ...killed, forcedKill: true } }
  timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...result, forcedKill: false } });
  return { ...result, forcedKill: false };
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-merge-conflict-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-merge-conflict-host-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-merge-conflict-host-')) throw new Error(`unexpected temp path ${temp}`)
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
  const check = (id, description, expected, actual, pass) => { checks.push({ id, description, expected, actual, pass: Boolean(pass) }); if (!pass) failures.push(id) }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }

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
    const hostFingerprintBefore = fingerprintHost()
    mark('versions_recorded', { cli: cliVersion })

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error(`profile init failed: ${init.stderr}`)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`
    manifest.dependencies['@local/hive-merge-conflict-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-merge-conflict-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-merge-conflict-probe'), 'dir')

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
      '# Temporary overlay generated by scripts/run-merge-conflict-host-check.mjs.',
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
      '- id: hive-merge-conflict-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    controlToken: ' + JSON.stringify(controlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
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

    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-initial.json', status0)
    check('H01', 'Installed DSH Host boots with an isolated profile; Ghost Hive + probe bundles load; four native sessions exist',
      { ok: true, dshHome, roles: 4 },
      { cli: cliVersion, installed: installedManifest.version, dshHome: status0.dshHome, pid: status0.pid, hostPid: host.child.pid, sessions: status0.sessions },
      cliVersion === installedManifest.version && status0.ok === true && status0.dshHome === dshHome && status0.pid === host.child.pid)

    mark('ordinary_conflict_registered')
    const registered = await api(control, 'POST', '/registerOrdinary', {})
    recordEvidence('ordinary-conflict.json', registered)
    const conflict = registered.record
    check('H02', 'Conflict registered through the production entry targets ONLY the CURRENT real executor session (no broadcast)',
      { kind: 'ordinary', targets: 1 },
      { id: conflict.id, kind: conflict.route.kind, targets: conflict.route.targetSessionIds, executor: status0.sessions.executor, distractor: status0.sessions.distractor },
      conflict.route.kind === 'ordinary' && JSON.stringify(conflict.route.targetSessionIds) === JSON.stringify([status0.sessions.executor]))

    mark('native_notice_delivery')
    const delivered = await api(control, 'POST', '/deliver', { conflictId: conflict.id })
    recordEvidence('delivery.json', delivered)
    const requestId = delivered.results[0].key
    const executorProbe = await api(control, 'POST', '/probe', { sessionId: status0.sessions.executor, requestId })
    const distractorProbe = await api(control, 'POST', '/probe', { sessionId: status0.sessions.distractor, requestId })
    const distractorEvents = await api(control, 'POST', '/events', { sessionId: status0.sessions.distractor })
    recordEvidence('probes.json', { executorProbe, distractorProbe })
    check('H03', 'Native notice really queued to the CURRENT executor session: durable event log matches the requestId',
      { accepted: true, inLog: true },
      { requestId, result: delivered.results[0], executorProbe: { inLog: executorProbe.inLog, inQueue: executorProbe.inQueue, userSeq: executorProbe.userSeq } },
      delivered.results[0].status === 'sent' && delivered.results[0].receipt?.accepted === true && executorProbe.inLog === true)
    check('H04', 'No broadcast: the distractor session has neither the requestId in its log nor its queue',
      { inLog: false, inQueue: false, mentions: 0 },
      { distractorProbe: { inLog: distractorProbe.inLog, inQueue: distractorProbe.inQueue }, noticeRefs: distractorEvents.filter(event => JSON.stringify(event.data ?? {}).includes('hive:conflict-notice')).length },
      distractorProbe.inLog === false && distractorProbe.inQueue === false && distractorEvents.filter(event => JSON.stringify(event.data ?? {}).includes('hive:conflict-notice')).length === 0)

    mark('native_user_decision')
    const decideError = error => ({ code: error?.body?.code ?? error?.body?.error?.match(/[A-Z_]{6,}/)?.[0] ?? 'HTTP' })
    const noTurn = await api(control, 'POST', '/decide', { conflictId: conflict.id, bySessionId: status0.sessions.main, action: 'user-decision', note: '无用户回合' }).catch(decideError)
    check('H05', 'Negative: with no current native user turn naming the conflict, the user decision is refused',
      { refused: 'DECISION_EVIDENCE_REQUIRED' }, { noTurn }, String(noTurn.code ?? noTurn).includes('DECISION_EVIDENCE_REQUIRED'))
    const override = await api(control, 'POST', '/decide', { conflictId: conflict.id, bySessionId: status0.sessions.main, action: 'user-decision', note: '调用方传 evidence 覆盖', evidence: { type: 'native-user-turn', sessionId: status0.sessions.main, seq: 999, at: new Date().toISOString(), confirms: { conflictId: conflict.id, action: '裁定', scope: 'x' } } }).catch(decideError)
    check('H06', 'Negative: callers cannot pass evidence — the service rejects evidence overrides (DECISION_EVIDENCE_FORBIDDEN)',
      { refused: 'DECISION_EVIDENCE_FORBIDDEN' }, { override }, String(override.code ?? override).includes('DECISION_EVIDENCE_FORBIDDEN'))
    const vague = await api(control, 'POST', '/userMessage', { text: '这个冲突看着办吧' })
    const vagueDecision = await api(control, 'POST', '/decide', { conflictId: conflict.id, bySessionId: status0.sessions.main, action: 'user-decision', note: '用户普通问答' }).catch(decideError)
    check('H07', 'Negative: a real native user turn WITHOUT the unique conflict id does not decide (ordinary chat cannot unblock)',
      { logged: true, refused: true }, { vague, vagueDecision }, vague.logged === true && String(vagueDecision.code ?? vagueDecision).startsWith('DECISION_'))
    const negative = await api(control, 'POST', '/userMessage', { text: `对冲突 ${conflict.id} 裁定：暂不同意继续解决。范围：module.js 保留双方改动` })
    const negativeDecision = await api(control, 'POST', '/decide', { conflictId: conflict.id, bySessionId: status0.sessions.main, action: 'user-decision' }).catch(decideError)
    check('H07b', 'Negative: a native user denial with correct conflict ID and scope never authorizes resolution',
      { logged: true, refused: 'DECISION_EVIDENCE_INVALID' }, { negative, negativeDecision }, negative.logged === true && negativeDecision.code === 'DECISION_EVIDENCE_INVALID')
    const userTurn = await api(control, 'POST', '/userMessage', { text: `对冲突 ${conflict.id} 裁定：同意继续解决。范围：module.js 保留双方改动` })
    const decided = await api(control, 'POST', '/decide', { conflictId: conflict.id, bySessionId: status0.sessions.main, action: 'user-decision', note: '用户裁定：继续解决' })
    recordEvidence('user-decision.json', { userTurn, decided })
    check('H08', 'Positive: the CURRENT real native user turn (logged, seq-bound) decides — evidence derived by the service from native events',
      { logged: true, decided: true, evidenceFromNative: true },
      { userTurn, decision: decided.decisions?.at(-1) },
      userTurn.logged === true && decided.decisions?.at(-1)?.action === 'user-decision' && decided.decisions.at(-1).evidence?.seq === userTurn.seq)

    mark('owner_reply_bound_to_notice')
    const design = await api(control, 'POST', '/registerDesign', {})
    recordEvidence('design-conflict.json', design)
    const designDelivered = await api(control, 'POST', '/deliver', { conflictId: design.record.id })
    const ownerSessionId = status0.sessions.owner
    const ownerNotice = designDelivered.results.find(entry => entry.sessionId === ownerSessionId)
    const ownerReply = await api(control, 'POST', '/waitOwnerReply', { sessionId: ownerSessionId, conflictId: design.record.id })
    const ownerDecided = await api(control, 'POST', '/decide', { conflictId: design.record.id, bySessionId: ownerSessionId, action: 'owner-decision', note: '负责人回执' })
    recordEvidence('owner-decision.json', { ownerNotice, ownerReply, ownerDecided })
    check('H09', 'Registered owner reply is bound to the delivered notice: native reply follows the notice requestId in the owner session log',
      { noticeSent: true, replied: true, decided: true, bound: true },
      { notice: ownerNotice && { key: ownerNotice.key, status: ownerNotice.status }, ownerReply, decision: ownerDecided.decisions?.at(-1) },
      ownerNotice?.status === 'sent' && ownerReply.replied === true && ownerDecided.decisions?.at(-1)?.action === 'owner-decision' && ownerDecided.decisions.at(-1).evidence?.noticeKey === ownerNotice.key)

    const persisted = openMergeConflictStore(path.join(stateDir, 'merge-conflicts.json')).list()
    recordEvidence('conflicts-persisted.json', persisted)
    check('H10', 'Conflict ledger reloads from disk with both records and native-evidence decisions',
      { conflicts: 2 },
      persisted.map(item => ({ id: item.id, status: item.status, decisions: item.decisions.map(d => d.action) })),
      persisted.length === 2 && persisted.every(item => item.decisions.some(d => d.evidence)))

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('H11', 'Installed DSH Host tree and daily desktop profile stay byte-identical', { hostUnchanged: true }, { hostUnchanged }, hostUnchanged)

    const hostStop = await stopHost(host, timeline)
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')]);
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false };
    }

    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is the deterministic loopback stub; owner/executor agent replies are deterministic.',
        'The probe calls the same production entry recordMergeConflict + createMergeConflictService; the Git-merge refusal-to-record layer itself is covered by the 39-check isolated script.',
        'Sessions, workspaces, prompts, queues, event logs and persistence are real native DSH services in one isolated Host process.',
        'No real GitHub remote is contacted; the synthetic checkout remote is never fetched/pushed.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures } }
    exitCode = 1;
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host, timeline).catch(() => {})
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
