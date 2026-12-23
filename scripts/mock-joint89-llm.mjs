// Loopback OpenAI-completions stub for #89 copy A joint verification. No network egress, no browser.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_JOINT89_MOCK_KEY ?? 'hive-joint89-mock-key'

let requestSeq = 0
let toolSeq = 0
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
  return ''
}
function log(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}
function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userIndices = messages.map((msg, i) => (msg?.role === 'user' && !textOf(msg.content).trim().startsWith('<system-reminder>') ? i : -1)).filter(i => i >= 0)
  const lastUserIndex = userIndices.length ? userIndices.at(-1) : -1
  const after = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages
  const toolResults = after.filter(m => m?.role === 'tool').map(m => textOf(m.content)).join('\n').slice(0, 12000)
  const calls = after.reduce((n, m) => n + (Array.isArray(m?.tool_calls) ? m.tool_calls.length : 0), 0)
  const lastUser = lastUserIndex >= 0 ? textOf(messages[lastUserIndex].content) : ''
  if (calls > 0) return { scenario: 'after-tool', tool: null, args: null, lastUser, toolResults }
  const trimmed = lastUser.trim()
  if (trimmed.startsWith('批准交付 main=')) return { scenario: 'approve', tool: 'hive_approve_main_delivery', args: {}, lastUser, toolResults }
  if (trimmed.includes('JOINT89-DELIVER')) {
    const m = /main=(\S+)/.exec(trimmed)
    const r = /repo=(\S+)/.exec(trimmed)
    if (m && r) return { scenario: 'deliver', tool: 'hive_deliver_main_delivery', args: { main: m[1], repo: r[1] }, lastUser, toolResults }
  }
  return { scenario: 'plain', tool: null, args: null, lastUser, toolResults }
}
function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const base = { id: 'chatcmpl-joint89-' + Date.now(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body?.model ?? 'mock-joint89' }
  for (const chunk of chunks) res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: chunk, finish_reason: null }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } }) + '\n\n')
  res.write('data: [DONE]\n\n')
  res.end()
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + apiKey
    const body = await readBody(req)
    const info = classify(body)
    log({ event: 'request', seq: ++requestSeq, scenario: info.scenario, tool: info.tool, authOk, toolResults: info.toolResults, lastUser: info.lastUser.slice(0, 400) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (info.tool) {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_joint89_' + toolSeq, type: 'function', function: { name: info.tool, arguments: JSON.stringify(info.args ?? {}) } }] }])
      return
    }
    sse(res, body, [{ role: 'assistant', content: info.scenario === 'after-tool' ? 'JOINT89-TURN-DONE' : 'JOINT89-PLAIN-OK' }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500); res.end(String(error)) }
  }
})
server.listen(0, '127.0.0.1', () => {
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port: server.address().port, pid: process.pid }) + '\n')
})
