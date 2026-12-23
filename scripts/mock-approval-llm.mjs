// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T37 approval check.
// The real DSH Host, Agent loop, native user turn and tool call run; only the model is loopback.
// Every user turn: first assistant step calls hive_probe_approve (which reads the REAL native
// current-turn user message); after the tool result the model closes with a short text.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_APPROVAL_MOCK_KEY ?? 'hive-approval-mock-key'

let requestSeq = 0
let toolSeq = 0
function log(entry) { if (logFile === undefined) return; fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }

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

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUserIndex = messages.map(message => message?.role).lastIndexOf('user')
  let toolsSinceUser = 0
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant' && Array.isArray(messages[index].tool_calls)) toolsSinceUser += messages[index].tool_calls.length
  }
  if (toolsSinceUser === 0) return { scenario: 'approve-call', reply: 'tool' }
  return { scenario: 'approve-done', reply: 'text' }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-approval-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-approval' }
  const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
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
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + apiKey
    const body = await readJsonBody(req)
    const { scenario, reply } = classify(body)
    const seq = ++requestSeq
    const toolNames = Array.isArray(body.tools) ? body.tools.map(item => item?.function?.name ?? item?.name) : []
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, stream: body.stream === true, toolNames: toolNames.slice(0, 40) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (reply === 'tool') {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_approval_' + toolSeq, type: 'function', function: { name: 'hive_probe_approve', arguments: '{}' } }] }])
      return
    }
    sse(res, body, [{ role: 'assistant', content: 'APPROVE-PROBE-DONE：本回合已按原生用户消息尝试批准。' }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
