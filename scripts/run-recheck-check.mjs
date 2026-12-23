#!/usr/bin/env node
// Self-driving end-to-end acceptance for Ghost Hive T58b / #81: per-error
// recheck & safe retry in the diagnostics settings section. It starts the
// INSTALLED DSH Host against a throwaway DSH_HOME, synthetic Git checkout,
// loopback model and gh shim; drives REAL dispatches through a probe plugin;
// copies the probe world into the production plugin stateDir; restarts; and
// then drives the EXISTING Chrome (127.0.0.1:39227) in its own named
// background tab through the five scenes:
//   101 already-succeeded (never re-sent) · 102 unclear (verify, stay waiting)
//   103 provably-lost (safe retry shows the real result, only that issue)
//   104 manual stop (retry blocked, reason preserved) · 105 issue closed
// (unauthorized, refused). Redaction, T58a regression and ledger isolation
// are asserted along the way. Real GitHub is never written; the gh shim only
// answers the loopback reads.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-recheck-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const CHROME_CDP = process.env.HIVE_CHROME_CDP ?? 'http://127.0.0.1:39227'
const PROFILE = 'hive-recheck-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO_NAME
const SECRET = 'hive-SYNTHETIC-' + crypto.randomBytes(8).toString('hex')
const OPAQUE = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/recheck'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitUntil(label, check, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800)); error.body = parsed; throw error }
  return parsed
}

async function initCheckout(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# recheck fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'])
  return fs.realpathSync(checkout)
}

// Loopback-only gh: issue view returns OPEN for every fixture issue except
// 105 (CLOSED = unauthorized scene); 'api user' answers the account probe.
function writeGhShim(binDir, logFile) {
  fs.mkdirSync(binDir, { recursive: true })
  const issueBody = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
  const lines = [
    '#!/usr/bin/env node',
    '(async () => {',
    'const fs = require(' + JSON.stringify('node:fs') + ')',
    'const log = ' + JSON.stringify(logFile),
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(log, JSON.stringify({ args }) + String.fromCharCode(10))',
    'if (args[0] === ' + JSON.stringify('issue') + ' && args[1] === ' + JSON.stringify('view') + ' && args[3] === ' + JSON.stringify('--repo') + ') {',
    '  const number = Number.parseInt(args[2], 10)',
    '  const issueNumber = Number.isSafeInteger(number) ? number : 0',
    '  process.stdout.write(JSON.stringify({',
    '    number: issueNumber,',
    '    title: ' + JSON.stringify('T58b recheck retry') + ' + " #" + issueNumber,',
    '    body: ' + JSON.stringify(issueBody) + ',',
    '    state: issueNumber === 105 ? ' + JSON.stringify('CLOSED') + ' : ' + JSON.stringify('OPEN') + ',',
    '    labels: [],',
    '    url: ' + JSON.stringify('https://github.com/acme-org/service/issues/') + ' + issueNumber,',
    '    author: { login: ' + JSON.stringify('ghost233') + ' },',
    '    updatedAt: ' + JSON.stringify('2026-12-22T00:00:00Z') + ',',
    '  }))',
    '  process.exit(0)',
    '}',
    'if (args.join(' + JSON.stringify(' ') + ') === ' + JSON.stringify('api --hostname github.com user --jq .login') + ') { process.stdout.write(' + JSON.stringify('alice\n') + '); process.exit(0) }',
    'process.stderr.write(' + JSON.stringify('unexpected gh args: ') + ' + args.join(' + JSON.stringify(' ') + '))',
    'process.exit(3)',
    '})().catch(error => { process.stderr.write(String(error)); process.exit(3) })',
  ]
  fs.writeFileSync(path.join(binDir, 'gh'), lines.join('\n'), { mode: 0o700 })
}

