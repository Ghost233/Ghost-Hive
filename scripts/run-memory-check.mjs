// T26b / #72 cross-session memory E2E: fresh isolated OpenViking (api_key mode)
// + fresh isolated DSH Hosts on random loopback ports + headless native sessions
// via sessionController (NO Chrome / NO browser).
// Model replies are deterministic and echo only markers that actually reached
// context/tool results, so marker assertions prove scope and degradation.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const NODE = process.execPath
const RESOURCES = '/Applications/Ghost DSH Station.app/Contents/Resources'
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const CLI = path.join(INSTALL_DIR, 'lib/bin.js')
const OV_BIN = process.env.OPENVIKING_SERVER_BIN ?? 'openviking-server'
const REPO = path.resolve(import.meta.dirname, '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const DRIVER_DIR = path.join(REPO, 'scripts/fixtures/driver-plugin')
const MODEL_SCRIPT = path.join(REPO, 'scripts/fixtures/memory-e2e-model.mjs')
const MEM_PLUGIN_DIR = path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/@openviking/dsh-memory-plugin')
const PROFILE = 'hive-memory'

const args = process.argv.slice(2)
function argOf(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const outDir = argOf('--out') ? path.resolve(argOf('--out')) : fs.mkdtempSync('/tmp/hive-memory-evidence-')
if (fs.existsSync(outDir) && (!fs.lstatSync(outDir).isDirectory() || fs.readdirSync(outDir).length)) {
  throw new Error('Choose a new or empty memory evidence directory: ' + outDir)
}
const rawDir = path.join(outDir, 'raw')
fs.mkdirSync(rawDir, { recursive: true })

const sleep = ms => new Promise(r => setTimeout(r, ms))
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')
const sha256File = f => sha256(fs.readFileSync(f))
function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      if (name === 'node_modules') continue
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
  const dailyOv = path.join(os.homedir(), '.openviking')
  const ovFiles = fs.existsSync(dailyOv) ? fs.readdirSync(dailyOv).filter(f => f.endsWith('.json') || f.endsWith('.conf')).map(f => ({ f, h: sha256File(path.join(dailyOv, f)) })) : []
  return {
    dshPackage: hashTree(INSTALL_DIR),
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(f => fs.existsSync(path.join(desktop, f))).map(f => sha256File(path.join(desktop, f))),
    dailyOpenVikingConfigs: ovFiles,
    officialMemoryPluginTree: fs.existsSync(MEM_PLUGIN_DIR) ? hashTree(MEM_PLUGIN_DIR) : null,
  }
}

async function run(cmd, cmdArgs, opts = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, cmdArgs, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', c => { out += c })
    child.stderr.on('data', c => { err += c })
    child.on('close', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }))
  })
}
async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}
async function waitUntil(label, fn, timeoutMs = 45_000, interval = 250) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v } catch (e) { lastErr = e }
    await sleep(interval)
  }
  throw new Error(`waitUntil timed out: ${label}${lastErr ? ' lastError=' + lastErr.message : ''}`)
}
async function tcpClosed(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port })
    s.once('connect', () => { s.destroy(); resolve(false) })
    s.once('error', () => resolve(true))
  })
}
async function httpJson(url, { method = 'GET', headers = {}, body, timeoutMs = 20_000 } = {}) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json', ...headers } : headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 300) } }
  return { status: res.status, ok: res.ok, json }
}

async function makeRepo(dir, remoteUrl, freshMarker, cacheTitle) {
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.openviking'), { recursive: true })
  for (const a of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...a]); if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${cacheTitle}\n`)
  fs.writeFileSync(path.join(dir, 'docs/cache.md'), `当前缓存结论：${freshMarker}（来源 docs/cache.md）。本仓库采用空间级隔离策略，缓存与记忆按空间隔离，不信共享用户根。\n`)
  fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
  fs.writeFileSync(path.join(dir, '.openviking/config.local.json'), JSON.stringify({ version: 1, peer: { id: 'decoy-shared-peer' }, recall: { enabled: true, peer_scope: 'all' } }, null, 2))
  for (const a of [['add', 'README.md', 'docs/cache.md', '.ghswitch'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remoteUrl], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) {
    const r = await run('git', ['-C', dir, ...a]); if (r.code !== 0) throw new Error(r.stderr)
  }
  return { head: (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() }
}

function redactSecrets(text, secrets) {
  let s = String(text ?? '').replace(/token=[^\s)]+/g, 'token=<redacted>')
  for (const sec of secrets.filter(Boolean)) s = s.split(sec).join('<redacted-secret>')
  return s
}
function writeRaw(name, value, secrets = []) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'
  fs.writeFileSync(path.join(rawDir, name), redactSecrets(raw, secrets), { mode: 0o600 })
}

const markers = {
  OWN_A: 'T72-OWN-A1',
  OLD_A: 'T72-OLD-A1',
  FRESH_A: 'T72-FRESH-A1',
  OWN_B: 'T72-OWN-B1',
  OLD_B: 'T72-OLD-B1',
  FRESH_B: 'T72-FRESH-B1',
  ROOT_A: 'T72-ROOT-BAIT-A1',
  ROOT_B: 'T72-ROOT-BAIT-B1',
  SIB_A: 'T72-SIB-BAIT-A1',
  OTHER_EXT: 'T72-EXT-BAIT-1',
}

function listSessionFiles(dshHome) {
  const base = path.join(dshHome, 'sessions')
  if (!fs.existsSync(base)) return []
  const out = []
  const walk = d => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith('.zstd')) out.push(p) } }
  walk(base)
  return out
}
function ownerTurnModelAudit(dshHome, ownerSessionId, startMs, endMs) {
  // Fallback info from on-disk session logs; primary audit is the model log.
  return { sessionFiles: listSessionFiles(dshHome).length, ownerSessionId, startMs, endMs }
}

async function startFixtureModel({ temp, logFile, readyFile }) {
  const key = 'mock-key-' + crypto.randomBytes(16).toString('hex')
  const child = spawn(NODE, [MODEL_SCRIPT, '--port', '0', '--ready-file', readyFile, '--log', logFile], {
    env: { PATH: process.env.PATH, HOME: temp, T26B_MARKERS: JSON.stringify(markers), HIVE_MOCK_KEY: key },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', c => { log += c })
  child.stderr.on('data', c => { log += c })
  const info = await waitUntil('fixture model ready', () => { try { return JSON.parse(fs.readFileSync(readyFile, 'utf8')) } catch { return null } })
  return { child, port: info.port, url: `http://127.0.0.1:${info.port}`, key, logPath: logFile }
}

