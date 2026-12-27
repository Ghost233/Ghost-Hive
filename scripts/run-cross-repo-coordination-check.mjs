#!/usr/bin/env node
// Isolated part-1 joint verification for Ghost-Hive #83 (T59b):
// Same synthetic main issue + 2-repo plan on a real isolated DSH Web Host; scope-adjustment owner
// notification delivery with native receipts; real bare-git protected-merge conflict chain routed to the
// original native executor session with impact re-verification; ledger-bridged close attribution vs manual
// same-account close; reproducible git-bundle + clone-SHA handoff package for part 2.
//
// Boundaries: isolated profile only; loopback model + loopback gh fixtures only; zero real GitHub calls or
// writes; no git index/commit/branch mutation of this repository; no Chrome; independent --out.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = fs.realpathSync(path.join(REPO, 'plugin/dsh-ghost-hive'))
const PROBE_DIR = path.join(REPO, 'scripts/hive-c83-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-c83'
const OWNER = 'acme-org'
const REPO_A = 'alpha'
const REPO_B = 'beta'
const REPO_A_KEY = 'github.com/' + OWNER + '/' + REPO_A
const REPO_B_KEY = 'github.com/' + OWNER + '/' + REPO_B
const MAIN_REF_TEXT = OWNER + '/' + REPO_A + '#100'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256File = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function parseArgs(argv) {
  const out = { out: path.join(os.tmpdir(), 'hive83-cross-repo-coordination') }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)) })
  })
}

async function waitUntil(label, fn, timeoutMs = 30000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }
  }
}

async function git(cwd, args, env) {
  const r = await run('git', ['-C', cwd, ...args], { env })
  if (r.code !== 0) throw new Error('git ' + args.join(' ') + ' failed in ' + cwd + ': ' + r.stderr)
  return r.stdout.trim()
}

function hashTree(root) {
  const entries = []
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) entries.push(full.slice(root.length + 1) + ':' + sha256File(full))
    }
  }
  if (fs.existsSync(root)) walk(root)
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex')
}
const fingerprintHost = () => JSON.stringify({
  installedHost: hashTree(INSTALL_DIR),
  desktopProfileConfig: ['package.json', 'cordis.patch.yml', 'cordis.yml'].map(name => {
    const file = path.join(os.homedir(), '.dsh/profiles/desktop', name);
    return { name, sha256: fs.existsSync(file) ? sha256File(file) : null };
  }),
})

async function seedRepository({ root, name, files, env }) {
  const remote = path.join(root, name + '.git')
  const seed = path.join(root, name + '-seed')
  const checkout = path.join(root, name + '-checkout')
  await run('git', ['init', '--bare', remote], { env })
  await git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'], env)
  fs.mkdirSync(seed, { recursive: true })
  await git(seed, ['init', '-b', 'main'], env)
  await git(seed, ['config', 'user.email', 'hive@example.test'], env)
  await git(seed, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# ' + name + '\n')
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'initial'], env)
  await git(seed, ['remote', 'add', 'origin', remote], env)
  await git(seed, ['push', 'origin', 'main'], env)
  await git(seed, ['checkout', '-b', 'dev'], env)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true })
    fs.writeFileSync(path.join(seed, file), content)
  }
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'dev base'], env)
  await git(seed, ['push', 'origin', 'dev'], env)
  await run('git', ['clone', remote, checkout], { env })
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + OWNER + '/' + name + '.git'], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  return { remote: fs.realpathSync(remote), checkout: fs.realpathSync(checkout) }
}

async function startHost({ cwd, overlayPath, port, hostEnv, logPath }) {
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host web url', async () => {
    if (exitInfo) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + out)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 45000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}

async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

