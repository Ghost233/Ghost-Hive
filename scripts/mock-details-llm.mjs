// Deterministic loopback LLM for the Ghost-Hive T43a task-detail check.
// Mirrors scripts/mock-board-llm.mjs: exact-prompt tool plans, SSE chat completions.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-details-mock-key'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user' && (!m.source || m.source.kind === 'user')).map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>') && !t.startsWith('[model changed:')) ?? ''
}

function lastToolText(messages) {
  const tools = (messages ?? []).filter(m => m?.role === 'tool')
  return tools.length ? textOf(tools.at(-1).content) : ''
}

const RULES = [
  { match: '核对 Hive 停用窗口', name: 'hive_lifecycle', args: { action: 'reconcile' } },
  { match: '继续 Hive 调度', name: 'hive_lifecycle', args: { action: 'resume' } },
  { match: '接管 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#30 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#30' } },
  { match: '接管 acme-org/service-alpha#41', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#41' } },
  { match: '接管 acme-org/service-alpha#42', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#42' } },
  { match: '接管 acme-org/service-alpha#43', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#43' } },
  { match: '查询 acme-org/service-alpha#18 进度', name: 'hive_query_issue_progress', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-beta#30', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-beta#30' } },
]

const holdFile = process.env.HIVE_DETAILS_HOLD_FILE ?? ''
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pid: process.pid }))
    return
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', async () => {
    // Deterministic observation window: while the hold file exists, every model
    // reply is delayed, so the driven execution session stays visibly running.
    if (holdFile && fs.existsSync(holdFile)) await sleep(20_000)
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    const authOk = req.headers.authorization === `Bearer ${apiKey}`
    const messages = body.messages ?? []
    const toolText = lastToolText(messages)
    const userText = lastUserText(messages).trim()
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    const rule = !justExecutedTool ? RULES.find(r => userText.startsWith(r.match)) : null
    const planned = rule ? { name: rule.name, arguments: rule.args } : null
    log({ model: body.model, userText: userText.slice(0, 160), planned: planned?.name ?? null, hasToolResult: Boolean(toolText) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-hive-details-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${planned.name}-${created}`, type: 'function', function: { name: planned.name, arguments: JSON.stringify(planned.arguments) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = justExecutedTool && toolText ? `工具执行结果摘要：${toolText.slice(0, 1500)}` : `未触发工具：${userText.slice(0, 40)}`
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write(`MOCK_READY ${JSON.stringify(info)}\n`)
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
