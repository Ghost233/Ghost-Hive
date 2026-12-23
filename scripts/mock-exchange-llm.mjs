// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T28 check.
// The real DSH Host, Agent loop, session log, inbox and persistence run; only the
// remote model provider is replaced. Replies echo the exchange id they received so
// concurrent exchanges can be checked for cross-routing.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_EXCHANGE_MOCK_KEY ?? 'hive-exchange-mock-key'

let requestSeq = 0
function log(entry) { if (logFile !== undefined) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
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

function envelopeAfter(text, marker) {
  const index = text.indexOf(marker)
  if (index < 0) return null
  const raw = text.slice(index + marker.length).trim().split(/\r?\n/)[0]
  try { const value = JSON.parse(raw); return value !== null && typeof value === 'object' ? value : null } catch { return null }
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  // The harness may append a system-reminder as a later user message, so take the
  // most recent user message that carries a Hive marker instead of the literal last one.
  const markerText = userTexts.filter(text => text.includes('[HIVE-EXCHANGE-')).at(-1) ?? ''
  const request = envelopeAfter(markerText, '[HIVE-EXCHANGE-REQUEST]')
  if (request !== null) {
    const reply = { exchangeId: request.exchangeId, answer: `evidence-accepted:${String(request.message ?? '').slice(0, 120)}`, verdict: 'accepted' }
    if (request.contract) reply.contractStatus = 'accepted'
    return { scenario: 'exchange-request', exchangeId: request.exchangeId, reply: { kind: 'text', text: `HIVE-EXCHANGE-REPLY ${JSON.stringify(reply)}` } }
  }
  const routed = envelopeAfter(markerText, '[HIVE-EXCHANGE-REPLY]')
  if (routed !== null) return { scenario: 'exchange-reply-ack', exchangeId: routed.exchangeId, reply: { kind: 'text', text: `EXCHANGE-ACK ${routed.exchangeId}` } }
  const escalation = envelopeAfter(markerText, '[HIVE-EXCHANGE-ESCALATION]')
  if (escalation !== null) return { scenario: 'exchange-escalation-ack', exchangeId: escalation.exchangeId, reply: { kind: 'text', text: `ESCALATION-ACK ${escalation.exchangeId}` } }
  return { scenario: 'plain', reply: { kind: 'text', text: 'EXCHANGE-OK' } }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-exchange-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-exchange' }
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
  for (const chunk of chunks) send({ ...base, choices: [{ index: 0, delta: chunk, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); return }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === `Bearer ${apiKey}`
    const body = await readJsonBody(req)
    const { scenario, exchangeId, reply } = classify(body)
    log({ event: 'request', seq: ++requestSeq, scenario, exchangeId: exchangeId ?? null, authOk, model: body.model ?? null, lastUserText: (Array.isArray(body.messages) ? body.messages.filter(message => message?.role === 'user').map(message => textOf(message.content)).at(-1) : '')?.slice(0, 300) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    sse(res, body, [{ role: 'assistant', content: reply.text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
