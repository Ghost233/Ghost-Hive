#!/usr/bin/env node
// Isolated Host acceptance check for Ghost-Hive #114 (independent authorization model).
// Uses the real installed DSH Host, native auxiliary-model selection, a real Hive
// plugin load and a loopback OpenAI-compatible model. No user config is touched.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const redactSecrets = text => String(text ?? '').replace(/([?&]token=)[^&\s'"]+/g, '$1[REDACTED]')
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')

const args = process.argv.slice(2)
let outFile = path.join(os.tmpdir(), 'ghost-hive-114-auth-model-evidence.json')
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') outFile = path.resolve(args[++i])
  else throw new Error('unknown argument: ' + args[i])
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitUntil(label, fn, timeoutMs = 40000, intervalMs = 100) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}
async function run(file, argv, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, argv, { maxBuffer: 16 * 1024 * 1024, timeout: 90000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-114-host-'))
const dshHome = path.join(temp, 'dsh-home')
const userHome = path.join(temp, 'user-home')
const profileDir = path.join(dshHome, 'profiles/hive-auth-model')
const stateDir = path.join(temp, 'hive-state')
const outProbe = path.join(temp, 'probe-result.json')
for (const dir of [dshHome, userHome, profileDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

const hostEnvBase = {
  PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
  HOME: userHome,
  TMPDIR: '/tmp',
  LANG: 'en_US.UTF-8',
  DSH_HOME: dshHome,
  DSH_PROFILE: 'hive-auth-model',
  DSH_PROFILE_DIR: profileDir,
  DSH_INSTALL_DIR: INSTALL_DIR,
  DSH_NODE_EXECUTABLE: NODE,
  DSH_TELEMETRY_MODE: 'DISABLED',
  SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
}

const initialModels = {
  version: 1,
  global: { roles: { execution: { provider: 'hive-auth-mock', model: 'mock-exec' } } },
  repositories: {},
}
const modelsFile = path.join(stateDir, 'models.json')
fs.writeFileSync(modelsFile, JSON.stringify(initialModels, null, 2) + '\n', { mode: 0o600 })

let scenario = 'allow'
const requests = []
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/control') {
      scenario = url.searchParams.get('scenario') ?? 'allow'
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, scenario })); return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = {}
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch {}
    const text = JSON.stringify(body.messages ?? [])
    const isAuthorization = text.includes('You decide only whether Ghost Hive may START work')
    const seq = requests.length + 1
    requests.push({
      seq, scenario, model: body.model ?? null, isAuthorization,
      stream: body.stream === true,
      systemMatchesAuthorization: isAuthorization,
      messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
    })
    if (scenario === 'failure' && isAuthorization) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'loopback authorization service failure', type: 'server_error', code: 'loopback_failure' } }))
      return
    }
    const reply = !isAuthorization ? 'LOOPBACK-NON-AUTHORIZATION'
      : scenario === 'allow' ? '{"decision":"allow","reason":"scope verified by loopback model"}'
      : scenario === 'deny' ? '{"decision":"deny","reason":"outside scope by loopback model"}'
      : scenario === 'malformed' ? 'not-json'
      : '{"decision":"allow"}'
    const created = Math.floor(Date.now() / 1000)
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const base = { id: 'chatcmpl-hive-auth-' + seq, object: 'chat.completion.chunk', created, model: body.model ?? 'mock' }
      const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 } })
      res.write('data: [DONE]\n\n'); res.end()
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'chatcmpl-hive-auth-' + seq, object: 'chat.completion', created, model: body.model ?? 'mock', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 } }))
    }
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const controlUrl = 'http://127.0.0.1:' + port
const key = crypto.randomBytes(12).toString('hex')

let host = null
let exitInfo = null
let hostLog = ''
const evidence = {
  schema: 'dsh-ghost-hive.114-auth-model-evidence.v1',
  issue: 114, result: 'error', startedAt: new Date().toISOString(),
  hostVersion: null, checks: {}, requests, probe: null, error: null,
}

