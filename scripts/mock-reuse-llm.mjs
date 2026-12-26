// Deterministic OpenAI-compatible loopback stub for the isolated #224 Host probe.
// It only chooses Bash tool calls; the real DSH Host/Agent/Bash/Git/observer run.
import fs from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_REUSE_MOCK_KEY ?? 'reuse-mock-key'
const TEST_CMD = 'node --test tests/check.test.mjs'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let requestSeq = 0
let toolSeq = 0
function log(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
function textOf(content) { return typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => typeof p === 'string' ? p : p?.type === 'text' ? p.text : '').join('') : '' }
function readJsonBody(req) { return new Promise((resolve, reject) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } }); req.on('error', reject) }) }
const tool = (name, toolArgs) => ({ kind: 'tool', name, arguments: toolArgs })
const bash = (description, command) => tool('bash', { description, command })
const HIVE_TEST = 'command: "# [HIVE-TEST]\\n' + TEST_CMD + '"'
function testCall(label) { return bash('[HIVE-TEST] ' + label, '# [HIVE-TEST]\n' + TEST_CMD) }
function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(m => m?.role === 'user').map(m => textOf(m.content))
  const tail = userTexts.slice(-10).join('\n')
  const lastUserIndex = messages.map(m => m?.role).lastIndexOf('user')
  let toolsSinceUser = 0
  for (let i = lastUserIndex + 1; i < messages.length; i += 1) if (messages[i]?.role === 'assistant' && Array.isArray(messages[i].tool_calls)) toolsSinceUser += messages[i].tool_calls.length
  const markers = []
  const add = (regex, kind) => { let m; const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g'); while ((m = re.exec(tail)) !== null) markers.push({ index: m.index, kind }) }
  add(/REUSE-PERM/g, 'PERM')
  add(/REUSE-A-FIX2/g, 'A-FIX2')
  add(/REUSE-A-FIX1/g, 'A-FIX1')
  add(/REUSE-A/g, 'A')
  add(/REUSE-B/g, 'B')
  add(/HIVE-REVIEW-FIX[^\n]*round=2\//g, 'A-FIX2')
  add(/HIVE-REVIEW-FIX[^\n]*round=1\//g, 'A-FIX1')
  markers.sort((a, b) => a.index - b.index)
  const kind = markers.at(-1)?.kind ?? 'PLAIN'
  const commit = (file, line, message) => 'printf ' + JSON.stringify(line + '\n') + (kind.includes('FIX') ? ' >> ' : ' > ') + file + ' && git add ' + file + ' && git commit -m ' + JSON.stringify(message)
  const plans = {
    'A': { slow: false, calls: [bash('Commit A candidate', commit('a.txt', 'A candidate v1', 'A v1')), testCall('A candidate tests'), null] },
    'B': { slow: true, calls: [bash('Commit B candidate', commit('b.txt', 'B candidate v1', 'B v1')), testCall('B candidate tests'), null] },
    'A-FIX1': { slow: false, calls: [bash('Fix A round 1', commit('a.txt', 'A fixed round 1', 'A fix1')), testCall('A round 1 tests'), null] },
    'A-FIX2': { slow: false, calls: [bash('Fix A round 2', commit('a.txt', 'A fixed round 2', 'A fix2')), testCall('A round 2 tests'), null] },
    'PERM': { slow: false, calls: [bash('Attempt write outside ticket workspace', 'printf FORBIDDEN_WRITTEN > ' + JSON.stringify(process.env.HIVE_REUSE_FORBIDDEN_PATH ?? '/tmp/hive-reuse-forbidden-sentinel')), null] },
    'PLAIN': { slow: false, calls: [null] },
  }
  const plan = plans[kind]
  const reply = plan.calls[Math.min(toolsSinceUser, plan.calls.length - 1)]
  return { scenario: kind + '-' + toolsSinceUser, slow: plan.slow && toolsSinceUser === 0, reply: reply === null ? { kind: 'text', text: 'REUSE-PROBE-DONE ' + kind } : reply }
}
function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const base = { id: 'chatcmpl-reuse-' + Date.now(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body?.model ?? 'mock-reuse' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  for (const chunk of chunks) send({ ...base, choices: [{ index: 0, delta: chunk, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const body = await readJsonBody(req)
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + apiKey
    const { scenario, reply, slow } = classify(body)
    const seq = ++requestSeq
    log({ event: 'request', seq, scenario, authOk, slow, model: body.model ?? null })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (slow) await sleep(3500)
    if (reply.kind === 'tool') {
      toolSeq += 1
      // Anthropic-style provider (pi-ai) normalizes tool_calls; DSH accepts OpenAI chat-completions SSE.
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_reuse_' + toolSeq, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] }])
      return
    }
    sse(res, body, [{ role: 'assistant', content: reply.text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})
server.listen(0, '127.0.0.1', () => { if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port: server.address().port, pid: process.pid }) + '\n') })
