#!/usr/bin/env node
// Isolated real-Host Web verification for Ghost-Hive #120 (M7 inspection history).
// Real production supervision via local Magpie Luna (codex/gpt-6-luna) creates
// native supervision sessions for two synthetic spaces. The bounded ledger is
// then taken to 1001 records for space A while space B stays at 500; only A's
// earliest summary is evicted and the native session remains readable. A real
// browser reuses the designated Chrome for Testing instance on 127.0.0.1:39227.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-supervis-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const PROFILE = 'hive-inspection-history-120'
const PROVIDER = 'magpie-responses'
const SUPERVISOR_MODEL = 'codex/gpt-6-luna'
const SOL_MODEL = 'codex/gpt-6.2-sol'
const BASE_URL = 'http://127.0.0.1:3425/v1'
const REQUIREMENT = 'REQ-120-README: README.md must contain the exact line HIVE-120-READY.\nREQ-120-SOURCE: src/checkout.js must exist and export a checkoutTotal function.\nREQ-120-READONLY: Supervision only reads and reports; it never edits these files.\n'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(os.tmpdir(), 'hive120-inspection-evidence'), keepTemp: false, timeoutMs: 180_000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') { console.log('usage: node scripts/run-inspection-history-check.mjs [--out DIR] [--keep-temp] [--timeout-ms N]'); process.exit(0) }
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function getFreePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) }) }
async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs; let last = null
  while (Date.now() < deadline) { try { const found = await fn(); if (found) return found } catch (error) { last = error } await sleep(intervalMs) }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + String(last?.message ?? last) : ''))
}
async function run(file, args, options = {}) {
  try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...options }); return { code: 0, stdout, stderr } }
  catch (error) { return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' } }
}
function hashTree(root) {
  const rows = []
  const walk = dir => { for (const name of fs.readdirSync(dir).sort()) { const full = path.join(dir, name); const stat = fs.lstatSync(full); const rel = path.relative(root, full); if (stat.isDirectory()) { walk(full); continue } if (stat.isSymbolicLink()) { rows.push(`${rel} link ${fs.readlinkSync(full)}`); continue } if (stat.isFile()) rows.push(`${rel} ${stat.size} ${sha256(fs.readFileSync(full))}`) } }
  walk(root)
  return { digest: sha256(rows.join('\n')), files: rows }
}
function fingerprintHost() {
  const desktop = path.join(os.homedir(), '.dsh/profiles/desktop')
  return {
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    dshPackage: hashTree(INSTALL_DIR).digest,
    desktopProfile: Object.fromEntries(['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(name => fs.existsSync(path.join(desktop, name))).map(name => [name, sha256File(path.join(desktop, name))])),
  }
}

class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await run(AGENT_BROWSER, full, { env: this.env, timeoutMs: 120_000 })
    if (r.code !== 0) throw new Error(`agent-browser ${args[0]} failed: ${(r.stderr || r.stdout).slice(0, 1500)}`)
    return r.stdout
  }
  async open(url) {
    await this.raw(['open', url])
    const file = path.join(AGENT_BROWSER_SOCKET_DIR, `${this.session}.target`)
    const info = await waitUntil('browser target', () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } })
    this.targetId = info.targetId
  }
  async snapshot() { return this.raw(['snapshot', '-i']) }
  async click(ref) {
    try { await this.raw(['click', `@${ref}`]) } catch { await this.raw(['scrollintoview', `@${ref}`]); await sleep(250); await this.raw(['click', `@${ref}`]) }
  }
  async fill(ref, text) { await this.raw(['fill', `@${ref}`, text]) }
  async select(ref, optionLabel) { await this.raw(['select', `@${ref}`, optionLabel, '--by', 'label']) }
  async press(key) { await this.raw(['press', key]) }
  async evalJs(code) { const out = await this.raw(['eval', code]); try { const parsed = JSON.parse(out.trim()); return typeof parsed === 'string' ? parsed : out } catch { return out } }
  async bodyText() { const out = (await this.raw(['eval', 'document.body.innerText'])).trim(); try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out } }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}
