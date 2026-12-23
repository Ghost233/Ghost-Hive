#!/usr/bin/env node
// #72 memory partial-degradation diagnostics on native isolated Web Hosts + independent OpenViking.
// No Chrome, no daily DSH/OpenViking instances. Verifies production capabilities() memory
// states (not-checked, unconfigured, verified, offline, recovery, disabled-by-config,
// service-absent with plugin/adapter removal), Settings UI rendering of those real payloads,
// and that Settings/capabilities reads make ZERO OpenViking HTTP requests and ZERO model calls.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)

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
const PROFILE = 'hive-memdiag'

const args = process.argv.slice(2)
const argOf = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const outDir = argOf('--out') ? path.resolve(argOf('--out')) : `/tmp/hive72-memdiag-evidence-${Date.now()}`
const keepTemp = args.includes('--keep-temp')
if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new Error('Choose a new or empty --out directory: ' + outDir)
const rawDir = path.join(outDir, 'raw')
fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 })

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function run(cmd, cmdArgs, opts = {}) {
  try { const r = await execFileAsync(cmd, cmdArgs, { maxBuffer: 16 * 1024 * 1024, ...opts }); return { code: 0, stdout: r.stdout, stderr: r.stderr } }
  catch (e) { return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(e.message) } }
}
async function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) }) }
async function waitUntil(label, fn, timeoutMs = 45_000, interval = 250) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v } catch (e) { lastErr = e } await sleep(interval) }
  throw new Error(`waitUntil timed out: ${label}${lastErr ? ' lastError=' + lastErr.message : ''}`)
}
async function tcpClosed(port) { return new Promise(resolve => { const s = net.connect({ host: '127.0.0.1', port }); s.once('connect', () => { s.destroy(); resolve(false) }); s.once('error', () => resolve(true)) }) }
async function httpJson(url, { method = 'GET', headers = {}, body, timeoutMs = 150_000 } = {}) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json', ...headers } : headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 300) } }
  return { status: res.status, ok: res.ok, json }
}
function lineCount(file) { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0 }
function proxyLog() { const f = path.join(rawDir, 'ov-proxy-requests.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [] }
function sha256Tree(root) {
  const cryptoH = v => crypto.createHash('sha256').update(v).digest('hex')
  if (!fs.existsSync(root)) return null
  const walk = d => {
    const out = []
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name)
      if (name === '.git' || name === 'node_modules/.cache') continue
      const st = fs.lstatSync(p)
      out.push(st.isDirectory() ? walk(p) : [path.relative(root, p), st.isFile() ? cryptoH(fs.readFileSync(p)) : 'link'])
    }
    return out
  }
  return cryptoH(JSON.stringify(walk(root)))
}
const hostFingerprint = () => ({
  cliPkg: sha256Tree(INSTALL_DIR),
  officialMemoryPlugin: sha256Tree(MEM_PLUGIN_DIR),
  dailyOvConf: fs.existsSync(path.join(os.homedir(), '.openviking/ov.conf')) ? crypto.createHash('sha256').update(fs.readFileSync(path.join(os.homedir(), '.openviking/ov.conf'))).digest('hex') : null,
})