function mockRequests(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => { try { return JSON.parse(line) } catch { return null } }).filter(entry => entry && entry.event === 'request')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-recheck-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  fs.mkdirSync(path.join(args.out, 'screenshots'), { recursive: true })
  fs.mkdirSync(path.join(args.out, 'raw'), { recursive: true })
  const rawDir = path.join(args.out, 'raw')

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-recheck-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-recheck-check-')) throw new Error('unexpected temp path ' + temp)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const stateDir = path.join(temp, 'probe-state')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const controlPath = path.join(stateDir, 'control.json')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  for (const dir of [dshHome, userHome, workspace, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  const failures = []
  const check = (id, description, pass, evidence = {}) => {
    checks.push({ id, description, evidence, pass: Boolean(pass) })
    process.stdout.write((pass ? 'PASS  ' : 'FAIL  ') + id + '  ' + description + '\n')
    if (!pass) failures.push(id)
  }

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  writeGhShim(binDir, ghLog)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh'), DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_RECOVER_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }

  let host = null
  let mock = null
  let control = null
    const startHost = async (label, overlayFile, checkoutDir) => {
      fs.rmSync(controlPath, { force: true })
      const webPort = await getFreePort()
      const logPath = path.join(rawDir, 'host-' + label + '.log')
      fs.writeFileSync(logPath, '')
      const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayFile, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: checkoutDir, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let exitInfo = null
      const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
      child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
      child.stderr.on('data', chunk => fs.appendFileSync(logPath, chunk))
      const url = await waitUntil('host ' + label + ' startup', () => {
        if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo))
        const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
        return match ? match[1].trim() : false
      }, 60_000, 200)
      const gotControl = await waitUntil('probe control ' + label, () => fs.existsSync(controlPath) ? JSON.parse(fs.readFileSync(controlPath, 'utf8')) : false, 15_000, 120)
      return { child, exit, getExit: () => exitInfo, url, control: gotControl }
    }
    const stopHost = async current => {
      if (!current || current.getExit() !== null) return
      current.child.kill('SIGTERM')
      await Promise.race([current.exit, sleep(10_000).then(() => null)])
      if (current.getExit() === null) current.child.kill('SIGKILL')
    }

  try {
    const init = await execFileAsync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv }).catch(error => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true }))
    if (init.failed) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-recheck-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-recheck-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-recheck-probe'), 'dir')

    const checkout = await initCheckout(workspace)

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-recover-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_RECOVER_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitUntil('mock LLM ready', () => fs.existsSync(mockReadyFile) ? JSON.parse(fs.readFileSync(mockReadyFile, 'utf8')) : false, 15_000, 120)

    const overlayPath = path.join(temp, 'probe.overlay.yml')
    const overlay = [
      '# Temporary overlay generated by scripts/run-recheck-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-recheck-mock"',
      '    model: "mock-recheck"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: hive-recheck-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-recheck-probe"',
      '    controlToken: ' + JSON.stringify(crypto.randomBytes(24).toString('hex')),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-recheck-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-recheck-mock"',
      '        displayName: "Hive Recheck Mock"',
      '        apiKeyEnv: "HIVE_RECOVER_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-recheck"',
      '            name: "Mock Recheck"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    // ---- Phase 1: real dispatches through the probe, then seed the scenes.
    host = await startHost('one', overlayPath, checkout)
    control = host.control
    process.stdout.write('Host ready: ' + host.url.replace(/token=\S+/, 'token=<redacted>') + '\n')
    const status = () => api(control, 'GET', '/status')
    const recordOf = async number => (await status()).records[String(number)]
    // The production plugin owns the ledger after the restart; the probe keeps a
    // cached copy, so post-restart assertions read the production store file.
    const prodLedger = () => {
      const doc = JSON.parse(fs.readFileSync(path.join(dshHome, 'data', 'dsh-ghost-hive', 'executions.json'), 'utf8'))
      const records = {}
      for (const entry of doc.executions ?? []) records[String(entry.number)] = entry
      return records
    }

    for (const number of [101, 102, 103, 104, 105, 106]) {
      const mockBefore = mockRequests(mockLog).length
      await api(control, 'POST', '/dispatch', { number, deliveryId: 'delivery-' + number })
      await waitUntil('issue ' + number + ' model request', () => mockRequests(mockLog).length > mockBefore ? true : false, 60_000)
      await waitUntil('issue ' + number + ' turn settled', async () => {
        const record = await recordOf(number)
        return record && record.sessionId ? record : false
      }, 60_000)
      await waitUntil('issue ' + number + ' seat released', async () => {
        const current = await api(control, 'POST', '/sync', { number })
        return current.records[String(number)].seat === 'released' ? current.records[String(number)] : false
      }, 90_000)
    }
    const preSeed = await status()
    check('R00', 'six real dispatches landed with their own sessions/worktrees and settled', [101, 102, 103, 104, 105, 106].every(n => {
      const record = preSeed.records[String(n)]
      return record && record.seat === 'released' && record.sessionId && record.deliveries.some(d => d.id === 'delivery-' + n && d.status === 'observed')
    }), Object.fromEntries(Object.entries(preSeed.records).map(([k, v]) => [k, { seat: v.seat, deliveries: v.deliveries.map(d => d.id + ':' + d.status) }])))
    fs.writeFileSync(path.join(rawDir, 'pre-seed-status.json'), JSON.stringify(preSeed, null, 2) + '\n')

    await api(control, 'POST', '/seed', { number: 101, scenario: 'stale-error', secret: SECRET })
    await api(control, 'POST', '/seed', { number: 102, scenario: 'ghost-unknown', secret: SECRET })
    await api(control, 'POST', '/seed', { number: 103, scenario: 'ghost-rejected', secret: SECRET })
    await api(control, 'POST', '/seed', { number: 104, scenario: 'gate-rejected', secret: SECRET })
    await api(control, 'POST', '/seed', { number: 105, scenario: 'ghost-rejected', secret: SECRET })
    await api(control, 'POST', '/seed', { number: 106, scenario: 'ghost-rejected', secret: SECRET })
    const seeded = await status()
    check('R01', 'the six diagnostic scenes are seeded (stale error / unclear / provably-lost x3 / gated)',
      seeded.records['101'].lastError !== null
      && seeded.records['102'].deliveries.some(d => d.id === 'hive-ghost-102' && d.status === 'unknown')
      && seeded.records['103'].deliveries.some(d => d.id === 'hive-rejected-103' && d.status === 'rejected')
      && seeded.records['104'].manualGate?.active === true
      && seeded.records['105'].deliveries.some(d => d.id === 'hive-rejected-105' && d.status === 'rejected')
      && seeded.records['106'].deliveries.some(d => d.id === 'hive-rejected-106' && d.status === 'rejected'),
      { seats: Object.fromEntries(Object.entries(seeded.records).map(([k, v]) => [k, v.seat])) })

    const mockBaseline = mockRequests(mockLog).length

    // ---- Restart with the probe world in the PRODUCTION plugin stateDir, so
    // the diagnostics settings page (the production #80 entry, now with the
    // T58b recheck/retry buttons) reads exactly these real records and native
    // sessions. The production capacity backfill must not re-dispatch anything:
    // every intake already has a ledger record (held or released seat).
    await stopHost(host)
    host = null
    const prodDir = path.join(dshHome, 'data', 'dsh-ghost-hive')
    fs.mkdirSync(prodDir, { recursive: true })
    for (const name of ['spaces.json', 'intakes.json', 'executions.json', 'worktrees.json']) {
      fs.copyFileSync(path.join(stateDir, name), path.join(prodDir, name))
    }
    host = await startHost('two', overlayPath, checkout)
    control = host.control
    await sleep(1500)
    const afterRestart = await status()
    check('R02', 'after the restart the production plugin keeps every ledger record and no auto-dispatch happened',
      [101, 102, 103, 104, 105, 106].every(n => afterRestart.records[String(n)]?.seat === 'held' || afterRestart.records[String(n)]?.seat === 'released')
      && mockRequests(mockLog).length === mockBaseline,
      { mockBefore: mockBaseline, mockAfter: mockRequests(mockLog).length })

    // 重启后生命周期门禁停在「等待人工继续」：按真实用户流程先核对，再显式继续，
    // 否则后续需要派发的场景（如 #103 重投）会被门禁拒绝。
    const lifecycleFile = () => JSON.parse(fs.readFileSync(path.join(prodDir, 'lifecycle.json'), 'utf8'))
    await api(control, 'POST', '/instruct', { text: '核对 Hive 停用窗口' })
    await waitUntil('lifecycle reconciled', () => {
      const state = lifecycleFile()
      return state.phase === 'awaiting-manual-resume' && (state.reconciliations ?? []).length > 0
    })
    await api(control, 'POST', '/instruct', { text: '继续 Hive 调度' })
    await waitUntil('lifecycle manually resumed', () => lifecycleFile().phase === 'active')

    // ---- Browser: the existing Chrome in its own named background tab.
    const session = 'hive-recheck-e2e-' + runId
    const browserEnv = { ...process.env, AGENT_BROWSER_SOCKET_DIR: BROWSER_SOCKET_DIR }
    const browser = async (...bargs) => (await execFileAsync(AGENT_BROWSER, ['--session', session, ...bargs], { env: browserEnv, maxBuffer: 16 * 1024 * 1024 })).stdout
    const evalRaw = async expression => (await browser('eval', expression)).trim()
    const evalString = async expression => { const raw = await evalRaw(expression); try { return String(JSON.parse(raw)) } catch { return raw } }
    const evalJson = async expression => { const raw = await evalRaw('JSON.stringify(' + expression + ')'); return JSON.parse(JSON.parse(raw)) }
    const evalBool = async expression => (await evalRaw('Boolean(' + expression + ')')) === 'true'
    const waitFor = async (expression, label, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try { if (await evalBool(expression)) return } catch { /* page may be navigating */ }
        await sleep(300)
      }
      throw new Error('timed out waiting for ' + label)
    }
    const clickByText = async (selector, text) => evalBool('(() => { const el = [...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(node => node.textContent.includes(' + JSON.stringify(text) + ')); if (!el) return false; el.click(); return true })()')
    const liExpr = (number, source) => '[...document.querySelectorAll(' + JSON.stringify('ul.hive-list li') + ')].find(li => li.innerText.includes(' + JSON.stringify(REPO_KEY + '#' + number) + ') && li.innerText.includes(' + JSON.stringify(source) + '))'
    const clickInLi = (number, source, buttonText) => evalBool('(() => { const li = ' + liExpr(number, source) + '; if (!li) return false; const btn = [...li.querySelectorAll(' + JSON.stringify('button') + ')].find(b => b.textContent.includes(' + JSON.stringify(buttonText) + ')); if (!btn) return false; btn.click(); return true })()')
    const waitOutcome = async (number, source, timeoutMs = 45_000) => {
      const expr = '(() => { const li = ' + liExpr(number, source) + '; return li && li.querySelector(' + JSON.stringify('.hive-outcome') + ') !== null })()'
      await waitFor(expr, 'outcome for ' + number, timeoutMs)
      return evalString('(() => { const li = ' + liExpr(number, source) + '; return li.querySelector(' + JSON.stringify('.hive-outcome') + ').innerText })()')
    }
    // After clicking 重试 an outcome div already exists (from 重查); wait until the
    // action really finishes (the pending buttons re-enable) before reading it.
    const waitActionIdle = async (number, source, timeoutMs = 120_000) => {
      const expr = '(() => { const li = ' + liExpr(number, source) + '; if (!li) return false; const btn = li.querySelector(' + JSON.stringify('button') + '); return btn !== null && !btn.disabled })()'
      await waitFor(expr, 'action idle for ' + number, timeoutMs)
    }
    // A manager turn keeps issuing model requests until it ends; wait for a quiet
    // window before counting, so delivery-backlog timing never flakes the count.
    const waitMockQuiet = async (timeoutMs = 120_000) => {
      await waitUntil('mock requests settle', async () => {
        const count = mockRequests(mockLog).length
        if (count === 0) return false
        await sleep(2500)
        return mockRequests(mockLog).length === count ? count : false
      }, timeoutMs)
      return mockRequests(mockLog).length
    }

    const cdpOk = await fetch(CHROME_CDP + '/json/version', { signal: AbortSignal.timeout(3000) }).then(response => response.ok).catch(() => false)
    check('R03', 'the existing Chrome CDP endpoint is reachable', cdpOk, { cdp: CHROME_CDP })
    if (!cdpOk) throw new Error('Chrome CDP not reachable at ' + CHROME_CDP)
    await browser('open', host.url)
    await waitFor("document.readyState === 'complete'", 'page load')
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '继续') || document.querySelector('textarea, [contenteditable]') !== null", 'app ready')
    let opened = false
    for (let attempt = 0; attempt < 8 && !opened; attempt += 1) {
      const noticeClicked = await evalBool('(() => { const b = [...document.querySelectorAll(\'button\')].find(x => x.textContent.trim() === \'继续\'); if (!b) return false; b.click(); return true })()')
      if (noticeClicked) { await sleep(1200); continue }
      await browser('click', 'body').catch(() => {})
      await browser('press', 'Meta+Alt+,')
      await sleep(1500)
      opened = await evalBool("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))")
    }
    if (!opened) {
      const openedByTrigger = await evalBool("(() => { const el = document.querySelector('button[aria-label=\"设置\"], button[aria-label=\"Settings\"], button[title=\"设置\"]'); if (!el) return false; el.click(); return true })()")
      if (openedByTrigger) {
        await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))", 'settings via trigger', 10_000).catch(() => {})
        opened = await evalBool("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))")
      }
    }
    if (!opened) throw new Error('settings did not open')
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))", 'settings section')
    await clickByText('button', 'Ghost Hive')
    await waitFor("document.querySelector('.hive-diagnostics') !== null", 'diagnostics section')
    await waitFor("document.querySelectorAll('.hive-card').length === 6", 'six capability cards')
    const cards = await evalJson("[...document.querySelectorAll('.hive-card')].map(card => ({ label: card.querySelector('h3')?.textContent ?? '', status: card.querySelector('.hive-card-status')?.textContent ?? '' }))")
    check('R04', 'T58a regression: the six capability cards still render on the real host', cards.length === 6 && ['调度', '原生会话', '远端', '监督', '工作树', '待恢复'].every(label => cards.some(card => card.label === label)), cards)
    const sectionText = await evalString("document.querySelector('.hive-diagnostics').innerText")
    fs.writeFileSync(path.join(args.out, 'section.txt'), sectionText + '\n')
    await browser('screenshot', path.join(args.out, 'screenshots/01-diagnostics.png'))

    const recheckButtons = await evalJson("[...document.querySelectorAll('ul.hive-list li button')].map(b => b.textContent.trim())")
    check('R05', 'every issue-linked error entry shows a per-error 重查 button', recheckButtons.length >= 5 && recheckButtons.every(text => text === '重查' || text === '正在核对…'), recheckButtons)

    // Scene 101: already succeeded → 不重发.
    const mockBefore101 = mockRequests(mockLog).length
    await clickInLi(101, '执行', '重查')
    const outcome101 = await waitOutcome(101, '执行')
    check('R06', 'scene 101 (already succeeded): recheck reports 已完成 and never re-sends', outcome101.includes('已完成') && mockRequests(mockLog).length === mockBefore101, { outcome: outcome101, mockDelta: mockRequests(mockLog).length - mockBefore101 })
    const retryOffered101 = await evalBool('(() => { const li = ' + liExpr(101, '执行') + '; return [...li.querySelectorAll(\'button\')].some(b => b.textContent.includes(\'重试\')) })()')
    check('R07', 'scene 101: no retry button is offered after a succeeded recheck', retryOffered101 === false)

    // Scene 102: unclear → verify first, stay waiting, nothing re-sent.
    const mockBefore102 = mockRequests(mockLog).length
    await clickInLi(102, '投递', '重查')
    const outcome102 = await waitOutcome(102, '投递')
    check('R08', 'scene 102 (unclear receipt): recheck stays waiting with a reviewable reason and re-sends nothing', outcome102.includes('保持等待') && mockRequests(mockLog).length === mockBefore102, { outcome: outcome102, mockDelta: mockRequests(mockLog).length - mockBefore102 })
    const retryOffered102 = await evalBool('(() => { const li = ' + liExpr(102, '投递') + '; return [...li.querySelectorAll(\'button\')].some(b => b.textContent.includes(\'重试\')) })()')
    check('R09', 'scene 102: an unclear result never offers a retry button', retryOffered102 === false)

    // Scene 104: manual stop → blocked, reason preserved, no retry offered.
    await clickInLi(104, '投递', '重查')
    const outcome104 = await waitOutcome(104, '投递')
    check('R10', 'scene 104 (manual stop): recheck is blocked and the gate reason stays reviewable', outcome104.includes('已被拦截') && (outcome104.includes('manual-stop') || outcome104.includes('人工')), { outcome: outcome104 })
    const retryOffered104 = await evalBool('(() => { const li = ' + liExpr(104, '投递') + '; return [...li.querySelectorAll(\'button\')].some(b => b.textContent.includes(\'重试\')) })()')
    const gateAfter104 = prodLedger()['104']?.manualGate
    check('R11', 'scene 104: no retry button and the manual gate stays latched', retryOffered104 === false && gateAfter104?.active === true, { gate: gateAfter104 })

    // Scene 103: provably-lost → 页面只交底草稿 → 真人回合由 #27 执行重试。
    const before103 = prodLedger()
    const mockBefore103 = mockRequests(mockLog).length
    await clickInLi(103, '投递', '重查')
    const outcome103 = await waitOutcome(103, '投递')
    check('R12', 'scene 103 (provably-lost): read-only recheck reports 可安全重试 and offers exactly the retry-draft button', outcome103.includes('可安全重试'), { outcome: outcome103 })
    await clickInLi(103, '投递', '重试草稿')
    await waitActionIdle(103, '投递')
    const outcome103b = await waitOutcome(103, '投递', 60_000)
    check('R13', 'scene 103: the retry hands the exact #27 instruction to the manager UNSENT draft and dispatches nothing from the page',
      outcome103b.includes('已生成恢复指令') && outcome103b.includes('草稿已追加') && outcome103b.includes('请恢复 acme-org/service#103 的派单并明确重投') && mockRequests(mockLog).length === mockBefore103,
      { outcome: outcome103b, mockDelta: mockRequests(mockLog).length - mockBefore103 })
    // 真人回合：同一条指令在总管会话由真实用户发送 → #27 当回合授权 + 同一工单锁内复验执行。
    await api(control, 'POST', '/instruct', { text: '请恢复 acme-org/service#103 的派单并明确重投' })
    await waitUntil('ledger shows the new delivery for 103', async () => {
      const record = prodLedger()['103']
      const fresh = record?.deliveries.find(d => /^hive-recovery-103-\d+$/.test(d.id))
      return fresh && fresh.status !== 'rejected' ? record : false
    }, 120_000)
    const quiet103 = await waitMockQuiet()
    const after103 = prodLedger()
    const new103 = after103['103'].deliveries.find(d => /^hive-recovery-103-\d+$/.test(d.id))
    const old103 = after103['103'].deliveries.find(d => d.id === 'hive-rejected-103')
    const sessionSame = new103 ? after103['103'].sessionId === before103['103'].sessionId : false
    const untouched = ['101', '102', '104', '105', '106'].every(n => JSON.stringify(after103[n]) === JSON.stringify(before103[n]))
    check('R14', 'scene 103: the real user turn redispatches exactly once through #27 (same session, one new delivery, tool-call + redispatch + tool-done requests) with the old rejected key preserved and unrelated issues byte-identical',
      old103?.status === 'rejected' && new103 && sessionSame && untouched && quiet103 >= mockBefore103 + 2 && quiet103 <= mockBefore103 + 12,
      { old103: old103?.status, newDelivery: new103?.id ?? null, sessionSame, mockDelta: quiet103 - mockBefore103, untouched })
    await browser('screenshot', path.join(args.out, 'screenshots/02-retry-result.png'))

    // Scene 106（末版反例）：已准备的草稿 + 发送前底层换成另一仍符合正常重试
    // 条件的已登记失败 → 真实当前总管回合被拒、零新增投递；随后无限制定的
    // 旧普通原生恢复指令仍按原契约成功（证明拒绝来自限定而非状态，且不退级）。
    const mockBefore106 = mockRequests(mockLog).length
    await clickInLi(106, '待恢复', '重查')
    const outcome106 = await waitOutcome(106, '待恢复')
    const retryOffered106 = await evalBool('(() => { const li = ' + liExpr(106, '待恢复') + '; return [...li.querySelectorAll(\'button\')].some(b => b.textContent.includes(\'重试\')) })()')
    check('R15', 'scene 106 setup: the 待恢复 recheck honestly reports 可安全重试', outcome106.includes('可安全重试') && retryOffered106, { outcome: outcome106 })
    await clickInLi(106, '待恢复', '重试草稿')
    await waitActionIdle(106, '待恢复')
    const outcome106b = await waitOutcome(106, '待恢复', 60_000)
    const draftMatch = /恢复指令：([^\n]+)/.exec(outcome106b)
    const draftText = draftMatch?.[1]?.trim() ?? ''
    check('R16', 'scene 106: the draft is prepared with the verified failure identity in the user words (basis clause, no credentials/paths/session ids) and dispatches nothing from the page',
      outcome106b.includes('已生成恢复指令') && outcome106b.includes('草稿已追加') && draftText.includes('诊断错误依据') && /指纹 [0-9a-f]{16}/.test(draftText) && mockRequests(mockLog).length === mockBefore106,
      { draft: draftText.slice(0, 160), mockDelta: mockRequests(mockLog).length - mockBefore106 })
    // 发送前：正式恢复入口对同一张工单做只读 inspect（默认动作，零投递），登记
    // 版本被真实推进——此时现场仍存在仍符合正常重试条件的失败（持久化拒绝）。
    const beforeInspect106 = prodLedger()['106'].updatedAt
    await api(control, 'POST', '/instruct', { text: '请恢复 acme-org/service#106 的派单' })
    await waitUntil('the inspect sync advances the 106 ledger version', async () => {
      const record = prodLedger()['106']
      return record && record.updatedAt !== beforeInspect106 ? record : false
    }, 120_000)
    await waitMockQuiet()
    const mockAfterInspect106 = mockRequests(mockLog).length
    // (a) 旧页面按钮：该错误的「重查」按钮来自版本移动前的页面快照（重试按钮在
    // 草稿交底后已按回执收起），点击后页面侧指纹核验拒绝、零投递。
    await clickInLi(106, '待恢复', '重查')
    await waitActionIdle(106, '待恢复')
    const outcome106c = await waitOutcome(106, '待恢复', 60_000)
    check('R17', 'scene 106a: the stale page button (from the pre-move snapshot) is refused as a version mismatch with zero native reads', outcome106c.includes('已不是当前显示的版本') && mockRequests(mockLog).length === mockAfterInspect106, { outcome: outcome106c, mockDelta: mockRequests(mockLog).length - mockAfterInspect106 })
    // (b) 已准备的草稿在真实当前总管回合发送：#27 锁内复验身份 → 拒绝，零新增投递。
    await api(control, 'POST', '/instruct', { text: draftText })
    const quiet106Refused = await waitMockQuiet()
    check('R18', 'scene 106b: sending the prepared draft in the real current manager turn is refused by the in-lock identity re-check with zero new deliveries',
      !prodLedger()['106'].deliveries.some(d => /^hive-recovery-106/.test(d.id)) && quiet106Refused >= mockAfterInspect106 + 2,
      { mockDelta: quiet106Refused - mockAfterInspect106 })
    // (c) 无限制定的旧普通原生恢复指令：同一现场仍按原契约重试成功。
    const before106bare = prodLedger()
    const mockBefore106bare = mockRequests(mockLog).length
    await api(control, 'POST', '/instruct', { text: '请恢复 acme-org/service#106 的派单并明确重投' })
    await waitUntil('ledger shows the bare-instruction redelivery for 106', async () => {
      const record = prodLedger()['106']
      const fresh = record?.deliveries.find(d => /^hive-recovery-106-\d+$/.test(d.id))
      return fresh && fresh.status !== 'rejected' ? record : false
    }, 120_000)
    const quiet106bare = await waitMockQuiet()
    const after106bare = prodLedger()
    const new106 = after106bare['106'].deliveries.find(d => /^hive-recovery-106-\d+$/.test(d.id))
    check('R19', 'scene 106c: the unconstrained plain recovery instruction still redispatches per the original contract (same session, old rejected key preserved)',
      new106 && after106bare['106'].sessionId === before106bare['106'].sessionId && after106bare['106'].deliveries.find(d => d.id === 'hive-rejected-106')?.status === 'rejected' && quiet106bare >= mockBefore106bare + 2,
      { newDelivery: new106?.id ?? null, mockDelta: quiet106bare - mockBefore106bare })
    await browser('screenshot', path.join(args.out, 'screenshots/03-stale-draft-refused.png'))

    // Scene 105: 缺授权（工单已关闭）——草稿照交底，但 #27 执行自身拒绝，零新增投递。
    const mockBefore105 = mockRequests(mockLog).length
    await clickInLi(105, '投递', '重查')
    const outcome105 = await waitOutcome(105, '投递')
    const retryOffered105 = await evalBool('(() => { const li = ' + liExpr(105, '投递') + '; return [...li.querySelectorAll(\'button\')].some(b => b.textContent.includes(\'重试\')) })()')
    check('R20', 'scene 105 (issue closed): recheck still classifies the receipt honestly and hands off the draft', outcome105.includes('可安全重试') && retryOffered105, { outcome: outcome105 })
    await clickInLi(105, '投递', '重试草稿')
    await waitActionIdle(105, '投递')
    const outcome105b = await waitOutcome(105, '投递', 60_000)
    const draftApplied105 = outcome105b.includes('已生成恢复指令') && outcome105b.includes('草稿已追加')
    check('R21', 'scene 105: the draft hand-off itself succeeds (the closed state is #27\'s execution-time refusal)', draftApplied105 && mockRequests(mockLog).length === mockBefore105, { outcome: outcome105b, mockDelta: mockRequests(mockLog).length - mockBefore105 })
    await api(control, 'POST', '/instruct', { text: '请恢复 acme-org/service#105 的派单并明确重投' })
    const quiet105 = await waitMockQuiet()
    check('R22', 'scene 105: the #27 execution itself refuses the closed issue (fresh read) with zero new deliveries',
      !prodLedger()['105'].deliveries.some(d => /^hive-recovery-105/.test(d.id)) && quiet105 >= mockBefore105 + 2 && quiet105 <= mockBefore105 + 8,
      { mockDelta: quiet105 - mockBefore105 })
    await browser('screenshot', path.join(args.out, 'screenshots/03-blocked-closed.png'))

    // Redaction boundary: nothing sensitive reaches the page or the outcomes.
    const pageText = await evalString("document.querySelector('.hive-diagnostics').innerText")
    const sessionIds = (await status()).sessions.map(row => row.sessionId)
    const worktreePaths = [101, 102, 103, 104, 105, 106].map(n => path.join(checkout, '.worktree', 'issue-' + n))
    const forbidden = [SECRET, OPAQUE, 'alice:', ...sessionIds, ...worktreePaths, '/Users/fixture/private']
    const leaks = forbidden.filter(value => pageText.includes(value))
    check('R23', 'no synthetic credential, session id or worktree path appears in the page or any outcome', leaks.length === 0, { checked: forbidden.length, leaks })
    fs.writeFileSync(path.join(args.out, 'redaction-check.txt'), ['checked ' + forbidden.length + ' synthetic values', 'leaks ' + JSON.stringify(leaks), 'result ' + (leaks.length === 0 ? 'PASS' : 'FAIL'), ''].join('\n'))

    // Clipboard copy still delivers the exact redacted Remote text (T58a path).
    const intercepted = await evalBool("(() => { try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__hiveCopied = String(text) } } }); return true } catch { return false } })()")
    await clickByText('button', '复制脱敏诊断')
    await waitFor("typeof window.__hiveCopied === 'string'", 'captured clipboard text')
    const captured = await evalString('window.__hiveCopied')
    const preview = await evalString("document.querySelector('.hive-copy-preview')?.value ?? ''")
    check('R24', 'T58a regression: the copy button still passes exactly the official redacted text', intercepted && captured.length > 0 && captured === preview && !captured.includes(SECRET), { equal: captured === preview })
    fs.writeFileSync(path.join(args.out, 'copied-redacted.txt'), captured)
  } catch (error) {
    check('R99', 'the acceptance flow ran to completion', false, { error: String(error?.message ?? error) })
  } finally {
    await execFileAsync(AGENT_BROWSER, ['--session', 'hive-recheck-e2e-' + runId, 'close'], { env: { ...process.env, AGENT_BROWSER_SOCKET_DIR: BROWSER_SOCKET_DIR } }).catch(() => {})
    await stopHost(host)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await new Promise(resolve => mock.once('exit', resolve)).catch(() => {}) }
    const summary = { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures }
    const inputs = {
      runId, generatedAt: new Date().toISOString(), secret: SECRET, opaqueSensitive: OPAQUE,
      chrome: CHROME_CDP, profile: PROFILE,
      scenes: {
        '101': 'already-succeeded (stale lastError, settled seat) → 重查不重发',
        '102': 'unknown delivery receipt, seat held → 先核实，保持等待',
        '103': 'persisted native rejection → 页面只交底草稿；真人回合 #27 重试（同会话、一条新投递、旧键保留、其它零写）',
        '104': 'persisted rejection + latched manual gate → 拦截，原因保留',
        '105': 'persisted rejection, issue CLOSED via gh shim → 草稿交底但 #27 执行拒绝，零新增投递',
        '106': 'provably-lost → 底层失败变化后旧页面按钮指纹过期 → 版本不符拒绝，零新增投递',
      },
    }
    fs.writeFileSync(path.join(args.out, 'inputs.json'), JSON.stringify(inputs, null, 2) + '\n')
    fs.writeFileSync(path.join(args.out, 'acceptance.json'), JSON.stringify({ runId, checks, summary }, null, 2) + '\n')
    process.stdout.write('checks ' + summary.passed + '/' + summary.total + (summary.failed.length ? ' failed: ' + summary.failed.join(',') : '') + '\n')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write('temp kept: ' + temp + '\n')
    if (failures.length > 0) return 1
  }
  return 0
}

process.exitCode = await main()