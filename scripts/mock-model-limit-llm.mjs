// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T54b
// (issue #74, Q95) check. The real DSH Host, Agent loop, session log and
// persistence run; only the remote model provider is replaced by this loopback
// stub. TWO separately configured provider routes point here (different
// baseURL paths) to simulate two independent subscriptions; the failure
// state is chosen per request from scenario files the check script flips.
// The 401/403 bodies deliberately echo credential-shaped DECOYS (api key,
// Authorization bearer, credentialed URL) so the check can prove Hive's new
// ledgers and reminders never persist or surface raw provider error text.
// No real plan, quota or credential is ever touched.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const scenarioFileA = arg('--scenario-file-a') ?? '/tmp/hive-ml-scenario-a'
const scenarioFileB = arg('--scenario-file-b') ?? '/tmp/hive-ml-scenario-b'
const apiKeyA = process.env.HIVE_ML_MOCK_KEY_A ?? 'hive-ml-mock-key-a'
const apiKeyB = process.env.HIVE_ML_MOCK_KEY_B ?? 'hive-ml-mock-key-b'

// Credential-shaped DECOYS that must never appear in Hive stores/reminders.
export const DECOY = {
  bearer: 'hive-leak-bearer-1234567890abcdef',
  key: 'sk-test-LEAK-9f8e7d6c5b4a',
  url: 'https://leakuser:leakpass@api.example.com/v1/chat',
}

let requestSeq = 0
function log(entry) {
  if (logFile === undefined) return
  fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

function currentScenario(file) {
  try { return fs.readFileSync(file, 'utf8').trim() || 'ok' } catch { return 'ok' }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => { try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}

function withDecoys(message) {
  return message + ' (Authorization: Bearer ' + DECOY.bearer + ') (api_key=' + DECOY.key + ') docs ' + DECOY.url
}

const SCENARIOS = {
  ok: { status: 200, scenario: 'ok' },
  'rate-limit': {
    status: 429,
    scenario: 'rate-limit',
    headers: { 'retry-after': '8' },
    body: { error: { message: '429 Too Many Requests: rate_limit_exceeded, retry after 8', code: 'rate_limit_exceeded' } },
  },
  quota: {
    status: 403,
    scenario: 'quota',
    body: { error: { message: withDecoys('insufficient_quota: shared quota exhausted, top up required'), code: 'insufficient_quota' } },
  },
  auth: {
    status: 401,
    scenario: 'auth',
    body: { error: { message: withDecoys('401 Unauthorized: invalid api key provided'), code: 'invalid_api_key' } },
  },
  transient: {
    status: 500,
    scenario: 'transient',
    body: { error: { message: '500 Internal Server Error: temporarily unavailable', code: 'internal_server_error' } },
  },
}

function sse(res, body, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-ml-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock' }
  const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid, scenarioA: currentScenario(scenarioFileA), scenarioB: currentScenario(scenarioFileB) }))
      return
    }
    const match = url.pathname.match(/^\/(sub-a|sub-b)\/v1\/chat\/completions$/)
    if (req.method !== 'POST' || match === null) { res.writeHead(404); res.end(); return }
    const subscription = match[1] === 'sub-a' ? 'A' : 'B'
    const expectedKey = subscription === 'A' ? apiKeyA : apiKeyB
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + expectedKey
    const body = await readJsonBody(req)
    const seq = ++requestSeq
    const scenarioKey = authOk ? currentScenario(subscription === 'A' ? scenarioFileA : scenarioFileB) : 'auth'
    const scenario = SCENARIOS[scenarioKey] ?? SCENARIOS.ok
    const userTexts = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : [])
    log({ event: 'request', seq, subscription, scenario: scenario.scenario, authOk, model: body.model ?? null, status: scenario.status, lastUserText: userTexts.at(-1)?.slice(0, 4000) ?? '' })
    if (scenario.status !== 200) {
      res.writeHead(scenario.status, { 'content-type': 'application/json', ...(scenario.headers ?? {}) })
      res.end(JSON.stringify(scenario.body))
      return
    }
    sse(res, body, 'MODEL-LIMIT-CHECK-OK：本轮正常完成。')
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
