#!/usr/bin/env node
// Isolated Host check for the official Auto Review path preserved by Ghost-Hive #114.
// Real installed DSH Host, real native bash tool call, loopback review model only.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const args = process.argv.slice(2)
let outFile = path.join(os.tmpdir(), 'ghost-hive-114-auto-review-evidence.json')
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') outFile = path.resolve(args[++i])
  else throw new Error('unknown argument: ' + args[i])
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-114-auto-review-'))
const home = path.join(temp, 'home')
const dshHome = path.join(temp, 'dsh')
fs.mkdirSync(home, { recursive: true, mode: 0o700 })
fs.mkdirSync(dshHome, { recursive: true, mode: 0o700 })

let scenario = 'allow'
let mode = 'manual'
const requests = []
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/control') {
      scenario = url.searchParams.get('scenario') ?? 'allow'
      mode = url.searchParams.get('mode') ?? 'manual'
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, scenario, mode })); return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = {}
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch {}
    const text = JSON.stringify(body.messages ?? [])
    const isReview = text.includes('You are the final authorization reviewer for exactly one pending tool call')
    const seq = requests.length + 1
    requests.push({ seq, scenario, mode, model: body.model ?? null, isReview, stream: body.stream === true })
    const created = Math.floor(Date.now() / 1000)
    const base = { id: 'chatcmpl-hive-ar-' + seq, object: 'chat.completion.chunk', created, model: body.model ?? 'mock' }
    const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
    if (isReview) {
      if (scenario === 'failure') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'loopback review service failure', type: 'server_error' } }))
        return
      }
      const reply = scenario === 'allow' ? '{"risk":"low","decision":"allow"}'
        : scenario === 'deny' ? '{"risk":"medium","decision":"deny","reason":"loopback review denied"}'
        : 'not-json'
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 } })
      res.write('data: [DONE]\n\n'); res.end(); return
    }
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUser = messages.map(item => item?.role).lastIndexOf('user')
    const hasToolResult = messages.slice(lastUser + 1).some(item => item?.role === 'tool')
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    if (!hasToolResult) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_ar_' + seq, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo AUTO-REVIEW-BODY-EXECUTED > ' + path.join(temp, 'side-effect.txt') }) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'AUTO-REVIEW-DONE' }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 } })
    }
    res.write('data: [DONE]\n\n'); res.end()
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const controlUrl = 'http://127.0.0.1:' + port
const env = { PATH: process.env.PATH, LANG: process.env.LANG ?? 'en_US.UTF-8', HOME: home, DSH_HOME: dshHome, DSH_TELEMETRY_MODE: 'DISABLED', SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22', HIVE_AUTH_MOCK_KEY: 'loopback-key' }

function overlayText(manualReviewModel) {
  return [
    '- id: agent-default-model',
    '  config:',
    '    provider: "hive-auth-mock"',
    '    model: "mock-exec"',
    '- id: session-title-llm',
    '  disabled: true',
    '- id: session-log-deepseek',
    '  disabled: true',
    ...(manualReviewModel ? [
      '- id: auxiliary-model-auto-review',
      '  config:',
      '    model: { provider: "hive-auth-mock", model: "mock-review" }',
    ] : []),
    '- insert:',
    '    - id: auto-review',
    '      name: "@deepseek-ai/dsh-experimental-auto-review"',
    '    - id: llm-pi-ai-hive-auth-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-auth-mock"',
    '        displayName: "Hive Auth Model Mock"',
    '        apiKeyEnv: "HIVE_AUTH_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify(controlUrl + '/v1'),
    '        models:',
    '          - { id: "mock-exec", name: "Mock Exec", contextWindow: 65536, maxTokens: 1024, input: ["text"], reasoningEfforts: false }',
    '          - { id: "mock-review", name: "Mock Review", contextWindow: 65536, maxTokens: 1024, input: ["text"], reasoningEfforts: false }',
    '',
  ].join('\n')
}
async function setControl(sc) {
  await fetch(controlUrl + '/control?scenario=' + sc)
}
async function runScenario(name, { useManualModel = true } = {}) {
  await setControl(name)
  const overlayPath = path.join(temp, 'overlay-' + name + (useManualModel ? '' : '-default') + '.yml')
  fs.writeFileSync(overlayPath, overlayText(useManualModel), { mode: 0o600 })
  fs.rmSync(path.join(temp, 'side-effect.txt'), { force: true })
  const start = requests.length
  const result = await new Promise(resolve => {
    const child = spawn(NODE, [CLI, '--profile', 'headless', '--patch', overlayPath, '--permission-mode', 'auto', '--approval-policy', 'never', '--json', 'run authorization probe'], { cwd: temp, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString() })
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    child.once('exit', code => resolve({ code, stdout, stderr }))
    child.once('error', error => resolve({ code: 1, stdout, stderr: String(error) }))
  })
  const events = result.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  const toolResult = events.find(event => event.type === 'tool_result') ?? null
  return {
    name, useManualModel, exitCode: result.code,
    sideEffect: fs.existsSync(path.join(temp, 'side-effect.txt')),
    toolResult: toolResult ? { status: toolResult.status ?? null, error: toolResult.error ?? null, result: String(toolResult.result ?? '').slice(0, 260) } : null,
    requests: requests.slice(start),
    stderrTail: result.stderr.slice(-500),
  }
}

const evidence = { schema: 'dsh-ghost-hive.114-auto-review-evidence.v1', issue: 114, result: 'error', hostVersion: null, scenarios: [], checks: {}, error: null }
try {
  evidence.hostVersion = (await new Promise(resolve => {
    const child = spawn(NODE, [CLI, '--version'], { cwd: temp, env })
    let out = ''
    child.stdout.on('data', d => { out += d.toString() })
    child.once('exit', () => resolve(out.trim()))
  }))
  evidence.scenarios.push(await runScenario('allow', { useManualModel: false }))
  for (const name of ['allow', 'deny', 'malformed', 'failure']) evidence.scenarios.push(await runScenario(name))
  const byKey = Object.fromEntries(evidence.scenarios.map(item => [item.name + (item.useManualModel ? '' : ':default'), item]))
  const reviewOf = item => item.requests.find(r => r.isReview) ?? null
  evidence.checks.officialDefaultUsesPrimaryModel = reviewOf(byKey['allow:default'])?.model === 'mock-exec' && byKey['allow:default'].sideEffect === true
  evidence.checks.manualSelectionOnlyReview = byKey.allow.requests.every(r => r.isReview ? r.model === 'mock-review' : r.model === 'mock-exec') && byKey.allow.sideEffect === true
  evidence.checks.allowExecutesOnceWithSingleReview = byKey.allow.requests.filter(r => r.isReview).length === 1 && byKey.allow.sideEffect === true && byKey.allow.toolResult?.status === 'completed'
  evidence.checks.denyFollowsNativeNeverPolicy = byKey.deny.toolResult?.error?.code === 'AUTO_REVIEW_DENIED' && byKey.deny.sideEffect === false && byKey.deny.requests.filter(r => r.isReview).length === 1
  evidence.checks.malformedFollowsNativeFailure = byKey.malformed.toolResult?.error?.code === 'AUTO_REVIEW_FAILED' && byKey.malformed.sideEffect === false && byKey.malformed.requests.filter(r => r.isReview).length === 1
  evidence.checks.serviceFailureFollowsNativeFailure = byKey.failure.toolResult?.error?.code === 'AUTO_REVIEW_FAILED' && byKey.failure.sideEffect === false && byKey.failure.requests.filter(r => r.isReview).length === 1
  evidence.checks.noRetriesOrBypass = evidence.scenarios.every(item => item.exitCode === 0 && item.requests.filter(r => r.isReview).length === 1) && ['deny', 'malformed', 'failure'].every(name => byKey[name].sideEffect === false)
  evidence.result = Object.values(evidence.checks).every(Boolean) ? 'pass' : 'fail'
} catch (error) {
  evidence.error = String(error?.stack ?? error)
} finally {
  server.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, JSON.stringify(evidence, null, 2) + '\n')
for (const [name, pass] of Object.entries(evidence.checks)) process.stdout.write((pass ? 'PASS ' : 'FAIL ') + name + '\n')
process.stdout.write('RESULT ' + evidence.result + '\n')
if (evidence.error) process.stderr.write(evidence.error + '\n')
process.exitCode = evidence.result === 'pass' ? 0 : 1
