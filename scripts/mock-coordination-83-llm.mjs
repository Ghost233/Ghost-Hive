#!/usr/bin/env node
// Rule-driven loopback LLM for #83 joint verification. Re-reads --rules JSON on every request so the
// orchestrator can bind exact spaceId / references per turn. Never emits HIVE control markers in text replies.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const rulesFile = arg('--rules')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-c83-mock-key'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}
function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user' && (!m.source || m.source.kind === 'user')).map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>') && !t.startsWith('[model changed:')) ?? ''
}
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    return
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    if (req.headers.authorization !== `Bearer ${apiKey}`) { res.writeHead(401).end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const messages = body.messages ?? []
    const userText = lastUserText(messages).trim()
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    let cfg = { rules: [] }
    try { cfg = JSON.parse(fs.readFileSync(rulesFile, 'utf8')) } catch {}
    const rule = justExecutedTool ? null : (cfg.rules ?? []).find(r => r.mode === 'includes' ? userText.includes(r.match) : userText.startsWith(r.match))
    const allUserTexts = messages.filter(m => m?.role === 'user').map(m => textOf(m.content))
    let lastExIdx = -1, lastPlainIdx = -1, lastExText = ''
    allUserTexts.forEach((t, i) => {
      if (t.includes('[HIVE-EXCHANGE-REQUEST]') || t.includes('[HIVE-EXCHANGE-REPLY]')) { lastExIdx = i; lastExText = t }
      else if (!t.includes('<system-reminder>') && !t.startsWith('[model changed:')) lastPlainIdx = i
    })
    const freshEx = lastExIdx >= 0 && lastExIdx > lastPlainIdx
    const exReqText = freshEx && lastExText.includes('[HIVE-EXCHANGE-REQUEST]') ? lastExText : ''
    const exReplyText = freshEx && !exReqText && lastExText.includes('[HIVE-EXCHANGE-REPLY]') ? lastExText : ''
    const envelope = (text, marker) => {
      const i = text.indexOf(marker)
      if (i < 0) return null
      try { return JSON.parse(text.slice(i + marker.length).trim().split(/\r?\n/)[0]) } catch { return null }
    }
    const exReq = exReqText ? envelope(exReqText, '[HIVE-EXCHANGE-REQUEST]') : null
    const exReply = exReplyText ? envelope(exReplyText, '[HIVE-EXCHANGE-REPLY]') : null
    let exchangeText = null
    if (exReq && !justExecutedTool) {
      const answer = ('ack-version:' + String(exReq.version?.commit ?? 'no-commit') + ' evidence-items:' + (Array.isArray(exReq.evidence) ? exReq.evidence.length : 0) + ' ' + String(exReq.message ?? '')).slice(0, 600)
      exchangeText = 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: exReq.exchangeId, answer, verdict: 'accepted' })
    } else if (exReply && !justExecutedTool) {
      exchangeText = 'EXCHANGE-ACK ' + String(exReply.exchangeId ?? '') + ' ' + String(exReply.answer ?? '').slice(0, 200)
    }
    const planned = exchangeText === null && rule ? { name: rule.name, args: rule.args } : null
    log({ userText: userText.slice(0, 200), planned: planned?.name ?? null, exchangeReply: exchangeText !== null, hasToolResult: justExecutedTool })
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-c83-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-c83-${created}-${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: planned.name, arguments: JSON.stringify(planned.args) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = exchangeText ?? (cfg.fallbackText ?? '收到，已按原生消息处理完毕。')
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
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
