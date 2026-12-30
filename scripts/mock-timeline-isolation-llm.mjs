// Deterministic OpenAI Chat Completions stub for Ghost Hive #275 Timeline isolation check.
// Logs every raw HTTP request (system, user, tools, tool results) to JSONL for wire-level verification.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.TIMELINE_PROBE_MOCK_KEY ?? 'probe-mock-key'

let requestSeq = 0
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(p => typeof p === 'string' ? p : (p?.type === 'text' ? p.text : '')).join('')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

function extractToolNames(body) {
  if (!Array.isArray(body.tools)) return []
  return body.tools.map(t => t?.function?.name ?? t?.name ?? '').filter(Boolean).sort()
}

function extractSystemText(messages) {
  return messages.filter(m => m?.role === 'system').map(m => textOf(m.content)).join('\n---\n')
}

function extractLastUserMarker(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      const txt = textOf(messages[i].content)
      if (txt.includes('[MARKER:')) {
        const m = txt.match(/\[MARKER:([^\]]+)\]/)
        if (m) return { marker: m[1], full: txt }
      }
    }
  }
  return { marker: null, full: '' }
}

function classifyReportRequest(messages) {
  const lastMsg = messages.at(-1)
  if (lastMsg?.role !== 'user') return null
  const text = textOf(lastMsg.content)
  if (text.startsWith('Write a Timeline report for ')) return { kind: 'base', preview: text.slice(0, 240) }
  if (text.startsWith('Repair the draft to meet the format and writing rules.')) return { kind: 'repair', preview: text.slice(0, 240) }
  return null
}

function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastMsg = messages.at(-1)
  const { marker, full } = extractLastUserMarker(messages)
  const reportInfo = classifyReportRequest(messages)
  if (reportInfo) {
    return {
      kind: 'text',
      text: JSON.stringify({
        progress: [
          'Observed timed report cycle for marker ' + (marker ?? 'unknown') + '.',
          'Local mock returned structured summary for isolated verification.',
        ],
        uncertainties: [],
        userActions: [],
      }),
    }
  }
  if (lastMsg?.role === 'tool') {
    const toolText = textOf(lastMsg.content)
    // If we just created a tree for a multi-step marker, add a task next.
    if (full.includes('[CALL_TIMELINE_TASKS]') && toolText.includes('"activeTree":"tree-')) {
      const m = toolText.match(/"activeTree":"(tree-[^"]+)"/)
      if (m) {
        return {
          kind: 'tool_call',
          name: 'timeline_tasks',
          args: { tree: m[1], tasks: [{ id: 't1', title: 'Probe task 1', status: 'active' }] },
          callId: 'call_tasks_' + requestSeq,
        }
      }
    }
    if (full.includes('[PROBE_HOLD_TIMER]') && toolText.includes('"heldMs":300')) {
      return { kind: 'tool_call', name: 'probe_hold', args: { ms: 68000 }, callId: 'call_hold_long_' + requestSeq }
    }
    return { kind: 'text', text: 'PROBE_AFTER_TOOL:' + (marker ?? 'none') }
  }
  if (full.includes('[CALL_TIMELINE_TREE]')) {
    return { kind: 'tool_call', name: 'timeline_tree', args: { action: 'start', title: 'Probe Goal ' + (marker ?? 'x') }, callId: 'call_tree_' + requestSeq }
  }
  if (full.includes('[CALL_TODO_WRITE]')) {
    return { kind: 'tool_call', name: 'todo_write', args: { todos: [{ content: 'probe-item', status: 'pending' }] }, callId: 'call_todo_' + requestSeq }
  }
  if (full.includes('[PROBE_HOLD_TIMER]')) {
    return { kind: 'tool_call', name: 'probe_hold', args: { ms: 300 }, callId: 'call_hold_warm_' + requestSeq }
  }
  if (full.includes('[PROBE_HOLD]')) {
    return { kind: 'tool_call', name: 'probe_hold', args: { ms: 2200 }, callId: 'call_hold_' + requestSeq }
  }
  return { kind: 'text', text: 'PROBE_OK:' + (marker ?? 'none') }
}

function sseText(res, body, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-tl-' + created + '-' + requestSeq, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-tl' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

function sseToolCall(res, body, call) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-tl-' + created + '-' + requestSeq, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-tl' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: call.callId, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + apiKey
    const body = await readJsonBody(req)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const tools = extractToolNames(body)
    const systemText = extractSystemText(messages)
    const userTexts = messages.filter(m => m?.role === 'user').map(m => textOf(m.content))
    const { marker } = extractLastUserMarker(messages)
    const reportInfo = classifyReportRequest(messages)
    const seq = ++requestSeq
    const action = decide(body)
    log({
      seq,
      authOk,
      model: body.model ?? null,
      marker,
      isTimelineReportRequest: reportInfo !== null,
      reportPromptKind: reportInfo?.kind ?? null,
      reportPromptPreview: reportInfo?.preview ?? null,
      tools,
      systemText,
      userTexts,
      lastRole: messages.at(-1)?.role ?? null,
      action,
    })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (action.kind === 'tool_call') sseToolCall(res, body, action)
    else sseText(res, body, action.text)
  } catch (err) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
