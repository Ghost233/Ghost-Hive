#!/usr/bin/env node
import os from 'node:os'
// Ghost Hive T53b local degradation (#72) isolated real Web Host verification.
// Independent HOME/DSH_HOME/temp profile, loopback OpenAI stub and strict read-only
// fake gh. Two local Git repos form two Hive spaces. No Chrome, no real GitHub,
// no push, no git network fetch (local startPoint), no git commit. Main checkout,
// daily profile and DSH install files are hashed read-only before and after.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-degradation-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-degradation-probe'
const PROV = 'hive-degrade-mock'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/degradation'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--out') result.out = path.resolve(argv[++i])
    else if (a === '--keep-temp') result.keepTemp = true
    else if (a === '--help' || a === '-h') result.help = true
    else throw new Error('unknown argument: ' + a)
  }
  return result
}

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function fingerprintEnvironment() {
  const realHome = os.homedir()
  const files = [
    ...['package.json', 'cordis.patch.yml', 'cordis.yml'].map(n => path.join(realHome, '.dsh/profiles/desktop', n)),
    path.join(INSTALL_DIR, 'package.json'),
    path.join(INSTALL_DIR, 'lib/bin.js'),
  ].filter(f => fs.existsSync(f))
  return files.map(file => ({ file, sha256: sha256File(file), size: fs.statSync(file).size }))
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitUntil(label, fn, timeoutMs = 60000, intervalMs = 300) {
  const start = Date.now()
  let lastError = null
  while (Date.now() - start < timeoutMs) {
    try { const value = await fn(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1, message: error.message }
  }
}

async function git(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const err = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 500)); err.body = parsed; throw err }
  return parsed
}

async function initRepo(root, dirName, owner, repoName, ghConfigDir) {
  const dir = path.join(root, dirName)
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'hive@example.test'])
  await git(dir, ['config', 'user.name', 'Hive Fixture'])
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(dir, 'README.md'), '# ' + repoName + ' fixture\n')
  await git(dir, ['add', '.gitignore', 'README.md'])
  await git(dir, ['commit', '-m', 'initial fixture commit'])
  await git(dir, ['branch', 'dev'])
  await git(dir, ['remote', 'add', 'origin', 'https://github.com/' + owner + '/' + repoName + '.git'])
  await git(dir, ['config', 'credential.https://github.com.helper', '!env GH_CONFIG_DIR=' + ghConfigDir + ' gh auth git-credential'])
  return fs.realpathSync(dir)
}

function writeFakeGh(binDir, logPath, issues) {
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  const src = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    'const LOG = ' + JSON.stringify(logPath),
    'const ISSUES = ' + JSON.stringify(issues),
    'const args = process.argv.slice(2)',
    'const cfg = process.env.GH_CONFIG_DIR || ""',
    'const hasTokenEnv = Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN)',
    'const isApiUser = args.length === 6 && args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com" && args[3] === "user" && args[4] === "--jq" && args[5] === ".login"',
    'const isIssueView = args[0] === "issue" && args[1] === "view" && /^\\d+$/.test(args[2] || "") && args[3] === "--repo" && typeof args[4] === "string" && args[5] === "--json"',
    'const forbidden = !(isApiUser || isIssueView)',
    'fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), args, ghConfigDir: cfg || null, hasTokenEnv, forbidden }) + "\\n")',
    'const fail = (msg, code) => { process.stderr.write(msg + "\\n"); process.exit(code) }',
    'if (forbidden) fail("strict read-only gh: non-readonly or unsupported invocation rejected", 99)',
    'if (!cfg || !fs.existsSync(path.join(cfg, "hosts.yml"))) fail("not logged into any GitHub hosts. Run gh auth login to authenticate.", 4)',
    'if (isApiUser) { process.stdout.write("hive-fixture-owner\\n"); process.exit(0) }',
    'const repo = args[4]; const num = Number(args[2]); const shortRepo = repo.split("/").slice(-2).join("/"); const issue = ISSUES[repo + "#" + num] || ISSUES["github.com/" + shortRepo + "#" + num] || ISSUES[shortRepo + "#" + num]',
    'if (!issue) fail("fixture issue not found", 1)',
    'process.stdout.write(JSON.stringify(issue))',
  ].join('\n') + '\n'
  fs.writeFileSync(ghPath, src, { mode: 0o755 })
  fs.chmodSync(ghPath, 0o755)
}

function makeIssue(owner, repo, number) {
  return {
    number,
    title: '局部降级验收夹具 #' + number,
    body: '## 要构建什么\n验证 ' + owner + '/' + repo + '#' + number + ' 在指定能力失效时的边界。\n\n## 验收标准\n- [ ] 只影响相关动作。\n',
    state: 'OPEN',
    labels: [{ name: 'ready-for-agent' }],
    url: 'https://github.com/' + owner + '/' + repo + '/issues/' + number,
    author: { login: 'hive-fixture-owner' },
    updatedAt: '2026-12-22T08:00:00Z',
    closedAt: null,
    subIssues: [],
    parent: null,
    blockedBy: [],
  }
}

function modelLines(id, name) {
  return [
    '          - id: ' + JSON.stringify(id),
    '            name: ' + JSON.stringify(name),
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
  ]
}

function buildOverlay({ stateDir, controlToken, mockPort, supervisionModel = 'mock-supervision', disableSkillsService = false, disableSkillContent = false }) {
  const lines = [
    '# Temporary overlay for T53b degradation check. Never written to daily profile.',
    '- id: agent-default-model',
    '  config:',
    '    provider: ' + JSON.stringify(PROV),
    '    model: "exec-alpha"',
    '- id: session-title-llm',
    '  disabled: true',
    '- id: session-log-deepseek',
    '  disabled: true',
    '- id: upstream-skills',
    '  disabled: true',
    '- id: dsh-ghost-hive',
    '  config:',
    '    supervision:',
    '      enabled: true',
    '      provider: ' + JSON.stringify(PROV),
    '      model: ' + JSON.stringify(supervisionModel),
    '      timeoutMs: 10000',
    '- id: hive-degradation-probe',
    '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    controlToken: ' + JSON.stringify(controlToken),
    '    supervisionProvider: ' + JSON.stringify(PROV),
    '    supervisionModel: ' + JSON.stringify(supervisionModel),
    '    supervisionTimeoutMs: 10000',
  ]
  if (disableSkillsService) lines.push('- id: skill', '  disabled: true')
  if (disableSkillContent) lines.push('- id: skill-office', '  disabled: true')
  lines.push(
    '- insert:',
    '    - id: llm-pi-ai-hive-degrade-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: ' + JSON.stringify(PROV),
    '        displayName: "Hive Degrade Mock"',
    '        apiKeyEnv: "HIVE_DEGRADE_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockPort + '/v1'),
    '        models:',
    ...modelLines('exec-alpha', 'Exec Alpha'),
    ...modelLines('exec-beta', 'Exec Beta'),
    ...modelLines('mock-supervision', 'Mock Supervision'),
    '',
  )
  return lines.join('\n')
}

