#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #33 (T27): evidence-bound iteration
// planning plus owner handoff through the real #31 consult machinery.
// Real DSH 0.3.0-rc.4 Host, real native sessions/workspaces/tool pipeline/durable stores;
// only the GitHub CLI and the model route are deterministic local fixtures.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { businessChangeId, itemContentHash } from '../plugin/dsh-ghost-hive/lib/coordinate.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-coordinate-e2e'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

async function waitUntil(label, fn, timeoutMs = 25_000, intervalMs = 350) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${last ? ': ' + last.message : ''}`)
}

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function makeRepo(dir, remote) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)} fixture\n`)
  for (const args of [['add', 'README.md'], ['commit', '-qm', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', 'alice'])
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  await run('git', ['-C', dir, 'add', '.ghswitch'])
  await run('git', ['-C', dir, 'commit', '-qm', 'fixture ghswitch'])
  const profile = path.join(path.dirname(path.dirname(dir)), 'gh-profiles', 'alice')
  fs.mkdirSync(profile, { recursive: true })
  const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
  await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) entries.push(`${path.relative(root, full)}\0${sha256File(full)}`)
    }
  }
  walk(root)
  return sha256(entries.join('\n'))
}

function fingerprintHost() {
  const desktop = path.join(os.homedir(), '.dsh/profiles/desktop')
  return {
    dshPackage: hashTree(INSTALL_DIR),
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(f => fs.existsSync(path.join(desktop, f))).map(f => sha256File(path.join(desktop, f))),
  }
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-coordinate', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { out += c.toString(); fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c.toString(); fs.appendFileSync(logPath, c) })
  let url = null
  await waitUntil(`host ${label}`, async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out}\n${err}`)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 35_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}
async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

function writeBridgePlugin(bridgeDir) {
  fs.mkdirSync(bridgeDir, { recursive: true })
  fs.writeFileSync(path.join(bridgeDir, 'package.json'), JSON.stringify({ name: 'hive-test-bridge', version: '1.0.0', type: 'module', main: 'index.js' }, null, 2) + '\n')
  const bridgeSource = [
    "export const name = 'hive-test-bridge'",
    "export const inject = ['sessionController', 'sessionPersistence', 'webServer', 'workspaceController', 'workspaceRegistry']",
    'const deadline = ms => AbortSignal.timeout(ms)',
    "const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }",
    'const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString("utf8"); return text.trim() ? JSON.parse(text) : {} }',
    'export function apply(ctx) {',
    '  const unregister = ctx.webServer.register({',
    "    kind: 'prefix',",
    "    path: '/hive-test',",
    '    handler: async (req, res) => {',
    '      try {',
    "        const url = new URL(req.url ?? '/', 'http://localhost')",
    "        const route = url.pathname.slice('/hive-test'.length)",
    "        if (route === '/create' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    '          const value = await ctx.sessionController.create({ workspaceId: body.workspaceId }, deadline(30000))',
    '          json(res, 200, { sessionId: value.sessionId ?? value.session?.id, value })',
    "        } else if (route === '/prompt' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    "          const value = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30000))",
    '          await ctx.sessionPersistence.flush()',
    '          json(res, 200, { value })',
    "        } else if (route === '/wait' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    '          const timeoutMs = body.timeoutMs ?? 60000',
    '          const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000))',
    '          json(res, 200, { value })',
    "        } else if (route === '/page' && req.method === 'GET') {",
    "          const sessionId = url.searchParams.get('sessionId')",
    '          const value = await ctx.sessionController.page({ address: { kind: "session", sessionId }, maxMessages: 300 }, deadline(30000))',
    '          json(res, 200, { value })',
    "        } else if (route === '/workspace' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    '          const value = await ctx.workspaceController.create({ path: body.path })',
    '          json(res, 200, { workspaceId: value.workspace?.workspaceId ?? value.workspaceId, value })',
    "        } else if (route === '/membership' && req.method === 'GET') {",
    '          const sessions = await ctx.sessionController.list({}, deadline(10000))',
    '          json(res, 200, { workspaces: ctx.workspaceRegistry.list().map(w => ({ id: w.id, path: w.path, title: w.title, sessionIds: w.sessionIds })), sessions: sessions.items ?? [] })',
    '        } else {',
    '          res.writeHead(404)',
    '          res.end()',
    '        }',
    '      } catch (error) {',
    '        json(res, 500, { error: String(error?.stack ?? error) })',
    '      }',
    '    },',
    '  })',
    '  ctx.effect(() => () => { unregister?.() })',
    '}',
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(bridgeDir, 'index.js'), bridgeSource)
}

function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { recursive: true }).filter(f => String(f).endsWith('.zstd')).map(String).sort()
}
function sessionText(dshHome, relFile) {
  return zlib.zstdDecompressSync(fs.readFileSync(path.join(dshHome, 'sessions', relFile))).toString('utf8')
}
async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-coordinate-e2e-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'hive-state')
  const coordDir = path.join(documents, 'deepseek-harness', 'hive-coord')
  const serviceDir = path.join(documents, 'deepseek-harness', 'service-alpha')
  const profileDir = path.join(dshHome, 'profiles/hive-coordinate')
  const overlayPath = path.join(temp, 'coordinate.overlay.yml')
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-coordinate',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  const fakeGhSource = fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-coordinate.mjs'), 'utf8').replace('__GH_LOG_PATH__', JSON.stringify(ghLog))
  fs.writeFileSync(fakeGh, fakeGhSource, { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null
  let exitCode = 1
  let evidence
  const spacesFile = path.join(stateDir, 'spaces.json')
  const intakesFile = path.join(stateDir, 'intakes.json')
  const consultsFile = path.join(stateDir, 'consults.json')

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()

    await makeRepo(coordDir, 'https://github.com/acme-org/hive-coord.git')
    await makeRepo(serviceDir, 'https://github.com/acme-org/service-alpha.git')
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      coordDir, serviceDir,
      issues: {
        'acme-org/hive-coord#101': 'business-change + blockedBy service-alpha#201 + resource/file declarations',
        'acme-org/hive-coord#102': 'major-technical + file overlap',
        'acme-org/service-alpha#201': 'shared resource db-migration',
        'acme-org/service-alpha#202': 'shared resource port-8080',
      },
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-coordinate', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-coordinate', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + install.stderr)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), install.stdout + '\n' + install.stderr, { mode: 0o600 })

    const bridgeDir = path.join(temp, 'hive-test-bridge')
    writeBridgePlugin(bridgeDir)
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', 'hive-coordinate', 'add', bridgeDir], { cwd: temp, env: hostEnvBase })
    if (bridgeInstall.code !== 0) throw new Error('bridge plugin add failed: ' + bridgeInstall.stdout + bridgeInstall.stderr)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_WORKSPACE_PATHS: JSON.stringify({ coord: coordDir, service: serviceDir, alpha: coordDir }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-coordinate-mock"',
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
      '    - id: llm-pi-ai-hive-coordinate-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-coordinate-mock"',
      '        displayName: "Hive Coordinate Mock"',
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
      '    - id: hive-test-bridge',
      '      name: "hive-test-bridge"',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    const webPort1 = await getFreePort()
    host1 = await startHost({ label: '1', cwd: coordDir, overlayPath, port: webPort1, hostEnv, rawDir })
    check('E01', 'Isolated DSH Host starts with the production bundle', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const hostToken = new URL(host1.url).searchParams.get('token')
    const launchResponse = await fetch('http://127.0.0.1:' + webPort1 + '/?token=' + encodeURIComponent(hostToken), { redirect: 'manual' })
    const sessionCookie = (launchResponse.headers.getSetCookie?.()[0] ?? launchResponse.headers.get('set-cookie') ?? '').split(';')[0]
    const bridge = async (route, options = {}) => {
      const response = await fetch('http://127.0.0.1:' + webPort1 + '/hive-test' + route, {
        method: options.method ?? 'GET',
        headers: { cookie: sessionCookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
        body: options.body ? JSON.stringify(options.body) : undefined,
      })
      const bodyText = await response.text()
      if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + bodyText)
      return JSON.parse(bodyText)
    }
    const promptSession = async (sessionId, promptText) => {
      await bridge('/prompt', { method: 'POST', body: { sessionId, text: promptText } })
      await bridge('/wait', { method: 'POST', body: { sessionId, timeoutMs: 120000 } })
    }
    const pageText = async sessionId => JSON.stringify((await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value)

    const coordWs = (await bridge('/workspace', { method: 'POST', body: { path: coordDir } })).workspaceId
    const serviceWs = (await bridge('/workspace', { method: 'POST', body: { path: serviceDir } })).workspaceId
    const coordSession = (await bridge('/create', { method: 'POST', body: { workspaceId: coordWs } })).sessionId

    await promptSession(coordSession, 'HIVE-COORD-CREATE-SPACE 创建迭代协调演示空间')
    await promptSession(coordSession, 'HIVE-COORD-ENABLE 指定协调仓')
    await promptSession(coordSession, 'HIVE-COORD-BIND 绑定业务仓')
    const space = JSON.parse(fs.readFileSync(spacesFile, 'utf8')).spaces[0]
    const canonical = dir => { try { return fs.realpathSync(dir) } catch { return dir } }
    check('E02', 'multi-repo space with a real coordination repo and a real business repo is bound',
      Boolean(space) && space.multiRepoMode && space.coordinationRepo.workspacePath === canonical(coordDir) && space.businessRepos[0]?.workspacePath === canonical(serviceDir)
        && space.coordinationRepo.owner.sessionId === null && space.businessRepos[0].owner.sessionId === null,
      { spaceId: space?.id, coordinationRepo: space?.coordinationRepo?.workspacePath, businessRepos: space?.businessRepos?.map(item => item.workspacePath), ownerSessions: [space?.coordinationRepo?.owner?.sessionId, space?.businessRepos?.[0]?.owner?.sessionId] })

    await promptSession(coordSession, '接管 acme-org/hive-coord#101 并开工')
    const intake = JSON.parse(fs.readFileSync(intakesFile, 'utf8')).intakes.find(item => item.number === 101)
    check('E03', 'Direct takeover registers the start intent and the coordination main session (#19 record)',
      Boolean(intake) && intake.mainSessionId === coordSession && intake.startIntent.requested === true,
      { mainSessionId: intake?.mainSessionId, startRequested: intake?.startIntent?.requested, sessionId: coordSession })

    await promptSession(coordSession, 'HIVE-COORD-PLAN-DISCUSS 这批工单风险大吗？')
    const discussPage = await pageText(coordSession)
    const ledgerBeforeStart = fs.existsSync(consultsFile) ? JSON.parse(fs.readFileSync(consultsFile, 'utf8')) : { consults: {} }
    check('E04', 'A user question without any authorization evidence produces a read-only discussion plan: no start, no confirmation, no wake',
      discussPage.includes('read-only-discussion') && discussPage.includes('只读讨论') && discussPage.includes('已开工=false')
        && Object.keys(ledgerBeforeStart.consults ?? {}).length === 0 && listSessionFiles(dshHome).length === 1,
      { pageTail: discussPage.slice(-900), sessionCount: listSessionFiles(dshHome).length })

    // Confirmation IDs are content-bound: derive the exact IDs from the same fixture shape the gh stub serves.
    const coord101Fixture = {
      number: 101, title: '结算接口扩展', state: 'OPEN',
      labels: ['business-change'],
      bodyExcerpt: ['业务变更: 结算接口增加退款字段', '互斥资源: db-migration', '涉及文件: src/api.ts'].join('\n'),
      blockedBy: [{ key: 'github.com/acme-org/service-alpha#201' }],
    }
    const changeId1 = businessChangeId('github.com/acme-org/hive-coord#101', 1, itemContentHash(coord101Fixture))
    const changeId2 = businessChangeId('github.com/acme-org/hive-coord#101', 2, itemContentHash(coord101Fixture))
    await promptSession(coordSession, 'HIVE-COORD-PLAN-START 制定迭代计划：acme-org/hive-coord#101 acme-org/hive-coord#102 acme-org/service-alpha#201 acme-org/service-alpha#202，并开工，协商，确认业务变更 ' + changeId1 + ' ' + changeId2)
    await waitUntil('both owner replies routed', () => {
      if (!fs.existsSync(consultsFile)) return null
      const ledger = JSON.parse(fs.readFileSync(consultsFile, 'utf8'))
      const replies = Object.values(ledger.replies ?? {})
      return replies.length >= 2 && replies.every(item => item.routed === true) ? ledger : null
    }, 60_000)
    const startPage = await pageText(coordSession)
    const ledger = JSON.parse(fs.readFileSync(consultsFile, 'utf8'))
    const consults = Object.values(ledger.consults ?? {})
    const replies = Object.values(ledger.replies ?? {})
    const spaceAfter = JSON.parse(fs.readFileSync(spacesFile, 'utf8')).spaces[0]
    check('E05', 'The user-authorized plan is ready-for-dispatch, started, with the exact business change confirmed by the user',
      startPage.includes('ready-for-dispatch') && startPage.includes('授权依据：当前用户直接指令') && startPage.includes('已开工=true')
        && startPage.includes('已由用户确认') && startPage.includes('已派单=false'),
      { pageTail: startPage.slice(-1200) })
    check('E06', 'Each participating repository was consulted exactly once through its registered owner workspace; no per-issue wake',
      consults.length === 2 && consults.every(item => item.delivered === true && item.fromLabel === '空间总管')
        && new Set(consults.map(item => item.repositoryWorkspaceId)).size === 2
        && spaceAfter.coordinationRepo.owner.sessionId !== null && spaceAfter.businessRepos[0].owner.sessionId !== null
        && listSessionFiles(dshHome).length === 3,
      { consultIds: consults.map(item => item.consultId), workspaces: consults.map(item => item.repositoryWorkspaceId), ownerSessions: [spaceAfter.coordinationRepo.owner.sessionId, spaceAfter.businessRepos[0].owner.sessionId], sessionCount: listSessionFiles(dshHome).length })
    check('E07', 'Both owners answered and each reply was routed back only to the coordination main session',
      replies.length === 2 && replies.every(item => item.routed === true && item.toSessionId === coordSession)
        && replies.every(item => consults.some(consultItem => consultItem.consultId === item.consultId && consultItem.ownerSessionId === item.fromSessionId)),
      { replies: replies.map(item => ({ consultId: item.consultId, toSessionId: item.toSessionId, routed: item.routed })) })

    await promptSession(coordSession, 'HIVE-COORD-PLAN-REPEAT 制定迭代计划：acme-org/hive-coord#101 acme-org/hive-coord#102 acme-org/service-alpha#201 acme-org/service-alpha#202，协商，确认业务变更 ' + changeId1 + ' ' + changeId2)
    const ledgerAfterRepeat = JSON.parse(fs.readFileSync(consultsFile, 'utf8'))
    check('E08', 'A repeated plan reuses the same handoff: consult count, consult IDs and owner sessions stay unchanged',
      Object.keys(ledgerAfterRepeat.consults).length === 2 && listSessionFiles(dshHome).length === 3
        && Object.keys(ledgerAfterRepeat.consults).every(id => id.startsWith('plan:')) && Object.keys(ledgerAfterRepeat.replies).length === 2,
      { consultIds: Object.keys(ledgerAfterRepeat.consults), sessionCount: listSessionFiles(dshHome).length })

    await promptSession(coordSession, 'HIVE-COORD-PLAN-REGISTERED 重新制定这批迭代计划')
    const registeredPage = await pageText(coordSession)
    check('E09', 'The registered #19 start intent alone marks the plan started without a new user command; the unconfirmed business change still blocks dispatch',
      registeredPage.includes('授权依据：已登记接管授权') && registeredPage.includes('已开工=true') && registeredPage.includes('blocked-user-confirmation'),
      { pageTail: registeredPage.slice(-1200) })

    // Adversarial plain messages with registered evidence present: negation and condition
    // must not confirm, hand off, start, or wake anyone; discussion stays read-only.
    for (const text of [
      'HIVE-COORD-PLAN-NEGATED 先不要确认 ' + changeId1 + '，也不要交接。',
      'HIVE-COORD-PLAN-CONDITIONAL 如果批准 ' + changeId1 + '，再交接。',
      'HIVE-COORD-PLAN-NEGATED 是否批准 ' + changeId1 + '？',
      'HIVE-COORD-PLAN-CONDITIONAL 甲说 确认 ' + changeId1 + '。',
    ]) {
      await promptSession(coordSession, text)
    }
    const adversarialPage = await pageText(coordSession)
    const lastRender = adversarialPage.slice(-4000)
    const ledgerAfterAdversarial = JSON.parse(fs.readFileSync(consultsFile, 'utf8'))
    check('E09b', 'Negated and conditional plain messages change nothing: no confirmation, no handoff, no new start beyond the registered one, zero new wakes',
      lastRender.includes('blocked-user-confirmation') && lastRender.includes('已开工=true') && !lastRender.includes('已由用户确认')
        && Object.keys(ledgerAfterAdversarial.consults).length === 2 && Object.keys(ledgerAfterAdversarial.replies).length === 2
        && listSessionFiles(dshHome).length === 3,
      { consultCount: Object.keys(ledgerAfterAdversarial.consults).length, sessionCount: listSessionFiles(dshHome).length, pageTail: adversarialPage.slice(-600),
        flags: { blocked: lastRender.includes('blocked-user-confirmation'), started: lastRender.includes('已开工=true'), confirmed: lastRender.includes('已由用户确认') } })

    const membership = await bridge('/membership')
    fs.writeFileSync(path.join(rawDir, 'workspace-membership.json'), JSON.stringify(membership, null, 2) + '\n')
    const ownerSessions = [spaceAfter.coordinationRepo.owner.sessionId, spaceAfter.businessRepos[0].owner.sessionId]
    const ownerReadOnly = ownerSessions.map(id => {
      const file = listSessionFiles(dshHome).find(f => sessionText(dshHome, f).includes('"id":"' + id + '"'))
      return file ? sessionText(dshHome, file).includes('"preset":"read-only"') : false
    })
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    const ghReadOnly = ghCalls.length > 0 && ghCalls.every(call => !call.hasGhToken
      && (call.args.join(' ') === 'api --hostname github.com user --jq .login' || (call.args[0] === 'issue' && call.args[1] === 'view')))
    check('E10', 'No execution session exists; owner sessions keep the host read-only preset; every gh call was a sanitized read-only call',
      membership.sessions.length === 3 && ownerReadOnly.every(Boolean) && ghReadOnly
        && ownerSessions.every(id => membership.workspaces.some(w => w.sessionIds.includes(id))),
      { sessionCount: membership.sessions.length, ownerReadOnly, ghCalls: ghCalls.length, ownerSessions })

    const stop1 = await stopHost(host1)
    host1 = null
    check('E11', 'Host exits gracefully on SIGTERM', stop1.code === 0, stop1)
    const hostFingerprintAfter = fingerprintHost()
    check('E12', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), { same: JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter) })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.coordinate-e2e-evidence.v1',
      task: 'Ghost-Hive#33 · T27',
      runId, cliVersion,
      result: exitCode === 0 ? 'pass' : 'fail',
      checks, failures,
      spaceId: space?.id,
      coordSession,
      consults: Object.fromEntries(Object.entries(ledgerAfterRepeat.consults).map(([id, item]) => [id, { ownerSessionId: item.ownerSessionId, delivered: item.delivered, repositoryWorkspaceId: item.repositoryWorkspaceId }])),
    }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.coordinate-e2e-evidence.v1', task: 'Ghost-Hive#33 · T27', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await new Promise(r => mock.once('exit', r)) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS' : 'FAIL') + ' ' + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n')
  return exitCode
}

process.exitCode = await main()
