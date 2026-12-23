// Deterministic loopback LLM for the Ghost-Hive T44b capacity-controls check.
// Takeovers come from exact-prompt tool plans. Execution rounds (HIVE-DISPATCH)
// are kept alive per issue while a hold file exists: every model reply asks for
// a harmless read-only tool call, so the round keeps running and its seat stays
// held. Removing the hold file lets the next reply finish the round naturally,
// which releases the seat through the production settle path. No network.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-capacity-mock-key'
const holdDir = process.env.HIVE_CAPACITY_HOLD_DIR ?? ''

const RULES = [
  { match: '接管 acme-org/service-cap#41 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-cap#41' } },
  { match: '接管 acme-org/service-cap#42 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-cap#42' } },
  { match: '接管 acme-org/service-cap#43 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-cap#43' } },
  { match: '接管 acme-org/service-cap#44 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-cap#44' } },
  { match: '接管 acme-org/service-cap#45 并开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-cap#45' } },
  // T57a lifecycle after a restart: the gate stays closed until a reconcile
  // and an explicit human continue instruction (never a parameter alone).
  { match: '核对 Hive 停用窗口', name: 'hive_lifecycle', args: { action: 'reconcile' } },
  { match: '继续 Hive 调度', name: 'hive_lifecycle', args: { action: 'resume' } },
]

// A real, read-only, no-arg plugin tool: executing it again is always safe, so
// the held round can loop on it without side effects.
const HOLD_TOOL = { name: 'hive_list_spaces', arguments: '{}' }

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const heldNow = number => holdDir !== '' && fs.existsSync(path.join(holdDir, 'hold-' + number))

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
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    const authOk = req.headers.authorization === `Bearer ${apiKey}`
    const messages = body.messages ?? []
    const userText = lastUserText(messages).trim()
    const toolText = lastToolText(messages)
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    const rule = !justExecutedTool ? RULES.find(r => userText.startsWith(r.match)) : null
    const planned = rule ? { name: rule.name, arguments: rule.args } : null
    const dispatch = /\[HIVE-DISPATCH issue=[^\]]*?(\d+)\]/.exec(userText)
    const issueNumber = dispatch ? Number(dispatch[1]) : null
    const held = issueNumber !== null && heldNow(issueNumber)
    log({ model: body.model, issueNumber, held, planned: planned?.name ?? null, userText: userText.slice(0, 160) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }

    // Deterministic hold window: while the issue's hold file exists, wait, then
    // keep the round alive with a read-only tool call instead of finishing it.
    if (issueNumber !== null && held) await sleep(30_000)

    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-hive-capacity-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
    const finish = () => { res.write('data: [DONE]\n\n'); res.end() }

    if (issueNumber !== null) {
      if (heldNow(issueNumber)) {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-hive-hold-${created}`, type: 'function', function: { name: HOLD_TOOL.name, arguments: HOLD_TOOL.arguments } }] }, finish_reason: null }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
        finish()
        return
      }
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: `T44b 回环回复 #${issueNumber}：本回合完成。` }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
      finish()
      return
    }

    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${planned.name}-${created}`, type: 'function', function: { name: planned.name, arguments: JSON.stringify(planned.arguments) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = justExecutedTool && toolText ? `工具执行结果摘要：${toolText.slice(0, 1500)}` : `未触发工具：${userText.slice(0, 40)}`
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    finish()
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