// Headless vm render of real client.js Settings tab fed with a real Host capabilities() payload.
function renderSettingsWithReport(report) {
  const registeredDicts = new Map()
  let mainReg = null, active = null
  const instances = new Map(); let pendingEffects = []
  const Fragment = Symbol('Fragment')
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = {
    useState(init) { const i = active.cursor++; const h = active.hooks[i] ?? { value: typeof init === 'function' ? init() : init }; active.hooks[i] = h; return [h.value, next => { h.value = typeof next === 'function' ? next(h.value) : next }] },
    useRef(init) { const i = active.cursor++; return active.hooks[i] ?? (active.hooks[i] = { current: init }) },
    useMemo(fn, deps) { const i = active.cursor++; const prev = active.hooks[i]; if (prev && sameDeps(prev.deps, deps)) return prev.value; const value = fn(); active.hooks[i] = { value, deps }; return value },
    useCallback(fn, deps) { return hooks.useMemo(() => fn, deps) },
    useEffect(fn, deps) { const i = active.cursor++; const prev = active.hooks[i]; if (prev && sameDeps(prev.deps, deps)) return; const slot = prev ?? { deps: null, cleanup: null }; active.hooks[i] = slot; pendingEffects.push({ slot, fn, deps }) },
  }
  const React = { Fragment, createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }), ...hooks }
  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(renderNode).filter(v => v !== null)
    const { type, props } = node
    if (type === Fragment) return renderNode(props?.children)
    if (typeof type === 'function') {
      const id = type.name || 'fn'
      const inst = instances.get(id) ?? { hooks: [], cursor: 0 }
      instances.set(id, inst); inst.cursor = 0
      const prev = active; active = inst
      const out = type(props)
      active = prev
      return renderNode(out)
    }
    return { type, props, children: renderNode(props?.children) }
  }
  let rootComp = null, rootProps = null, lastTree = null
  function renderRoot() {
    pendingEffects = []
    const rootInst = instances.get('ROOT') ?? { hooks: [], cursor: 0 }; instances.set('ROOT', rootInst)
    rootInst.cursor = 0; active = rootInst
    lastTree = renderNode(rootComp(rootProps)); active = null
    for (const item of pendingEffects.splice(0)) { item.fn(); item.slot.deps = item.deps }
    return lastTree
  }
  const sandbox = { console, window: { __ModuleLoader__: { load: ({ factory }) => { sandbox.__factory = factory } } } }
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  const mod = sandbox.__factory(spec => { if (spec === 'react') return React; throw new Error('require ' + spec) })
  const ctx = {
    effect: fn => { fn(); return () => {} },
    locale: { register: (ns, dicts) => registeredDicts.set(ns, dicts), bind: ns => key => registeredDicts.get(ns)?.zh[key] ?? key },
    slots: { inject: (slot, fn) => fn(), register: (opts, comp) => { if (opts.name === 'main') mainReg = { opts, comp }; return () => {} } },
    connection: { rpc: { call: async (apiPath, method) => ({ ok: true, value: method === 'hive/capabilities' ? report : method === 'hive/board' ? { rows: [] } : method === 'hive/onboarding' ? { state: { status: 'completed' } } : {} }) } },
    get: () => undefined,
  }
  mod.apply(ctx)
  rootComp = mainReg.comp; rootProps = mainReg.opts.inject()
  const allNodes = (node, out = []) => { if (!node || typeof node === 'string') return out; if (Array.isArray(node)) { node.forEach(n => allNodes(n, out)); return out } out.push(node); allNodes(node.children, out); return out }
  const textOf = node => { if (node === null || node === undefined) return ''; if (typeof node === 'string') return node; if (Array.isArray(node)) return node.map(textOf).join(''); return textOf(node.children) }
  const flush = async () => { for (let i = 0; i < 4; i++) await sleep(5) }
  return (async () => {
    renderRoot(); await flush(); renderRoot()
    const settingsBtn = allNodes(lastTree).find(n => n.type === 'button' && textOf(n.children) === '设置')
    settingsBtn.props.onClick()
    await flush(); renderRoot(); await flush(); renderRoot()
    const card = allNodes(lastTree).find(n => n.props?.['data-capability-id'] === 'memory')
    return { text: textOf(card ?? lastTree), status: card?.props?.['data-capability-status'] ?? null }
  })()
}

