// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive #198 check.
// The real DSH Host/Agent loop/session log run; only the model provider is replaced.
// The stub never writes code: executor work/wait inputs arrive via probe control endpoints.
import fs from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_SUPERVISION_MOCK_KEY ?? 'hive-supervision-mock-key'
let requestSeq = 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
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
function issueNumberOf(text) {
  const match = text.match(/issue=github\.com\/[^\s]+#(\d+)/)
  return match ? Number.parseInt(match[1], 10) : null
}
function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  // The Host appends a trailing system-reminder user message. Select the most
  // recent user message that carries an actual directive, not just that trailer.
  const directiveIndex = userTexts.findLastIndex(text => /HIVE-RECALL|HIVE-RESUME|HIVE-DISPATCH/.test(text))
  const lastUser = directiveIndex >= 0 ? userTexts[directiveIndex] : (userTexts.at(-1) ?? '')
  if (lastUser.includes('CONTEXT CHECKPOINT COMPACTION')) return { scenario: 'compaction-summary', delayMs: 50, text: '压缩摘要：保持当前续做现场。' }
  let result
  if (lastUser.includes('HIVE-RECALL')) {
    const issue = issueNumberOf(lastUser)
    result = issue === 7 ? { scenario: 'recall-work', delayMs: 1800, text: '已核实现场，将继续实际工作并提交成果。' }
      : issue === 8 ? { scenario: 'recall-wait', delayMs: 2200, text: '现场确在等待外部 CI，已登记真实等待。' }
      : { scenario: 'recall-other', delayMs: 300, text: '已核实。' }
  }
  else if (lastUser.includes('HIVE-RESUME')) result = { scenario: 'resume-round', delayMs: 250, text: 'RESUME-DONE：本轮续做完成，未产生新提交。' }
  else if (lastUser.includes('HIVE-DISPATCH')) result = { scenario: 'dispatch-round', delayMs: issueNumberOf(lastUser) === 8 ? 1200 : 150, text: '下一步：完成核心实现。' }
  else result = { scenario: 'plain', delayMs: 50, text: 'SUPERVISION-CHECK-OK。' }
  return { ...result, directive: lastUser }
}
function sse(res, body, text) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-supervision-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-resume' }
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
    const { scenario, delayMs, text, directive } = classify(body)
    const seq = ++requestSeq
    const userTexts = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : [])
    log({ event: 'request', seq, scenario, delayMs, authOk, model: body.model ?? null, lastUserText: directive.slice(0, 6000) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    await sleep(delayMs)
    sse(res, body, text)
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