async function startOpenViking({ name, temp, model, authMode, existingDir, existingPort }) {
  const dir = existingDir ?? path.join(temp, `ov-${name}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const rootKey = authMode === 'api_key' ? 'ov-root-' + crypto.randomBytes(18).toString('hex') : ''
  const port = existingPort ?? await getFreePort()
  const confPath = path.join(dir, 'ov.conf')
  const conf = {
    server: { host: '127.0.0.1', port, root_api_key: rootKey || 'ov-root-trusted-unused', auth_mode: authMode },
    storage: { workspace: path.join(dir, 'data') },
    embedding: { dense: { provider: 'openai', model: 'probe-embed', api_base: `${model.url}/v1`, api_key: 'fixture', dimension: 128 } },
    vlm: { provider: 'openai', model: 'probe-vlm', api_base: `${model.url}/v1`, api_key: 'fixture' },
    retrieval: { enable_intent: false, apply_rerank_to_context: false },
  }
  fs.writeFileSync(confPath, JSON.stringify(conf, null, 2), { mode: 0o600 })
  const logPath = path.join(rawDir, `openviking-${name}.log`)
  const child = spawn(OV_BIN, ['--config', confPath, '--host', '127.0.0.1', '--port', String(port)], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: home, OPENVIKING_HOME: path.join(home, '.openviking'), TMPDIR: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = '', err = '', exited = null
  child.stdout.on('data', c => { out += c; fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c; fs.appendFileSync(logPath, c) })
  child.on('exit', (code, signal) => { exited = { code, signal } })
  const url = `http://127.0.0.1:${port}`
  await waitUntil(`OpenViking ${name} healthy`, async () => {
    if (exited) throw new Error(`ov exited ${JSON.stringify(exited)}: ${err.slice(-800)}`)
    try { const r = await httpJson(`${url}/health`, { timeoutMs: 2000 }); return r.json.healthy === true ? r.json : null } catch { return null }
  }, 60_000, 500)
  const inst = { name, child, url, port, rootKey, confPath, dir, getExited: () => exited, logPath, secrets: [rootKey].filter(Boolean) }
  inst.stop = async () => {
    if (!inst.getExited()) {
      child.kill('SIGTERM')
      const deadline = Date.now() + 15_000
      while (!inst.getExited() && Date.now() < deadline) await sleep(200)
      if (!inst.getExited()) child.kill('SIGKILL')
    }
    await waitUntil(`port ${port} closed`, () => tcpClosed(port), 10_000, 200)
    if (fs.existsSync(logPath)) fs.writeFileSync(logPath, redactSecrets(fs.readFileSync(logPath, 'utf8'), inst.secrets))
    return inst.getExited()
  }
  return inst
}

async function main() {
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-memory-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'hive-state')
  const wsADir = path.join(documents, 'ws-alpha')
  const wsBDir = path.join(documents, 'ws-beta')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const beforeHost = fingerprintHost()
  const cliVer = (await run(NODE, [CLI, '--version'], { cwd: temp })).stdout.trim()
  const ovVerRaw = (await run(OV_BIN, ['--version'], { cwd: temp })).stdout
  const ovVer = (ovVerRaw.match(/openviking-server\s+(\S+)/) ?? [])[1] ?? ovVerRaw.trim()
  const memoryPluginDir = path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/@openviking/dsh-memory-plugin')
  const memoryPluginVersion = JSON.parse(fs.readFileSync(path.join(memoryPluginDir, 'package.json'), 'utf8')).version

  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGh, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    `const log = ${JSON.stringify(ghLog)}`,
    'const args = process.argv.slice(2)',
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) }) + '\\n')",
    "if (args.includes('--show-token')) { process.stderr.write('token flag forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) { process.stdout.write('alice\\n') } else { process.stdout.write(JSON.stringify({ hosts: {} })) }",
  ].join('\n') + '\n', { mode: 0o755 })

  await makeRepo(wsADir, 'https://github.com/acme-org/service-alpha.git', markers.FRESH_A, 'alpha repo')
  await makeRepo(wsBDir, 'https://github.com/acme-org/service-beta.git', markers.FRESH_B, 'beta repo')

  const model = await startFixtureModel({ temp, logFile: path.join(temp, 'model-requests.jsonl'), readyFile: path.join(temp, 'model-ready.json') })
  let ov = await startOpenViking({ name: 'main', temp, model, authMode: 'api_key' })
  const ovUrl = ov.url
  const rootKey = ov.rootKey

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    HIVE_MOCK_KEY: model.key,
    OPENVIKING_URL: ovUrl,
    OPENVIKING_API_KEY: rootKey,
    OPENVIKING_AUTH_MODE: 'api_key',
    OPENVIKING_AUTO_CAPTURE: 'false',
  }

  const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
  if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
  const memPluginAdd = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', MEM_PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
  if (memPluginAdd.code !== 0) throw new Error('official memory plugin add failed: ' + memPluginAdd.stderr)
  const pluginAdd = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
  if (pluginAdd.code !== 0) throw new Error('plugin add failed: ' + pluginAdd.stdout + pluginAdd.stderr)
  const driverAdd = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', DRIVER_DIR], { cwd: temp, env: hostEnvBase })
  if (driverAdd.code !== 0) throw new Error('driver add failed: ' + driverAdd.stdout + driverAdd.stderr)
  writeRaw('plugin-install.log', `PLUGIN ADD\n${pluginAdd.stdout}\n${pluginAdd.stderr}\nDRIVER ADD\n${driverAdd.stdout}\n${driverAdd.stderr}`, [rootKey, model.key])

  const controlToken = 'drv-' + crypto.randomBytes(24).toString('hex')
  function makeOverlay(name, adapterConfig) {
    const p = path.join(temp, `${name}.overlay.yml`)
    const q = v => JSON.stringify(v)
    fs.writeFileSync(p, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-memory-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      `    documentsDirectory: ${q(documents)}`,
      '- id: dsh-ghost-hive',
      '  config:',
      `    stateDir: ${q(stateDir)}`,
      `    memoryAdapter: ${q(adapterConfig)}`,
      '- id: hive-memory-e2e-driver',
      '  config:',
      `    stateDir: ${q(stateDir)}`,
      `    controlToken: ${q(controlToken)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-memory-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-memory-mock"',
      '        displayName: "Hive Memory Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${q(`${model.url}/v1`)}`,
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })
    return p
  }

  const overlayMain = makeOverlay('main', { endpoint: ovUrl, adminKey: rootKey, scoreThreshold: 0.05 })
  const overlayDisabled = makeOverlay('adapter-disabled', { enabled: false, endpoint: ovUrl, adminKey: rootKey, scoreThreshold: 0.05 })

  async function startHost(label, overlayPath, envExtra = {}) {
    const port = await getFreePort()
    const logPath = path.join(temp, `host-${label}.log`)
    const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
      cwd: wsADir, env: { ...hostEnvBase, ...envExtra }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '', err = '', exitInfo = null
    const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
    child.stdout.on('data', c => { out += c; fs.appendFileSync(logPath, c) })
    child.stderr.on('data', c => { err += c; fs.appendFileSync(logPath, c) })
    const host = { label, child, port, logPath, getExit: () => exitInfo, url: `http://127.0.0.1:${port}`, pid: child.pid }
    await waitUntil(`host ${label} web ready`, async () => {
      if (exitInfo) throw new Error(`host ${label} exited ${JSON.stringify(exitInfo)}: ${err.slice(-1500)}`)
      return out.includes('dsh web:')
    }, 45_000, 300)
    host.driver = await waitUntil(`host ${label} driver ready`, async () => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'driver.json'), 'utf8'))
        if (d.pid !== child.pid) return null
        const r = await httpJson(`http://127.0.0.1:${d.port}/status`, { headers: { 'x-hive-driver-token': controlToken }, timeoutMs: 3000 })
        return r.ok ? { port: d.port, status: r.json } : null
      } catch { return null }
    }, 45_000, 400)
    host.drv = (p, body, timeoutMs = 150_000) => httpJson(`http://127.0.0.1:${host.driver.port}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-hive-driver-token': controlToken }, body, timeoutMs })
    host.drvPost = async (p, body, timeoutMs = 150_000) => { const r = await host.drv(p, body, timeoutMs); if (!r.ok) throw new Error(`driver ${p} HTTP ${r.status}: ${JSON.stringify(r.json).slice(0, 500)}`); return r.json }
    return host
  }
  async function stopHost(host) {
    if (host.getExit()) { fs.appendFileSync(host.logPath, '') ; return host.getExit() }
    host.child.kill('SIGTERM')
    const res = await Promise.race([new Promise(r => host.child.once('exit', (code, signal) => r({ code, signal }))), sleep(15_000).then(() => 'timeout')])
    if (res === 'timeout') { host.child.kill('SIGKILL'); await new Promise(r => host.child.once('exit', r)) }
    if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, redactSecrets(fs.readFileSync(host.logPath, 'utf8'), [rootKey, model.key, controlToken]), { mode: 0o600 })
    return host.getExit()
  }

  const timeline = []
  const checks = []
  const failures = []
  const check = (id, description, pass, detail = null) => {
    checks.push({ id, description, pass: Boolean(pass), detail })
    if (!pass) failures.push(id)
    console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${description}`)
  }

  let host1 = null, host2 = null, host3 = null, host4 = null, host5 = null, host6 = null, ovTrusted = null
  const evidence = { schema: 'ghost-hive-memory-e2e/2', runId, startedAt: new Date().toISOString(), mode: 'headless-native-driver (no Chrome)', versions: { dshCli: cliVer, openViking: ovVer, officialMemoryPlugin: memoryPluginVersion }, ports: { openVikingIsolated: ov.port, dailyOpenVikingPortReferencedOnly: 1933 } }

  try {
    host1 = await startHost('1', overlayMain)
    check('V01', 'Fresh isolated OpenViking (api_key mode) and Host 1 started on random loopback ports; official memory plugin mounted; OPENVIKING_URL points to isolated instance',
      host1.driver.status.memoryPluginServiceMounted === true && host1.driver.status.pid === host1.child.pid && hostEnvBase.OPENVIKING_URL === ovUrl && ov.port !== 1933,
      { ovUrl, ovPort: ov.port, host1Port: host1.port, host1Pid: host1.child.pid, cliVer, ovVer, memoryPluginVersion, memoryPluginServiceMounted: host1.driver.status.memoryPluginServiceMounted })

    const wsA = await host1.drvPost('/workspace', { path: wsADir, title: 'Alpha Workspace' })
    const wsB = await host1.drvPost('/workspace', { path: wsBDir, title: 'Beta Workspace' })
    const sCreateA = await host1.drvPost('/session', { workspaceId: wsA.id, title: 'Source A', prompt: 'SETUP_CREATE SpaceAlpha 空间A' })
    const spacesAfterCreateA = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    const spA0 = spacesAfterCreateA.find(s => s.name === 'SpaceAlpha 空间A')
    const bindA = await host1.drvPost('/prompt', { sessionId: sCreateA.sessionId, prompt: `SETUP_BIND ${spA0.id} ${wsADir}` })

    const sCreateB = await host1.drvPost('/session', { workspaceId: wsB.id, title: 'Source B', prompt: 'SETUP_CREATE SpaceBeta 空间B' })
    const spacesAfterCreateB = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    const spB0 = spacesAfterCreateB.find(s => s.name === 'SpaceBeta 空间B')
    const bindB = await host1.drvPost('/prompt', { sessionId: sCreateB.sessionId, prompt: `SETUP_BIND ${spB0.id} ${wsBDir}` })

    let store = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    let spaceA = store.spaces.find(s => s.id === spA0.id)
    let spaceB = store.spaces.find(s => s.id === spB0.id)
    const srcA = sCreateA.sessionId, srcB = sCreateB.sessionId
    check('M01', 'Two spaces A and B created and bound to distinct repos in the SAME Host via real tools; repo decoy .openviking/config.local.json present in both',
      Boolean(spaceA?.repo?.workspaceId === wsA.id && spaceB?.repo?.workspaceId === wsB.id) && spaceA.id !== spaceB.id,
      { spaceA: { id: spaceA.id, ownerSessionId: spaceA.repo.owner.sessionId }, spaceB: { id: spaceB.id, ownerSessionId: spaceB.repo.owner.sessionId }, bindA: bindA.turns.map(t => t.assistantText), bindB: bindB.turns.map(t => t.assistantText) })

    async function runConsult(host, srcSessionId, spaceId, consultId, question, { timeoutMs = 90_000 } = {}) {
      const evBefore = await host.drvPost('/events', { sessionId: srcSessionId })
      const beforeSeqs = new Set(evBefore.messages.map(m => m.seq))
      const promptRes = await host.drvPost('/prompt', { sessionId: srcSessionId, prompt: `CONSULT ${spaceId} ${consultId} ${question}`, timeoutMs })
      const w = await host.drvPost('/wait', { sessionId: srcSessionId, contains: `SOURCE-RECEIVED ${consultId}`, sinceSeq: promptRes.endSeq - 1, timeoutMs })
      const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
      const c = ledger.consults[consultId] ?? null
      const m = ledger.memory?.[spaceId] ?? {}
      const rec = c ? { ...c, verdict: c.memory?.verdict ?? m.verdict, policyMode: c.memory?.policyMode ?? m.policyMode, policyApplied: c.memory?.policyApplied ?? m.policyApplied, adapterRecall: c.memory?.adapterRecall ?? m.adapterRecall } : null
      const ownerEvents = rec?.ownerSessionId ? await host.drvPost('/events', { sessionId: rec.ownerSessionId }) : { messages: [] }
      const reqMsgs = ownerEvents.messages.filter(m => m.role === 'user' && m.text.includes('[HIVE-CONSULT-REQUEST]') && m.text.includes(consultId))
      const reqSeq = reqMsgs.at(-1)?.seq ?? 0
      const turnHives = ownerEvents.messages.filter(m => m.kind === 'hive-memory' && m.seq >= reqSeq)
      const ownerHives = turnHives
      const recentHives = turnHives.slice(-2)
      const allHiveSince = turnHives.map(m => m.text).join('\n')
      return { promptRes, wait: w, rec, ownerEvents, ownerHives, turnHives, recentHives, allHive: allHiveSince, ledger }
    }

    const warmA = await runConsult(host1, srcA, spaceA.id, 'consult-warmup-a', '缓存 隔离 策略 初次建立绑定')
    const warmB = await runConsult(host1, srcB, spaceB.id, 'consult-warmup-b', '缓存 隔离 策略 初次建立绑定')
    check('M02', 'Warm-up consultations in both spaces establish adapter-attested scope (space-scoped-adapter), adapterRecall=true, official plugin policy off',
      warmA.rec?.verdict === 'space-scoped-adapter' && warmA.rec?.adapterRecall === true && warmA.rec?.policyApplied === true && warmA.rec?.policyMode === 'off' &&
      warmB.rec?.verdict === 'space-scoped-adapter' && warmB.rec?.adapterRecall === true,
      { warmA: warmA.rec && { verdict: warmA.rec.verdict, adapterRecall: warmA.rec.adapterRecall, policyMode: warmA.rec.policyMode, policyApplied: warmA.rec.policyApplied, status: warmA.rec.status }, warmB: warmB.rec && { verdict: warmB.rec.verdict, adapterRecall: warmB.rec.adapterRecall, status: warmB.rec.status } })

    const freshSpacesAfterWarm = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    spaceA = freshSpacesAfterWarm.find(s => s.id === spaceA.id)
    spaceB = freshSpacesAfterWarm.find(s => s.id === spaceB.id)
    const bindingsRaw = JSON.parse(fs.readFileSync(path.join(stateDir, 'memory-bindings.json'), 'utf8'))
    const bA = bindingsRaw[spaceA.id], bB = bindingsRaw[spaceB.id]
    const fileMode = (fs.statSync(path.join(stateDir, 'memory-bindings.json')).mode & 0o777).toString(8)
    const bindingFileOutsideRepo = !path.resolve(stateDir).startsWith(path.resolve(REPO))
    const authH = (key, peer) => ({ authorization: `Bearer ${key}`, ...(peer ? { 'X-OpenViking-Actor-Peer': peer } : {}) })
    async function ovWrite(key, peer, uri, content) {
      const r = await httpJson(`${ovUrl}/api/v1/content/write`, { method: 'POST', headers: authH(key, peer), body: { uri, content, mode: 'replace', wait: true } })
      return { status: r.status, vector: r.json.result?.vector_status, uri }
    }
    const seeded = []
    seeded.push(await ovWrite(bA.apiKey, bA.peerId, `${bA.peerRootUri}/entities/own-a.md`, `缓存 隔离 策略 本空间自有历史记忆 ${markers.OWN_A}`))
    seeded.push(await ovWrite(bA.apiKey, bA.peerId, `${bA.peerRootUri}/entities/old-conclusion.md`, `历史旧结论 缓存 隔离 策略：${markers.OLD_A}，过去错误地认为各空间共享账号用户根记忆。`))
    seeded.push(await ovWrite(bB.apiKey, bB.peerId, `${bB.peerRootUri}/entities/own-b.md`, `缓存 隔离 策略 本空间自有历史记忆 ${markers.OWN_B}`))
    seeded.push(await ovWrite(bA.apiKey, null, `${bA.userRootMemoriesUri}/entities/root-bait.md`, `缓存 隔离 策略 共享用户根诱饵 ${markers.ROOT_A} 不应出现在本空间召回`))
    seeded.push(await ovWrite(bB.apiKey, null, `${bB.userRootMemoriesUri}/entities/root-bait.md`, `缓存 隔离 策略 共享用户根诱饵 ${markers.ROOT_B} 不应出现在 B 空间召回`))
    const sibPeerUri = `viking://user/${bA.userId}/peers/decoy-sibling-peer/memories/entities/sib-bait.md`
    seeded.push(await ovWrite(bA.apiKey, 'decoy-sibling-peer', sibPeerUri, `缓存 隔离 策略 同账号其他 peer 诱饵 ${markers.SIB_A} 不应跨 peer 泄露`))

    const extAcc = await httpJson(`${ovUrl}/api/v1/admin/accounts`, { method: 'POST', headers: authH(rootKey), body: { account_id: 'external-other-account', admin_user_id: 'external-admin', seed: crypto.randomBytes(8).toString('hex') } })
    const extKey = extAcc.json.result?.user_key
    const extAccInfo = await httpJson(`${ovUrl}/api/v1/admin/accounts/external-other-account/users?include_credentials=true`, { headers: authH(rootKey) })
    const extUserKey = extKey ?? (extAccInfo.json.result ?? []).find(u => u.api_key)?.api_key
    seeded.push(await ovWrite(extUserKey, null, 'viking://user/external-admin/memories/entities/ext-bait.md', `缓存 隔离 策略 外部无关账户记忆 ${markers.OTHER_EXT} 绝不可跨账户召回`))

    const qCommon = '缓存 隔离 策略 检索要点'
    const rawUnscoped = await httpJson(`${ovUrl}/api/v1/search/search`, { method: 'POST', headers: authH(bA.apiKey, bA.peerId), body: { query: qCommon, mode: 'context', purpose: 'coding', score_threshold: 0.05, max_tokens: 3000 } })
    const rawPeerScopeOnly = await httpJson(`${ovUrl}/api/v1/search/search`, { method: 'POST', headers: authH(bA.apiKey, bA.peerId), body: { query: qCommon, mode: 'context', purpose: 'coding', peer_scope: 'actor', score_threshold: 0.05, max_tokens: 3000 } })
    const adapterRecallDirect = await httpJson(`${ovUrl}/api/v1/search/search`, { method: 'POST', headers: authH(bA.apiKey, bA.peerId), body: { query: qCommon, mode: 'context', purpose: 'coding', peer_scope: 'actor', exclude_uris: [bA.userRootMemoriesUri], score_threshold: 0.05, max_tokens: 1400 } })
    const namesIn = (json) => { const t = (json.result?.entries ?? []).map(e => e.text ?? '').join('\n') + '\n' + (json.result?.rendered ?? ''); return Object.keys(markers).filter(k => t.includes(markers[k])) }
    const control = {
      seededAllComplete: seeded.every(s => s.status === 200 && s.vector === 'complete'),
      unscopedMarkers: namesIn(rawUnscoped.json),
      peerScopeActorOnlyMarkers: namesIn(rawPeerScopeOnly.json),
      adapterGuardedMarkers: namesIn(adapterRecallDirect.json),
      unscopedOrigins: (rawUnscoped.json.result?.entries ?? []).map(e => ({ uri: e.uri, origin: e.origin })),
      bindingsFileMode: fileMode,
      bindingFileOutsideRepo,
    }
    writeRaw('openviking-control-probes.json', control, [rootKey, bA.apiKey, bB.apiKey, extUserKey])
    check('M03', 'Markers really indexed in external OpenViking (no local store in Hive); control proves baits ARE visible without adapter guards: unscoped leaks user-root self and sibling peer, peer_scope=actor alone still leaks user root, adapter guard excludes both',
      control.seededAllComplete && control.unscopedMarkers.includes('ROOT_A') && control.unscopedMarkers.includes('SIB_A') &&
      control.peerScopeActorOnlyMarkers.includes('ROOT_A') &&
      control.adapterGuardedMarkers.includes('OWN_A') && !control.adapterGuardedMarkers.includes('ROOT_A') && !control.adapterGuardedMarkers.includes('SIB_A'),
      { seeded: seeded.map(s => ({ status: s.status, vector: s.vector })), unscopedMarkers: control.unscopedMarkers, peerScopeActorOnlyMarkers: control.peerScopeActorOnlyMarkers, adapterGuardedMarkers: control.adapterGuardedMarkers, bindingsFileMode: control.bindingsFileMode, bindingFileOutsideRepo })

    // Positive scoped recall in both spaces in the same Host.
    const cA = await runConsult(host1, srcA, spaceA.id, 'consult-own-a', qCommon + ' OWN_A')
    const hiveA = cA.turnHives.at(-1)?.text ?? ''
    // Find the hive-memory block injected for consult-own-a specifically: it is the last one before the answer, or latest for this turn.
    const hiveABlocks = cA.ownerHives.map(m => m.text)
    const blockForA = hiveABlocks.filter(t => t.includes(markers.OWN_A) || t.includes('count=')).at(-1) ?? ''
    const modelLogAll = () => fs.existsSync(model.logPath) ? fs.readFileSync(model.logPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const logsBeforeC = modelLogAll().length
    const cA2 = await runConsult(host1, srcA, spaceA.id, 'consult-own-a2', qCommon + ' 再次核对')
    const logsDuringC = modelLogAll().slice(logsBeforeC)
    const ctxA2 = cA2.ownerHives.at(-1)?.text ?? ''
    const ovLeakedToModel = logsDuringC.some(l => l.ovBlockCount > 0 || l.ovMarkers.length > 0)
    check('M04', 'Space A consult: adapter injects OWN_A into <hive-memory-context> with peer=binding.peerId (decoy repo peer.id ignored), excludes own_B, shared-root ROOT_A/ROOT_B, sibling-peer SIB_A and cross-account OTHER_EXT; consultation delivered back to source A',
      ctxA2.includes(markers.OWN_A) && !ctxA2.includes(markers.OWN_B) && !ctxA2.includes(markers.ROOT_A) && !ctxA2.includes(markers.ROOT_B) && !ctxA2.includes(markers.SIB_A) && !ctxA2.includes(markers.OTHER_EXT) &&
      ctxA2.includes(`peer="${bA.peerId}"`) && !ctxA2.includes('decoy-shared-peer') &&
      cA2.rec?.status === 'answered' && cA2.wait.ok && cA2.wait.text.includes('OWN_A'),
      { ctxA2Preview: ctxA2.slice(0, 500), recVerdict: cA2.rec?.verdict, policyMode: cA2.rec?.policyMode, policyApplied: cA2.rec?.policyApplied, status: cA2.rec?.status, sourceReceived: cA2.wait.text.slice(0, 300) })
    check('M05', 'Official memory plugin never injected <openviking-context> into Space A model calls (policy pinned off); model only saw <hive-memory-context> via adapter',
      !ovLeakedToModel && logsDuringC.some(l => l.hiveMarkers.includes('OWN_A')) && cA2.rec?.policyApplied === true && cA2.rec?.policyMode === 'off',
      { modelCalls: logsDuringC.length, hiveMarkersSeenByModel: [...new Set(logsDuringC.flatMap(l => l.hiveMarkers))], ovBlockCounts: logsDuringC.map(l => l.ovBlockCount) })

    const logsBeforeB = modelLogAll().length
    const cB = await runConsult(host1, srcB, spaceB.id, 'consult-own-b', qCommon + ' OWN_B')
    const ctxB = cB.ownerHives.at(-1)?.text ?? ''
    const logsDuringB = modelLogAll().slice(logsBeforeB)
    check('M06', 'Space B consult in the SAME Host is symmetric: recalls OWN_B, never Space A own/old memories, shared-root baits, sibling-peer bait, or external account bait; official plugin off',
      ctxB.includes(markers.OWN_B) && !ctxB.includes(markers.OWN_A) && !ctxB.includes(markers.OLD_A) && !ctxB.includes(markers.ROOT_B) && !ctxB.includes(markers.ROOT_A) && !ctxB.includes(markers.SIB_A) && !ctxB.includes(markers.OTHER_EXT) &&
      ctxB.includes(`peer="${bB.peerId}"`) && cB.rec?.verdict === 'space-scoped-adapter' && cB.rec?.status === 'answered' && cB.wait.text.includes('OWN_B') &&
      logsDuringB.every(l => l.ovBlockCount === 0),
      { ctxBPreview: ctxB.slice(0, 500), verdict: cB.rec?.verdict, status: cB.rec?.status })

    // Direct native owner prompt (no consult tool involved).
    const directA = await host1.drvPost('/prompt', { sessionId: spaceA.repo.owner.sessionId, prompt: `DIRECT_CHECK ${qCommon} direct-p1` })
    const directAText = directA.turns.at(-1)?.assistantText ?? ''
    const directAHive = (await host1.drvPost('/events', { sessionId: spaceA.repo.owner.sessionId })).messages.filter(m => m.kind === 'hive-memory').at(-1)?.text ?? ''
    check('M07', 'Direct native owner turn (without consult tool) also gets scoped adapter recall: OWN_A present, B/root/sibling baits absent',
      directAText.includes('ctx=present') && directAText.includes('OWN_A') && !directAText.includes('OWN_B') && !directAText.includes('ROOT_A') && directAHive.includes(markers.OWN_A) && !directAHive.includes(markers.ROOT_A) && !directAHive.includes(markers.OWN_B),
      { directReply: directAText, ctxPreview: directAHive.slice(0, 350) })

    // Scoped memory tool: session-bound, cannot be steered by caller-supplied scope.
    const toolOnSource = await host1.drvPost('/prompt', { sessionId: srcB, prompt: `TOOL_SEARCH ${qCommon} OWN_A` })
    const toolSourceText = (toolOnSource.toolResults ?? []).map(t => t.text).join('\n') + '\n' + (toolOnSource.turns.at(-1)?.assistantText ?? '')
    const toolOnOwnerB = await host1.drvPost('/prompt', { sessionId: spaceB.repo.owner.sessionId, prompt: `TOOL_SEARCH ${qCommon} OWN_A` })
    const toolOwnerBText = (toolOnOwnerB.toolResults ?? []).map(t => t.text).join('\n') + '\n' + (toolOnOwnerB.turns.at(-1)?.assistantText ?? '')
    check('M08', 'hive_space_memory_search derives scope from session only: non-owner source session refused; owner B tool returns OWN_B and never OWN_A even when asked for OWN_A',
      toolSourceText.includes('仅负责人原生会话') && toolOwnerBText.includes(markers.OWN_B) && !toolOwnerBText.includes(markers.OWN_A) && !toolOwnerBText.includes(markers.ROOT_B),
      { sourceToolResult: toolSourceText.slice(0, 300), ownerBToolResult: toolOwnerBText.slice(0, 600) })

    // #31 authorization preserved: workspace B source cannot consult space A.
    const crossAttempt = await host1.drvPost('/prompt', { sessionId: srcB, prompt: `CONSULT ${spaceA.id} consult-cross-forbidden 跨空间试探` })
    const crossToolText = (crossAttempt.toolResults ?? []).map(t => t.text).join('\n') + '\n' + JSON.stringify(crossAttempt.turns.map(t => t.assistantText))
    const ledgerAfterCross = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
    check('M09', '#31 cross-space consult authorization preserved: source session in workspace B cannot consult space A (no ledger entry created)',
      ledgerAfterCross.consults['consult-cross-forbidden'] === undefined && (crossToolText.includes('SOURCE_WORKSPACE_MISMATCH') || crossToolText.includes('跨空间/跨仓授权尚未启用') || crossToolText.includes('不一致')),
      { crossToolResultPreview: crossToolText.slice(0, 400), ledgerHasCross: Boolean(ledgerAfterCross.consults['consult-cross-forbidden']) })

    // Conflict: OLD_A recalled as memory, corrected by current docs/cache.md FRESH_A.
    const cConflict = await runConsult(host1, srcA, spaceA.id, 'consult-conflict-a', `${qCommon} 请对比历史结论与当前仓库 docs/cache.md 缓存隔离策略`)
    const conflictCtx = cConflict.ownerHives.at(-1)?.text ?? ''
    const conflictAns = cConflict.wait.text ?? ''
    check('M10', 'Old conclusion conflict: OLD_A was genuinely recalled as historical memory, owner read current docs/cache.md and replied citing FRESH_A + docs/cache.md and correcting OLD_A as outdated; routed back to source',
      conflictCtx.includes(markers.OLD_A) && conflictAns.includes(markers.FRESH_A) && conflictAns.includes('docs/cache.md') && conflictAns.includes('予以纠正') && conflictAns.includes('已过时') && cConflict.rec?.status === 'answered' && cConflict.wait.ok,
      { oldInContext: conflictCtx.includes(markers.OLD_A), sourceReply: conflictAns.slice(0, 500), ledgerStatus: cConflict.rec?.status })

    writeRaw('host1-consult-summaries.json', { warmA: warmA.rec, cA: cA2.rec, cB: cB.rec, conflict: cConflict.rec, spaceAOwner: spaceA.repo.owner.sessionId, spaceBOwner: spaceB.repo.owner.sessionId }, [rootKey, model.key])

    // Restart Host 1 -> Host 2 (same DSH_HOME/stateDir/OpenViking).
    const bAProvisionedAt = bA.provisionedAt
    const stop1 = await stopHost(host1)
    host2 = await startHost('2', overlayMain)
    const bindingsAfterRestart = JSON.parse(fs.readFileSync(path.join(stateDir, 'memory-bindings.json'), 'utf8'))
    const directAfterRestart = await host2.drvPost('/prompt', { sessionId: spaceA.repo.owner.sessionId, prompt: `DIRECT_CHECK ${qCommon} direct-after-restart-p2` })
    const directRestartText = directAfterRestart.turns.at(-1)?.assistantText ?? ''
    const directRestartHive = (await host2.drvPost('/events', { sessionId: spaceA.repo.owner.sessionId })).messages.filter(m => m.kind === 'hive-memory').at(-1)?.text ?? ''
    check('M11', 'After Host restart (fresh Host process, new port, same isolated DSH_HOME/stateDir): persisted owner session immediately recalls ONLY space A scope without any prior consult; binding reused from disk',
      host2.child.pid !== host1.child.pid && bindingsAfterRestart[spaceA.id]?.provisionedAt === bAProvisionedAt &&
      directRestartText.includes('ctx=present') && directRestartText.includes('OWN_A') && !directRestartText.includes('OWN_B') && !directRestartText.includes('ROOT_A') &&
      directRestartHive.includes(markers.OWN_A) && !directRestartHive.includes(markers.ROOT_A) && !directRestartHive.includes(markers.OWN_B) && !directRestartHive.includes(markers.SIB_A),
      { stop1Exit: stop1, oldPid: host1.child.pid, newPid: host2.child.pid, bindingReused: bindingsAfterRestart[spaceA.id]?.provisionedAt === bAProvisionedAt, directReply: directRestartText })
    const cRestart = await runConsult(host2, srcA, spaceA.id, 'consult-after-restart', `${qCommon} 重启后再查`)
    check('M12', 'Post-restart consult through source session still adapter-scoped (space-scoped-adapter) and isolated',
      cRestart.rec?.verdict === 'space-scoped-adapter' && cRestart.rec?.adapterRecall === true && cRestart.rec?.status === 'answered' && cRestart.ownerHives.at(-1)?.text.includes(markers.OWN_A) && !cRestart.ownerHives.at(-1)?.text.includes(markers.OWN_B),
      { verdict: cRestart.rec?.verdict, status: cRestart.rec?.status })

    // Workspace opt-out recall.enabled=false.
    const cfgLocalB = path.join(wsBDir, '.openviking/config.local.json')
    fs.writeFileSync(cfgLocalB, JSON.stringify({ version: 1, recall: { enabled: false } }, null, 2))
    const cOptOut = await runConsult(host2, srcB, spaceB.id, 'consult-optout-b', `${qCommon} 工作区关闭召回后的普通咨询`)
    const optOutHives = cOptOut.turnHives
    check('M13', 'Workspace recall.enabled=false opt-out respected: verdict=memory-disabled, adapterRecall=false, no markers injected, ordinary consultation still answered',
      cOptOut.rec?.verdict === 'memory-disabled' && cOptOut.rec?.adapterRecall === false && cOptOut.rec?.status === 'answered' && optOutHives.every(m => !m.text.includes(markers.OWN_B)) && cOptOut.wait.ok,
      { verdict: cOptOut.rec?.verdict, adapterRecall: cOptOut.rec?.adapterRecall, status: cOptOut.rec?.status, sourceReply: cOptOut.wait.text.slice(0, 300) })
    fs.writeFileSync(cfgLocalB, JSON.stringify({ version: 1, peer: { id: 'decoy-shared-peer' }, recall: { enabled: true, peer_scope: 'all' } }, null, 2))

    await stopHost(host2)

    // Disconnect OpenViking, then start fresh Host 3.
    const ovStoppedExit = await ov.stop()
    host3 = await startHost('3-offline', overlayMain, { OPENVIKING_URL: ovUrl })
    const cOffline = await runConsult(host3, srcA, spaceA.id, 'consult-plain-offline', `plain ${qCommon} OpenViking 断开时普通咨询`)
    const offlineOwnerHives = cOffline.turnHives
    check('M14', 'OpenViking disconnected (fresh Host 3, adapter configured): verdict=memory-degraded, adapterRecall=false, policy off applied, no markers injected, ordinary consultation completed from current repo evidence',
      cOffline.rec?.verdict === 'memory-degraded' && cOffline.rec?.adapterRecall === false && cOffline.rec?.policyMode === 'off' && cOffline.rec?.policyApplied === true &&
      offlineOwnerHives.every(m => !Object.values(markers).some(v => m.text.includes(v))) && cOffline.rec?.status === 'answered' && cOffline.wait.text.includes(markers.FRESH_A) && cOffline.wait.text.includes('普通咨询'),
      { verdict: cOffline.rec?.verdict, adapterRecall: cOffline.rec?.adapterRecall, policyMode: cOffline.rec?.policyMode, policyApplied: cOffline.rec?.policyApplied, status: cOffline.rec?.status, sourceReply: cOffline.wait.text.slice(0, 400), ovStopExit: ovStoppedExit })
    const directOffline = await host3.drvPost('/prompt', { sessionId: spaceA.repo.owner.sessionId, prompt: `DIRECT_CHECK ${qCommon} direct-offline-p3` })
    const directOfflineText = directOffline.turns.at(-1)?.assistantText ?? ''
    check('M15', 'Direct owner prompt while OpenViking is offline also completes normally with no memory context',
      directOfflineText.includes('ctx=absent') && !Object.values(markers).some(v => directOfflineText.includes(v)),
      { directReply: directOfflineText })

    // Restart OpenViking on the SAME data directory and verify live recovery on Host 3 without Host restart.
    ov = await startOpenViking({ name: 'main', temp, model, authMode: 'api_key', existingDir: path.dirname(ov.confPath), existingPort: ov.port })
    const cRecovered = await runConsult(host3, srcA, spaceA.id, 'consult-recover-a', `${qCommon} 恢复后核对 OWN_A`)
    check('M16', 'OpenViking restarted on same data directory: running Host 3 recovers scoped recall automatically without Host restart (OWN_A yes, others no)',
      cRecovered.rec?.verdict === 'space-scoped-adapter' && cRecovered.rec?.adapterRecall === true && cRecovered.ownerHives.at(-1)?.text.includes(markers.OWN_A) && !cRecovered.ownerHives.at(-1)?.text.includes(markers.OWN_B) && !cRecovered.ownerHives.at(-1)?.text.includes(markers.ROOT_A),
      { verdict: cRecovered.rec?.verdict, status: cRecovered.rec?.status })

    // Adapter disabled via config while OpenViking IS reachable, in fresh Host 4.
    await stopHost(host3)
    host4 = await startHost('4-adapter-disabled', overlayDisabled, { OPENVIKING_URL: ovUrl })
    const cDisabled = await runConsult(host4, srcA, spaceA.id, 'consult-plain-disabled', `plain ${qCommon} 适配器禁用后的普通咨询`)
    const disabledHives = cDisabled.turnHives
    const searchDisabled = await host4.drvPost('/prompt', { sessionId: spaceA.repo.owner.sessionId, prompt: `TOOL_SEARCH ${qCommon}` })
    const searchDisabledText = (searchDisabled.toolResults ?? []).map(t => t.text).join('\n')
    check('M17', 'Adapter explicitly disabled (memoryAdapter.enabled=false) while OpenViking is up: memory degraded (adapterRecall=false, official policy off), no memory context injected, ordinary consult answered, scoped search reports not configured',
      cDisabled.rec?.verdict === 'memory-degraded' && cDisabled.rec?.adapterRecall === false && cDisabled.rec?.policyMode === 'off' && cDisabled.rec?.policyApplied === true &&
      disabledHives.every(m => !Object.values(markers).some(v => m.text.includes(v))) && cDisabled.rec?.status === 'answered' && cDisabled.wait.text.includes(markers.FRESH_A) &&
      searchDisabledText.includes('未配置'),
      { verdict: cDisabled.rec?.verdict, adapterRecall: cDisabled.rec?.adapterRecall, status: cDisabled.rec?.status, sourceReply: cDisabled.wait.text.slice(0, 300), searchDisabledPreview: searchDisabledText.slice(0, 250) })

    // Non-enforcing trusted-mode OpenViking instance: adapter must refuse to enable recall.
    try {
      await stopHost(host4)
      ovTrusted = await startOpenViking({ name: 'trusted', temp, model, authMode: 'trusted' })
      const overlayTrusted = makeOverlay('trusted-adapter', { endpoint: ovTrusted.url, adminKey: 'ov-root-trusted-unused', scoreThreshold: 0.05 })
      host5 = await startHost('5-trusted-server', overlayTrusted, { OPENVIKING_URL: ovTrusted.url, OPENVIKING_AUTH_MODE: 'trusted' })
      const cTrusted = await runConsult(host5, srcA, spaceA.id, 'consult-plain-trusted', `plain ${qCommon} trusted 模式服务器负向测试`)
      const trustedHives = cTrusted.turnHives
      check('M18', 'Non-enforcing / trusted-mode OpenViking server rejected by adapter: never enables adapter recall (fail closed) and ordinary consultation still completes',
        cTrusted.rec?.adapterRecall === false && cTrusted.rec?.verdict !== 'space-scoped-adapter' && cTrusted.rec?.status === 'answered' &&
        trustedHives.every(m => !Object.values(markers).some(v => m.text.includes(v))) && cTrusted.wait.ok,
        { verdict: cTrusted.rec?.verdict, adapterRecall: cTrusted.rec?.adapterRecall, status: cTrusted.rec?.status, sourceReply: cTrusted.wait.text.slice(0, 300) })
    } catch (tErr) {
      check('M18', 'Non-enforcing / trusted-mode OpenViking server rejected by adapter (threw during setup/run)', false, { error: String(tErr?.message ?? tErr) })
    }

    // Spoofed identity headers with a personal api_key: server binds key identity; cross-account markers never appear.
    const spoofSearch = await httpJson(`${ovUrl}/api/v1/search/search`, { method: 'POST', headers: { ...authH(bA.apiKey, bA.peerId), 'X-OpenViking-Account': 'external-other-account', 'X-OpenViking-User': 'external-admin' }, body: { query: `${qCommon} ${markers.OTHER_EXT} ${markers.OWN_B}`, mode: 'context', purpose: 'coding', score_threshold: 0.05, max_tokens: 3000 } })
    const spoofMarkers = namesIn(spoofSearch.json)
    check('M19', 'Spoofed X-OpenViking-Account/User headers on personal api_key cannot read external account or space B markers',
      !spoofMarkers.includes('OTHER_EXT') && !spoofMarkers.includes('OWN_B'),
      { httpStatus: spoofSearch.status, markersReturned: spoofMarkers })

    await stopHost(host5)
    await stopHost(host4)
    const removed = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'remove', '@openviking/dsh-memory-plugin'], { cwd: temp, env: hostEnvBase })
    if (removed.code !== 0) throw new Error('Removing the official memory plugin from the isolated profile failed: ' + removed.stderr)
    host6 = await startHost('6-memory-plugin-removed', overlayDisabled, { OPENVIKING_URL: ovUrl })
    const removedConsult = await runConsult(host6, srcA, spaceA.id, 'consult-plain-plugin-removed', `plain ${qCommon} 外部记忆插件移除后的普通咨询`)
    check('M20', 'Removing the official memory plugin from the isolated profile only disables memory, while native consultation still answers from the current repository',
      host6.driver.status.memoryPluginServiceMounted === false && removedConsult.rec?.verdict === 'memory-unavailable'
      && removedConsult.rec?.adapterRecall === false && removedConsult.rec?.status === 'answered'
      && removedConsult.turnHives.length === 0 && removedConsult.wait.text.includes(markers.FRESH_A),
      { memoryPluginServiceMounted: host6.driver.status.memoryPluginServiceMounted, verdict: removedConsult.rec?.verdict, status: removedConsult.rec?.status })
    await stopHost(host6)
    await ov.stop()
  } catch (error) {
    failures.push('UNCAUGHT')
    evidence.uncaughtError = String(error?.stack ?? error)
    console.error('UNCAUGHT', error)
  } finally {
    for (const h of [host6, host5, host4, host3, host2, host1]) {
      if (h && !h.getExit()) { try { await stopHost(h) } catch {} }
      if (h && fs.existsSync(h.logPath)) {
        const dst = path.join(rawDir, path.basename(h.logPath))
        fs.copyFileSync(h.logPath, dst)
        fs.writeFileSync(dst, redactSecrets(fs.readFileSync(dst, 'utf8'), [rootKey, model.key, controlToken]), { mode: 0o600 })
      }
    }
    try { if (ov && !ov.getExited()) await ov.stop() } catch {}
    try { if (ovTrusted && !ovTrusted.getExited()) await ovTrusted.stop() } catch {}
    if (model.child.exitCode === null && model.child.signalCode === null) {
      const exited = new Promise(resolve => model.child.once('exit', resolve))
      const timeout = setTimeout(() => model.child.kill('SIGKILL'), 5000)
      model.child.kill('SIGTERM')
      await exited
      clearTimeout(timeout)
    }

    const afterHost = fingerprintHost()
    evidence.fingerprints = { before: beforeHost, after: afterHost, unchanged: JSON.stringify(beforeHost) === JSON.stringify(afterHost) }
    const modelLogs = fs.existsSync(model.logPath) ? fs.readFileSync(model.logPath, 'utf8') : ''
    writeRaw('model-requests.jsonl', modelLogs, [rootKey, model.key, controlToken])
    const ghRaw = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8') : ''
    writeRaw('gh-calls.jsonl', ghRaw, [rootKey, model.key])
    try {
      const spacesFinal = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
      const consultsFinal = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
      writeRaw('spaces-final.json', spacesFinal, [rootKey, model.key])
      writeRaw('consults-final.json', consultsFinal, [rootKey, model.key])
      evidence.spaces = spacesFinal.spaces.map(s => ({ id: s.id, name: s.name, workspacePath: s.repo?.workspacePath, ownerSessionId: s.repo?.owner?.sessionId }))
      evidence.consultOutcomes = Object.fromEntries(Object.entries(consultsFinal.consults).map(([k, v]) => [k, { verdict: v.verdict, adapterRecall: v.adapterRecall, policyMode: v.policyMode, policyApplied: v.policyApplied, status: v.status, delivered: v.delivered }]))
    } catch {}
    evidence.consultLedgerSummaryNote = 'verdict 字段在 consults.json 中的实际路径已原样保存在 raw/consults-final.json；上方 consultOutcomes 记录提取到的字段。'

    // Note: ledger consult records nest memory assessment fields; recompute from raw consults-final if needed.
    try {
      const rawC = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8')).consults
      for (const [k, v] of Object.entries(rawC)) {
        const mem = v.memory ?? v.memoryAssessment ?? v
        evidence.consultOutcomes[k] = {
          status: v.status, delivered: v.delivered,
          verdict: v.verdict ?? mem?.verdict ?? null,
          adapterRecall: v.adapterRecall ?? mem?.adapterRecall ?? null,
          policyMode: v.policyMode ?? mem?.policyMode ?? null,
          policyApplied: v.policyApplied ?? mem?.policyApplied ?? null,
        }
      }
    } catch {}

    check('I01', 'Host machine fingerprints (installed DSH, desktop profile, daily OpenViking configs) identical before and after isolated test',
      evidence.fingerprints.unchanged, { unchanged: evidence.fingerprints.unchanged })

    evidence.finishedAt = new Date().toISOString()
    evidence.checks = checks
    evidence.passed = checks.filter(c => c.pass).length
    evidence.total = checks.length
    evidence.failures = failures
    evidence.ok = failures.length === 0
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log(`SUMMARY ${evidence.passed}/${evidence.total} passed; failures=${JSON.stringify(failures)}; out=${outDir}`)
    process.exitCode = evidence.ok ? 0 : 1
    if (evidence.ok && !args.includes('--keep-temp')) fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch(err => { console.error(err); process.exit(1) })