async function main() {
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-memdiag-${runId}`
  const dshHome = path.join(temp, 'dsh-home'), userHome = path.join(temp, 'user-home'), documents = path.join(userHome, 'Documents')
  const binDir = path.join(temp, 'bin'), stateDir = path.join(temp, 'hive-state')
  const wsADir = path.join(documents, 'ws-alpha'), wsBDir = path.join(documents, 'ws-beta'), wsCDir = path.join(documents, 'ws-gamma')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  for (const d of [dshHome, userHome, documents, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const fpBefore = hostFingerprint()
  const checks = [], timeline = [], scenarios = {}, passiveWindowsAudit = []
  const check = (id, description, expected, actual, pass) => { checks.push({ id, description, expected, actual, pass: Boolean(pass) }); console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${description}`) }
  const mark = step => timeline.push({ at: new Date().toISOString(), step })

  async function makeRepo(dir, name) {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true }); fs.mkdirSync(path.join(dir, '.openviking'), { recursive: true })
    for (const a of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) await run('git', ['-C', dir, ...a])
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`)
    fs.writeFileSync(path.join(dir, 'docs/cache.md'), `当前缓存结论：FRESH-${name}（来源 docs/cache.md）。\n`)
    fs.writeFileSync(path.join(dir, '.ghswitch'), 'alice\n')
    fs.writeFileSync(path.join(dir, '.openviking/config.local.json'), JSON.stringify({ version: 1, peer: { id: 'decoy-shared-peer' }, recall: { enabled: true, peer_scope: 'all' } }, null, 2))
    for (const a of [['add', '.'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', `https://github.com/acme-org/${name}.git`], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) await run('git', ['-C', dir, ...a])
  }
  await makeRepo(wsADir, 'service-alpha'); await makeRepo(wsBDir, 'service-beta'); await makeRepo(wsCDir, 'service-gamma')

  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  fs.writeFileSync(path.join(binDir, 'gh'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    `const log = ${JSON.stringify(ghLog)}`,
    'const args = process.argv.slice(2)',
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) }) + '\\n')",
    "if (args.includes('--show-token')) { process.stderr.write('token flag forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) { process.stdout.write('alice\\n') } else { process.stdout.write(JSON.stringify({ hosts: {} })) }",
  ].join('\n') + '\n', { mode: 0o755 })

  const modelKey = 'mock-key-' + crypto.randomBytes(16).toString('hex')
  const modelReady = path.join(temp, 'model-ready.json'), modelLog = path.join(temp, 'model-requests.jsonl')
  const modelChild = spawn(NODE, [MODEL_SCRIPT, '--port', '0', '--ready-file', modelReady, '--log', modelLog], { env: { PATH: process.env.PATH, HOME: temp, T26B_MARKERS: JSON.stringify({ OWN_A: 'T72-OWN-A1', OWN_B: 'T72-OWN-B1', FRESH_A: 'T72-FRESH-A1', FRESH_B: 'T72-FRESH-B1' }), HIVE_MOCK_KEY: modelKey }, stdio: 'ignore' })
  const modelInfo = await waitUntil('model ready', () => { try { return JSON.parse(fs.readFileSync(modelReady, 'utf8')) } catch { return null } })
  const modelUrl = `http://127.0.0.1:${modelInfo.port}`

  const ovDir = path.join(temp, 'ov-main'), ovHome = path.join(ovDir, 'home')
  fs.mkdirSync(ovHome, { recursive: true, mode: 0o700 })
  const rootKey = 'ov-root-' + crypto.randomBytes(18).toString('hex')
  const ovBackendPort = await getFreePort()
  const ovConfPath = path.join(ovDir, 'ov.conf')
  fs.writeFileSync(ovConfPath, JSON.stringify({
    server: { host: '127.0.0.1', port: ovBackendPort, root_api_key: rootKey, auth_mode: 'api_key' },
    storage: { workspace: path.join(ovDir, 'data') },
    embedding: { dense: { provider: 'openai', model: 'probe-embed', api_base: `${modelUrl}/v1`, api_key: 'fixture', dimension: 128 } },
    vlm: { provider: 'openai', model: 'probe-vlm', api_base: `${modelUrl}/v1`, api_key: 'fixture' },
    retrieval: { enable_intent: false, apply_rerank_to_context: false },
  }, null, 2), { mode: 0o600 })

  let ovProc = null, ovExited = null
  async function startOvProcess() {
    ovExited = null
    const logFile = fs.openSync(path.join(rawDir, 'openviking-backend.log'), 'a')
    ovProc = spawn(OV_BIN, ['--config', ovConfPath, '--host', '127.0.0.1', '--port', String(ovBackendPort)], { cwd: ovDir, env: { PATH: process.env.PATH, HOME: ovHome, OPENVIKING_HOME: path.join(ovHome, '.openviking'), TMPDIR: '/tmp' }, stdio: ['ignore', logFile, logFile] })
    fs.closeSync(logFile)
    const localProc = ovProc
    localProc.on('exit', (code, signal) => { if (ovProc === localProc) ovExited = { code, signal } })
    await waitUntil('OpenViking backend healthy', async () => { if (ovExited) throw new Error('ov exited'); try { const r = await httpJson(`http://127.0.0.1:${ovBackendPort}/health`, { timeoutMs: 2000 }); return r.json.healthy === true } catch { return false } }, 60_000, 400)
  }
  async function stopOvProcess() {
    const p = ovProc; if (!p || ovExited) return
    p.kill('SIGTERM')
    const ok = await Promise.race([new Promise(r => p.once('exit', () => r(true))), sleep(15_000).then(() => false)])
    if (!ok) { p.kill('SIGKILL'); await new Promise(r => p.once('exit', r)) }
    ovExited = { stopped: true }
    await waitUntil('OpenViking backend port closed', () => tcpClosed(ovBackendPort), 10_000, 200)
  }

  // Counting loopback reverse proxy: every OpenViking HTTP request from Host/plugin/adapter is logged.
  const proxyPort = await getFreePort()
  const proxyLogPath = path.join(rawDir, 'ov-proxy-requests.jsonl')
  const proxyServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      fs.appendFileSync(proxyLogPath, JSON.stringify({ at: new Date().toISOString(), method: req.method, path: req.url, bytes: body.length }) + '\n')
      const fwd = http.request({ host: '127.0.0.1', port: ovBackendPort, path: req.url, method: req.method, headers: req.headers }, up => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      })
      fwd.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'openviking offline (proxy)' })) })
      fwd.end(body)
    })
  })
  await new Promise(r => proxyServer.listen(proxyPort, '127.0.0.1', r))
  const ovUrl = `http://127.0.0.1:${proxyPort}`
  await startOvProcess()

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`, HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MOCK_KEY: modelKey,
    OPENVIKING_URL: ovUrl, OPENVIKING_API_KEY: rootKey, OPENVIKING_AUTH_MODE: 'api_key', OPENVIKING_AUTO_CAPTURE: 'false',
  }
  const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
  if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
  for (const pDir of [MEM_PLUGIN_DIR, PLUGIN_DIR, DRIVER_DIR]) {
    const add = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', pDir], { cwd: temp, env: hostEnvBase })
    if (add.code !== 0) throw new Error('plugin add failed ' + pDir + ': ' + add.stderr)
  }

  const controlToken = 'drv-' + crypto.randomBytes(24).toString('hex')
  function makeOverlay(name, adapterConfig) {
    const p = path.join(temp, `${name}.overlay.yml`)
    const q = v => JSON.stringify(v)
    fs.writeFileSync(p, [
      '- id: agent-default-model', '  config:', '    provider: "hive-memory-mock"', '    model: "mock-echo"',
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', `    documentsDirectory: ${q(documents)}`,
      '- id: dsh-ghost-hive', '  config:', `    stateDir: ${q(stateDir)}`, `    supervision: ${q({ enabled: false })}`, `    memoryAdapter: ${q(adapterConfig)}`,
      '- id: hive-memory-e2e-driver', '  config:', `    stateDir: ${q(stateDir)}`, `    controlToken: ${q(controlToken)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-memory-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:', '        provider: "hive-memory-mock"', '        displayName: "Hive Memory Mock"', '        apiKeyEnv: "HIVE_MOCK_KEY"', '        api: "openai-completions"', `        baseURL: ${q(modelUrl + '/v1')}`,
      '        models:', '          - id: "mock-echo"', '            name: "Mock Echo"', '            contextWindow: 65536', '            maxTokens: 1024', '            input: ["text"]', '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })
    return p
  }
  async function startHost(label, overlayPath) {
    const port = await getFreePort(), logPath = path.join(temp, `host-${label}.log`)
    const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd: wsADir, env: hostEnvBase, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', exitInfo = null
    child.once('exit', (code, signal) => { exitInfo = { code, signal } })
    child.stdout.on('data', c => { out += c; fs.appendFileSync(logPath, c) })
    child.stderr.on('data', c => { err += c; fs.appendFileSync(logPath, c) })
    await waitUntil(`host ${label} web ready`, async () => { if (exitInfo) throw new Error(`host exited ${JSON.stringify(exitInfo)}: ${err.slice(-1000)}`); return out.includes('dsh web:') }, 45_000, 300)
    const driver = await waitUntil(`host ${label} driver ready`, async () => {
      try { const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'driver.json'), 'utf8')); if (d.pid !== child.pid) return null
        const r = await httpJson(`http://127.0.0.1:${d.port}/status`, { headers: { 'x-hive-driver-token': controlToken }, timeoutMs: 3000 }); return r.ok ? { port: d.port } : null } catch { return null }
    }, 45_000, 400)
    const drv = async (p, body) => { const r = await httpJson(`http://127.0.0.1:${driver.port}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-hive-driver-token': controlToken }, body }); if (!r.ok) throw new Error(`driver ${p} HTTP ${r.status}: ${JSON.stringify(r.json).slice(0, 400)}`); return r.json }
    const host = { label, child, logPath, drv, getExit: () => exitInfo }
    // Assert driver resolved the production plugin host entry and /capabilities works.
    await drv('/capabilities')
    return host
  }
  async function stopHost(host) {
    if (!host || host.getExit()) return
    host.child.kill('SIGTERM')
    const ok = await Promise.race([new Promise(r => host.child.once('exit', () => r(true))), sleep(15_000).then(() => false)])
    if (!ok) { host.child.kill('SIGKILL'); await new Promise(r => host.child.once('exit', r)) }
    if (fs.existsSync(host.logPath)) fs.writeFileSync(path.join(rawDir, `host-${host.label}.log`), fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s)]+/g, 'token=<redacted>'), { mode: 0o600 })
  }
  async function runConsult(host, srcSessionId, spaceId, consultId, question) {
    const promptRes = await host.drv('/prompt', { sessionId: srcSessionId, prompt: `CONSULT ${spaceId} ${consultId} ${question}` })
    const w = await host.drv('/wait', { sessionId: srcSessionId, contains: `SOURCE-RECEIVED ${consultId}`, sinceSeq: promptRes.endSeq - 1 })
    const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
    const m = ledger.memory?.[spaceId] ?? null
    const c = ledger.consults[consultId] ?? null
    return { ok: w.ok === true, answered: c?.status === 'answered', verdict: m?.verdict ?? null, adapterRecall: m?.adapterRecall ?? false, policyMode: m?.policyMode ?? null, text: w.text, m }
  }
  async function assertPassiveReads(label, host, count = 3) {
    // Let in-flight adapter probes from a just-finished async consult turn finish (600ms of proxy silence)
    // so the measurement window isolates requests triggered by capabilities() reads themselves.
    let prev = -1, quiet = 0, waitedMs = 0
    while (quiet < 600 && waitedMs < 15000) {
      const cur = proxyLog().length
      quiet = cur === prev ? quiet + 100 : 0
      prev = cur; await sleep(100); waitedMs += 100
    }
    const tStart = new Date(Date.now() - 50).toISOString()
    const modelBefore = lineCount(modelLog)
    let last = null, causalFetches = []
    for (let i = 0; i < count; i++) {
      last = await host.drv('/capabilities')
      const audit = await host.drv('/last-capabilities-audit')
      causalFetches.push(...(audit.fetches ?? []))
    }
    const tEnd = new Date(Date.now() + 50).toISOString()
    const windowRequests = proxyLog().filter(e => e.at >= tStart && e.at <= tEnd)
    // Non-/mcp OpenViking API requests (admin/search/content/health) in window; official plugin
    // background MCP keepalive (/mcp) is reported separately and excluded by ALS causal check.
    const nonMcpWindow = windowRequests.filter(e => e.path !== '/mcp')
    const mcpBackground = windowRequests.filter(e => e.path === '/mcp').length
    const ovDelta = nonMcpWindow.length, modelDelta = lineCount(modelLog) - modelBefore
    passiveWindowsAudit.push({ label, tStart, tEnd, quietWaitMs: waitedMs, causalFetchCount: causalFetches.length, causalFetches, nonMcpWindowCount: nonMcpWindow.length, mcpBackgroundInWindow: mcpBackground, modelDelta, windowRequests, calls: count })
    fs.writeFileSync(path.join(rawDir, `passive-window-${label.replace(/[^a-z0-9-]/gi, '_')}.json`), JSON.stringify(passiveWindowsAudit.at(-1), null, 2))
    return { last, ovDelta, modelDelta, causalFetchCount: causalFetches.length, mcpBackgroundInWindow: mcpBackground, label }
  }

  let host1 = null, host2 = null
  try {
    host1 = await startHost('1-main', makeOverlay('main', { endpoint: ovUrl, adminKey: rootKey, scoreThreshold: 0.05 }))
    const wsA = await host1.drv('/workspace', { path: wsADir, title: 'A' }), wsB = await host1.drv('/workspace', { path: wsBDir, title: 'B' })
    const sA = await host1.drv('/session', { workspaceId: wsA.id, title: 'srcA' }), sB = await host1.drv('/session', { workspaceId: wsB.id, title: 'srcB' })
    await host1.drv('/prompt', { sessionId: sA.sessionId, prompt: 'SETUP_CREATE AlphaMemory 空间A' })
    await host1.drv('/prompt', { sessionId: sB.sessionId, prompt: 'SETUP_CREATE BetaMemory 空间B' })
    let spaces = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    const spaceA = spaces.find(s => s.name === 'AlphaMemory 空间A'), spaceB = spaces.find(s => s.name === 'BetaMemory 空间B')
    await host1.drv('/prompt', { sessionId: sA.sessionId, prompt: `SETUP_BIND ${spaceA.id} ${wsADir}` })
    await host1.drv('/prompt', { sessionId: sB.sessionId, prompt: `SETUP_BIND ${spaceB.id} ${wsBDir}` })
    spaces = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    const spA = spaces.find(s => s.id === spaceA.id), spB = spaces.find(s => s.id === spaceB.id)

    // 1. Not-checked (adapter configured, no attempts yet) + Settings passivity + Settings UI render
    const nc = await assertPassiveReads('not-checked', host1, 4)
    scenarios.notChecked = nc.last
    const memNc = nc.last.capabilities.find(c => c.id === 'memory')
    const uiNc = await renderSettingsWithReport(nc.last)
    check('MD01-not-checked-passive', 'Adapter configured before any consult: memory reports not-checked (not verified) with impact/remedy; Settings reads cause 0 OpenViking and 0 model requests; Settings UI renders 未检查',
      { states: ['not-checked', 'not-checked'], ovDelta: 0, modelDelta: 0 },
      { states: memNc.spaces.map(s => s.memoryState), itemStatus: memNc.status, ovDelta: nc.ovDelta, modelDelta: nc.modelDelta, uiHasLabel: uiNc.text.includes('未检查'), uiHasRemedy: uiNc.text.includes('不主动开通账户') },
      memNc.spaces.every(s => s.memoryState === 'not-checked' && s.status === 'unknown') && nc.ovDelta === 0 && nc.modelDelta === 0 && uiNc.text.includes('未检查') && uiNc.text.includes('影响范围') && uiNc.text.includes('修复办法'))

    // 2. Seed A memory and verify A -> verified while B remains not-checked
    const warmA = await runConsult(host1, sA.sessionId, spA.id, 'consult-md-warm-a', '缓存 隔离 策略 建立绑定')
    mark('warmup A consult done')
    const authH = key => ({ authorization: `Bearer ${key}` })
    const bAPath = path.join(stateDir, 'memory-bindings.json')
    const bA = JSON.parse(fs.readFileSync(bAPath, 'utf8'))[spA.id]
    await httpJson(`${ovUrl}/api/v1/content/write`, { method: 'POST', headers: { ...authH(bA.apiKey), 'X-OpenViking-Actor-Peer': bA.peerId }, body: { uri: `${bA.peerRootUri}/entities/own-a.md`, content: '缓存 隔离 策略 本空间记忆 MARK-A-72', mode: 'replace', wait: true } })
    const ver = await assertPassiveReads('verified-A', host1, 3)
    scenarios.verifiedA = ver.last
    const memVer = ver.last.capabilities.find(c => c.id === 'memory')
    const sAEntry = memVer.spaces.find(s => s.spaceId === spA.id), sBEntry = memVer.spaces.find(s => s.spaceId === spB.id)
    const uiVer = await renderSettingsWithReport(ver.last)
    check('MD02-verified-contrast-passive', 'After verified consult A: capabilities shows A verified (peer/user-root exclusion, official off) and B still not-checked, without any external request or model call; Settings renders scope and remedy',
      { a: 'verified', b: 'not-checked', ovDelta: 0, modelDelta: 0 },
      { a: sAEntry?.memoryState, b: sBEntry?.memoryState, aRecall: sAEntry?.adapterRecall, risk: sAEntry?.sharedUserRootRisk, policy: sAEntry?.policyMode, ovDelta: ver.ovDelta, modelDelta: ver.modelDelta, warmVerdict: warmA.verdict, uiHasScope: uiVer.text.includes('排除共享用户根') },
      sAEntry?.memoryState === 'verified' && sAEntry?.status === 'ok' && sAEntry?.policyMode === 'off' && sAEntry?.sharedUserRootRisk === 'excluded-from-recall-query' && sBEntry?.memoryState === 'not-checked' && ver.ovDelta === 0 && ver.modelDelta === 0 && uiVer.text.includes('已核实'))

    // 3. Offline OpenViking: B consult degrades to lastStatus unavailable; cached A stays verified without live probe
    await stopOvProcess()
    const offB = await runConsult(host1, sB.sessionId, spB.id, 'consult-plain-offline-b', 'plain 离线时普通咨询仍然可用')
    const offReads = await assertPassiveReads('offline', host1, 3)
    scenarios.offline = offReads.last
    const memOff = offReads.last.capabilities.find(c => c.id === 'memory')
    const offA = memOff.spaces.find(s => s.spaceId === spA.id), offBEntry = memOff.spaces.find(s => s.spaceId === spB.id)
    const uiOff = await renderSettingsWithReport(offReads.last)
    check('MD03-offline-degrade-other-ok', 'OpenViking offline: B attempt fact recorded as offline/unavailable while cached A remains verified (proving no live probe); ordinary consult on B still answered; Settings reads make 0 OpenViking/model requests and show offline impact/remedy',
      { a: 'verified', b: 'offline', bConsultAnswered: true, ovDelta: 0, modelDelta: 0 },
      { a: offA?.memoryState, b: offBEntry?.memoryState, bStatus: offBEntry?.status, bConsultAnswered: offB.answered, bVerdict: offB.verdict, bPolicy: offB.policyMode, ovDelta: offReads.ovDelta, modelDelta: offReads.modelDelta, uiHasOffline: uiOff.text.includes('离线'), uiHasRemedy: uiOff.text.includes('检查 OpenViking 服务进程') },
      offA?.memoryState === 'verified' && offBEntry?.memoryState === 'offline' && offBEntry?.status === 'unavailable' && offB.answered && offB.policyMode === 'off' && offReads.ovDelta === 0 && offReads.modelDelta === 0 && uiOff.text.includes('离线') && uiOff.text.includes('检查 OpenViking 服务进程'))

    // 4. Recovery of OpenViking on same backend dir/port (proxy port unchanged), no Host restart
    await startOvProcess()
    const recB = await runConsult(host1, sB.sessionId, spB.id, 'consult-md-recover-b', '缓存 隔离 策略 恢复核实')
    const recReads = await assertPassiveReads('recovery', host1, 3)
    scenarios.recovered = recReads.last
    const memRec = recReads.last.capabilities.find(c => c.id === 'memory')
    const recA = memRec.spaces.find(s => s.spaceId === spA.id), recBEntry = memRec.spaces.find(s => s.spaceId === spB.id)
    check('MD04-recovery', 'OpenViking restarted without Host restart: after a consult attempt B returns to verified (attemptAt advanced) and cached facts remain passive on read',
      { a: 'verified', b: 'verified', ovDelta: 0, modelDelta: 0 },
      { a: recA?.memoryState, b: recBEntry?.memoryState, itemStatus: memRec.status, advancedAt: Date.parse(recBEntry?.attemptAt) >= Date.parse(offBEntry?.attemptAt), ovDelta: recReads.ovDelta, modelDelta: recReads.modelDelta, consultVerdict: recB.verdict },
      recA?.memoryState === 'verified' && recBEntry?.memoryState === 'verified' && memRec.status === 'ok' && recBEntry?.attemptAt !== offBEntry?.attemptAt && recReads.ovDelta === 0 && recReads.modelDelta === 0)

    // 5. Workspace opt-out config disabled-by-config on B (local config change reflected immediately)
    fs.writeFileSync(path.join(wsBDir, '.openviking/config.local.json'), JSON.stringify({ version: 1, recall: { enabled: false } }, null, 2))
    const cfgReads = await assertPassiveReads('config-disabled', host1, 2)
    scenarios.configDisabled = cfgReads.last
    const cfgMem = cfgReads.last.capabilities.find(c => c.id === 'memory')
    const uiCfg = await renderSettingsWithReport(cfgReads.last)
    check('MD05-config-optout', 'Workspace recall.enabled=false opts B out immediately (disabled-by-config, status disabled) while A stays verified, with 0 external/model requests and Settings showing opt-out remedy',
      { a: 'verified', b: 'disabled-by-config', ovDelta: 0, modelDelta: 0 },
      { a: cfgMem.spaces.find(s => s.spaceId === spA.id)?.memoryState, b: cfgMem.spaces.find(s => s.spaceId === spB.id)?.memoryState, itemStatus: cfgMem.status, ovDelta: cfgReads.ovDelta, modelDelta: cfgReads.modelDelta, uiHasOptOut: uiCfg.text.includes('已关闭（工作区配置）') },
      cfgMem.spaces.find(s => s.spaceId === spA.id)?.memoryState === 'verified' && cfgMem.spaces.find(s => s.spaceId === spB.id)?.memoryState === 'disabled-by-config' && cfgReads.ovDelta === 0 && cfgReads.modelDelta === 0 && uiCfg.text.includes('已关闭（工作区配置）'))

    await stopHost(host1); host1 = null

    // 6. Adapter disabled + official plugin removed -> external service absent (pluginPresent false), plus fresh space C unconfigured
    const removed = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'remove', '@openviking/dsh-memory-plugin'], { cwd: temp, env: hostEnvBase })
    if (removed.code !== 0) throw new Error('plugin remove failed: ' + removed.stderr)
    host2 = await startHost('2-plugin-and-adapter-absent', makeOverlay('adapter-off', { enabled: false, endpoint: ovUrl, adminKey: rootKey }))
    const absentReads = await assertPassiveReads('service-absent', host2, 3)
    scenarios.serviceAbsent = absentReads.last
    const absMem = absentReads.last.capabilities.find(c => c.id === 'memory')
    const uiAbs = await renderSettingsWithReport(absentReads.last)
    // Fresh space C with no prior attempts under disabled adapter: unconfigured (default off) contrast
    const wsC = await host2.drv('/workspace', { path: wsCDir, title: 'C' })
    const sC = await host2.drv('/session', { workspaceId: wsC.id, title: 'srcC' })
    await host2.drv('/prompt', { sessionId: sC.sessionId, prompt: 'SETUP_CREATE GammaMemory 空间C' })
    const spC = JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces.find(s => s.name === 'GammaMemory 空间C')
    await host2.drv('/prompt', { sessionId: sC.sessionId, prompt: `SETUP_BIND ${spC.id} ${wsCDir}` })
    const afterCReads = await assertPassiveReads('service-absent-with-unconfigured-C', host2, 3)
    scenarios.serviceAbsentWithUnconfiguredC = afterCReads.last
    const mAfterC = afterCReads.last.capabilities.find(c => c.id === 'memory')
    const cAbsent = mAfterC.spaces.find(s => s.spaceId === spA.id)
    const cUnconf = mAfterC.spaces.find(s => s.spaceId === spC.id)
    // Ordinary consult on C (never had memory configured) still works without official plugin
    const consultC = await runConsult(host2, sC.sessionId, spC.id, 'consult-plain-unconfigured-c', 'plain 无记忆时普通咨询照常')
    check('MD06-service-absent-and-unconfigured-nonblocking', 'Official plugin uninstalled + adapter disabled: previously attempted A shows service-absent (外部服务缺席) and fresh C shows unconfigured (未配置); ordinary consult C still answered; Settings reads issue 0 OpenViking/model requests and render remedies',
      { a: 'service-absent', c: 'unconfigured', pluginPresent: false, cConsultAnswered: true, ovDelta: 0, modelDelta: 0 },
      { a: cAbsent?.memoryState, aStatus: cAbsent?.status, c: cUnconf?.memoryState, cStatus: cUnconf?.status, pluginPresent: mAfterC.pluginPresent, cConsultAnswered: consultC.answered, cVerdict: consultC.verdict, ovDelta: afterCReads.ovDelta, modelDelta: afterCReads.modelDelta, uiBeforeHasAbsent: uiAbs.text.includes('外部服务缺席') },
      cAbsent?.memoryState === 'service-absent' && cAbsent?.status === 'unavailable' && cUnconf?.memoryState === 'unconfigured' && cUnconf?.status === 'disabled' && mAfterC.pluginPresent === false && consultC.answered && afterCReads.ovDelta === 0 && afterCReads.modelDelta === 0 && uiAbs.text.includes('外部服务缺席'))

    // 7. Official plugin restored but adapter still disabled on previously-attempted A -> official policy off constraint reported
    await stopHost(host2); host2 = null
    const reAdd = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', MEM_PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (reAdd.code !== 0) throw new Error('plugin re-add failed: ' + reAdd.stderr)
    host2 = await startHost('3-plugin-restored-adapter-disabled', makeOverlay('adapter-off-2', { enabled: false, endpoint: ovUrl, adminKey: rootKey }))
    const polReads = await assertPassiveReads('plugin-present-adapter-off', host2, 2)
    scenarios.pluginPresentAdapterDisabled = polReads.last
    const polMem = polReads.last.capabilities.find(c => c.id === 'memory')
    const polA = polMem.spaces.find(s => s.spaceId === spA.id)
    check('MD07-official-plugin-off-fact', 'Official plugin remounted but adapter disabled: A reports service-absent with official policyMode off and sharedUserRootRisk cannot-rule-out preserved; 0 external/model requests on Settings read',
      { pluginPresent: true, policyMode: 'off', risk: 'cannot-rule-out', ovDelta: 0, modelDelta: 0 },
      { pluginPresent: polMem.pluginPresent, policyMode: polA?.policyMode, risk: polA?.sharedUserRootRisk, state: polA?.memoryState, ovDelta: polReads.ovDelta, modelDelta: polReads.modelDelta },
      polMem.pluginPresent === true && polA?.policyMode === 'off' && polA?.sharedUserRootRisk === 'cannot-rule-out' && polReads.ovDelta === 0 && polReads.modelDelta === 0)
    await stopHost(host2); host2 = null
  } catch (error) {
    check('MD-UNCAUGHT', 'No uncaught harness error', 'none', String(error?.stack ?? error), false)
  } finally {
    await stopHost(host1); await stopHost(host2)
    try { await stopOvProcess() } catch {}
    await new Promise(r => proxyServer.close(r))
    if (modelChild.exitCode === null) { modelChild.kill('SIGTERM'); await sleep(500); try { modelChild.kill('SIGKILL') } catch {} }
    const fpAfter = hostFingerprint()
    check('MD07B-zero-causal-fetch-all-reads', 'Every capabilities() read across all passive windows initiated ZERO fetch requests of its own (AsyncLocalStorage-causal audit; official plugin /mcp keepalive outside ALS context is logged separately, never by capabilities)',
      { causalFetchCount: 0, nonMcpWindowTotal: 0, modelDeltaTotal: 0 },
      { windows: passiveWindowsAudit.length, causalFetchCount: passiveWindowsAudit.reduce((n, w) => n + w.causalFetchCount, 0), nonMcpWindowTotal: passiveWindowsAudit.reduce((n, w) => n + w.nonMcpWindowCount, 0), modelDeltaTotal: passiveWindowsAudit.reduce((n, w) => n + w.modelDelta, 0), mcpBackgroundTotal: passiveWindowsAudit.reduce((n, w) => n + w.mcpBackgroundInWindow, 0) },
      passiveWindowsAudit.length >= 8 && passiveWindowsAudit.every(w => w.causalFetchCount === 0 && w.nonMcpWindowCount === 0 && w.modelDelta === 0))
    check('MD08-host-fingerprint-untouched', 'Installed DSH, official OpenViking plugin package and daily OpenViking config are byte-identical before and after',
      fpBefore, fpAfter, JSON.stringify(fpBefore) === JSON.stringify(fpAfter))
    const failed = checks.filter(c => !c.pass)
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), runId, checks, timeline, scenarios, passiveWindowsAudit, hostFingerprint: { before: fpBefore, after: fpAfter }, summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.map(c => c.id) } }, null, 2), { mode: 0o600 })
    if (fs.existsSync(modelLog)) fs.copyFileSync(modelLog, path.join(rawDir, 'model-requests.jsonl'))
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    console.log(`SUMMARY ${checks.length - failed.length}/${checks.length} passed; out=${outDir}; tempCleaned=${!keepTemp}`)
    process.exitCode = failed.length ? 1 : 0
  }
}
main().catch(e => { console.error(e); process.exit(1) })