async function startHost({ label, overlayPath, webPort, hostEnv, controlPath, rawDir, cwd }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd, env: hostEnv })
  let stdout = ''
  let exitInfo = null
  child.once('exit', (code, signal) => { exitInfo = { code, signal } })
  child.stdout.on('data', chunk => { const s = chunk.toString().replace(/token=[A-Za-z0-9_-]+/g, 'token=REDACTED'); fs.appendFileSync(logPath, s); stdout += chunk.toString() })
  child.stderr.on('data', chunk => fs.appendFileSync(logPath, chunk.toString().replace(/token=[A-Za-z0-9_-]+/g, 'token=REDACTED')))
  let ready = null
  await waitUntil('host ' + label + ' ready', async () => {
    if (exitInfo !== null) throw new Error('host ' + label + ' exited early: ' + JSON.stringify(exitInfo) + '\n' + fs.readFileSync(logPath, 'utf8').slice(-2000))
    if (!fs.existsSync(controlPath)) return null
    const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'))
    const health = await api(control, 'GET', '/health')
    if (health.hostEntryReady !== true) return null
    const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (!match) return null
    const r1 = await fetch(match[1], { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    const cookie = (r1.headers.get('set-cookie') ?? '').split(';')[0]
    if (r1.status !== 303 || !cookie) return null
    const webRes = await fetch(match[1].split('?')[0], { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    if (!webRes.ok) return null
    const html = await webRes.text()
    ready = { control, health, webStatus: webRes.status, webHtmlBytes: Buffer.byteLength(html), webUrlRedacted: match[1].replace(/token=.*/, 'token=REDACTED') }
    return ready
  }, 90000, 400)
  return { child, exit: () => exitInfo, control: ready.control, health: ready.health, webStatus: ready.webStatus, webHtmlBytes: ready.webHtmlBytes, webPort, logPath, label }
}

async function stopHost(host) {
  if (!host) return
  const { child } = host
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.kill('SIGTERM')
  const result = await Promise.race([exited, sleep(15000).then(() => 'timeout')])
  if (result === 'timeout') { child.kill('SIGKILL'); await exited }
}

function capItem(report, id) { return report.capabilities.find(c => c.id === id) }

function summarizeTurns(events) {
  const types = events.map(e => e.type)
  const turnEnds = events.filter(e => e.type === 'turn/end').map(e => e.data?.reason ?? null)
  const modelSelections = events.filter(e => e.type === 'model/selection').map(e => ({ provider: e.data?.provider, model: e.data?.model }))
  const raw = JSON.stringify(events)
  return {
    count: events.length,
    typeHistogram: types.reduce((m, t) => { m[t] = (m[t] ?? 0) + 1; return m }, {}),
    turnEndCount: turnEnds.length,
    turnEndReasons: turnEnds,
    modelSelections,
    hasExecOk: raw.includes('EXEC-OK'),
    execOkTokens: [...new Set((raw.match(/EXEC-OK model=[a-z0-9-]+/g) ?? []))],
    errorEvents: events.filter(e => /error/i.test(String(e.type)) || JSON.stringify(e.data ?? {}).slice(0, 300).includes('degrade fixture')).slice(0, 6).map(e => ({ type: e.type, data: e.data })),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-degradation-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-degradation-check-' + runId
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const controlPath = path.join(stateDir, 'control.json')
  const ghAuthA = path.join(temp, 'gh-auth-a')
  const ghAuthB = path.join(temp, 'gh-auth-b')
  for (const dir of [temp, dshHome, userHome, stateDir, ghAuthA, ghAuthB]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(ghAuthA, 'hosts.yml'), 'fixture github.com hosts entry for space A\n', { mode: 0o600 })
  fs.writeFileSync(path.join(ghAuthB, 'hosts.yml'), 'fixture github.com hosts entry for space B\n', { mode: 0o600 })

  const OWNER_A = 'acme-alpha', REPO_A = 'service-a', OWNER_B = 'acme-beta', REPO_B = 'service-b'
  const KEY_A = 'github.com/' + OWNER_A + '/' + REPO_A, KEY_B = 'github.com/' + OWNER_B + '/' + REPO_B
  const SHORT_A = OWNER_A + '/' + REPO_A, SHORT_B = OWNER_B + '/' + REPO_B
  const issues = {}
  for (const n of [101, 102, 103, 104, 105, 106, 107]) issues[SHORT_A + '#' + n] = makeIssue(OWNER_A, REPO_A, n)
  for (const n of [201, 202, 203, 204, 205, 206, 207]) issues[SHORT_B + '#' + n] = makeIssue(OWNER_B, REPO_B, n)
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  fs.writeFileSync(ghLog, '')
  writeFakeGh(path.join(temp, 'bin'), ghLog, issues)

  const fingerprintBefore = fingerprintEnvironment()
  const timeline = []
  const t0 = Date.now()
  const mark = (step, detail) => timeline.push({ at: new Date().toISOString(), elapsedMs: Date.now() - t0, step, ...(detail !== undefined ? { detail } : {}) })
  const checks = []
  const check = (id, description, expected, actual, pass) => {
    checks.push({ id, description, expected, actual, pass: Boolean(pass) })
    mark('check:' + id, { pass: Boolean(pass) })
  }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: path.join(temp, 'bin') + path.delimiter + path.dirname(NODE) + path.delimiter + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    HIVE_DEGRADE_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
    GIT_TERMINAL_PROMPT: '0', NO_PROXY: '127.0.0.1,localhost',
  }

  const refUrl = (owner, repo, n) => 'https://github.com/' + owner + '/' + repo + '/issues/' + n
  let mock = null, host1 = null, host2 = null, host3 = null
  const hostWebStatuses = {}
  const matrix = {}
  let exitCode = 1

  const doTakeover = (control, spaceId, owner, repo, num) => api(control, 'POST', '/takeover', {
    spaceId, reference: refUrl(owner, repo, num), promptText: '接管 ' + owner + '/' + repo + '#' + num + ' 并开工',
  })

  const waitHealthy = async (control, repoKey, number, expectedModel, label) => waitUntil(label, async () => {
    const s = await api(control, 'POST', '/sync', { repoKey, number })
    const rec = s.record
    if (!rec?.sessionId) return null
    const ev = (await api(control, 'POST', '/events', { sessionId: rec.sessionId })).events
    const sum = summarizeTurns(ev)
    const dOk = rec.deliveries.some(d => d.status === 'observed')
    const seatOk = rec.seats.at(-1)?.status === 'released'
    const mOk = sum.execOkTokens.includes('EXEC-OK model=' + expectedModel)
    if (dOk && mOk && seatOk && sum.turnEndCount > 0) return { record: rec, events: ev, summary: sum }
    return null
  }, 90000, 800)

  const execHealthy = async (control, label, spaceId, owner, repo, num, expectedModel) => {
    const repoKey = 'github.com/' + owner + '/' + repo
    const dispatch = await api(control, 'POST', '/dispatch', { spaceId, reference: refUrl(owner, repo, num), deliveryId: 'delivery-' + label, instruction: 'LOCAL-DEGRADATION ' + label })
    if (!dispatch.ok) return { dispatch, settled: null }
    const settled = await waitHealthy(control, repoKey, num, expectedModel, label)
    recordEvidence(label + '.json', { dispatch: dispatch.record, record: settled.record, summary: settled.summary, events: settled.events })
    return { dispatch, settled }
  }

  try {
    mark('fixture_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: temp, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-degradation-probe'] = 'file:' + PROBE_DIR
    manifest.dsh ??= {}
    manifest.dsh.profile ??= { bundles: [] }
    manifest.dsh.profile.bundles ??= []
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-degradation-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-degradation-probe'), 'dir')

    const repoAPath = await initRepo(temp, 'repo-a', OWNER_A, REPO_A, ghAuthA)
    const repoBPath = await initRepo(temp, 'repo-b', OWNER_B, REPO_B, ghAuthB)

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-degradation-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], { cwd: temp, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DEGRADE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    const mockLogStream = fs.createWriteStream(path.join(rawDir, 'mock-process.log'), { flags: 'a' })
    mock.stdout.on('data', c => mockLogStream.write(c))
    mock.stderr.on('data', c => mockLogStream.write(c))
    await waitUntil('mock ready file', () => fs.existsSync(mockReadyFile), 15000)
    const mockInfo = JSON.parse(fs.readFileSync(mockReadyFile, 'utf8'))
    const mockBase = 'http://127.0.0.1:' + mockInfo.port

    const overlayPath = path.join(temp, 'probe.overlay.yml')
    fs.writeFileSync(overlayPath, buildOverlay({ stateDir, controlToken, mockPort: mockInfo.port }), { mode: 0o600 })
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', overlayPath, webPort: webPort1, hostEnv, controlPath, rawDir, cwd: temp })
    hostWebStatuses.host1 = host1.webStatus
    mark('host_1_ready', { pid: host1.child.pid, webPort: webPort1, webStatus: host1.webStatus })
    check('D00-host-web', 'Real DSH Web Host boots on loopback with isolated DSH_HOME and serves Web HTML',
      { webOk: true, isolatedDshHome: true },
      { webStatus: host1.webStatus, dshHome: host1.health.dshHome, isolated: host1.health.dshHome === dshHome },
      host1.webStatus === 200 && host1.health.dshHome === dshHome)

    const setup = await api(host1.control, 'POST', '/setup', {
      spaces: [
        { name: 'Alpha Space', workspacePath: repoAPath, devBranch: 'dev', modelSelection: { provider: PROV, model: 'exec-alpha' } },
        { name: 'Beta Space', workspacePath: repoBPath, devBranch: 'dev', modelSelection: { provider: PROV, model: 'exec-beta' } },
      ],
    })
    const spaceA = setup.spaces[0], spaceB = setup.spaces[1]
    recordEvidence('setup-spaces.json', setup)
    check('D00-setup', 'Two local spaces bind native workspaces with verified read-only gh and caller session membership',
      { spaces: 2, accountStatus: 'verified', callerInWorkspace: true },
      { spaces: setup.spaces.length, accounts: setup.spaces.map(s => s.account?.status), callerInWorkspace: setup.spaces.map(s => s.callerInWorkspace) },
      setup.spaces.length === 2 && setup.spaces.every(s => s.account?.status === 'verified' && s.callerInWorkspace))

    const baseCap = await api(host1.control, 'GET', '/capabilities')
    recordEvidence('capabilities-baseline.json', baseCap)
    check('D01-cap-baseline', 'Baseline capabilities() reports healthy core items, non-blocking default-off memory and Settings impact/remedy for all 6 items',
      { overall: 'ok', statuses: [['externalSkills', 'ok'], ['githubAuth', 'ok'], ['executionModel', 'ok'], ['workspace', 'ok'], ['supervision', 'ok'], ['memory', 'disabled']] }, { overall: baseCap.overall, statuses: baseCap.capabilities.map(c => [c.id, c.status]) },
      baseCap.overall === 'ok' && baseCap.capabilities.length === 6 && baseCap.capabilities.every(c => c.impact && c.remedy)
        && ['externalSkills', 'githubAuth', 'executionModel', 'workspace', 'supervision'].every(id => baseCap.capabilities.find(c => c.id === id)?.status === 'ok')
        && baseCap.capabilities.find(c => c.id === 'memory')?.status === 'disabled' && baseCap.capabilities.find(c => c.id === 'memory')?.required === false)

    const baseTakeA = await doTakeover(host1.control, spaceA.spaceId, OWNER_A, REPO_A, 101)
    const baseTakeB = await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 201)
    recordEvidence('baseline-takeovers.json', { a: baseTakeA, b: baseTakeB })
    check('D02-baseline-takeover', 'Baseline takeover succeeds in both spaces with externalSkillsRequired=false',
      { a: true, b: true }, { a: baseTakeA.ok, b: baseTakeB.ok },
      baseTakeA.ok && baseTakeB.ok && baseTakeA.result.externalSkillsRequired === false && baseTakeB.result.externalSkillsRequired === false)

    const baseExecA = await execHealthy(host1.control, 'baseline-exec-a101', spaceA.spaceId, OWNER_A, REPO_A, 101, 'exec-alpha')
    const baseExecB = await execHealthy(host1.control, 'baseline-exec-b201', spaceB.spaceId, OWNER_B, REPO_B, 201, 'exec-beta')
    check('D03-baseline-execution', 'Baseline native execution completes one turn per space with its configured model',
      { aModel: 'exec-alpha', bModel: 'exec-beta' },
      { aOk: Boolean(baseExecA.settled), bOk: Boolean(baseExecB.settled), aTokens: baseExecA.settled?.summary.execOkTokens, bTokens: baseExecB.settled?.summary.execOkTokens },
      Boolean(baseExecA.settled) && Boolean(baseExecB.settled))

    // ---------- 1. GitHub authorization removed for Space B only ----------
    fs.renameSync(path.join(ghAuthB, 'hosts.yml'), path.join(ghAuthB, 'hosts.yml.removed'))
    const capGh = await api(host1.control, 'GET', '/capabilities')
    recordEvidence('capabilities-github-auth-missing.json', capGh)
    const ghItem = capItem(capGh, 'githubAuth')
    const ghBDown = await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 202)
    const snapGh = await api(host1.control, 'GET', '/snapshot')
    const boardGh = await api(host1.control, 'GET', '/board')
    const ghAControl = await doTakeover(host1.control, spaceA.spaceId, OWNER_A, REPO_A, 102)
    recordEvidence('scenario-github-auth.json', { cap: capGh, bTakeoverFailed: ghBDown, aTakeoverControl: ghAControl, snapshotSpaces: snapGh.spaces.map(s => s.id), boardRows: boardGh.rows?.length })

    const ghBSpace = ghItem.spaces.find(s => s.spaceId === spaceB.spaceId)
    const ghASpace = ghItem.spaces.find(s => s.spaceId === spaceA.spaceId)
    check('D10-gh-only-spaceB', 'Removing gh auth (hosts.yml) restricts Space B gh-dependent takeover only, Space A and snapshot/board unaffected',
      { overallCap: 'degraded', bCap: 'unavailable', aCap: 'ok', bErrorCode: 'ISSUE_READ_FAILED', bStoredTakeover: null, aTakeoverOk: true },
      { overallCap: ghItem.status, bCap: ghBSpace?.status, aCap: ghASpace?.status, bErrorCode: ghBDown.error?.code, bStoredTakeover: ghBDown.storedTakeover === null, aTakeoverOk: ghAControl.ok },
      ghItem.status === 'degraded' && ghBSpace?.status === 'unavailable' && ghASpace?.status === 'ok'
        && ghBDown.ok === false && ghBDown.error?.code === 'ISSUE_READ_FAILED' && ghBDown.storedTakeover === null
        && ghAControl.ok === true && snapGh.spaces.length === 2 && Array.isArray(boardGh.rows))

    fs.renameSync(path.join(ghAuthB, 'hosts.yml.removed'), path.join(ghAuthB, 'hosts.yml'))
    const ghBRecover = await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 202)
    recordEvidence('github-auth-recovery.json', ghBRecover)
    check('D11-gh-recovery', 'Restoring gh auth restores Space B takeover in the same main session',
      { ok: true }, { ok: ghBRecover.ok, code: ghBRecover.error?.code ?? null, message: ghBRecover.error?.message ?? null },
      ghBRecover.ok === true)
    matrix.githubAuth = {
      failureInput: 'Rename isolated GH_CONFIG_DIR hosts.yml away for Space B only (read-only fake gh exits 4)',
      capabilityStatus: { overall: ghItem.status, spaceA: ghASpace?.status, spaceB: ghBSpace?.status },
      spaceAFailureOrControl: { takeoverIssue102: ghAControl.ok },
      spaceBFailedAction: { action: 'takeover issue 202', code: ghBDown.error?.code, message: ghBDown.error?.message, storedTakeoverPersisted: ghBDown.storedTakeover !== null },
      unaffectedInSpaceB: ['snapshot still lists both spaces and bindings', 'board read succeeds'],
      recovery: { takeoverIssue202AfterRestore: ghBRecover.ok },
      impactText: ghItem.impact, remedyText: ghItem.remedy,
    }

    // ---------- 2. Execution model removed for Space B only ----------
    const removedSel = { provider: PROV, model: 'exec-removed' }
    const validateRemoved = await api(host1.control, 'POST', '/validate-model', { selection: removedSel })
    await api(host1.control, 'POST', '/model-override', { spaceId: spaceB.spaceId, repoKey: KEY_B, selection: removedSel })
    const capModel = await api(host1.control, 'GET', '/capabilities')
    recordEvidence('capabilities-model-removed.json', capModel)
    const mItem = capItem(capModel, 'executionModel')
    const mBSpace = mItem.spaces.find(s => s.spaceId === spaceB.spaceId)
    const mASpace = mItem.spaces.find(s => s.spaceId === spaceA.spaceId)

    // Space B issue 202 is taken over and startIntent requested; dispatch its turn against removed model.
    const bModelDispatch = await api(host1.control, 'POST', '/dispatch', { spaceId: spaceB.spaceId, reference: refUrl(OWNER_B, REPO_B, 202), deliveryId: 'delivery-model-outage-b202', instruction: 'MODEL-OUTAGE-CHECK-B' })
    recordEvidence('dispatch-model-outage-b202-initial.json', bModelDispatch)
    const bModelState = await waitUntil('Space B model-failure turn ends', async () => {
      if (bModelDispatch.record?.sessionId) {
        const s = await api(host1.control, 'POST', '/sync', { repoKey: KEY_B, number: 202 }).catch(() => null)
        const ev = (await api(host1.control, 'POST', '/events', { sessionId: bModelDispatch.record.sessionId })).events
        if (ev.some(e => e.type === 'turn/end') || s?.record?.lastPrompt?.outcome === 'rejected' || s?.record?.status === 'failed') {
          return { syncRecord: s?.record ?? null, events: ev, summary: summarizeTurns(ev), record: s?.record ?? bModelDispatch.record }
        }
      }
      const fresh = await api(host1.control, 'POST', '/sync', { repoKey: KEY_B, number: 202 })
      if (fresh.record?.status === 'failed' || fresh.record?.lastPrompt?.outcome === 'rejected') return { record: fresh.record, events: [], summary: null }
      return null
    }, 90000, 1000)
    recordEvidence('model-outage-b202-events.json', { record: bModelState.record, summary: bModelState.summary, events: bModelState.events })

    // Control: Space A dispatch issue 102 still completes with exec-alpha.
    const aModelControl = await execHealthy(host1.control, 'model-control-exec-a102', spaceA.spaceId, OWNER_A, REPO_A, 102, 'exec-alpha')
    const mItemStillDegraded = capItem(await api(host1.control, 'GET', '/capabilities'), 'executionModel')
    const bHasExecOk = bModelState.summary?.hasExecOk ?? (JSON.stringify(bModelState.events).includes('EXEC-OK'))
    const bModelSelection = (bModelState.summary?.modelSelections ?? []).some(s => s.model === 'exec-removed')
    const bTurnEndErr = (bModelState.summary?.turnEndReasons ?? []).find(r => r?.kind === 'error')
    const bHasFallbackModel = (bModelState.summary?.modelSelections ?? []).some(s => s.model !== 'exec-removed')
    check('D20-exec-model-boundary', 'Removing execution model from catalog fails Space B native turn with UNKNOWN_MODEL (no fallback), Space A execution unaffected',
      { configRejectedCode: 'MODEL_UNAVAILABLE', bCap: 'unavailable', aCap: 'ok', bTurnErrorCode: 'UNKNOWN_MODEL', bNoFallback: true, bNoExecOk: true, aExecOk: true },
      { configRejectedCode: validateRemoved.code, bCap: mBSpace?.status, aCap: mASpace?.status, bTurnErrorCode: bTurnEndErr?.error?.code ?? null, bTurnErrorMessage: bTurnEndErr?.error?.message ?? null, bHasFallbackModel, bHasExecOk, aExecOk: Boolean(aModelControl.settled) },
      validateRemoved.ok === false && validateRemoved.code === 'MODEL_UNAVAILABLE'
        && mBSpace?.status === 'unavailable' && mASpace?.status === 'ok'
        && bTurnEndErr?.error?.code === 'UNKNOWN_MODEL' && bModelSelection && !bHasFallbackModel && bHasExecOk === false && Boolean(aModelControl.settled))

    await api(host1.control, 'POST', '/model-override', { spaceId: spaceB.spaceId, repoKey: KEY_B, selection: { provider: PROV, model: 'exec-beta' } })
    await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 203)
    const bModelRecover = await execHealthy(host1.control, 'model-recovery-exec-b203', spaceB.spaceId, OWNER_B, REPO_B, 203, 'exec-beta')
    check('D21-exec-model-recovery', 'Restoring Space B execution model restores Space B native execution',
      { execOk: true }, { execOk: Boolean(bModelRecover.settled) }, Boolean(bModelRecover.settled))
    matrix.executionModel = {
      failureInput: 'Space B repository execution model set to hive-degrade-mock/exec-removed which is absent from Host catalog',
      catalogGuard: { ok: validateRemoved.ok, code: validateRemoved.code, message: validateRemoved.message },
      capabilityStatus: { overall: mItem.status, spaceA: mASpace?.status, spaceB: mBSpace?.status },
      spaceAFailureOrControl: { issue102ExecOkTokens: aModelControl.settled?.summary.execOkTokens },
      spaceBFailedAction: { issue202HasExecOk: bHasExecOk, turnEndReasons: bModelState.summary?.turnEndReasons, modelSelections: bModelState.summary?.modelSelections, seatStatus: bModelState.record?.seats?.at(-1)?.status, seatHeldWithoutFallbackNote: 'Model failure turn ended with UNKNOWN_MODEL; seat held, no fallback model selection written' },
      recovery: { issue203ExecOk: Boolean(bModelRecover.settled) },
      impactText: mItem.impact, remedyText: mItem.remedy, statusWhileOverrideStillBroken: mItemStillDegraded.status,
    }

    // ---------- 3. Workspace unavailable for Space B only ----------
    const bTake204 = await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 204)
    const movedPath = repoBPath + '.moved-away'
    fs.renameSync(repoBPath, movedPath)
    let wsDispatchB, wsControlA, capWs, snapWs
    try {
      capWs = await api(host1.control, 'GET', '/capabilities')
      snapWs = await api(host1.control, 'GET', '/snapshot')
      wsDispatchB = await api(host1.control, 'POST', '/dispatch', { spaceId: spaceB.spaceId, reference: refUrl(OWNER_B, REPO_B, 204), deliveryId: 'delivery-ws-outage-b204', instruction: 'WORKSPACE-OUTAGE-CHECK-B' })
      const aTake104 = await doTakeover(host1.control, spaceA.spaceId, OWNER_A, REPO_A, 104)
      wsControlA = { takeover: aTake104, exec: aTake104.ok ? await execHealthy(host1.control, 'ws-control-exec-a104', spaceA.spaceId, OWNER_A, REPO_A, 104, 'exec-alpha') : null }
    } finally {
      if (fs.existsSync(movedPath) && !fs.existsSync(repoBPath)) fs.renameSync(movedPath, repoBPath)
    }
    recordEvidence('scenario-workspace-outage.json', { preTakeoverB: bTake204.ok, cap: capWs, bDispatch: wsDispatchB, aControl: wsControlA ? { takeoverOk: wsControlA.takeover.ok, execOk: Boolean(wsControlA.exec?.settled) } : null, snapshotSpaceIds: snapWs.spaces.map(s => s.id) })
    const wsItem = capItem(capWs, 'workspace')
    const wsBSpace = wsItem.spaces.find(s => s.spaceId === spaceB.spaceId)
    const wsASpace = wsItem.spaces.find(s => s.spaceId === spaceA.spaceId)
    check('D30-workspace-boundary', 'Missing Space B workspace directory fails preparation (ENOENT / preparation-failed, seat released, no session/delivery) while Space A dispatch and Space B binding survive',
      { wsCapOverall: 'degraded', bWsCap: 'unavailable', aWsCap: 'ok', bErrorCode: 'ENOENT', bLastErrorPhase: 'preparation', bSeatReleaseReason: 'preparation-failed', bSessionCreated: false, bDeliveries: 0, snapshotHasB: true, aExecOk: true },
      { wsCapOverall: wsItem.status, bWsCap: wsBSpace?.status, aWsCap: wsASpace?.status, bErrorCode: wsDispatchB?.error?.code, bRecordStatus: wsDispatchB?.record?.status, bLastErrorPhase: wsDispatchB?.record?.lastError?.phase, bSeatStatus: wsDispatchB?.record?.seats?.at(-1)?.status, bSeatReleaseReason: wsDispatchB?.record?.seats?.at(-1)?.releaseReason, bSession: wsDispatchB?.record?.sessionId ?? null, bDeliveries: wsDispatchB?.record?.deliveries?.length ?? null, snapshotHasB: snapWs.spaces.some(s => s.id === spaceB.spaceId), aExecOk: Boolean(wsControlA?.exec?.settled) },
      bTake204.ok && wsItem.status === 'degraded' && wsBSpace?.status === 'unavailable' && wsBSpace?.pathExists === false
        && wsASpace?.status === 'ok' && wsDispatchB?.ok === false && wsDispatchB?.error?.code === 'ENOENT'
        && wsDispatchB?.record?.lastError?.phase === 'preparation' && wsDispatchB?.record?.status === 'failed'
        && wsDispatchB?.record?.seats?.at(-1)?.status === 'released' && wsDispatchB?.record?.seats?.at(-1)?.releaseReason === 'preparation-failed'
        && (wsDispatchB.record?.sessionId ?? null) === null && (wsDispatchB.record?.deliveries?.length ?? -1) === 0
        && snapWs.spaces.some(s => s.id === spaceB.spaceId) && Boolean(wsControlA?.exec?.settled))
    const capWsAfter = await api(host1.control, 'GET', '/capabilities')
    check('D31-workspace-recovery', 'Restoring Space B directory restores its workspace capability check',
      { bWsCap: 'ok' }, { bWsCap: capItem(capWsAfter, 'workspace').spaces.find(s => s.spaceId === spaceB.spaceId)?.status },
      capItem(capWsAfter, 'workspace').spaces.find(s => s.spaceId === spaceB.spaceId)?.status === 'ok')
    matrix.workspace = {
      failureInput: 'Move Space B bound repository directory aside (path missing on disk; native workspace entry still registered)',
      capabilityStatus: { overall: wsItem.status, spaceA: wsASpace?.status, spaceB: wsBSpace?.status },
      spaceAFailureOrControl: { issue104ExecOk: Boolean(wsControlA?.exec?.settled) },
      spaceBFailedAction: { action: 'dispatch issue 204 worktree preparation', code: wsDispatchB?.error?.code, name: wsDispatchB?.error?.name, message: wsDispatchB?.error?.message, lastErrorPhase: wsDispatchB?.record?.lastError?.phase, seatReleaseReason: wsDispatchB?.record?.seats?.at(-1)?.releaseReason, sessionCreated: Boolean(wsDispatchB?.record?.sessionId), deliveriesCount: wsDispatchB?.record?.deliveries?.length ?? 0, seatStatus: wsDispatchB?.record?.seats?.at(-1)?.status },
      unaffectedInSpaceB: ['snapshot() still lists Space B and its binding'],
      recovery: { workspaceCapStatusAfterRestore: capItem(capWsAfter, 'workspace').spaces.find(s => s.spaceId === spaceB.spaceId)?.status },
      impactText: wsItem.impact, remedyText: wsItem.remedy,
    }

    // ---------- 4. Supervisor unavailable does not block basic execution ----------
    await fetch(mockBase + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-supervision', status: 503 }) }).then(r => r.json())
    const capSup = await api(host1.control, 'GET', '/capabilities')
    const supResultB = await api(host1.control, 'POST', '/supervise', { repoKey: KEY_A, number: 101 })
    const takeA105 = await doTakeover(host1.control, spaceA.spaceId, OWNER_A, REPO_A, 105)
    const takeB205 = await doTakeover(host1.control, spaceB.spaceId, OWNER_B, REPO_B, 205)
    const execA105 = takeA105.ok ? await execHealthy(host1.control, 'sup-outage-exec-a105', spaceA.spaceId, OWNER_A, REPO_A, 105, 'exec-alpha') : { settled: null }
    const execB205 = takeB205.ok ? await execHealthy(host1.control, 'sup-outage-exec-b205', spaceB.spaceId, OWNER_B, REPO_B, 205, 'exec-beta') : { settled: null }
    recordEvidence('scenario-supervision-outage.json', { cap: capSup, supervise: supResultB, execA105: execA105.settled?.record ?? null, execB205: execB205.settled?.record ?? null })
    const supItem = capItem(capSup, 'supervision')
    const execItemDuringSup = capItem(capSup, 'executionModel')
    check('D40-supervision-nonblocking', 'Supervision model HTTP 503 makes supervision unavailable and reported, without blocking Space A or Space B basic execution',
      { supCap: 'unavailable', supCallStatus: 'unavailable', execCapBothOk: true, a105ExecOk: true, b205ExecOk: true },
      { supCap: supItem.status, supCallStatus: supResultB.result?.status, supError: supResultB.result?.error?.code, execCapBothOk: execItemDuringSup.spaces.every(s => s.status === 'ok'), a105ExecOk: Boolean(execA105.settled), b205ExecOk: Boolean(execB205.settled) },
      supItem.status === 'unavailable' && supResultB.result?.ok === false && supResultB.result?.status === 'unavailable'
        && execItemDuringSup.spaces.every(s => s.status === 'ok') && Boolean(execA105.settled) && Boolean(execB205.settled))

    await fetch(mockBase + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-supervision', status: 200 }) }).then(r => r.json())
    const capSupAfter = await api(host1.control, 'GET', '/capabilities')
    const supOnline = await api(host1.control, 'POST', '/supervise', { repoKey: KEY_A, number: 101 })
    const supDisabled = await api(host1.control, 'POST', '/supervise', { repoKey: KEY_A, number: 101, enabled: false })
    check('D41-supervision-recovery-and-switch', 'Supervision recovers to online after model restore and explicit switch-off skips cleanly',
      { capAfter: 'ok', online: 'online', disabled: 'disabled' },
      { capAfter: capItem(capSupAfter, 'supervision').status, online: supOnline.result?.status, disabled: supDisabled.result?.status },
      capItem(capSupAfter, 'supervision').status === 'ok' && supOnline.result?.ok === true && supOnline.result?.status === 'online' && supDisabled.result?.status === 'disabled' && supDisabled.result?.skipped === true)
    matrix.supervision = {
      failureInput: 'Loopback mock returns HTTP 503 for supervision model mock-supervision only',
      capabilityStatus: supItem.status,
      superviseIssueResult: { ok: supResultB.result?.ok, status: supResultB.result?.status, error: supResultB.result?.error },
      spaceAExecutionWhileSupervisorDown: { issue105ExecOk: Boolean(execA105.settled), modelTokens: execA105.settled?.summary.execOkTokens },
      spaceBExecutionWhileSupervisorDown: { issue205ExecOk: Boolean(execB205.settled), modelTokens: execB205.settled?.summary.execOkTokens },
      recovery: { capStatus: capItem(capSupAfter, 'supervision').status, superviseStatus: supOnline.result?.status, explicitDisabledStatus: supDisabled.result?.status },
      impactText: supItem.impact, remedyText: supItem.remedy,
    }

    // ---------- 5a. External skill content sources disabled (skills registry service still running) ----------
    await stopHost(host1)
    host1 = null
    const skillsContentOverlay = path.join(temp, 'probe-skills-content-off.overlay.yml')
    fs.writeFileSync(skillsContentOverlay, buildOverlay({ stateDir, controlToken, mockPort: mockInfo.port, disableSkillContent: true }), { mode: 0o600 })
    const webPort2 = await getFreePort()
    host2 = await startHost({ label: '2-skills-content-off', overlayPath: skillsContentOverlay, webPort: webPort2, hostEnv, controlPath, rawDir, cwd: temp })
    hostWebStatuses.host2 = host2.webStatus
    const health2 = await api(host2.control, 'GET', '/health')
    const skillsCatalog2 = await api(host2.control, 'GET', '/skills-catalog')
    const capSkills = await api(host2.control, 'GET', '/capabilities')
    recordEvidence('capabilities-skills-content-off.json', { catalog: skillsCatalog2, capabilities: capSkills })
    const skItem = capItem(capSkills, 'externalSkills')
    const snapAfterRestart = await api(host2.control, 'GET', '/snapshot')
    const takeA106 = await doTakeover(host2.control, spaceA.spaceId, OWNER_A, REPO_A, 106)
    const takeB206 = await doTakeover(host2.control, spaceB.spaceId, OWNER_B, REPO_B, 206)
    const execA106 = takeA106.ok ? await execHealthy(host2.control, 'skills-content-off-exec-a106', spaceA.spaceId, OWNER_A, REPO_A, 106, 'exec-alpha') : { settled: null }
    const execB206 = takeB206.ok ? await execHealthy(host2.control, 'skills-content-off-exec-b206', spaceB.spaceId, OWNER_B, REPO_B, 206, 'exec-beta') : { settled: null }
    recordEvidence('scenario-external-skills-content-off.json', { health: health2, skillsCatalog: skillsCatalog2, webStatus: host2.webStatus, takeA106, takeB206, execA106Ok: Boolean(execA106.settled), execB206Ok: Boolean(execB206.settled) })
    check('D50-external-skills-content-optional', 'With external skill content sources disabled (skills service still present), spaces persist and takeover/execution succeed in both spaces',
      { skillsServicePresent: true, webStatus: 200, skCapStatus: 'ok', skRequired: false, persistedSpaces: 2, a106Takeover: true, b206Takeover: true, a106Exec: true, b206Exec: true, otherCapsOk: true, memoryCapStatus: 'disabled' },
      { skillsServicePresent: health2.skillsServicePresent, webStatus: host2.webStatus, skillsCount: skillsCatalog2.count, skCapStatus: skItem.status, skRequired: skItem.required, persistedSpaces: snapAfterRestart.spaces.length, a106Takeover: takeA106.ok, b206Takeover: takeB206.ok, a106Exec: Boolean(execA106.settled), b206Exec: Boolean(execB206.settled), otherCaps: capSkills.capabilities.filter(c => c.id !== 'externalSkills' && c.id !== 'memory').map(c => [c.id, c.status]), memoryCapStatus: capSkills.capabilities.find(c => c.id === 'memory')?.status },
      health2.skillsServicePresent === true && host2.webStatus === 200 && skItem.status === 'ok' && skItem.required === false
        && snapAfterRestart.spaces.length === 2 && takeA106.ok && takeB206.ok
        && Boolean(execA106.settled) && Boolean(execB206.settled)
        && capSkills.capabilities.filter(c => c.id !== 'externalSkills' && c.id !== 'memory').every(c => c.status === 'ok')
        && capSkills.capabilities.find(c => c.id === 'memory')?.status === 'disabled')

    // ---------- 5b. Full root skills service removal (platform boundary documented, not a Hive gate) ----------
    await stopHost(host2)
    host2 = null
    const skillsSvcOffOverlay = path.join(temp, 'probe-skills-service-off.overlay.yml')
    fs.writeFileSync(skillsSvcOffOverlay, buildOverlay({ stateDir, controlToken, mockPort: mockInfo.port, disableSkillsService: true }), { mode: 0o600 })
    const webPort3 = await getFreePort()
    host3 = await startHost({ label: '3-skills-service-off', overlayPath: skillsSvcOffOverlay, webPort: webPort3, hostEnv, controlPath, rawDir, cwd: temp })
    hostWebStatuses.host3 = host3.webStatus
    const health3 = await api(host3.control, 'GET', '/health')
    const capSkills3 = await api(host3.control, 'GET', '/capabilities')
    const skItem3 = capItem(capSkills3, 'externalSkills')
    const snap3 = await api(host3.control, 'GET', '/snapshot')
    const board3 = await api(host3.control, 'GET', '/board')
    const takeA107SvcOff = await doTakeover(host3.control, spaceA.spaceId, OWNER_A, REPO_A, 107)
    recordEvidence('scenario-skills-service-removed-boundary.json', { health: health3, webStatus: host3.webStatus, capabilities: capSkills3, takeoverA107: takeA107SvcOff, snapshotSpaces: snap3.spaces.length, boardRows: board3.rows?.length })
    const nativeResumeBlockedByPreset = takeA107SvcOff.ok === false && /waiting for skills/.test(String(takeA107SvcOff.error?.message ?? '')) && String(takeA107SvcOff.error?.message ?? '').includes('skill-filesystem')
    check('D51-skills-service-removal-platform-boundary', 'Full root skill service removal is detected by capabilities(), and its platform-level session bootstrap impact is reported accurately',
      { skillsServicePresent: false, skCapStatus: 'unavailable', impactMentionsPlatform: true, nativePresetResumeFails: true, snapshotSpaces: 2, boardReadable: true },
      { skillsServicePresent: health3.skillsServicePresent, skCapStatus: skItem3.status, skImpact: skItem3.impact, takeoverErrorCode: takeA107SvcOff.error?.code, takeoverMessage: takeA107SvcOff.error?.message, nativeResumeBlockedByPreset, snapshotSpaces: snap3.spaces.length, boardReadable: Array.isArray(board3.rows) },
      health3.skillsServicePresent === false && skItem3.status === 'unavailable' && skItem3.impact.includes('skill-filesystem')
        && nativeResumeBlockedByPreset && takeA107SvcOff.storedTakeover === null
        && snap3.spaces.length === 2 && Array.isArray(board3.rows))
    matrix.externalSkills = {
      contentLevelScenario: {
        failureInput: 'Disable external skill sources (upstream-skills and skill-office) while keeping skills registry service; also isolated HOME has no user skill dirs',
        skillsServicePresent: health2.skillsServicePresent,
        visibleSkillCount: skillsCatalog2.count,
        capabilityStatus: skItem.status,
        required: skItem.required,
        persistedSpacesAfterRestart: snapAfterRestart.spaces.length,
        spaceA: { takeover106Ok: takeA106.ok, issue106ExecOk: Boolean(execA106.settled), modelTokens: execA106.settled?.summary.execOkTokens },
        spaceB: { takeover206Ok: takeB206.ok, issue206ExecOk: Boolean(execB206.settled), modelTokens: execB206.settled?.summary.execOkTokens },
        impactText: skItem.impact, remedyText: skItem.remedy,
      },
      rootSkillsServiceRemovalBoundary: {
        failureInput: 'Disable Cordis root row id=skill (@deepseek-ai/dsh-skill) in overlay and restart isolated Host',
        skillsServicePresent: health3.skillsServicePresent,
        capabilityStatus: skItem3.status,
        impactText: skItem3.impact, remedyText: skItem3.remedy,
        takeoverAttempt: { ok: takeA107SvcOff.ok, code: takeA107SvcOff.error?.code, message: takeA107SvcOff.error?.message, storedTakeoverPersisted: takeA107SvcOff.storedTakeover !== null },
        unaffectedRemoteReads: { snapshotSpaces: snap3.spaces.length, boardReadable: Array.isArray(board3.rows) },
        boundaryConclusion: 'Root skills service removal is a DSH platform-level dependency (preset skill-filesystem/tool-skill inject skills), not a Hive restriction; Hive diagnoses it accurately and reports impact/remedy, but cannot make native sessions bootstrap without it. Unresolved outside Hive scope.',
      },
    }

    // ---------- Cross-cutting audits: strict read-only gh, no network git fetch, environment untouched ----------
    const host1Meta = { webPort: webPort1, webStatus: hostWebStatuses.host1 }
    const host2Meta = { webPort: webPort2, webStatus: hostWebStatuses.host2 }
    const host3Meta = { webPort: webPort3, webStatus: hostWebStatuses.host3 }
    await stopHost(host3)
    await stopHost(mock ? { child: mock } : null)
    host1 = null; host2 = null; host3 = null; mock = null

    const ghCalls = fs.readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    const forbiddenGh = ghCalls.filter(c => c.forbidden || c.hasTokenEnv)
    recordEvidence('gh-audit-summary.json', { totalCalls: ghCalls.length, forbiddenCount: forbiddenGh.length, sampleArgs: ghCalls.slice(0, 10).map(c => c.args) })
    check('D60-gh-readonly-audit', 'All gh invocations in the isolated Host are strict read-only and never see process GH_TOKEN/GITHUB_TOKEN',
      { forbiddenCount: 0, hasCalls: true }, { totalCalls: ghCalls.length, forbiddenCount: forbiddenGh.length },
      ghCalls.length > 0 && forbiddenGh.length === 0)

    const mockCalls = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.event === 'request') : []
    const requestsByModel = mockCalls.reduce((m, r) => { m[r.model] = (m[r.model] ?? 0) + 1; return m }, {})
    matrix.loopbackModelRequestsByModel = requestsByModel
    check('D61-execution-model-route-proof', 'Mock LLM log proves Space A turns used exec-alpha and Space B turns used exec-beta',
      { usedAlpha: true, usedBeta: true }, { requestsByModel },
      (requestsByModel['exec-alpha'] ?? 0) > 0 && (requestsByModel['exec-beta'] ?? 0) > 0)

    const fingerprintAfter = fingerprintEnvironment()
    check('D62-daily-and-install-untouched', 'Daily desktop profile files and DSH install files are byte-identical before and after',
      { unchanged: true }, { unchanged: JSON.stringify(fingerprintBefore) === JSON.stringify(fingerprintAfter) },
      JSON.stringify(fingerprintBefore) === JSON.stringify(fingerprintAfter))

    const passed = checks.filter(c => c.pass).length
    const failed = checks.length - passed
    const evidence = {
      meta: {
        runId, cliVersion, node: NODE, profile: PROFILE, dshHome, temp,
        host1: host1Meta,
        host2SkillsContentOff: host2Meta,
        host3SkillsServiceOff: host3Meta,
        startedAt: new Date(t0).toISOString(), finishedAt: new Date().toISOString(),
      },
      knownBoundaries: ['完整移除根 skills 服务会触发 DSH 原生预设 skill-filesystem/tool-skill 对 skills 的硬注入依赖，导致原生会话恢复/创建在平台层失败（本段已实测并在 capabilities() 中如实告警与给出修复说明）；外部技能内容缺失（skills 服务保留）不影响 Hive 任何功能。', '记忆与 #32 适配器正向召回属于其他独立叶，不在本段范围。'],
      scope: '外部技能、GitHub 授权、执行模型、工作区、监督五项能力与设置诊断（#72 可独立段）；记忆与 #32 适配器正向召回由独立叶负责，本段不声明也不宣称整单。',
      summary: { total: checks.length, passed, failed, pass: failed === 0 },
      matrix,
      checks,
      timeline,
      fingerprints: { before: fingerprintBefore, after: fingerprintAfter },
    }
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    process.stdout.write(JSON.stringify({ pass: failed === 0, summary: evidence.summary, outDir, tempCleaned: !args.keepTemp, temp }, null, 2) + '\n', () => process.exit(failed === 0 ? 0 : 1))
    return new Promise(() => {})
  } catch (error) {
    mark('fatal_error', { message: String(error?.message ?? error), stack: error?.stack })
    try {
      fs.writeFileSync(path.join(outDir, 'evidence-error.json'), JSON.stringify({ error: String(error?.message ?? error), stack: error?.stack, checks, timeline }, null, 2) + '\n')
    } catch {}
    if (!args.keepTemp) { try { fs.rmSync(temp, { recursive: true, force: true }) } catch {} }
    process.stderr.write('DEGRADATION CHECK FAILED (fatal): ' + String(error?.stack ?? error) + '\n', () => process.exit(1))
    return new Promise(() => {})
  } finally {
    try { await stopHost(host3) } catch {}
    try { await stopHost(host2) } catch {}
    try { await stopHost(host1) } catch {}
    try { if (mock && mock.exitCode === null) mock.kill('SIGKILL') } catch {}
  }
}

main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n', () => process.exit(1)) })
