// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T54a offline Host check.
// The real DSH Host, Agent loop, session log, compaction backend and persistence run;
// only the remote model provider is replaced by this loopback stub.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_DISPATCH_MOCK_KEY ?? 'hive-dispatch-mock-key'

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

const ASK_QUESTION = {
  questions: [{
    id: 'confirm_dispatch',
    question: 'ASK-DISPATCH：请确认是否继续执行派单验收？',
    header: 'T19 待答探针',
    options: [
      { label: '确认继续（推荐）', description: '通过原生问答卡片回答后继续回合。' },
      { label: '停止', description: '结束探针回合。' },
    ],
  }],
}

const CAP_QUESTION = {
  questions: [{
    id: 'confirm_capacity',
    question: 'CAP-HOLD：请确认是否继续容量补位验收？',
    header: 'T20b 待答探针',
    options: [
      { label: '确认继续（推荐）', description: '通过原生问答卡片回答后继续回合。' },
      { label: '停止', description: '结束探针回合。' },
    ],
  }],
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  const lastUser = userTexts.at(-1) ?? ''
  const allUser = userTexts.join('\n')
  const toolMessages = messages.filter(message => message?.role === 'tool')
  if (lastUser.includes('CONTEXT CHECKPOINT COMPACTION')) {
    return { scenario: 'compaction-summary', reply: { kind: 'text', text: '压缩摘要：此前的派单回合已完成，工作树与执行会话保持不变，继续处理后续投递。' } }
  }
  // T54a native offline-query fixture: the user turn itself is a real message;
  // the fixture model only decides to ask the registered production tool.
  const commandRe = /^(?:请[ \t]*)?核对[ \t]*\S+?[ \t]*的?[ \t]*离线(?:现场|记录|登记|工作|状态|情况)[。！!]?$/u
  const userIndexes = messages.map((message, index) => message?.role === 'user' ? index : -1).filter(index => index >= 0)
  let candidateIndex = -1
  let candidateText = ''
  for (const index of userIndexes.slice().reverse()) {
    const text = textOf(messages[index].content).trim()
    if (commandRe.test(text) || text.includes('讨论一下')) { candidateIndex = index; candidateText = text; break }
  }
  if (candidateIndex >= 0) {
    const toolAfter = messages.slice(candidateIndex + 1).some(message => message?.role === 'tool')
    if (!toolAfter) {
      const ref = (candidateText.match(/(?:https:\/\/github\.com\/[^\s]+\/issues\/\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)/) ?? [])[0]
      return { scenario: 'offline-query-tool-call', reply: { kind: 'tool', id: 'call_offline_progress_01', name: 'hive_query_issue_progress', arguments: { reference: ref } } }
    }
    return { scenario: 'offline-query-final', reply: { kind: 'text', text: 'OFFLINE-QUERY-DONE：进度查询已返回。' } }
  }
  return { scenario: 'plain', reply: { kind: 'text', text: 'DISPATCH-OK：已处理本回合。' } }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-dispatch-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-dispatch' }
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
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
    const authOk = (req.headers.authorization ?? '') === `Bearer ${apiKey}`
    const body = await readJsonBody(req)
    const { scenario, reply } = classify(body)
    const seq = ++requestSeq
    const tools = Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name ?? tool?.name) : []
    const userText = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : []).join('\n')
    const capTag = (userText.match(/CAP-[A-Z0-9-]+/) ?? [])[0] ?? null
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, toolCount: tools.length, capTag })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (reply.kind === 'tool') {
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] }])
      return
    }
    sse(res, body, [{ role: 'assistant', content: reply.text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
