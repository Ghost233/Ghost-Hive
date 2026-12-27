// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T38 (#47) / T47b (#63) host check.
// The real DSH Host, agent loop, native user turn and production hive_* tools run; only the model is
// loopback. Tool selection follows the exact current native user message text so reading inbox cards
// or preparing drafts can never trigger approval or delivery:
//   - 'hive_deliver_main_delivery main=<ref> repo=<repoKey>' -> hive_deliver_main_delivery({ main, repo })
//   - 'hive_settle_main_issue main=<ref>' -> hive_settle_main_issue({ main })
//   - explicit '批准交付 ...' attempt or H04 inquiry -> hive_approve_main_delivery({})
//   - anything else -> plain text with zero tool calls.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MAIN_SETTLE_MOCK_KEY ?? 'hive-main-settle-mock-key'

let requestSeq = 0
let toolSeq = 0
function log(entry) { if (logFile === undefined) return; fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => { try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter(part => part?.type === 'text').map(part => String(part.text ?? '')).join('\n')
  return ''
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUserIndex = messages.map(message => message?.role).lastIndexOf('user')
  let toolsSinceUser = 0
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant' && Array.isArray(messages[index].tool_calls)) toolsSinceUser += messages[index].tool_calls.length
  }
  // DSH may deliver host context as separate user messages (a turn-level
  // <system-reminder> with no user words). Walk back to the last user message
  // that carries actual text after removing those reminder blocks.
  let userText = ''
  for (let index = messages.length - 1; index >= 0 && userText === ''; index -= 1) {
    if (messages[index]?.role !== 'user') continue
    userText = textOfContent(messages[index]?.content).replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, '').trim()
  }
  const preview = userText.slice(0, 160)
  if (toolsSinceUser > 0) return { scenario: 'turn-done', reply: 'text', preview }
  const deliverMatch = /^hive_deliver_main_delivery\s+main=(\S+)\s+repo=(\S+)$/.exec(userText)
  if (deliverMatch) {
    return { scenario: 'deliver-call', reply: 'tool', toolName: 'hive_deliver_main_delivery', toolArgs: { main: deliverMatch[1], repo: deliverMatch[2] }, preview }
  }
  const settleMatch = /^hive_settle_main_issue\s+main=(\S+)$/.exec(userText)
  if (settleMatch) {
    return { scenario: 'settle-call', reply: 'tool', toolName: 'hive_settle_main_issue', toolArgs: { main: settleMatch[1] }, preview }
  }
  if (userText.includes('预览清理')) {
    const cleanupMatch = /main=(\S+)/.exec(userText)
    if (cleanupMatch) return { scenario: 'cleanup-preview', reply: 'tool', toolName: 'hive_preview_main_cleanup', toolArgs: { main: cleanupMatch[1] }, preview }
  }
  if (userText.startsWith('批准交付') || userText === '现在交付状态如何？') {
    return { scenario: 'approve-call', reply: 'tool', toolName: 'hive_approve_main_delivery', toolArgs: {}, preview }
  }
  return { scenario: 'noop-chat', reply: 'text', preview }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-main-settle-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-main-settle' }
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
    const decision = classify(body)
    const seq = ++requestSeq
    const toolNames = Array.isArray(body.tools) ? body.tools.map(item => item?.function?.name ?? item?.name) : []
    log({ event: 'request', seq, scenario: decision.scenario, preview: decision.preview ?? null, toolName: decision.toolName ?? null, authOk, model: body.model ?? null, stream: body.stream === true, toolNames: toolNames.filter(name => typeof name === 'string' && name.startsWith('hive_')) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (decision.reply === 'tool') {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_main_settle_' + toolSeq, type: 'function', function: { name: decision.toolName, arguments: JSON.stringify(decision.toolArgs) } }] }])
      return
    }
    const text = decision.scenario === 'noop-chat'
      ? 'MAIN-SETTLE-PROBE-NOOP：普通对话不调用任何批准或交付工具。'
      : 'MAIN-SETTLE-PROBE-DONE：本回合已按原生用户消息调用对应生产入口。'
    sse(res, body, [{ role: 'assistant', content: text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
