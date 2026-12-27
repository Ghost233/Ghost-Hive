// Deterministic loopback SSE model for scripts/hive-start-probe/run.mjs.
// While the hold file exists, a real user start turn stays open so the probe
// can bind its intake before the native turn/end arrives. No network/tools.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const holdFile = arg('--hold-file')
const dispatchHoldFile = arg('--hold-dispatch-file')
const apiKey = process.env.HIVE_START_MOCK_KEY ?? 'hive-start-mock-key'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = entry => { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n') }
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}
function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>')) ?? users.at(-1) ?? ''
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); return }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', async () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    if (req.headers.authorization !== `Bearer ${apiKey}`) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const messages = body.messages ?? []
    const userText = lastUserText(messages).trim()
    const dispatch = /\[HIVE-DISPATCH issue=[^\]]*?(\d+)\]/.exec(userText)
    const issueNumber = dispatch ? Number(dispatch[1]) : null
    const isStartRequest = /接管[^\n]*#[0-9]+[^\n]*开工/.test(userText)
    const holdStart = isStartRequest && Boolean(holdFile) && fs.existsSync(holdFile)
    const holdDispatch = dispatch !== null && Boolean(dispatchHoldFile) && fs.existsSync(dispatchHoldFile)
    log({ event: 'request', issueNumber, isStartRequest, holdStart, holdDispatch, userText: userText.slice(0, 220), model: body.model ?? null })
    if (holdStart) {
      const deadline = Date.now() + 30000
      while (holdFile && fs.existsSync(holdFile) && Date.now() < deadline) await sleep(50)
      log({ event: 'released', issueNumber, isStartRequest })
    }
    if (holdDispatch) {
      // Hold the real execution round open until the probe releases it; this is
      // the native in-flight turn that cannot be interrupted mid-call.
      const deadline = Date.now() + 60000
      while (dispatchHoldFile && fs.existsSync(dispatchHoldFile) && Date.now() < deadline) await sleep(50)
      log({ event: 'dispatch-released', issueNumber })
    }
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-hive-start-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-start' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    const reply = issueNumber !== null ? `隔离执行会话已收到派发 #${issueNumber}，本回合完成。` : `隔离用户回合已结束：${userText.slice(0, 40)}`
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    res.write('data: [DONE]\n\n'); res.end()
  })
})
server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, port: address.port }) + '\n', { mode: 0o600 })
})
