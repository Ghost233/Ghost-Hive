import fs from 'node:fs'
import http from 'node:http'

// Minimal fixture model for the ready-queue Host probe. It never decides order:
// it only asks for hive_list_ready_queue and echoes the tool's own text back.
const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-queue-mock-key'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}
function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>')) ?? users.at(-1) ?? ''
}
function lastToolText(messages) {
  const tools = (messages ?? []).filter(m => m?.role === 'tool')
  return tools.length ? textOf(tools.at(-1).content) : ''
}
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pid: process.pid }))
    return
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    const authOk = req.headers.authorization === `Bearer ${apiKey}`
    const messages = body.messages ?? []
    const userText = lastUserText(messages)
    const toolText = lastToolText(messages)
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    const wantsQueue = /HIVE-QUEUE-(VIEW|REPEAT)/.test(userText)
    const planned = wantsQueue && !justExecutedTool ? { name: 'hive_list_ready_queue', arguments: {} } : null
    const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean)
    log({ userText: userText.slice(0, 120), planned: planned?.name ?? null, hasToolResult: Boolean(toolText), hiveTools: toolNames.filter(n => n.startsWith('hive_')), authOk })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-hive-queue-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-hive-queue', type: 'function', function: { name: planned.name, arguments: JSON.stringify(planned.arguments) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = toolText ? `QUEUE-RESULT\n${toolText}` : `NO-TOOL ${userText.slice(0, 40)}`
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write(`MOCK_READY ${JSON.stringify(info)}\n`)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
