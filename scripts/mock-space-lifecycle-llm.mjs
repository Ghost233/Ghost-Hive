import fs from 'node:fs'
import http from 'node:http'

// Minimal fixture model for the space-lifecycle Host probe (Ghost-Hive #64 / T48).
// It only calls the hive lifecycle/list tools scripted by the user marker and echoes
// their text back; it never decides policy itself.
const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_LC_MOCK_KEY ?? 'hive-lc-mock-key'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}
function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>')) ?? users.at(-1) ?? ''
}
function toolTexts(messages) {
  return (messages ?? []).filter(m => m?.role === 'tool').map(m => textOf(m.content))
}
function calledTools(messages) {
  // One real session serves many turns: only tool calls after the LAST user
  // message belong to the current turn, exactly like a one-shot host would see.
  const names = []
  for (const m of messages ?? []) {
    if (m?.role === 'user') names.length = 0
    for (const call of m?.tool_calls ?? []) names.push(call?.function?.name)
  }
  return names
}
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

const SPACE_WORK = 'space-work'
function planFor(marker, called) {
  const has = name => called.includes(name)
  const count = name => called.filter(item => item === name).length
  if (marker === 'HIVE-LC-VIEW') return called.length === 0 ? { name: 'hive_list_spaces', arguments: {} } : null
  if (marker === 'HIVE-LC-PAUSE') {
    if (!has('hive_pause_space')) return { name: 'hive_pause_space', arguments: { spaceId: SPACE_WORK, reason: '演示冻结' } }
    if (!has('hive_list_ready_queue')) return { name: 'hive_list_ready_queue', arguments: {} }
    return null
  }
  if (marker === 'HIVE-LC-ARCHIVE') {
    if (!has('hive_archive_space')) return { name: 'hive_archive_space', arguments: { spaceId: SPACE_WORK, reason: '演示归档' } }
    if (count('hive_list_spaces') === 0) return { name: 'hive_list_spaces', arguments: {} }
    if (count('hive_list_spaces') === 1) return { name: 'hive_list_spaces', arguments: { includeArchived: true } }
    return null
  }
  if (marker === 'HIVE-LC-UNBIND-TRY') return called.length === 0 ? { name: 'hive_unbind_space', arguments: { spaceId: SPACE_WORK } } : null
  if (marker === 'HIVE-LC-UNBIND-DO') {
    if (!has('hive_unbind_space')) return { name: 'hive_unbind_space', arguments: { spaceId: SPACE_WORK, inFlightDisposition: '#201 由新空间接管，执行会话与工作树保留' } }
    if (!has('hive_list_spaces')) return { name: 'hive_list_spaces', arguments: {} }
    return null
  }
  if (marker === 'HIVE-LC-NEG-OTHER') return called.length === 0 ? { name: 'hive_pause_space', arguments: { spaceId: 'space-personal' } } : null
  if (marker === 'HIVE-LC-NEG-NOTURN') return called.length === 0 ? { name: 'hive_pause_space', arguments: { spaceId: SPACE_WORK } } : null
  if (marker === 'HIVE-LC-NEG-SPOOF') return called.length === 0 ? { name: 'hive_unbind_space', arguments: { spaceId: SPACE_WORK } } : null
  if (marker === 'HIVE-LC-RESTART') {
    if (!has('hive_list_ready_queue')) return { name: 'hive_list_ready_queue', arguments: {} }
    if (!has('hive_list_spaces')) return { name: 'hive_list_spaces', arguments: {} }
    return null
  }
  return null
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
    const authOk = req.headers.authorization === 'Bearer ' + apiKey
    const messages = body.messages ?? []
    const userText = lastUserText(messages)
    const markerMatch = userText.match(/HIVE-LC-[A-Z-]+/)
    const marker = markerMatch ? markerMatch[0] : ''
    const called = calledTools(messages)
    const planned = authOk ? planFor(marker, called) : null
    const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean)
    log({ marker, planned: planned?.name ?? null, called, hiveTools: toolNames.filter(n => n.startsWith('hive_')), authOk })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const created = Math.floor(Date.now() / 1000)
    const base = { id: 'chatcmpl-hive-lc-' + created, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-hive-lc', type: 'function', function: { name: planned.name, arguments: JSON.stringify(planned.arguments) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = 'LC-RESULT\n' + toolTexts(messages).join('\n---\n')
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply.slice(0, 4000) }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write('MOCK_READY ' + JSON.stringify(info) + '\n')
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