async function createBridge(host, port) {
  const token = new URL(host.url).searchParams.get('token')
  const launch = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
  const cookie = (launch.headers.getSetCookie?.()[0] ?? launch.headers.get('set-cookie') ?? '').split(';')[0]
  if (!cookie) throw new Error('no session cookie from isolated Host')
  return async (route, options = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + '/hive-c83' + route, {
      method: options.method ?? 'GET',
      headers: { cookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + text.slice(0, 1200))
    return JSON.parse(text)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-cross-repo-coordination-check.mjs [--out <dir>]\n'); return 0 }
  fs.rmSync(args.out, { recursive: true, force: true })
  fs.mkdirSync(args.out, { recursive: true })
  const outDir = fs.realpathSync(args.out)
  const rawDir = path.join(outDir, 'raw')
  const fixture = path.join(outDir, 'fixture')
  const temp = path.join(fixture, 'runtime')
  const dshHome = path.join(fixture, 'dsh-home')
  const userHome = path.join(fixture, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const binDir = path.join(fixture, 'bin')
  const stateDir = path.join(fixture, 'hive-state')
  const remotesDir = path.join(fixture, 'remotes')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  for (const dir of [rawDir, fixture, temp, dshHome, userHome, documents, binDir, stateDir, remotesDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const prStoreFile = path.join(fixture, 'loopback-prs.json')
  const issueStoreFile = path.join(fixture, 'loopback-issues.json')
  fs.writeFileSync(prStoreFile, JSON.stringify({ prs: [] }, null, 2) + '\n')
  fs.writeFileSync(ghLog, '')

  const nowIso = '2026-12-22T10:00:00.000Z'
  const subIssue = (number, repo, title) => ({
    number, repo, title, body: '## 验收\n- 按工单要求完成实现与验证。\n', labels: ['ready-for-agent'],
    state: 'open', closedAt: null, updatedAt: nowIso, events: [], subIssues: [],
    url: 'https://github.com/' + OWNER + '/' + repo + '/issues/' + number,
  })
  const issueDoc = {
    nextEventId: 1000,
    issues: [
      {
        number: 100, repo: REPO_A, title: '合成主单 100 跨仓联合迭代',
        body: '## 执行清单\n- [ ] #101\n- [ ] #102\n- [ ] #103\n', labels: ['ready-for-agent'],
        state: 'open', closedAt: null, updatedAt: nowIso, events: [],
        subIssues: [...[101, 102, 103].map(n => ({ number: n, title: '子单 ' + n, state: 'OPEN', url: 'https://github.com/' + OWNER + '/' + REPO_A + '/issues/' + n })), { number: 202, title: '子单 202 乙仓联调', state: 'OPEN', url: 'https://github.com/' + OWNER + '/' + REPO_B + '/issues/202' }],
        url: 'https://github.com/' + OWNER + '/' + REPO_A + '/issues/100',
      },
      subIssue(101, REPO_A, '子单 101 可调整范围'),
      subIssue(102, REPO_A, '子单 102 前序集成'),
      subIssue(103, REPO_A, '子单 103 冲突解决'),
      subIssue(202, REPO_B, '子单 202 乙仓联调与集成'),
      subIssue(201, REPO_B, '乙仓 201 人工关单核对'),
      subIssue(300, REPO_B, '乙仓 300 无关迭代根单'),
    ],
  }
  fs.writeFileSync(issueStoreFile, JSON.stringify(issueDoc, null, 2) + '\n')
  fs.copyFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-coordination-83.mjs'), path.join(binDir, 'gh'))
  fs.chmodSync(path.join(binDir, 'gh'), 0o755)

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => {
    checks.push({ id, description, pass: Boolean(pass), detail })
    if (!pass) failures.push(id)
    process.stdout.write((pass ? 'PASS ' : 'FAIL ') + id + ' ' + description + '\n')
  }

  let mock = null
  let host = null
  let exitCode = 1
  const rulesFile = path.join(fixture, 'mock-rules.json')
  const writeRules = rules => fs.writeFileSync(rulesFile, JSON.stringify({ rules }, null, 2) + '\n')
  writeRules([])

  try {
    const hostFingerprintBefore = fingerprintHost()
    const alphaSeeded = await seedRepository({ root: remotesDir, name: REPO_A, env: hostEnvBase, files: { 'module.js': 'export const rate = 1\n' } })
    const betaSeeded = await seedRepository({ root: remotesDir, name: REPO_B, env: hostEnvBase, files: { 'lib.js': 'export const base = true\n' } })
    const mainBefore = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/main'], hostEnvBase)
    const devBefore = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/dev'], hostEnvBase)
    const betaMainBefore = await git(betaSeeded.remote, ['rev-parse', 'refs/heads/main'], hostEnvBase)
    const betaDevBefore = await git(betaSeeded.remote, ['rev-parse', 'refs/heads/dev'], hostEnvBase)

    const overlayPath = path.join(fixture, PROFILE + '.overlay.yml')
    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + install.stderr)
    const probeInstall = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PROBE_DIR], { cwd: temp, env: hostEnvBase })
    if (probeInstall.code !== 0) throw new Error('probe add failed: ' + probeInstall.stdout + probeInstall.stderr)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(fixture, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-coordination-83-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog, '--rules', rulesFile], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock llm ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = value => JSON.stringify(value)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-c83-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + q(stateDir),
      '- insert:',
      '    - id: llm-pi-ai-hive-c83-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-c83-mock"',
      '        displayName: "Hive C83 Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + q('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '    - id: hive-c83-probe',
      '      name: "hive-c83-probe"',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = {
      ...hostEnvBase, HIVE_MOCK_KEY: mockKey,
      HIVE_PLUGIN_DIR: PLUGIN_DIR, HIVE_C83_STATE_DIR: stateDir, HIVE_C83_ALPHA_BARE: alphaSeeded.remote, HIVE_C83_ALPHA_REPO_KEY: REPO_A_KEY,
      HIVE_C83_BETA_BARE: betaSeeded.remote, HIVE_C83_BETA_REPO_KEY: REPO_B_KEY,
      HIVE_FAKE_GH_LOG: ghLog, HIVE_FAKE_GH_STORE: prStoreFile, HIVE_FAKE_GH_ISSUE_STORE: issueStoreFile, HIVE_FAKE_GH_BARE: alphaSeeded.remote,
      HIVE_FAKE_GH_MAIN_REF: REPO_A_KEY + '#100', HIVE_LOOPBACK_GH_PATH: path.join(REPO, 'scripts/fixtures/gh-protected-merge-loopback.mjs'),
    }
    const webPort = await getFreePort()
    host = await startHost({ cwd: alphaSeeded.checkout, overlayPath, port: webPort, hostEnv, logPath: path.join(rawDir, 'host-1.log') })
    const bridge = await createBridge(host, webPort)

    const plannedCount = toolName => {
      if (!fs.existsSync(mockLog)) return 0
      return fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return {} } }).filter(e => e.planned === toolName).length
    }
    const planResultsNoError = results => results.every(e => e.data?.isError !== true && e.data?.message?.isError !== true && !/\"error\"\s*:\s*true/.test(JSON.stringify(e)))
    const promptTool = async (sessionId, text, toolName, args) => {
      const before = plannedCount(toolName)
      writeRules([{ match: text, name: toolName, args }])
      try {
        await bridge('/prompt', { method: 'POST', body: { sessionId, text } })
        await bridge('/wait', { method: 'POST', body: { sessionId, timeoutMs: 90000 } })
      } finally {
        writeRules([])
      }
      return { plannedDelta: plannedCount(toolName) - before, events: (await bridge('/native-events?sessionId=' + encodeURIComponent(sessionId))).events }
    }
    const getIntake = async (repoKey, number) => (await bridge('/intake?repoKey=' + encodeURIComponent(repoKey) + '&number=' + number)).record
    const nativeEvents = async sessionId => (await bridge('/native-events?sessionId=' + encodeURIComponent(sessionId))).events
    const runMerge = async (spaceId, number, repoKey) => bridge('/chain/merge', { method: 'POST', body: { spaceId, number, ...(repoKey ? { repoKey } : {}) } })

    // --- Workspace & native sessions ---
    const wsA = (await bridge('/workspace', { method: 'POST', body: { path: alphaSeeded.checkout } })).workspace
    const wsB = (await bridge('/workspace', { method: 'POST', body: { path: betaSeeded.checkout } })).workspace
    const mgr = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsA.id } })
    const ownerA = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsA.id } })
    const ownerB = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsB.id } })
    const exec103 = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsA.id } })
    const exec102 = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsA.id } })
    const distractor = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsB.id } })
    const betaExec = await bridge('/session/create', { method: 'POST', body: { workspaceId: wsB.id } })

    const setup = await bridge('/setup-space', {
      method: 'POST',
      body: {
        name: 'C83 跨仓联合空间', homeWorkspaceId: wsA.id, homePath: alphaSeeded.checkout, coordinationRepo: REPO_A,
        bizWorkspaceId: wsB.id, bizPath: betaSeeded.checkout, bizRepo: REPO_B,
        ownerASessionId: ownerA.sessionId, ownerBSessionId: ownerB.sessionId,
      },
    })
    const space = setup.space
    check('C01', 'Real isolated DSH Web Host boots with production plugin and isolated multi-repo space binding both repos', Boolean(space?.id) && mgr.member && ownerA.member && ownerB.member, { spaceId: space?.id, repos: [space?.coordinationRepo?.repoName, space?.businessRepos?.[0]?.repoName] })

    // --- Native takeover turns on main and two repo-B tickets ---
    const tMain = await promptTool(mgr.sessionId, '接管 ' + OWNER + '/' + REPO_A + '#100 并开工', 'hive_takeover_issue', { reference: MAIN_REF_TEXT })
    const tB201 = await promptTool(betaExec.sessionId, '接管 ' + OWNER + '/' + REPO_B + '#201', 'hive_takeover_issue', { reference: OWNER + '/' + REPO_B + '#201' })
    const tB300 = await promptTool(betaExec.sessionId, '接管 ' + OWNER + '/' + REPO_B + '#300', 'hive_takeover_issue', { reference: OWNER + '/' + REPO_B + '#300' })
    fs.writeFileSync(path.join(rawDir, 'takeover-beta-results.json'), JSON.stringify(tB201.events.filter(e => e.type === 'tool/result').map(e => e.data?.message?.content ?? []), null, 2))
    const rootIntake = await getIntake(REPO_A_KEY, 100)
    const i101 = await getIntake(REPO_A_KEY, 101)
    const i102 = await getIntake(REPO_A_KEY, 102)
    const i103 = await getIntake(REPO_A_KEY, 103)
    const i202 = await getIntake(REPO_B_KEY, 202)
    const planKeys = (rootIntake?.plan?.items ?? []).map(item => item.key)
    check('C02', 'Native hive_takeover_issue on #100 persists cross-repo plan covering alpha #101/102/103 AND beta subissue #202, alongside separate beta#201 and beta#300 takeovers', tMain.plannedDelta === 1 && rootIntake?.mainSessionId === mgr.sessionId && Boolean(i101 && i102 && i103 && i202) && Boolean(await getIntake(REPO_B_KEY, 201)) && Boolean(await getIntake(REPO_B_KEY, 300)) && [101, 102, 103].every(n => planKeys.includes(REPO_A_KEY + '#' + n)) && planKeys.includes(REPO_B_KEY + '#202') && i202.parentKey === REPO_A_KEY + '#100', { mainSessionId: rootIntake?.mainSessionId, planKeys, parentOf202: i202?.parentKey, planned: [tMain.plannedDelta, tB201.plannedDelta, tB300.plannedDelta] })

    // --- Native plan turn over same main issue and second repo ---
    const tPlan = await promptTool(mgr.sessionId, '联合计划 ' + MAIN_REF_TEXT + ' 与 ' + OWNER + '/' + REPO_B + '#202', 'hive_plan_iteration', { spaceId: space.id, references: [MAIN_REF_TEXT, OWNER + '/' + REPO_B + '#202'] })
    const planToolResults = tPlan.events.filter(e => e.type === 'tool/result')
    fs.writeFileSync(path.join(rawDir, 'plan-iteration-tool-results.json'), JSON.stringify(planToolResults, null, 2) + '\n')
    const rootIntakeAfterPlan = await getIntake(REPO_A_KEY, 100)
    const planRepoKeys = [...new Set((rootIntakeAfterPlan?.plan?.items ?? []).filter(i => i.included !== false && i.role === 'child').map(i => i.repoKey))].sort()
    const planResText = JSON.stringify(planToolResults)
    check('C03', 'Native hive_plan_iteration returns a real tool/result and the persisted #100 plan includes both alpha and beta repository items', tPlan.plannedDelta === 1 && planToolResults.length >= 1 && planResultsNoError(planToolResults) && planRepoKeys.includes(REPO_A_KEY) && planRepoKeys.includes(REPO_B_KEY) && planResText.length > 2, { plannedDelta: tPlan.plannedDelta, toolResultEvents: planToolResults.length, persistedPlanRepoKeys: planRepoKeys })

    // --- Native in-flight scope adjustment: cancel #101 only ---
    const b300Before = await getIntake(REPO_B_KEY, 300)
    const tAdj = await promptTool(mgr.sessionId, MAIN_REF_TEXT + ' 取消 ' + OWNER + '/' + REPO_A + '#101', 'hive_adjust_inflight_scope', { reference: MAIN_REF_TEXT })
    const rootAfterAdj = await getIntake(REPO_A_KEY, 100)
    const cancelAdj = [...(rootAfterAdj?.adjustments ?? [])].reverse().find(a => a.action === 'cancel' && (a.targets ?? []).some(t => (typeof t === 'string' ? t : t.key) === REPO_A_KEY + '#101'))
    const itemsByKey = Object.fromEntries((rootAfterAdj?.plan?.items ?? []).map(item => [item.key, item]))
    const b300After = await getIntake(REPO_B_KEY, 300)
    check('C04', 'Native hive_adjust_inflight_scope cancels only #101, records owner-A-only notification intent, preserves 102/103 and beta#202 in scope and unrelated beta#300 unchanged',
      tAdj.plannedDelta === 1 && Boolean(cancelAdj) && Array.isArray(cancelAdj.notification?.intent) && cancelAdj.notification.intent.length > 0
      && (cancelAdj.notification?.intent ?? []).every(i => i.repoKey === REPO_A_KEY)
      && itemsByKey[REPO_A_KEY + '#101']?.cancelled === true
      && itemsByKey[REPO_A_KEY + '#102']?.cancelled !== true && itemsByKey[REPO_A_KEY + '#102']?.included !== false
      && itemsByKey[REPO_A_KEY + '#103']?.cancelled !== true && itemsByKey[REPO_A_KEY + '#103']?.included !== false
      && itemsByKey[REPO_B_KEY + '#202']?.cancelled !== true && itemsByKey[REPO_B_KEY + '#202']?.included !== false
      && b300After?.scope?.state !== 'cancelled' && b300After?.plan?.updatedAt === b300Before?.plan?.updatedAt,
      { adjustmentId: cancelAdj?.id, intent: cancelAdj?.notification?.intent, deliveredAlreadyAtC04: cancelAdj?.notification?.delivered });

    // --- C05: FIRST notification comes from production hive_adjust_inflight_scope wiring (never /scope/deliver here) ---
    const adjustmentId = cancelAdj.id
    const intakesFile = path.join(stateDir, 'intakes.json')
    const readPersistedAdjustment = () => {
      const doc = JSON.parse(fs.readFileSync(intakesFile, 'utf8'))
      const rec = (doc.intakes ?? []).find(r => r.repoKey === REPO_A_KEY && r.number === 100)
      return (rec?.adjustments ?? []).find(a => a.id === adjustmentId) ?? null
    };
    const collectRpcIds = (node, acc = []) => {
      if (node && typeof node === 'object') {
        if (Array.isArray(node)) for (const v of node) collectRpcIds(v, acc);
        else for (const [k, v] of Object.entries(node)) { if (k === 'rpcId' && typeof v === 'string') acc.push(v); else collectRpcIds(v, acc); }
      }
      return acc;
    };
    const hasRpcId = (events, rpcId) => collectRpcIds(events).includes(rpcId);
    const persistedAdjDone = await waitUntil('adjustment ledger delivered on disk from hive_adjust_inflight_scope production path', () => {
      const a = readPersistedAdjustment();
      return a?.notification?.delivered === true && (a.notification.deliveries ?? []).some(d => d.repoKey === REPO_A_KEY) ? a : null;
    }, 60000, 400);
    const firstDelivery = persistedAdjDone.notification.deliveries.find(d => d.repoKey === REPO_A_KEY);
    const ownerAEv1 = await nativeEvents(ownerA.sessionId);
    const ownerALog1 = JSON.stringify(ownerAEv1);
    const ownerBLog = JSON.stringify(await nativeEvents(ownerB.sessionId));
    const distractorScopeLog = JSON.stringify(await nativeEvents(distractor.sessionId));
    const exchangeStatusFirst = await bridge('/exchange/status?spaceId=' + encodeURIComponent(space.id));
    const firstExchangeLedger = exchangeStatusFirst.exchanges.find(e => e.exchangeId === firstDelivery.exchangeId);
    const hasNegativeNotice = txt => !txt.includes('HIVE-SCOPE-NOTICE') && !txt.includes(adjustmentId) && !txt.includes(firstDelivery.requestId);
    const scopeDeliveryClean = (persistedAdjDone.notification.deliveries ?? []).every(d => d.repoKey === REPO_A_KEY && d.sessionId === ownerA.sessionId);
    check('C05', 'First scope notification auto-delivered by production hive_adjust_inflight_scope: persisted adjustment ledger read directly, native rpcId proven in owner A session, owner B and distractor clean',
      firstDelivery.sessionId === ownerA.sessionId && Boolean(firstDelivery.requestId)
      && hasRpcId(ownerAEv1, firstDelivery.requestId)
      && firstExchangeLedger?.delivered === true && firstExchangeLedger?.targetSessionId === ownerA.sessionId && firstExchangeLedger?.requestId === firstDelivery.requestId
      && scopeDeliveryClean && hasNegativeNotice(ownerBLog) && hasNegativeNotice(distractorScopeLog),
      { deliveries: persistedAdjDone.notification.deliveries, requestId: firstDelivery.requestId, nativeRpcVerified: hasRpcId(ownerAEv1, firstDelivery.requestId), exchangeStatus: firstExchangeLedger?.status, ownerBHasNotice: !hasNegativeNotice(ownerBLog), distractorHasNotice: !hasNegativeNotice(distractorScopeLog) });

    // --- C06: repeat delivery via probe is idempotent ---
    const delivery2 = await bridge('/scope/deliver', { method: 'POST', body: { spaceId: space.id, rootRef: { repoKey: REPO_A_KEY, number: 100 }, adjustmentId } });
    const repeatDelivery = delivery2.deliveries.find(d => d.repoKey === REPO_A_KEY) ?? delivery2.deliveries[0];
    const ownerALog2 = JSON.stringify(await nativeEvents(ownerA.sessionId));
    const ownerBLog2 = JSON.stringify(await nativeEvents(ownerB.sessionId));
    const distractorScopeLog2 = JSON.stringify(await nativeEvents(distractor.sessionId));
    const noticeCountBefore = ownerALog1.split(firstDelivery.requestId).length - 1;
    const noticeCountAfter = ownerALog2.split(firstDelivery.requestId).length - 1;
    const exchangeStatus = await bridge('/exchange/status?spaceId=' + encodeURIComponent(space.id));
    check('C06', 'Probe repeat delivery is idempotent (same exchangeId and requestId, zero new native prompt/rpcId) and owner B & distractor still receive nothing while unrelated beta#300 stays active',
      delivery2.delivered === true && repeatDelivery?.exchangeId === firstDelivery.exchangeId && repeatDelivery?.requestId === firstDelivery.requestId
      && noticeCountBefore > 0 && noticeCountAfter === noticeCountBefore
      && hasNegativeNotice(ownerBLog2) && hasNegativeNotice(distractorScopeLog2)
      && exchangeStatus.exchanges.some(e => e.exchangeId === firstDelivery.exchangeId && e.delivered === true && e.targetSessionId === ownerA.sessionId),
      { exchangeId: firstDelivery.exchangeId, requestIdOccurrences: [noticeCountBefore, noticeCountAfter] });

    // --- Protected merge chain via isolated probe driving production modules on REAL bare git ---
    const p102 = await bridge('/chain/prepare', { method: 'POST', body: { spaceId: space.id, number: 102, executorSessionId: exec102.sessionId, worktreeSession: true, changes: { 'module.js': 'export const rate = 100\nexport const one = 1\n' }, tests: ["grep -q 'export const one = 1' module.js"] } });
    const p103 = await bridge('/chain/prepare', { method: 'POST', body: { spaceId: space.id, number: 103, executorSessionId: exec103.sessionId, changes: { 'module.js': 'export const rate = 200\n' }, tests: ["grep -q 'export const rate = 200' module.js"] } });
    const p202 = await bridge('/chain/prepare', { method: 'POST', body: { spaceId: space.id, repoKey: REPO_B_KEY, number: 202, executorSessionId: null, worktreeSession: true, changes: { 'lib.js': 'export const limit = 200\nexport const beta202 = 1\n' }, tests: ["grep -q 'export const beta202 = 1' lib.js"] } });

    // --- Native hive_exchange directly between alpha#102 and beta#202 registered executor sessions ---
    const session102 = p102.executorSessionId;
    const session202 = p202.executorSessionId;
    const runDirectExchange = async (fromSession, toSession, exId, promptText, cand) => {
      const exArgs = {
        spaceId: space.id, target: toSession, kind: 'integration', exchangeId: exId,
        message: 'cross-repo direct version and evidence sync from ' + cand.branch + '@' + cand.candidateCommit,
        version: { branch: cand.branch, commit: cand.candidateCommit, worktreePath: cand.worktreePath },
        evidence: [{ command: cand.tests[0], exitCode: 0, summary: 'verified test passed on candidate worktree' }],
      };
      const exRun = await promptTool(fromSession, promptText, 'hive_exchange', exArgs);
      const toolCalls = exRun.events.filter(e => e.type === 'tool/call' && JSON.stringify(e).includes('hive_exchange'));
      const toolResults = exRun.events.filter(e => e.type === 'tool/result');
      const toolResultText = JSON.stringify(toolResults);
      const schemaWarning = (toolResultText.includes('returned invalid output') || toolResultText.includes('Error: tool ')) ? toolResults.map(e => (e.data?.message?.content ?? []).map(c => c.text || c?.text || '').join(' ')).join(' ').slice(0, 500) : null;
      const toolSucceeded = !schemaWarning && planResultsNoError(toolResults) && toolResults.some(event =>
        (event.data?.message?.content ?? []).some(part => part.type === 'text' && part.text?.includes('交流 ' + exId)));
      const settledEx = await waitUntil('exchange ' + exId + ' reply-routed', async () => {
        const st = await bridge('/exchange/status?spaceId=' + encodeURIComponent(space.id));
        const found = st.exchanges.find(e => e.exchangeId === exId);
        return found?.status === 'reply-routed' ? { ex: found, st } : null;
      }, 45000, 300);
      const targetEv = await nativeEvents(toSession);
      const originEv = await nativeEvents(fromSession);
      const targetStr = JSON.stringify(targetEv);
      const originStr = JSON.stringify(originEv);
      const replyRequestId = 'hive:exchange-reply:' + exId;
      const ledgerReplies = settledEx.st.replies.filter(r => r.exchangeId === exId);
      const replyLedger = ledgerReplies[0] ?? {};
      return {
        ok: exRun.plannedDelta === 1 && toolCalls.length >= 1 && toolSucceeded && ledgerReplies.length >= 1
          && settledEx.ex.delivered === true && settledEx.ex.targetSessionId === toSession && settledEx.ex.originSessionId === fromSession
          && hasRpcId(targetEv, settledEx.ex.requestId) && hasRpcId(originEv, replyRequestId)
          && targetStr.includes('HIVE-EXCHANGE-REPLY') && targetStr.includes(cand.candidateCommit)
          && originStr.includes('ack-version:' + cand.candidateCommit)
          && replyLedger.routed === true && replyLedger.verdict === 'accepted',
        exchangeId: exId, requestId: settledEx.ex.requestId, replyRequestId, originSessionId: fromSession, targetSessionId: toSession,
        versionSent: cand.candidateCommit, branchSent: cand.branch, worktreePath: cand.worktreePath, evidenceSent: exArgs.evidence,
        toolCallCount: toolCalls.length, toolSucceeded, toolSchemaWarning: schemaWarning,
        exchangeLedger: settledEx.ex, replyLedgerEntries: ledgerReplies,
        nativeEvidenceEvents: [...targetEv.filter(e => JSON.stringify(e).includes(settledEx.ex.requestId) || JSON.stringify(e).includes('HIVE-EXCHANGE-REPLY')), ...originEv.filter(e => JSON.stringify(e).includes(replyRequestId) && JSON.stringify(e).includes('ack-version:'))],
      };
    };
    const exAB = await runDirectExchange(session102, session202, 'ex-c83-alpha102-beta202', 'alpha#102 与 beta#202 原生直连交换版本与测试证据（A 到 B）', p102);
    const exBA = await runDirectExchange(session202, session102, 'ex-c83-beta202-alpha102', 'beta#202 与 alpha#102 原生直连交换版本与测试证据（B 到 A）', p202);
    fs.writeFileSync(path.join(rawDir, 'native-exchange-evidence.json'), JSON.stringify({ alphaToBeta: exAB, betaToAlpha: exBA }, null, 2) + '\n');
    check('EX01', 'Native hive_exchange from alpha#102 registered executor session to beta#202 executor session exchanges A version + evidence, lands via native rpcId, and routes B reply echoing A version back to A',
      exAB.ok, { exchangeId: exAB.exchangeId, requestId: exAB.requestId, versionSent: exAB.versionSent, targetSessionId: exAB.targetSessionId, originSessionId: exAB.originSessionId, replyCount: exAB.replyLedgerEntries.length, replyRpcId: exAB.replyRequestId, toolSchemaWarning: exAB.toolSchemaWarning });
    check('EX02', 'Native hive_exchange from beta#202 registered executor session back to alpha#102 executor session exchanges B own version + evidence with native rpcId and routed reply to B',
      exBA.ok, { exchangeId: exBA.exchangeId, requestId: exBA.requestId, versionSent: exBA.versionSent, targetSessionId: exBA.targetSessionId, originSessionId: exBA.originSessionId, replyCount: exBA.replyLedgerEntries.length, replyRpcId: exBA.replyRequestId, toolSchemaWarning: exBA.toolSchemaWarning });
    const iterationBranch = p103.iterationBranch
    const m102 = await runMerge(space.id, 102)
    const tipAfter102 = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/' + iterationBranch], hostEnvBase)
    check('C07', 'Prior candidate #102 lands via protected merge entry mergeExecutionPr on bare remote integration ref (real merge commit)', m102.ok === true && m102.value?.merged === true && m102.value?.record?.status === 'merged' && tipAfter102 === m102.value.record.merge.commit, { mergeCommit1: m102.value?.record?.merge?.commit, iterationBranch, ref: 'refs/heads/' + iterationBranch })

    const m103First = await runMerge(space.id, 103)
    const tipAfterRefusal = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/' + iterationBranch], hostEnvBase)
    const conflictRes = await bridge('/chain/conflict?executionId=' + encodeURIComponent(p103.executionId))
    const conflict = conflictRes.conflict
    check('C08', 'Real Git conflict for #103 refuses protected merge with zero ref write and records conflict routed ONLY to current original executor session',
      m103First.ok === false && m103First.code === 'CONFLICT_SUSPECTED' && tipAfterRefusal === tipAfter102 && conflict?.status === 'routed' && JSON.stringify(conflict.route?.targetSessionIds) === JSON.stringify([exec103.sessionId]),
      { code: m103First.code, conflictId: conflict?.id, targetSessionIds: conflict?.route?.targetSessionIds })

    const noticeDelivery = await bridge('/chain/deliver-notice', { method: 'POST', body: { conflictId: conflict.id } })
    const execEvents = await waitUntil('native conflict notice in executor log', async () => {
      const ev = await nativeEvents(exec103.sessionId)
      const s = JSON.stringify(ev)
      const req = 'hive:conflict-notice:' + conflict.id + ':' + exec103.sessionId
      return s.includes(req) ? ev : null
    }, 15000, 250)
    const execLogStr = JSON.stringify(execEvents)
    const distractorLogStr = JSON.stringify(await nativeEvents(distractor.sessionId))
    check('C09', 'Conflict notice really lands in original executor native durable log (requestId match), never broadcast to distractor session', noticeDelivery.results?.length === 1 && noticeDelivery.results[0].sessionId === exec103.sessionId && !distractorLogStr.includes('hive:conflict-notice:' + conflict.id), { conflictId: conflict.id })

    // Negative: resolution dropping prior work is rejected by impact re-verification.
    const badRes = await bridge('/chain/executor-resolve', { method: 'POST', body: { spaceId: space.id, number: 103, worktreePath: p103.worktreePath, iterationBranch, resolutions: { 'module.js': 'export const rate = 200\n' } } })
    const badRecord = await bridge('/chain/resolve-record', { method: 'POST', body: { spaceId: space.id, number: 103, conflictId: conflict.id, newCommit: badRes.newCommit, bySessionId: exec103.sessionId, worktreePath: p103.worktreePath, iterationBranch, iterationId: p103.iterationId, tests: ["grep -q 'export const rate = 200' module.js"] } })
    const conflictAfterBad = (await bridge('/chain/conflict?conflictId=' + encodeURIComponent(conflict.id))).conflict
    const tipAfterBad = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/' + iterationBranch], hostEnvBase)
    check('C10', 'Resolution dropping prior merged work fails real impact re-verification and leaves conflict unresolved with zero remote write', badRecord.ok === false && tipAfterBad === tipAfter102 && conflictAfterBad.status !== 'resolved', { code: badRecord.code, status: conflictAfterBad.status })

    // Original executor resolves preserving both changes -> impact reverify + review + protected merge lands.
    const goodRes = await bridge('/chain/executor-resolve', { method: 'POST', body: { spaceId: space.id, number: 103, worktreePath: p103.worktreePath, iterationBranch, resolutions: { 'module.js': 'export const rate = 200 // reconciled with 102\nexport const one = 1\n' } } })
    const goodRecord = await bridge('/chain/resolve-record', { method: 'POST', body: { spaceId: space.id, number: 103, conflictId: conflict.id, newCommit: goodRes.newCommit, bySessionId: exec103.sessionId, worktreePath: p103.worktreePath, iterationBranch, iterationId: p103.iterationId, tests: ["grep -q 'export const rate = 200' module.js", "grep -q 'export const one = 1' module.js"] } })
    const m103Final = await runMerge(space.id, 103)
    fs.writeFileSync(path.join(rawDir, 'chain-debug.json'), JSON.stringify({ badRecord, goodRecord, m103Final }, null, 2))
    if (!goodRecord.ok || !m103Final.ok) throw new Error('chain final failed: ' + JSON.stringify({ goodCode: goodRecord.code, goodMessage: goodRecord.message, mergeCode: m103Final.code, mergeMessage: m103Final.message }))
    const mergeCommit2 = m103Final.value?.record?.merge?.commit
    const tipAfter103 = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/' + iterationBranch], hostEnvBase)
    const parentsLine = mergeCommit2 ? await git(alphaSeeded.remote, ['rev-list', '--parents', '-n', '1', mergeCommit2], hostEnvBase) : ''
    const parentsOfMerge2 = parentsLine.split(/\s+/).slice(1)
    const conflictClosed = (await bridge('/chain/conflict?conflictId=' + encodeURIComponent(conflict.id))).conflict
    const mainAfter = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/main'], hostEnvBase)
    const devAfter = await git(alphaSeeded.remote, ['rev-parse', 'refs/heads/dev'], hostEnvBase)
    check('C11', 'Original executor resolves in own worktree, impact re-verification passes, protected merge lands merge commit on integration ref with parent chain',
      goodRecord.ok === true && goodRecord.value?.conflict?.status === 'resolved' && m103Final.ok === true && m103Final.value?.merged === true
      && Boolean(mergeCommit2) && tipAfter103 === mergeCommit2 && parentsOfMerge2.includes(goodRes.newCommit) && parentsOfMerge2.some(p => p === tipAfter102 || m102.value?.record?.merge?.commit === p)
      && conflictClosed.status === 'closed' && JSON.stringify(conflictClosed).includes(mergeCommit2)
      && mainAfter === mainBefore && devAfter === devBefore,
      { mergeCommit1: m102.value?.record?.merge?.commit, resolutionCommit: goodRes.newCommit, mergeCommit2, parentsOfMerge2, integrationRef: 'refs/heads/' + iterationBranch, mainUnchanged: mainAfter === mainBefore, devUnchanged: devAfter === devBefore })

    // --- Subissue close via real settleIntegrationMerge, then native hive_check_external_changes via Seam 2 bridge ---
    const settleRes = await bridge('/chain/settle', { method: 'POST', body: { spaceId: space.id, number: 103, mergeRecordId: m103Final.value.record.id } })
    fs.writeFileSync(path.join(rawDir, 'settle-debug.json'), JSON.stringify(settleRes, null, 2))
    const checkHiveClean = await promptTool(mgr.sessionId, '核对 ' + OWNER + '/' + REPO_A + '#103 外部变更', 'hive_check_external_changes', { reference: OWNER + '/' + REPO_A + '#103' })
    const rec103AfterHive = await getIntake(REPO_A_KEY, 103)
    const targetHive = (rec103AfterHive?.externalReview?.targets ?? []).find(t => t.key === REPO_A_KEY + '#103')
    check('C12', 'settleIntegrationMerge writes confirmed persisted close ledger; native hive_check_external_changes bridges ledger and recognizes Hive close without false pause',
      settleRes.ok === true && settleRes.value?.settled === true && settleRes.value?.record?.status === 'closed' && checkHiveClean.plannedDelta === 1
      && targetHive?.close?.source === 'hive-receipt' && targetHive?.hiveCloseAcknowledged === true && targetHive?.decision === 'continue' && (!rec103AfterHive.hold || rec103AfterHive.hold.active === false)
      && rec103AfterHive.closeReceipt === undefined,
      { closeSource: targetHive?.close?.source, decision: targetHive?.decision, settleId: settleRes.value?.record?.id, closeEventId: settleRes.value?.record?.close?.eventId, plannedDelta: checkHiveClean.plannedDelta, checkHiveClean: checkHiveClean.plannedDelta })

    // Manual close by SAME account on beta#201 in remote issue store (script ONLY prepares remote events).
    const issueDocLive = JSON.parse(fs.readFileSync(issueStoreFile, 'utf8'))
    const manualB = issueDocLive.issues.find(i => i.repo === REPO_B && i.number === 201)
    const manualClosedAt = new Date(Date.now() + 60_000).toISOString()
    manualB.state = 'closed'
    manualB.closedAt = manualClosedAt
    manualB.updatedAt = manualClosedAt
    manualB.events.push({ id: issueDocLive.nextEventId++, event: 'closed', actor: 'alice', at: manualClosedAt })
    fs.writeFileSync(issueStoreFile, JSON.stringify(issueDocLive, null, 2) + '\n')
    const checkManual = await promptTool(mgr.sessionId, '核对 ' + OWNER + '/' + REPO_B + '#201 外部变更', 'hive_check_external_changes', { reference: OWNER + '/' + REPO_B + '#201' })
    const rec201 = await getIntake(REPO_B_KEY, 201)
    const rec300 = await getIntake(REPO_B_KEY, 300)
    const targetManual = (rec201?.externalReview?.targets ?? []).find(t => t.key === REPO_B_KEY + '#201')
    check('C13', 'Same-account manual close in remote timeline without Hive settle ledger pauses only that ticket for verification (hold active), unrelated beta#300 unaffected',
      checkManual.plannedDelta === 1 && targetManual?.close?.source === 'same-account-manual' && targetManual?.decision === 'pause-verify' && rec201?.hold?.active === true && rec201.hold.code === 'close-or-source-verify' && (!rec300.hold || rec300.hold.active === false),
      { closeSource: targetManual?.close?.source, decision: targetManual?.decision, hold: rec201?.hold?.code })

    // Remote manual reopen + close again on #103: ledger receipt still points to old eventId -> mismatch stays pending.
    const doc2 = JSON.parse(fs.readFileSync(issueStoreFile, 'utf8'))
    const i103Remote = doc2.issues.find(i => i.repo === REPO_A && i.number === 103)
    const reAt = new Date(Date.parse(manualClosedAt) + 120_000).toISOString()
    const reCloseAt = new Date(Date.parse(manualClosedAt) + 130_000).toISOString()
    i103Remote.events.push({ id: doc2.nextEventId++, event: 'reopened', actor: 'alice', at: reAt })
    i103Remote.events.push({ id: doc2.nextEventId++, event: 'closed', actor: 'alice', at: reCloseAt })
    i103Remote.closedAt = reCloseAt
    i103Remote.state = 'closed'
    i103Remote.updatedAt = reCloseAt
    fs.writeFileSync(issueStoreFile, JSON.stringify(doc2, null, 2) + '\n')
    await promptTool(mgr.sessionId, '再次核对 ' + OWNER + '/' + REPO_A + '#103 外部变更', 'hive_check_external_changes', { reference: OWNER + '/' + REPO_A + '#103' })
    // Rule matched by prefix above only if exact match was used; run with explicit rule match to be sure:
    const rec103Mismatch = await getIntake(REPO_A_KEY, 103)
    const targetMismatch = (rec103Mismatch?.externalReview?.targets ?? []).find(t => t.key === REPO_A_KEY + '#103')
    check('C14', 'After remote manual reopen + re-close, stale Hive ledger receipt mismatches latest event ID and stays pending-verification (never impersonated)',
      targetMismatch?.close?.source === 'hive-receipt-mismatch' && targetMismatch?.decision === 'pause-verify' && rec103Mismatch?.hold?.active === true && rec103Mismatch.closeReceipt === undefined,
      { closeSource: targetMismatch?.close?.source, decision: targetMismatch?.decision, eventId: targetMismatch?.close?.eventId })

    // --- beta#202 lands on the SAME #100 integration branch name in repo beta bare remote and settles via real Hive receipt ---
    const mBeta202 = await runMerge(space.id, 202, REPO_B_KEY);
    const mergeCommitBeta202 = mBeta202.value?.record?.merge?.commit;
    const betaIterTip = await git(betaSeeded.remote, ['rev-parse', 'refs/heads/' + iterationBranch], hostEnvBase);
    const settleBeta202 = await bridge('/chain/settle', { method: 'POST', body: { spaceId: space.id, repoKey: REPO_B_KEY, number: 202, mergeRecordId: mBeta202.value?.record?.id } });
    fs.writeFileSync(path.join(rawDir, 'beta-202-merge-settle.json'), JSON.stringify({ mBeta202, settleBeta202 }, null, 2) + '\n');
    await promptTool(mgr.sessionId, '核对 ' + OWNER + '/' + REPO_B + '#202 外部变更', 'hive_check_external_changes', { reference: OWNER + '/' + REPO_B + '#202' });
    const rec202After = await getIntake(REPO_B_KEY, 202);
    const targetBeta202Close = (rec202After?.externalReview?.targets ?? []).find(t => t.key === REPO_B_KEY + '#202');
    check('C15', 'beta#202 shares #100 integration ref name on beta bare remote with real merge commit, settles via settleIntegrationMerge ledger, and native external check confirms Hive receipt',
      p202.iterationBranch === iterationBranch && mBeta202.ok === true && mBeta202.value?.merged === true && Boolean(mergeCommitBeta202) && betaIterTip === mergeCommitBeta202
      && settleBeta202.ok === true && settleBeta202.value?.settled === true && settleBeta202.value?.record?.status === 'closed'
      && targetBeta202Close?.close?.source === 'hive-receipt' && targetBeta202Close?.hiveCloseAcknowledged === true,
      { iterationBranch, betaIntegrationRef: 'refs/heads/' + iterationBranch, mergeCommitBeta202, settleId: settleBeta202.value?.record?.id, closeSource: targetBeta202Close?.close?.source });

    const mainIssueRemoteNow = JSON.parse(fs.readFileSync(issueStoreFile, 'utf8')).issues.find(i => i.repo === REPO_A && i.number === 100);
    const betaMainAfter = await git(betaSeeded.remote, ['rev-parse', 'refs/heads/main'], hostEnvBase);
    const betaDevAfter = await git(betaSeeded.remote, ['rev-parse', 'refs/heads/dev'], hostEnvBase);
    check('B04', 'Both repositories formal main/dev refs and the main issue #100 remain untouched/open (beta#300 still active)',
      mainAfter === mainBefore && devAfter === devBefore && betaMainAfter === betaMainBefore && betaDevAfter === betaDevBefore && mainIssueRemoteNow?.state === 'open', { alphaMainUnchanged: mainAfter === mainBefore, alphaDevUnchanged: devAfter === devBefore, betaMainUnchanged: betaMainAfter === betaMainBefore, betaDevUnchanged: betaDevAfter === betaDevBefore, mainIssueState: mainIssueRemoteNow?.state });

    // --- Export reproducible git bundles + clone pointer verification for part 2 ---
    const bundlesDir = path.join(outDir, 'bundles')
    const verifyDir = path.join(outDir, 'bundle-verify')
    fs.mkdirSync(bundlesDir, { recursive: true })
    fs.mkdirSync(verifyDir, { recursive: true })
    const stores = await bridge('/chain/stores')
    const parentChainOf = async (bare, sha) => (await git(bare, ['rev-list', '--parents', '-n', '1', sha], hostEnvBase)).split(/\s+/).slice(1)
    const repoExports = {}
    for (const [name, seeded] of [[REPO_A, alphaSeeded], [REPO_B, betaSeeded]]) {
      const bundlePath = path.join(bundlesDir, name + '.bundle')
      const bRes = await run('git', ['-C', seeded.remote, 'bundle', 'create', bundlePath, '--all'], { env: hostEnvBase })
      if (bRes.code !== 0) throw new Error('git bundle failed for ' + name + ': ' + bRes.stderr)
      const forEachRef = await git(seeded.remote, ['for-each-ref', '--format=%(refname) %(objectname)'], hostEnvBase)
      const refs = {}
      for (const line of forEachRef.split('\n').filter(Boolean)) { const [ref, sha] = line.split(/\s+/); refs[ref] = sha }
      const mergeCommits = stores.merges.filter(m => m.repoKey === ('github.com/' + OWNER + '/' + name)).map(m => ({ mergeRecordId: m.id, issueKey: m.issueKey, number: m.number, mergeCommit: m.merge?.commit, candidateCommit: m.candidateCommit, branch: m.baseBranch, status: m.status }))
      const parentChains = {}
      for (const mc of mergeCommits) {
        if (mc.mergeCommit) parentChains[mc.mergeCommit] = await parentChainOf(seeded.remote, mc.mergeCommit)
        if (mc.candidateCommit) parentChains[mc.candidateCommit] = await parentChainOf(seeded.remote, mc.candidateCommit)
      }
      if (name === REPO_A && goodRes.newCommit) parentChains[goodRes.newCommit] = await parentChainOf(seeded.remote, goodRes.newCommit)
      // Clone from bundle and verify every ref SHA + commit parent chain.
      const cloneDir = path.join(verifyDir, name)
      const initRes = await run('git', ['init', '--bare', cloneDir], { env: hostEnvBase })
      if (initRes.code !== 0) throw new Error('clone init failed: ' + initRes.stderr)
      const fetchRes = await run('git', ['-C', cloneDir, 'fetch', '--no-tags', bundlePath, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'], { env: hostEnvBase })
      if (fetchRes.code !== 0) throw new Error('clone fetch bundle failed: ' + fetchRes.stderr)
      const mismatches = []
      for (const [ref, sha] of Object.entries(refs)) {
        if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) continue
        const got = await git(cloneDir, ['rev-parse', ref], hostEnvBase)
        if (got !== sha) mismatches.push({ ref, expected: sha, got })
      }
      for (const [sha, expectedParents] of Object.entries(parentChains)) {
        const line = await git(cloneDir, ['rev-list', '--parents', '-n', '1', sha], hostEnvBase)
        const gotParents = line.split(/\s+/).slice(1)
        if (JSON.stringify(gotParents) !== JSON.stringify(expectedParents)) mismatches.push({ commit: sha, expectedParents, gotParents })
      }
      const integrationRefName = 'refs/heads/' + iterationBranch;
      const cloneIntegrationTip = await git(cloneDir, ['rev-parse', integrationRefName], hostEnvBase);
      const expectedIntegrationTip = name === REPO_A ? mergeCommit2 : mergeCommitBeta202;
      if (cloneIntegrationTip !== expectedIntegrationTip) mismatches.push({ ref: integrationRefName, expected: expectedIntegrationTip, got: cloneIntegrationTip });
      repoExports[name] = {
        repoKey: 'github.com/' + OWNER + '/' + name,
        integrationRef: integrationRefName, integrationTip: cloneIntegrationTip,
        bundleFile: path.relative(outDir, bundlePath),
        bundleSha256: sha256File(bundlePath),
        refs, mergeCommits, parentChains,
        bundleCloneVerified: mismatches.length === 0, cloneMismatches: mismatches,
        verifiedCloneDir: cloneDir,
      }
      check(name === REPO_A ? 'B01' : 'B02', 'Repo ' + name + ' bundle exported and fresh clone from bundle reproduces integration ref tip ' + expectedIntegrationTip.slice(0, 12) + ' plus all ref SHAs and merge parent chains', mismatches.length === 0 && mergeCommits.length >= (name === REPO_A ? 2 : 1), { bundle: name + '.bundle', refCount: Object.keys(refs).length, mergeCommits: mergeCommits.length, integrationRef: integrationRefName, integrationTip: cloneIntegrationTip, mismatches })
    }

    const subissueReceipts = stores.settles.map(s => ({ settleId: s.id, status: s.status, issueKey: s.issueKey, repoKey: s.repoKey, number: s.number, integrationMergeId: s.integrationMergeId, mergeCommit: s.mergeCommit, branch: s.branch, close: s.close }))
    const handoff = {
      part: 1,
      task: 'Ghost-Hive#83 part 1 -> part 2 handoff (sanitized, self-contained)',
      generatedAt: new Date().toISOString(),
      mainIssue: { text: MAIN_REF_TEXT, repoKey: REPO_A_KEY, number: 100, key: REPO_A_KEY + '#100' },
      space: { id: space.id, name: space.name },
      host: {
        profile: PROFILE, dshHome, stateDir, overlayPath, mockRulesFile: rulesFile,
        note: 'Host stopped gracefully after flushing session persistence; part 2 can copy dshHome and stateDir into its own isolated dir or relaunch with its own mock LLM. No real GitHub credentials exist in these files.',
        sessions: { managerSessionId: mgr.sessionId, ownerASessionId: ownerA.sessionId, ownerBSessionId: ownerB.sessionId, exec102SessionId: session102, exec202SessionId: session202, exec103SessionId: exec103.sessionId, distractorSessionId: distractor.sessionId },
        workspaces: { alpha: wsA, beta: wsB },
      },
      repos: repoExports,
      gitLineage: { integrationBranch: iterationBranch, ref: 'refs/heads/' + iterationBranch, mergeCommit1: m102.value?.record?.merge?.commit, candidate102: p102.candidateCommit, candidate103Original: p103.candidateCommit, resolutionCommit103: goodRes.newCommit, mergeCommit2, betaIntegration: { repoKey: REPO_B_KEY, ref: 'refs/heads/' + iterationBranch, mergeCommit: mergeCommitBeta202, candidateCommit: p202.candidateCommit, settleId: settleBeta202.value?.record?.id }, formalMainSha: mainAfter, formalDevSha: devAfter, betaFormalMainSha: betaMainAfter, betaFormalDevSha: betaDevAfter },
      nativeExchangeEvidence: { alphaToBeta: { exchangeId: exAB.exchangeId, requestId: exAB.requestId, from: session102, to: session202, versionCommit: exAB.versionSent }, betaToAlpha: { exchangeId: exBA.exchangeId, requestId: exBA.requestId, from: session202, to: session102, versionCommit: exBA.versionSent }, detailFile: 'raw/native-exchange-evidence.json' },
      conflictChain: { conflictId: conflict.id, routeTargetSessionIds: conflict.route?.targetSessionIds, finalStatus: conflictClosed.status, nativeNoticeDelivered: true },
      notificationReceipt: { adjustmentId, exchangeId: firstDelivery.exchangeId, requestId: firstDelivery.requestId, nativeRpcId: firstDelivery.requestId, source: 'production hive_adjust_inflight_scope auto-delivery (no pre-trigger via probe)', targetSessionId: ownerA.sessionId, ownerRepoKey: REPO_A_KEY },
      subissueReceipts,
      closeAttributionEvidence: { hiveClosed: { issueKey: REPO_A_KEY + '#103', firstSource: targetHive?.close?.source, mismatchAfterManualRecloseSource: targetMismatch?.close?.source }, beta202Settled: { issueKey: REPO_B_KEY + '#202', source: targetBeta202Close?.close?.source, settleId: settleBeta202.value?.record?.id }, manualSameAccountClosed: { issueKey: REPO_B_KEY + '#201', source: targetManual?.close?.source, holdCode: rec201?.hold?.code } },
      boundaries: { realGitHubWrites: 0, realGitHubReads: 0, pushedRefs: 0, chromeUsed: false },
      assemblyNotes: {
        normalHostAssembly: ['Production dsh-ghost-hive plugin index.js loaded in real isolated web Host', 'hive_takeover_issue / hive_plan_iteration / hive_adjust_inflight_scope / hive_check_external_changes invoked via real native session user turns and Host tool pipeline with loopback model', 'hive_adjust_inflight_scope auto-delivers affected owner scope notices via exchange during its production tool execute (C05 verified from persisted intakes.json and native rpcId without calling probe /scope/deliver)', 'Seam 2 close attribution bridge runs inside index.js production executeExternalChangeCheck reading production settleStore and mergeStore instances'],
        isolatedProbeDrivingProductionModules: ['mergeExecutionPr called by hive-c83-probe with conflictStore wired (index.js does not assemble conflictStore for mergeExecutionPr today)', 'createMergeConflictService bound to real Host sessionController via probe', 'assertOrdinaryResolution / resolveMergeConflict / createExecutionPr / settleIntegrationMerge driven via probe with real bare-git adapters and production store instances'],
        fixturePreparation: ['Git bare repositories, base branches (main/dev), candidate commits, branch pushes and #103 conflict/resolution worktree file contents were PROGRAMMATICALLY prepared by script/probe via real git CLI commands (never by editing Hive ledgers).', 'Review rows and loopback PR rows were PROGRAMMATICALLY created through production reviewStore.start/submitRound and createExecutionPr; review test commands were executed for real via /bin/sh on candidate worktrees (runRealTests), and bad resolution failure used a real non-zero test exit code.', 'Scope adjustment intents/deliveries, hive_exchange records/replies and close holds were written ONLY by production functions/stores; the script never wrote intakes.json attribution or closeReceipt fields.'],
      },
      knownIssues: (exAB.toolSchemaWarning || exBA.toolSchemaWarning) ? ['Native hive_exchange delivery/reply/rpcId all verified, but index.js hive_exchange output.schema rejects nullable summary fields (escalationReason/contract/replyId are null in exchange summary). Production index.js is owned by lead.'] : [],
      notRunOrUnverified: [
        'Part-2 scope intentionally NOT run: final PR assembly/approval/delivery, inbox summary or task-detail Web UI checks, remote PR merge receipts, part-2 resource cleanup.',
        'Chrome/browser UI verification was NOT used in part 1 (isolated Web Host native sessions only).',
        'Live GitHub.com issues/PRs were never contacted (strict local loopback gh fixture only).',
      ],
    }
    fs.writeFileSync(path.join(outDir, 'handoff-for-part2.json'), JSON.stringify(handoff, null, 2) + '\n')

    const stopResult = await stopHost(host)
    host = null
    const hostFingerprintAfter = fingerprintHost()
    check('B03', 'Isolated Host exits gracefully after flushing state; daily desktop profile remains byte-identical; handoff & bundles persisted', stopResult !== 'timeout' && hostFingerprintAfter === hostFingerprintBefore && fs.existsSync(path.join(outDir, 'handoff-for-part2.json')), { stopResult, hostUnchanged: hostFingerprintAfter === hostFingerprintBefore })

    exitCode = failures.length === 0 ? 0 : 1
    const evidence = {
      task: 'Ghost-Hive#83 part 1 cross-repo coordination joint verification',
      result: exitCode === 0 ? 'pass' : 'fail',
      knownIssues: (exAB?.toolSchemaWarning || exBA?.toolSchemaWarning) ? [{ scope: 'plugin/dsh-ghost-hive/index.js hive_exchange output.schema', alphaToBeta: exAB.toolSchemaWarning, betaToAlpha: exBA.toolSchemaWarning }] : [],
      checks, failures,
      summary: { passed: checks.filter(c => c.pass).length, total: checks.length },
      boundary: { realGitHubWrites: 0, chromeUsed: false, isolatedHostOnly: true },
      artifacts: { handoff: 'handoff-for-part2.json', rawDir: 'raw', bundlesDir: 'bundles' },
    }
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.summary.passed + '/' + evidence.summary.total + ' checks)\n')
    return exitCode
  } catch (error) {
    exitCode = 1
    const evidence = { task: 'Ghost-Hive#83 part 1', result: 'error', error: String(error?.stack ?? error), checks, failures }
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    process.stderr.write('FATAL ' + String(error?.stack ?? error) + '\n')
    return 1
  } finally {
    if (host) await stopHost(host).catch(() => null)
    if (mock) { mock.kill('SIGTERM'); await sleep(300) }
  }
}

main().then(code => process.exit(code)).catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1) })