try {
  // Probe plugin: lives only in temp, loaded by the real isolated Host, calls the
  // same Hive module and real Host llm/auxiliaryModel services for four scenarios.
  const probeDir = path.join(temp, 'hive-auth-probe')
  fs.mkdirSync(probeDir, { recursive: true })
  fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({
    name: 'hive-auth-probe', version: '0.0.0', private: true, type: 'module', main: 'index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(probeDir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: hive-auth-probe',
    "      name: 'hive-auth-probe'",
    '      config: {}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(probeDir, 'index.js'), [
    "import fs from 'node:fs'",
    "import { pathToFileURL } from 'node:url'",
    "export const name = 'hive-auth-probe'",
    "export const inject = ['llm', 'auxiliaryModel']",
    'export async function apply(ctx, config) {',
    '  let timer = null',
    '  const run = async () => {',
    '    const result = { ok: false }',
    '    try {',
    '      const mod = await import(pathToFileURL(config.selectionModule).href)',
    '      const { createStartModelAuthorizer } = await import(pathToFileURL(config.startModelModule).href)',
    '      const slot = mod.bindHiveAuthorizationModelSlot(ctx, null)',
    '      const selection = mod.createHiveAuthorizationSelection({ config: {}, action: "start", slot })',
    '      const chosen = await selection()',
    '      result.taskDescriptors = ctx.auxiliaryModel.list().map(task => ({ id: task.id, settingsNs: task.settingsNs, rowId: task.rowId ?? null, defaultModel: task.defaultModel, defaultEffort: task.defaultEffort }))',
    '      result.hiveTaskOwners = (ctx.auxiliaryModel.tasks?.get("hive-authorization") ?? []).map(task => task.rowId ?? null)',
    '      if (!result.hiveTaskOwners.includes("dsh-ghost-hive")) {',
    '        for (let i = 0; i < 50; i++) { await new Promise(resolve => setTimeout(resolve, 100)); result.hiveTaskOwners = (ctx.auxiliaryModel.tasks?.get("hive-authorization") ?? []).map(task => task.rowId ?? null); if (result.hiveTaskOwners.includes("dsh-ghost-hive")) break }',
    '      }',
    '      result.selected = chosen ? { provider: chosen.provider, model: chosen.model, source: chosen.source, hasConfigure: typeof chosen.configure === "function" } : null',
    '      const scenarios = []',
    '      const modes = [["allow", 101], ["deny", 102], ["malformed", 103], ["failure", 104]]',
    '      for (const [name, number] of modes) {',
    '        await fetch(config.controlUrl + "/control?scenario=" + name)',
    '        const authorize = createStartModelAuthorizer({ llm: () => ctx.llm, getSelection: selection, timeoutMs: 10000 })',
    '        const outcome = await authorize({ record: { repoKey: "local.invalid/acme/repo", number, title: "合成授权任务" }, policy: { mode: "model", modeSource: "global" }, source: { ok: true, evidence: { endKind: "completed" } } })',
    '        scenarios.push({ name, outcome })',
    '      }',
    '      result.scenarios = scenarios',
    '      result.ok = true',
    '    } catch (error) { result.error = String(error?.stack ?? error) }',
    '    fs.writeFileSync(config.outPath, JSON.stringify(result, null, 2) + "\\n")',
    '  }',
    '  timer = setTimeout(() => { run().catch(error => { try { fs.writeFileSync(config.outPath, JSON.stringify({ ok: false, error: String(error?.stack ?? error) }, null, 2) + "\\n") } catch {} }) }, 300)',
    '  ctx.effect?.(() => () => clearTimeout(timer))',
    '}',
    '',
  ].join('\n'))

  const webDump = await run(NODE, [CLI, '--profile', 'hive-auth-model', '--from-default-profile', 'web', '--dump-config'], { cwd: temp, env: hostEnvBase })
  if (webDump.code !== 0) throw new Error('profile init failed: ' + webDump.stderr)
  const add = await run(NODE, [CLI, 'plugin', '--profile', 'hive-auth-model', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
  if (add.code !== 0) throw new Error('plugin add failed: ' + add.stdout + add.stderr)
  const addProbe = await run(NODE, [CLI, 'plugin', '--profile', 'hive-auth-model', 'add', probeDir], { cwd: temp, env: hostEnvBase })
  if (addProbe.code !== 0) throw new Error('probe add failed: ' + addProbe.stdout + addProbe.stderr)

  const overlayPath = path.join(temp, 'overlay.yml')
  fs.writeFileSync(overlayPath, [
    '- id: agent-default-model',
    '  config:',
    '    provider: "hive-auth-mock"',
    '    model: "mock-exec"',
    '- id: session-title-llm',
    '  disabled: true',
    '- id: session-log-deepseek',
    '  disabled: true',
    '- id: workspace-controller',
    '  config:',
    '    documentsDirectory: ' + JSON.stringify(path.join(userHome, 'Documents')),
    '- id: dsh-ghost-hive',
    '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    supervisorProvider: "hive-auth-mock"',
    '    supervisorModel: "mock-supervisor"',
    '    supervisorEnabled: false',
    '- id: auxiliary-model-hive-authorization',
    '  config:',
    '    model:',
    '      provider: "hive-auth-mock"',
    '      model: "mock-auth"',
    '- id: hive-auth-probe',
    '  config:',
    '    outPath: ' + JSON.stringify(outProbe),
    '    controlUrl: ' + JSON.stringify(controlUrl),
    '    selectionModule: ' + JSON.stringify(path.join(PLUGIN_DIR, 'lib/authorization/model-selection.js')),
    '    startModelModule: ' + JSON.stringify(path.join(PLUGIN_DIR, 'lib/start/model.js')),
    '- insert:',
    '    - id: llm-pi-ai-hive-auth-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-auth-mock"',
    '        displayName: "Hive Auth Model Mock"',
    '        apiKeyEnv: "HIVE_AUTH_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify(controlUrl + '/v1'),
    '        models:',
    '          - id: "mock-exec"',
    '            name: "Mock Exec"',
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '          - id: "mock-auth"',
    '            name: "Mock Auth"',
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '          - id: "mock-supervisor"',
    '            name: "Mock Supervisor"',
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '',
  ].join('\n'), { mode: 0o600 })

  const dumpBefore = await run(NODE, [CLI, '--profile', 'hive-auth-model', '--patch', overlayPath, '--dump-config'], { cwd: temp, env: hostEnvBase })
  if (dumpBefore.code !== 0) throw new Error('dump config failed: ' + dumpBefore.stderr)
  evidence.hostVersion = (await run(NODE, [CLI, '--version'], { cwd: temp, env: hostEnvBase })).stdout.trim()
  evidence.checks.configRowPresent = /id:\s*auxiliary-model-hive-authorization/.test(dumpBefore.stdout)
  evidence.checks.probeRowPresent = /id:\s*hive-auth-probe/.test(dumpBefore.stdout)
  evidence.checks.autoReviewRowPresent = /id:\s*auxiliary-model-auto-review/.test(dumpBefore.stdout)
  evidence.composedAgentDefaultModel = (dumpBefore.stdout.match(/- id: agent-default-model[\s\S]{0,220}/) ?? [''])[0].trim()

  const hostPort = await new Promise((resolve, reject) => {
    const s = http.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  host = spawn(NODE, [CLI, '--profile', 'hive-auth-model', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(hostPort), '--no-open'], {
    cwd: temp, env: { ...hostEnvBase, HIVE_AUTH_MOCK_KEY: key }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = '', err = ''
  host.stdout.on('data', c => { out += c.toString() })
  host.stderr.on('data', c => { err += c.toString() })
  host.once('exit', (code, signal) => { exitInfo = { code, signal } })
  hostLog = err
  await waitUntil('web host ready', () => /dsh web: http:\/\/127\.0\.0\.1:/.test(out) || exitInfo, 40000, 150)
  if (exitInfo) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + err.slice(-2000))
  evidence.checks.hivePluginActivated = !/dsh-ghost-hive.*pending/.test(err) && !/dsh-ghost-hive.*failed/.test(err)
  await waitUntil('probe result', () => fs.existsSync(outProbe), 30000, 150)
  evidence.probe = JSON.parse(fs.readFileSync(outProbe, 'utf8'))
  evidence.hostStdoutTail = redactSecrets(out).slice(-3000)
  evidence.hostStderrTail = redactSecrets(err).slice(-2000)

  const modelsAfter = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
  evidence.checks.executionModelPreserved = JSON.stringify(modelsAfter.global.roles.execution) === JSON.stringify(initialModels.global.roles.execution)
  evidence.checks.supervisorConfigPreserved = /supervisorProvider:\s*hive-auth-mock/.test(dumpBefore.stdout) && /supervisorModel:\s*mock-supervisor/.test(dumpBefore.stdout)
  evidence.checks.selectionResolved = evidence.probe.selected?.provider === 'hive-auth-mock' && evidence.probe.selected?.model === 'mock-auth' && evidence.probe.selected?.source === 'auxiliary-model'
  evidence.checks.hiveTaskBound = Array.isArray(evidence.probe.taskDescriptors) && evidence.probe.taskDescriptors.some(task => task.id === 'hive-authorization') && Array.isArray(evidence.probe.hiveTaskOwners) && evidence.probe.hiveTaskOwners.includes('dsh-ghost-hive')
  const byName = Object.fromEntries((evidence.probe.scenarios ?? []).map(item => [item.name, item.outcome]))
  evidence.checks.allow = byName.allow?.decision === 'allow' && byName.allow?.provider === 'hive-auth-mock' && byName.allow?.model === 'mock-auth'
  evidence.checks.deny = byName.deny?.decision === 'deny' && byName.deny?.provider === 'hive-auth-mock' && byName.deny?.model === 'mock-auth'
  evidence.checks.malformed = byName.malformed?.decision === 'uncertain' && byName.malformed?.reason === 'invalid-response'
  evidence.checks.failure = byName.failure?.decision === 'uncertain' && String(byName.failure?.reason ?? '').startsWith('model-failure:')
  const authRequests = requests.filter(r => r.isAuthorization)
  evidence.checks.onlyAuthModelCalled = authRequests.length === 4 && authRequests.every(r => r.model === 'mock-auth')
  evidence.checks.singleCallPerScenario = requests.filter(r => r.isAuthorization).length === 4
  evidence.checks.executionOrSupervisorNotCalled = requests.every(r => r.model === 'mock-auth')
  evidence.result = Object.values(evidence.checks).every(Boolean) && evidence.probe.ok === true ? 'pass' : 'fail'
} catch (error) {
  evidence.result = 'error'
  evidence.error = String(error?.stack ?? error)
  evidence.hostStderrTail = redactSecrets(hostLog).slice(-2000)
} finally {
  if (host && !exitInfo) {
    host.kill('SIGTERM')
    await waitUntil('host exit', () => exitInfo, 8000, 100).catch(() => { try { host.kill('SIGKILL') } catch {} })
  }
  server.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
evidence.finishedAt = new Date().toISOString()
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, JSON.stringify(evidence, null, 2) + '\n')
for (const [name, pass] of Object.entries(evidence.checks)) process.stdout.write((pass ? 'PASS ' : 'FAIL ') + name + '\n')
process.stdout.write('RESULT ' + evidence.result + '\n')
if (evidence.error) process.stderr.write(evidence.error + '\n')
process.exitCode = evidence.result === 'pass' ? 0 : 1
