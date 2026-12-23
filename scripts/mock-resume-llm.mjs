// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T21 check.
// The real DSH Host, Agent loop, session log and persistence run; only the remote
// model provider is replaced by this loopback stub. The stub never commits code:
// executor work arrives through the probe control plane as an explicit input.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_RESUME_MOCK_KEY ?? 'hive-resume-mock-key'

let requestSeq = 0
function log(entry) {
  if (logFile === undefined) return
  fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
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

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  const lastUser = userTexts.at(-1) ?? ''
  if (lastUser.includes('CONTEXT CHECKPOINT COMPACTION')) {
    return { scenario: 'compaction-summary', text: '压缩摘要：续做验收现场保持不变，继续处理后续投递。' }
  }
  if (lastUser.includes('HIVE-RESUME')) {
    return { scenario: 'resume-round', text: 'RESUME-DONE：本轮续做完成，未产生新提交。' }
  }
  if (lastUser.includes('HIVE-DISPATCH')) {
    return { scenario: 'dispatch-round', text: 'BASE-OK：首轮完成，未产生新提交。' }
  }
  return { scenario: 'plain', text: 'RESUME-CHECK-OK。' }
}

function sse(res, body, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-resume-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-resume' }
  const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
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
    const { scenario, text } = classify(body)
    const seq = ++requestSeq
    const userTexts = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : [])
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, lastUserText: userTexts.at(-1)?.slice(0, 4000) ?? '' })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    sse(res, body, text)
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