const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }
async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(300); snap = await browser.snapshot(); continue }
    quiet = 0; await browser.click(refOf(line)); await sleep(600); snap = await browser.snapshot()
  }
}
async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  const panel = await waitUntil('hive panel ready', async () => { const s = await browser.snapshot(); return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null })
  const skip = panel.split('\n').find(line => line.includes('button "跳过，稍后再补"') || line.includes('button "Skip and finish later"'))
  if (skip) { await browser.click(refOf(skip)); await waitUntil('wizard dismissed', async () => { const s = await browser.snapshot(); return !s.includes('button "跳过，稍后再补"') && !s.includes('button "Skip and finish later"') }) }
}
async function openInspectionTab(browser) {
  const snap = await waitUntil('inspection tab', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('巡检结果') && (l.includes('tab ') || l.includes('button '))) ? s : null })
  const line = snap.split('\n').find(l => l.includes('巡检结果') && (l.includes('tab ') || l.includes('button ')) && !l.includes('aria-selected=true'))
  if (line) { await browser.click(refOf(line)); await sleep(300) }
  await waitUntil('inspection page loaded', async () => (await browser.evalJs("Boolean(document.querySelector('[data-inspection-page]'))")).includes('true') ? true : null)
}
async function selectByLabel(browser, label, optionLabel) {
  const snap = await waitUntil(`select ${label}`, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('combobox "' + label + '"')) ? s : null })
  const line = snap.split('\n').find(l => l.includes('combobox "' + label + '"'))
  await browser.select(refOf(line), optionLabel); await sleep(350)
}
async function clickButton(browser, name, timeout = 30_000) {
  const snap = await waitUntil('button ' + name, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "' + name + '"') && !l.includes('disabled')) ? s : null }, timeout)
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "' + name + '"') && !l.includes('disabled')))); await sleep(250)
}
async function fillField(browser, label, text) {
  const snap = await waitUntil('field ' + label, async () => { const s = await browser.snapshot(); return s.split('\n').some(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes('"' + label + '"')) ? s : null })
  const line = snap.split('\n').find(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes('"' + label + '"'))
  await browser.fill(refOf(line), text); await sleep(200)
}
async function composerState(browser) {
  const out = (await browser.evalJs("JSON.stringify([...document.querySelectorAll('textarea')].map(t => t.value).concat([...document.querySelectorAll('[contenteditable=\"true\"]')].map(e => e.innerText)))")).trim()
  try { return JSON.parse(out).join('\n') } catch { return out }
}
async function composerRef(browser) {
  const snap = await waitUntil('composer textbox', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
  return refOf(snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')))
}

async function startHost({ cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { out += c.toString(); fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c.toString(); fs.appendFileSync(logPath, c) })
  let url = null
  await waitUntil('host startup', async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out.slice(-1500)}\n${err.slice(-1500)}`)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 45_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}
async function stopHost(host) {
  if (!host) return
  let result = host.getExit()
  if (!result) { host.child.kill('SIGTERM'); result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')]); if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit } }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const rawDir = path.join(options.out, 'raw'); const shotsDir = path.join(options.out, 'screenshots')
  if (fs.existsSync(options.out)) throw new Error('Use a new evidence directory: ' + options.out)
  fs.mkdirSync(rawDir, { recursive: true }); fs.mkdirSync(shotsDir, { recursive: true })
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `hive120-web-${runId}-`))
  const dshHome = path.join(temp, 'dsh-home'); const userHome = path.join(temp, 'user-home'); const documents = path.join(userHome, 'Documents'); const workspace = path.join(temp, 'workspace')
  const profileDir = path.join(dshHome, 'profiles', PROFILE); const stateDir = path.join(temp, 'probe-state'); const hiveStateDir = path.join(temp, 'hive-state')
  const targetA = path.join(temp, 'target-a'); const targetB = path.join(temp, 'target-b'); const overlayPath = path.join(temp, 'inspection.overlay.yml')
  for (const dir of [dshHome, userHome, documents, workspace, stateDir, hiveStateDir, path.join(targetA, 'src'), path.join(targetB, 'src')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const target of [targetA, targetB]) { fs.writeFileSync(path.join(target, 'README.md'), '# Synthetic target\n\nHIVE-120-READY\n'); fs.writeFileSync(path.join(target, 'src/checkout.js'), 'export function checkoutTotal(items) { return items.reduce((sum, item) => sum + item.price, 0) }\n') }
  const targetBefore = { a: hashTree(targetA).digest, b: hashTree(targetB).digest }
  const checks = []; const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id); console.log(`${pass ? 'PASS' : 'FAIL'} ${id}: ${description}`) }
  const evidence = { startedAt: new Date().toISOString(), provider: PROVIDER, supervisorModel: SUPERVISOR_MODEL, solModel: SOL_MODEL, baseURL: BASE_URL, checks, failure: null }
  let host = null, browser = null; let exitCode = 1
  try {
    const hostBefore = fingerprintHost()
    const controlToken = crypto.randomBytes(24).toString('hex')
    const hostEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED', HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential' }
    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('temporary profile init failed: ' + init.stderr.slice(-800))
    const manifestPath = path.join(profileDir, 'package.json'); const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    for (const [name, source] of [['@local/dsh-ghost-hive', PLUGIN_DIR], ['@local/hive-supervis-probe', PROBE_DIR]]) {
      const dest = path.join(profileDir, 'node_modules', ...name.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.cpSync(source, dest, { recursive: true, filter: src => !src.includes('/node_modules/') })
      if (name === '@local/hive-supervis-probe') {
        // Point the probe's relative imports at the SAME copied production bundle so the process-local host registry is shared without any symlink.
        const entry = path.join(dest, 'index.js')
        const rewritten = fs.readFileSync(entry, 'utf8').replaceAll("'../../plugin/dsh-ghost-hive/", "'../dsh-ghost-hive/")
        fs.writeFileSync(entry, rewritten)
      }
      manifest.dependencies[name] = 'file:' + source
      if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name)
      const stat = fs.lstatSync(dest); evidence.symlinks ??= {}; evidence.symlinks[name] = stat.isSymbolicLink()
      if (stat.isSymbolicLink()) throw new Error('temporary profile bundle must be copied, never a symlink: ' + name)
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    evidence.manifestBundles = manifest.dsh.profile.bundles.filter(name => name.startsWith('@local/'))
    // Seed two isolated Hive spaces before the Host starts. Space A keeps the probe's default name so /prepare reuses it.
    const hiveStore = openHiveStore(path.join(hiveStateDir, 'spaces.json'))
    const spaceA = hiveStore.listSpaces().find(space => space.name === 'Synthetic probe') ?? hiveStore.createSpace({ name: 'Synthetic probe' })
    const spaceB = hiveStore.createSpace({ name: '个人' })
    evidence.spaces = { a: { id: spaceA.id, name: spaceA.name }, b: { id: spaceB.id, name: spaceB.name } }
    const modelBlock = (id, label) => ['          - id: ' + JSON.stringify(id), '            name: ' + JSON.stringify(label), '            contextWindow: 1000000', '            maxTokens: 16384', '            input: ["text", "image"]', '            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high', '              xhigh: xhigh', '              max: max', '            compat:', '              supportsStrictMode: true']
    const overlay = [
      '# Temporary isolated overlay for issue #120; never copied to the user profile.',
      '- id: agent-default-model', '  config:', `    provider: ${JSON.stringify(PROVIDER)}`, `    model: ${JSON.stringify(SUPERVISOR_MODEL)}`,
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
      '- id: dsh-ghost-hive', '  config:', `    stateDir: ${JSON.stringify(hiveStateDir)}`, `    supervisorProvider: ${JSON.stringify(PROVIDER)}`, `    supervisorModel: ${JSON.stringify(SUPERVISOR_MODEL)}`, `    supervisorTimeoutMs: ${options.timeoutMs}`, `    diagnosisProvider: ${JSON.stringify(PROVIDER)}`, `    diagnosisModel: ${JSON.stringify(SOL_MODEL)}`, `    diagnosisTimeoutMs: ${options.timeoutMs}`,
      '- id: hive-supervis-probe', '  config:', `    stateDir: ${JSON.stringify(stateDir)}`, `    workspacePath: ${JSON.stringify(targetA)}`, `    controlToken: ${JSON.stringify(controlToken)}`, `    requirement: ${JSON.stringify(REQUIREMENT)}`,
      '- insert:', '    - id: llm-pi-ai-hive-magpie', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', `        provider: ${JSON.stringify(PROVIDER)}`, '        displayName: "Local Magpie via loopback gateway"', '        apiKeyEnv: "HIVE_MAGPIE_PLACEHOLDER"', '        api: "openai-responses"', `        baseURL: ${JSON.stringify(BASE_URL)}`, '        models:', ...modelBlock(SUPERVISOR_MODEL, 'GPT-6 Luna · Magpie (local)'), ...modelBlock(SOL_MODEL, 'GPT-6.2 Sol · Magpie (local)'), ''
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ cwd: workspace, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    const control = await waitUntil('probe control', () => { if (!fs.existsSync(path.join(stateDir, 'control.json'))) return null; try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'control.json'), 'utf8')) } catch { return null } }, 60_000)
    const call = async (method, pathname, body, timeout = 300_000) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': controlToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) })
      const text = await response.text(); let value; try { value = JSON.parse(text) } catch { value = text }
      return { status: response.status, ok: response.ok, value }
    }
    check('W01', 'isolated Host starts with production Hive bundle copied (no node_modules symlink) and real Magpie Luna/Sol selection configured', evidence.symlinks['@local/dsh-ghost-hive'] === false && evidence.symlinks['@local/hive-supervis-probe'] === false && Boolean(host.url), { bundles: evidence.manifestBundles, symlinks: evidence.symlinks })
    // Prepare one synthetic managed target per space through the real native workspace/session registry.
    const prepA = await call('POST', '/prepare', { path: targetA, number: 115 })
    if (!prepA.ok) throw new Error('prepare A failed: ' + JSON.stringify(prepA.value))
    const prepB = await call('POST', '/prepare', { path: targetB, number: 116 })
    if (!prepB.ok) throw new Error('prepare B failed: ' + JSON.stringify(prepB.value))
    const taskA = prepA.value.task; taskA.record.spaceId = spaceA.id; taskA.intake.spaceId = spaceA.id
    const taskB = prepB.value.task; taskB.record.spaceId = spaceB.id; taskB.intake.spaceId = spaceB.id
    evidence.prepared = { a: { issueKey: taskA.record.issueKey, workspaceId: prepA.value.workspaceId, targetSessionId: prepA.value.targetSessionId }, b: { issueKey: taskB.record.issueKey, workspaceId: prepB.value.workspaceId, targetSessionId: prepB.value.targetSessionId } }
    // Real production supervision through the native read-only supervisor (Luna).
    const obsA = await call('POST', '/observe', { task: taskA }, (options.timeoutMs * 3) + 60_000)
    if (!obsA.ok) throw new Error('observe A failed: ' + JSON.stringify(obsA.value).slice(0, 1000))
    const obsB = await call('POST', '/observe', { task: taskB }, (options.timeoutMs * 3) + 60_000)
    if (!obsB.ok) throw new Error('observe B failed: ' + JSON.stringify(obsB.value).slice(0, 1000))
    evidence.observed = { a: obsA.value.checked?.[0] ?? null, b: obsB.value.checked?.[0] ?? null }
    check('W02', 'production supervision completes one real check in each space and writes a retained result per space', obsA.value.checked?.[0]?.status === 'online' && obsB.value.checked?.[0]?.status === 'online', { a: obsA.value.checked?.[0]?.status, b: obsB.value.checked?.[0]?.status })
    const initial = await call('POST', '/inspection-history', {})
    if (!initial.ok) throw new Error('history read failed: ' + JSON.stringify(initial.value))
    const realA = initial.value.records.find(record => record.spaceId === spaceA.id)
    const realB = initial.value.records.find(record => record.spaceId === spaceB.id)
    if (!realA || !realB) throw new Error('missing real inspection records after observe')
    const sessionA = realA.sessionId; const sessionB = realB.sessionId
    evidence.realRecords = { a: realA, b: realB }
    check('W03', 'both real supervision results bind their own native supervisor session and selected Luna model', Boolean(sessionA) && Boolean(sessionB) && sessionA !== sessionB && realA.selection?.provider === PROVIDER && realA.selection?.model === SUPERVISOR_MODEL, { sessionA, sessionB, selection: realA.selection })
    // Take space A to its 1001st retained result; leave space B at 500.
    const baseTime = Date.parse('2026-12-22T00:00:00.000Z')
    const seedItem = (real, index, prefix) => ({ spaceId: real.spaceId, issueKey: real.issueKey, role: real.role, status: 'online', at: new Date(baseTime + index * 1000).toISOString(), reason: null, adviceFull: `${prefix} patrol ${index}`, advice: `${prefix} patrol ${index}`, native: { status: 'aligned', verdict: 'aligned', findings: [], evidence: real.evidence ?? { found: ['src/checkout.js'], missing: [] }, sessionId: real.sessionId, compression: real.compression ?? { compacted: true } }, error: null, changes: [], triggers: ['manual'], findings: [], selection: real.selection })
    const appendItems = async (label, items) => {
      const results = []
      for (let i = 0; i < items.length; i += 40) {
        const response = await call('POST', '/append-inspection-history', { items: items.slice(i, i + 40) })
        if (!response.ok) throw new Error(label + ' append failed: ' + JSON.stringify(response.value).slice(0, 500))
        results.push(...(response.value.results ?? []))
      }
      return results
    }
    await appendItems('A', Array.from({ length: 999 }, (_, i) => seedItem(realA, i + 1, 'A')))
    await appendItems('B', Array.from({ length: 499 }, (_, i) => seedItem(realB, i + 1, 'B')))
    const before1001 = await call('POST', '/inspection-history', {})
    const countA1000 = before1001.value.spaces.find(space => space.id === spaceA.id)
    const countB500 = before1001.value.spaces.find(space => space.id === spaceB.id)
    const appendA1 = { ok: true, value: { results: await appendItems('A-last', [seedItem(realA, 1000, 'A-last')]) } }
    const after = await call('POST', '/inspection-history', { spaceId: spaceA.id, limit: 1, offset: 999 })
    const completeAfter = await call('POST', '/inspection-history', {})
    const cardA = completeAfter.value.spaces.find(space => space.id === spaceA.id)
    const cardB = completeAfter.value.spaces.find(space => space.id === spaceB.id)
    const evictedA = appendA1.value.results[0]?.evicted ?? []
    const oldestA = after.value.records[0] ?? null
    check('W04', '1001st result in space A evicts only the earliest record of A; space B stays at 500 with zero eviction', countA1000?.retained === 1000 && countA1000?.evicted === 0 && countB500?.retained === 500 && countB500?.evicted === 0 && cardA?.retained === 1000 && cardA?.evicted === 1 && cardB?.retained === 500 && cardB?.evicted === 0 && evictedA.length === 1 && evictedA[0]?.id === realA.id && oldestA?.id !== realA.id && oldestA?.seq > realA.seq, { before1001: { a: countA1000, b: countB500 }, after: { a: cardA, b: cardB }, evictedA: evictedA.map(item => item.id), oldestRetainedA: oldestA?.id, realAId: realA.id })
    const gone = await call('POST', '/inspection-session', { id: realA.id })
    const rawAfterEviction = await call('POST', '/inspection-session', { sessionId: sessionA })
    const nativeEventsA = await call('GET', `/events?sessionId=${encodeURIComponent(sessionA)}`)
    check('W05', 'evicted summary id is gone from the ledger, yet its native supervision session remains readable with raw user/supervisor messages', gone.status >= 400 && rawAfterEviction.ok && (rawAfterEviction.value.raw?.messages ?? []).length >= 2 && rawAfterEviction.value.raw.messages.some(message => message.role === 'user') && rawAfterEviction.value.raw.messages.some(message => message.role === 'assistant') && (nativeEventsA.value.events ?? []).length >= (rawAfterEviction.value.raw.messages ?? []).length, { goneStatus: gone.status, goneError: gone.value?.error ?? gone.value, messages: rawAfterEviction.value?.raw?.messages?.length, nativeEvents: nativeEventsA.value?.events?.length })
    evidence.afterEviction = { a: cardA, b: cardB, evictedA, goneStatus: gone.status, rawMessageCount: rawAfterEviction.value?.raw?.messages?.length ?? 0 }

    // Web browser verification on the designated existing Chrome instance.
    browser = new Browser('hive-inspection-' + runId)
    await browser.open(host.url)
    await browser.raw(['set', 'viewport', '1440', '900']); await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser); await openHivePanel(browser); await openInspectionTab(browser)
    await waitUntil('inspection page text', async () => { const text = await browser.bodyText(); return text.includes('各空间保留情况') && text.includes('Synthetic probe') && text.includes('个人') ? text : null })
    const cards = JSON.parse((await browser.evalJs("JSON.stringify([...document.querySelectorAll('.hive-insp-space')].map(node => ({ id: node.getAttribute('data-space-id'), text: node.innerText })))")).trim())
    const webA = cards.find(card => card.id === spaceA.id); const webB = cards.find(card => card.id === spaceB.id)
    check('W06', 'Web inspection tab shows both spaces with retained/capacity/evicted facts from the real ledger', Boolean(webA && webB) && /1000\s*\/\s*1000/.test(webA.text) && /已淘汰最早\s*1/.test(webA.text) && /500\s*\/\s*1000/.test(webB.text) && /已淘汰最早\s*0/.test(webB.text), { webA, webB })
    await browser.screenshot(path.join(shotsDir, '01-inspection-history.png'))
    await selectByLabel(browser, '空间', '个人')
    const filteredB = await waitUntil('filtered space B rows', async () => { const info = JSON.parse((await browser.evalJs("JSON.stringify({ rows: [...document.querySelectorAll('.hive-insp-table tbody tr')].map(r => r.innerText), pager: document.querySelector('.hive-insp-pager')?.innerText ?? '' })")).trim()); return info.rows.length > 0 && info.rows.every(text => text.includes('个人')) && info.pager.includes('共 500 条') ? info : null })
    check('W07', 'space filter narrows the same ledger to space B only and keeps the real total', filteredB.rows.length === 20 && filteredB.rows.every(text => text.includes('个人') && !text.includes('Synthetic probe')), { rows: filteredB.rows.length, pager: filteredB.pager })
    await clickButton(browser, '重置筛选')
    await waitUntil('reset total 1500', async () => { const pager = (await browser.evalJs("document.querySelector('.hive-insp-pager')?.innerText ?? ''")).trim(); return pager.includes('共 1500 条') ? pager : null })
    await fillField(browser, '筛选巡检内容', '#116')
    await clickButton(browser, '筛选')
    const keywordFiltered = await waitUntil('keyword filtered rows', async () => { const info = JSON.parse((await browser.evalJs("JSON.stringify({ rows: [...document.querySelectorAll('.hive-insp-table tbody tr')].map(r => r.innerText), pager: document.querySelector('.hive-insp-pager')?.innerText ?? '' })")).trim()); return info.rows.length > 0 && info.rows.every(text => text.includes('#116')) && info.pager.includes('共 500 条') ? info : null })
    check('W08', 'keyword filter reads the same records across spaces and returns only matching #116 results', keywordFiltered.rows.every(text => text.includes('#116') && text.includes('个人')), { rows: keywordFiltered.rows.length, pager: keywordFiltered.pager })
    await clickButton(browser, '重置筛选')
    await waitUntil('reset headline', async () => (await browser.bodyText()).includes('共 1500 条') ? true : null)
    // Raw history detail on the newest retained result (space A, same native supervisor session).
    await browser.evalJs("document.querySelector('.hive-insp-table tbody tr button').click()")
    const rawDetail = await waitUntil('raw detail loaded', async () => { const state = (await browser.evalJs("document.querySelector('[data-raw-state]')?.getAttribute('data-raw-state') ?? ''")).trim(); if (!state.includes('ok')) return null; const info = JSON.parse((await browser.evalJs("JSON.stringify({ detail: document.querySelector('[data-inspection-detail]')?.innerText ?? '', messages: [...document.querySelectorAll('.hive-insp-message')].map(m => ({ role: m.getAttribute('data-message-role'), text: m.querySelector('.hive-insp-message-text')?.innerText ?? '' })), session: document.querySelector('[data-raw-session]')?.getAttribute('data-raw-session') ?? '' })")).trim()); return info.messages.length >= 2 && info.session ? info : null })
    check('W09', 'opening raw history renders the native supervision session transcript in the Web detail, not just the stored summary', rawDetail.messages.some(message => message.role === 'user') && rawDetail.messages.some(message => message.role === 'assistant' && /VERDICT|aligned|evidence/i.test(message.text)) && rawDetail.session === sessionA && rawDetail.detail.includes('原生原始历史（只读）'), { session: rawDetail.session, messages: rawDetail.messages.map(message => ({ role: message.role, preview: message.text.slice(0, 120) })) })
    await browser.screenshot(path.join(shotsDir, '02-raw-history.png'))
    const eventsBeforeLocate = (await call('GET', `/events?sessionId=${encodeURIComponent(sessionA)}`)).value.events?.length ?? 0
    await clickButton(browser, '定位监督会话')
    const locatedView = await waitUntil('native supervisor session located', async () => { const state = JSON.parse((await browser.evalJs("JSON.stringify({ textbox: Boolean([...document.querySelectorAll('textarea')].find(t => !t.placeholder?.includes('搜索'))), pageVisible: Boolean(document.querySelector('[data-inspection-page]')) })")).trim()); return state.textbox || state.pageVisible === false ? state : null }, 30_000)
    check('W10', 'Locate supervision session opens the native session view without sending a message', locatedView.textbox || locatedView.pageVisible === false, { locatedView })
    const preDraftText = '已有草稿：请保留这段文字。'
    await browser.fill(await composerRef(browser), preDraftText); await sleep(300)
    const preDraft = await composerState(browser)
    if (!preDraft.includes(preDraftText)) throw new Error('failed to seed native draft: ' + preDraft)
    await browser.screenshot(path.join(shotsDir, '03-native-supervisor-session.png'))
    // Return to the inspection page, reopen detail and append the follow-up template to the SAME session's unsent draft.
    await openHivePanel(browser); await openInspectionTab(browser)
    await waitUntil('table ready again', async () => (await browser.evalJs("document.querySelectorAll('.hive-insp-table tbody tr').length > 0")).includes('true') ? true : null)
    await browser.evalJs("document.querySelector('.hive-insp-table tbody tr button').click()")
    await waitUntil('raw detail reloaded', async () => (await browser.evalJs("document.querySelector('[data-raw-state]')?.getAttribute('data-raw-state') === 'ok' && (document.querySelector('[data-raw-session]')?.getAttribute('data-raw-session') ?? '') === " + JSON.stringify(sessionA))).includes('true') ? true : null)
    await clickButton(browser, '在监督会话继续追问')
    const draftAfterFollowup = await waitUntil('follow-up appended and located', async () => { const text = await composerState(browser); return text.includes(preDraftText) && text.includes('[HIVE-INSPECTION-FOLLOWUP]') ? text : null }, 30_000, 400)
    const eventsAfterDraft = (await call('GET', `/events?sessionId=${encodeURIComponent(sessionA)}`)).value.events ?? []
    check('W11', 'follow-up appends its template to the same native supervisor session unsent draft, preserves existing draft text, includes issue/verdict and sends nothing', draftAfterFollowup.indexOf(preDraftText) >= 0 && draftAfterFollowup.indexOf('[HIVE-INSPECTION-FOLLOWUP]') > draftAfterFollowup.indexOf(preDraftText) && draftAfterFollowup.includes(taskA.record.issueKey) && draftAfterFollowup.includes('.hive-insp') === false && eventsAfterDraft.length === eventsBeforeLocate, { draftPreview: draftAfterFollowup.slice(0, 700), eventsBeforeLocate, eventsAfterDraft: eventsAfterDraft.length })
    evidence.draftAfterFollowup = draftAfterFollowup
    await browser.screenshot(path.join(shotsDir, '04-followup-draft.png'))
    // A real user can continue asking in that same native supervisor session: replace the template draft with a concrete question and send it.
    const followupQuestion = '请只读重申你上一轮的结论，并说明你读了哪个文件。只需简短回答。'
    await browser.fill(await composerRef(browser), followupQuestion); await sleep(400)
    const sendSnap = await waitUntil('send button enabled', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null })
    await browser.click(refOf(sendSnap.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
    const followupEvents = await waitUntil('native follow-up reply in the same supervisor session', async () => { const response = await call('GET', `/events?sessionId=${encodeURIComponent(sessionA)}`); const events = response.value.events ?? []; const userIndex = events.findIndex(event => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(followupQuestion)); if (userIndex < 0) return null; const reply = events.slice(userIndex + 1).find(event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).length > 40); return reply ? { events, reply } : null }, 240_000, 1000)
    const replyText = JSON.stringify(followupEvents.reply.data ?? '')
    check('W12', 'the same native supervision session accepts a real follow-up question and produces a new assistant reply', followupEvents.events.length > eventsBeforeLocate && replyText.length > 20, { eventsBefore: eventsBeforeLocate, eventsAfter: followupEvents.events.length, replyPreview: replyText.slice(0, 500) })
    await browser.screenshot(path.join(shotsDir, '05-followup-reply.png'))
    const targetAfter = { a: hashTree(targetA).digest, b: hashTree(targetB).digest }
    check('W13', 'read-only supervisory follow-up never modifies the synthetic target worktrees', targetAfter.a === targetBefore.a && targetAfter.b === targetBefore.b, { before: targetBefore, after: targetAfter })
    const hostAfter = fingerprintHost()
    check('W14', 'isolated verification never changes the user desktop DSH profile or installed Host', JSON.stringify(hostAfter) === JSON.stringify(hostBefore), { before: hostBefore, after: hostAfter })
    evidence.completed = true
    exitCode = failures.length === 0 ? 0 : 1
    if (failures.length > 0) evidence.failure = 'one-or-more-assertions-failed: ' + failures.join(',')
  } catch (error) {
    evidence.failure = String(error?.stack ?? error).slice(0, 6000); console.error('CHECK ERROR: ' + evidence.failure); exitCode = 2
    if (browser) { try { await browser.screenshot(path.join(shotsDir, 'error.png')); evidence.errorBody = (await browser.bodyText()).slice(-5000); evidence.errorDom = (await browser.evalJs("document.querySelector('.hive-insp-page')?.innerText ?? document.body.innerText.slice(0,2000)")).trim().slice(0,5000) } catch (diagError) { evidence.errorDiagnostics = String(diagError?.message ?? diagError) } }
  } finally {
    evidence.finishedAt = new Date().toISOString()
    fs.writeFileSync(path.join(options.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    try { if (browser) await browser.close() } catch {}
    await stopHost(host)
    try { for (const file of ['host.log']) { const p = path.join(rawDir, file); if (fs.existsSync(p)) fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>')) } } catch {}
    if (!options.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  process.exit(exitCode)
}

main().catch(error => { console.error(error); process.exit(1) })
