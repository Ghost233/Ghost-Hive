#!/usr/bin/env node
// Deterministic loopback OpenAI-completions SSE stub for T53b degradation check.
// Only loopback requests; /control toggles per-model HTTP failure status.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_DEGRADE_MOCK_KEY ?? 'degrade-mock-key'
const modelStatus = Object.create(null)
let seq = 0

function log(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
function readBody(req) { return new Promise((resolve, reject) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } }); req.on('error', reject) }) }
function sse(res, model, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-degrade-${created}`, object: 'chat.completion.chunk', created, model }
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid, modelStatus })); return }
    if (req.method === 'POST' && url.pathname === '/control') {
      const body = await readBody(req)
      if (typeof body.model === 'string' && Number.isSafeInteger(body.status)) modelStatus[body.model] = body.status
      log({ event: 'control', model: body.model ?? null, status: body.status ?? null })
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ modelStatus })); return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const body = await readBody(req)
    const authOk = (req.headers.authorization ?? '') === `Bearer ${apiKey}`
    const model = typeof body.model === 'string' ? body.model : ''
    const mySeq = ++seq
    log({ event: 'request', seq: mySeq, model, authOk, messages: Array.isArray(body.messages) ? body.messages.length : 0, tools: Array.isArray(body.tools) ? body.tools.length : 0 })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid loopback key' } })); return }
    const override = modelStatus[model]
    if (override && override !== 200) {
      res.writeHead(override, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `degrade fixture: model ${model} unavailable (HTTP ${override})`, type: 'model_unavailable' } })); return
    }
    sse(res, model, `EXEC-OK model=${model} seq=${mySeq}`)
  } catch (error) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }))
  }
})
server.listen(0, '127.0.0.1', () => {
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port: server.address().port, pid: process.pid }) + '\n')
})
