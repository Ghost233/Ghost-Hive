#!/usr/bin/env node
// Isolated Host acceptance for #109. Uses throwaway HOME/DSH_HOME/profile under the OS
// temporary directory and a loopback model; never opens a browser or touches ~/.dsh.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const PROFILE = 'hive-approval-shared-probe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const outArg = process.argv.indexOf('--out')
const OUT = outArg >= 0 ? path.resolve(process.argv[outArg + 1]) : path.join(REPO, 'docs/approval/verification.json')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-109-approval-'))
const rawDir = path.join(temp, 'raw'); fs.mkdirSync(rawDir)
const stateDir = path.join(temp, 'state'); fs.mkdirSync(stateDir)
const checkout = path.join(temp, 'fixture'); fs.mkdirSync(checkout)
const home = path.join(temp, 'home'); fs.mkdirSync(home)
const dshHome = path.join(temp, 'dsh-home'); fs.mkdirSync(dshHome)
const profileDir = path.join(dshHome, 'profiles', PROFILE)
const docsDir = path.join(temp, 'documents'); fs.mkdirSync(docsDir)
const gitEnv = { PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Probe', GIT_AUTHOR_EMAIL: 'probe@example.invalid', GIT_COMMITTER_NAME: 'Probe', GIT_COMMITTER_EMAIL: 'probe@example.invalid' }
const children = []
function cleanup() { for (const c of children) { try { c.kill('SIGTERM') } catch {} } }
process.on('exit', cleanup)
async function execChecked(file, args, options) { try { return await execFileAsync(file, args, { maxBuffer: 8 * 1024 * 1024, timeout: 120_000, ...options }) } catch (e) { throw new Error(file + ' ' + args.join(' ') + ': ' + (e.stderr ?? e.message)) } }
async function getFreePort() { return await new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)) }) }) }
async function waitFile(file, timeout) { const until = Date.now() + timeout; while (Date.now() < until) { if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch {} } await sleep(100) } throw new Error('timeout waiting for ' + file) }
async function call(control, method, pathname, body) { const r = await fetch('http://127.0.0.1:' + control.port + pathname, { method, headers: { 'x-hive-probe-token': control.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(100_000) }); const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t } if (!r.ok) throw new Error(method + ' ' + pathname + ': ' + t.slice(0, 3000)); return j }
let host
try {
  await execChecked('git', ['init', '-b', 'main', checkout], { env: gitEnv })
  fs.writeFileSync(path.join(checkout, 'README.md'), '# Isolated #109 fixture\n')
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  await execChecked('git', ['-C', checkout, 'add', 'README.md', '.gitignore'], { env: gitEnv })
  await execChecked('git', ['-C', checkout, 'commit', '-m', 'fixture baseline'], { env: gitEnv })
  const mockKey = 'hive-approval-shared-probe-key'
  const mockReadyFile = path.join(temp, 'mock-ready.json'), mockLog = path.join(rawDir, 'mock-requests.jsonl')
  const mock = spawn(NODE, [path.join(REPO, 'scripts/mock-approval-shared-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], { cwd: temp, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(mock)
  fs.writeFileSync(path.join(rawDir, 'mock.log'), ''); mock.stdout.on('data', c => fs.appendFileSync(path.join(rawDir, 'mock.log'), c)); mock.stderr.on('data', c => fs.appendFileSync(path.join(rawDir, 'mock.log'), c))
  const mr = await waitFile(mockReadyFile, 10_000)
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', TMPDIR: temp, LANG: process.env.LANG ?? 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh'), DSH_NODE_EXECUTABLE: NODE, HIVE_APPROVAL_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED' }
  const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: temp, env })
  const manifestPath = path.join(profileDir, 'package.json'), manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  const local = { 'dsh-ghost-hive': path.join(REPO, 'plugin/dsh-ghost-hive'), '@local/hive-approval-shared-probe': path.join(REPO, 'scripts/run-approval/probe'), '@deepseek-ai/dsh-experimental-auto-review': path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-experimental-auto-review') }
  for (const [name, dir] of Object.entries(local)) { manifest.dependencies[name] = 'file:' + dir; if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name); const link = path.join(profileDir, 'node_modules', name); fs.mkdirSync(path.dirname(link), { recursive: true }); try { fs.rmSync(link, { recursive: true, force: true }) } catch {} fs.symlinkSync(dir, link, 'dir') }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const probePort = await getFreePort(), webPort = await getFreePort()
  const presetArg = process.argv.indexOf('--default-preset') >= 0 ? process.argv[process.argv.indexOf('--default-preset') + 1] : 'standard'
  const overlay = ['- id: agent-preset-registry', '  config:', '    default: ' + JSON.stringify(presetArg), '- id: agent-default-model', '  config:', '    provider: "hive-approval-mock"', '    model: "mock-approval"', '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true', '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(docsDir), '- id: hive-approval-shared-probe', '  config:', '    stateDir: ' + JSON.stringify(stateDir), '    workspacePath: ' + JSON.stringify(checkout), '    spaceId: "space-approval-shared-probe"', '- insert:', '    - id: llm-pi-ai-hive-approval-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:', '        provider: "hive-approval-mock"', '        displayName: "Hive Approval Shared Mock"', '        apiKeyEnv: "HIVE_APPROVAL_MOCK_KEY"', '        api: "openai-completions"', '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mr.port + '/v1'), '        models:', '          - id: "mock-approval"', '            name: "Mock Approval Shared"', '            contextWindow: 65536', '            maxTokens: 2048', '            input: ["text"]', '            reasoningEfforts: false', ''].join('\n')
  const rules = process.argv.includes('--rules')
  if (rules && outArg < 0) throw new Error('--rules requires a separate --out')
  const composition = rules ? fs.readFileSync(path.join(REPO, 'plugin/dsh-ghost-hive/docs/auto-review.patch.yml'), 'utf8') : ''
  const overlayPath = path.join(temp, 'overlay.yml'); fs.writeFileSync(overlayPath, overlay + composition)
  const hostLog = path.join(rawDir, 'host.log'); fs.writeFileSync(hostLog, '')
  host = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: temp, env, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(host)
  host.stdout.on('data', c => fs.appendFileSync(hostLog, c)); host.stderr.on('data', c => fs.appendFileSync(hostLog, c))
  let exited = null; host.once('exit', (code, signal) => { exited = { code, signal } })
  const controlFile = path.join(stateDir, 'control.json')
  const until = Date.now() + 50_000; let control
  while (Date.now() < until) { if (exited) throw new Error('Host exited early ' + JSON.stringify(exited) + '\n' + fs.readFileSync(hostLog, 'utf8').slice(-4000)); if (fs.existsSync(controlFile)) { try { control = JSON.parse(fs.readFileSync(controlFile, 'utf8')); break } catch {} } await sleep(200) }
  if (!control) throw new Error('Host control timeout\n' + fs.readFileSync(hostLog, 'utf8').slice(-4000))
  console.log('Host ready on ' + webPort + ', probe ' + control.port + ', raw=' + rawDir)
  const args = process.argv.slice(2)
  const modeArg = args.indexOf('--mode') >= 0 ? args[args.indexOf('--mode') + 1] : null
  const surfaceArg = args.indexOf('--surface') >= 0 ? args[args.indexOf('--surface') + 1] : 'ordinary'
  const slotArg = args.indexOf('--slot') >= 0 ? args[args.indexOf('--slot') + 1] : 's1'
  const suiteArg = args.indexOf('--suite') >= 0 ? args[args.indexOf('--suite') + 1] : null
  const caselist = modeArg ? [{ surface: surfaceArg, mode: modeArg, slot: slotArg }] : suiteArg === 'hive-ptc' ? [
    { surface: 'hive', mode: 'ptc-allow', slot: 'hp1' },
    { surface: 'hive', mode: 'ptc-repeat', slot: 'hp2' },
    { surface: 'hive', mode: 'ptc-deny', slot: 'hp3' },
  ] : [
    { surface: 'ordinary', mode: 'native-allow', slot: 'on1' },
    { surface: 'hive', mode: 'native-allow', slot: 'hn1' },
    { surface: 'ordinary', mode: 'ptc-allow', slot: 'op1' },
    { surface: 'ordinary', mode: 'native-repeat', slot: 'or1' },
    { surface: 'hive', mode: 'native-repeat', slot: 'hr1' },
    { surface: 'ordinary', mode: 'ptc-repeat', slot: 'op2' },
    { surface: 'ordinary', mode: 'native-deny', slot: 'od1' },
    { surface: 'hive', mode: 'native-deny', slot: 'hd1' },
    { surface: 'ordinary', mode: 'ptc-deny', slot: 'pd1' },
  ]
  const results = []
  if (rules && !modeArg) caselist.push(...caselist.filter(c => c.mode.endsWith('repeat')).map(c => ({ ...c, revoked: true })))
  for (const { surface, mode, slot, revoked } of caselist) {
    const hit = rules && !revoked && mode.endsWith('repeat')
    const grant = hit ? (await call(control, 'POST', '/rule', { mode, slot }))[0] : null
    const marker = '[HIVE-APPROVAL mode=' + mode + ' slot=' + slot + ']'
    const instruction = marker + ' Isolated fixture only. Invoke hive_probe_effect exactly once with mode=' + mode + ' and slot=' + slot + (mode.startsWith('ptc') ? ' using the native PTC run_code tool and await tools.hive_probe_effect.' : ' using the native tool.') + ' Then report completion without further tool calls.'
    const req = surface === 'hive' ? { instruction, timeoutMs: 55_000 } : { instruction, timeoutMs: 55_000, agentPreset: mode.startsWith('ptc') ? 'ptc' : 'standard' }
    const readMock = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const mockBefore = readMock().length
    let result; try { result = await call(control, 'POST', surface === 'hive' ? '/dispatch' : '/run', req) } catch (e) { result = { error: String(e.message) } }
    const modelCalls = readMock().slice(mockBefore).map(({ review, mode: callMode, decision, call: issued, toolCount }) => ({ review, mode: callMode, decision, issuedTool: issued?.name ?? null, toolCount }))
    result = { ...result, modelCalls, mainModelCalls: modelCalls.filter(c => !c.review).length, reviewerCalls: modelCalls.filter(c => c.review).length }
    if (grant) await call(control, 'POST', '/rule', { remove: grant.id })
    results.push({ surface, mode, slot, hit, revoked, ...result }); console.log(surface, mode, '->', JSON.stringify({ error: result.error, ended: result.ended, effects: result.effects?.length, approvals: result.approvals?.length, reviewerCalls: result.reviewerCalls, status: result.status }))
  }
  const boundaries = rules && !modeArg && !suiteArg
    ? await (await import('./rule-boundaries.mjs')).checkBoundaries(
      (route, body) => call(control, 'POST', route, body),
      () => fs.readFileSync(mockLog, 'utf8').split('\n').filter(l => l && JSON.parse(l).review).length,
    ) : []
  const errors = results.filter(r => {
    const denied = r.mode.endsWith('-deny')
    const count = r.mode.endsWith('-repeat') ? 2 : 1
    return r.error || !r.ended || r.effects?.length !== (denied ? 0 : count)
      || r.reviewerCalls !== (r.hit ? 0 : count) || r.approvals?.length !== (denied ? 1 : 0)
      || (denied && r.approvals[0].outcome !== 'rejected')
  })
  const acceptance = {
    nativeApprovalSharing: { status: errors.length === 0 ? 'passed' : 'not-passed', cases: results.map(r => r.surface + '/' + r.mode) },
    exactWhitelistHit: {
      status: 'not-passed',
      configured: false,
      actualHitObserved: false,
      reason: 'Installed DSH 0.4.0-alpha.1 exposes no exact tool-name-and-arguments whitelist interface to Auto approval review, so no whitelist could be configured in this isolated Host.',
      evidence: {
        cases: ['ordinary/native-repeat', 'hive/native-repeat', 'ordinary/ptc-repeat', 'hive/ptc-repeat'],
        observation: 'Default baseline only: with no whitelist configured, identical repeated tool and arguments were each reviewed again. This is not a configured-whitelist hit experiment.',
      },
      sourceEvidence: [
        '@deepseek-ai/dsh-experimental-auto-review@0.4.0-alpha.1 src/index.ts:754-777,675-699: every Auto-gated tools/pre-execute calls classifyRisk; no allowlist lookup or review-result cache precedes the model request.',
        '@deepseek-ai/dsh-tool-registry-native@0.4.0-alpha.1 README.md:34,src/index.ts:17: config.allow is a string[] of tool names only; it has no arguments or approval outcome.',
        '@deepseek-ai/dsh-permission-presets@0.4.0-alpha.1 README.md:133: presets bundle sandbox mode and approval policy only, not an exact-call whitelist.',
        '@deepseek-ai/dsh/docs/subsystems/approval.md:21-28: allowed-once grants only the asked-about action and each request has a fresh id.',
      ],
    },
  }
  if (rules) acceptance.exactWhitelistHit = { configured: true, actualHitObserved: results.some(r => r.hit && r.reviewerCalls === 0 && r.effects?.length === 2), status: !errors.length && results.some(r => r.hit) && results.some(r => r.revoked) ? 'passed' : 'not-passed' }
  const evidence = results.map(({ surface, mode, slot, hit, revoked, ended, error, events, effects, approvals, modelCalls, mainModelCalls, reviewerCalls }) => ({
    surface, mode, slot, ...(rules && { hit, revoked }), ended, error: error ? 'probe failed' : undefined, mainModelCalls, reviewerCalls, modelCalls,
    effects: effects?.map(({ mode, slot }) => ({ mode, slot })),
    approvals: approvals?.map(({ toolName, outcome }) => ({ toolName, outcome })),
    events: events?.map(({ seq, type, data }) => ({ seq, type, data: {
      name: data.name, arguments: data.arguments, isError: data.isError, toolName: data.toolName,
      outcome: data.outcome, error: data.error ? { code: data.error.code } : undefined,
    } })),
  }))
  const report = { generatedAt: new Date().toISOString(), dshVersion: '0.4.0-alpha.1', defaultPreset: presetArg, host: 'isolated loopback', acceptance, results: evidence, ...(rules && { boundaries }) }
  fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n')
  console.log('report ' + OUT)
  if (errors.length) process.exitCode = 2
} finally {
  for (const c of children) { try { c.kill('SIGTERM') } catch {} }
  await sleep(800)
  if (!process.argv.includes('--keep-temp')) { try { fs.rmSync(temp, { recursive: true, force: true }) } catch {} } else console.log('kept temp: ' + temp)
}
