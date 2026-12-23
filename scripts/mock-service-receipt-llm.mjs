// Deterministic OpenAI-compatible loopback model for T56 (#77) receipt-recovery host check.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_RR_MOCK_KEY ?? 'hive-rr-mock-key'
let requestSeq = 0
let toolSeq = 0
function log(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

function planForUserText(text) {
  const t = String(text ?? '').trim()
  if (t.startsWith('请核对主单分仓交付回执 ')) {
    const mm = /main=([^\s；]+)\s+repo=([^（\s]+)/.exec(t)
    if (mm) return [{ name: 'hive_deliver_main_delivery', arguments: { main: mm[1], repo: mm[2] } }]
  }
  if (t.startsWith('请核对主单关单回执 ')) {
    const mc = /main=([^\s（；]+)/.exec(t)
    if (mc) return [{ name: 'hive_settle_main_issue', arguments: { main: mc[1] } }]
  }
  if (t.startsWith('批准交付 ')) return [{ name: 'hive_approve_main_delivery', arguments: {} }]
  let m = /^交付核对\s+main=(\S+)\s+repo=(\S+)$/.exec(t)
  if (m) return [{ name: 'hive_deliver_main_delivery', arguments: { main: m[1], repo: m[2] } }]
  m = /^主单核对\s+main=(\S+)$/.exec(t)
  if (m) return [{ name: 'hive_settle_main_issue', arguments: { main: m[1] } }]
  m = /^恢复核对\s+main=(\S+)\s+repos=(\S+)$/.exec(t)
  if (m) {
    const repos = m[2].split(',').map(s => s.trim()).filter(Boolean)
    return [...repos.map(repo => ({ name: 'hive_deliver_main_delivery', arguments: { main: m[1], repo } })), { name: 'hive_settle_main_issue', arguments: { main: m[1] } }]
  }
  return []
}

function textBlocks(content) {
  if (content == null) return []
  if (Array.isArray(content)) return content.map(b => String(b?.text ?? '')).filter(Boolean)
  return [String(content)]
}
function isOnlySystemReminder(texts) {
  const clean = texts.map(s => s.trim()).filter(Boolean)
  return clean.length > 0 && clean.every(s => s.startsWith('<system-reminder>') && s.endsWith('</system-reminder>'))
}
function planInTexts(texts) {
  for (const text of texts) {
    const p = planForUserText(text)
    if (p.length > 0) return { plan: p, matched: text }
  }
  return null
}
function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  let bestIdx = -1, bestPlan = null, bestMatched = ''
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role !== 'user') continue
    const texts = textBlocks(messages[i].content)
    if (isOnlySystemReminder(texts)) continue
    const found = planInTexts(texts)
    if (found) { bestIdx = i; bestPlan = found.plan; bestMatched = found.matched }
  }
  let laterNonCommandHuman = false
  for (let j = bestIdx + 1; j < messages.length; j += 1) {
    if (messages[j]?.role !== 'user') continue
    const texts = textBlocks(messages[j].content)
    if (!isOnlySystemReminder(texts)) laterNonCommandHuman = true
  }
  const plan = (bestIdx < 0 || laterNonCommandHuman) ? [] : bestPlan
  let callsAfterUser = 0
  const fromIdx = plan.length > 0 ? bestIdx : messages.map(m => m?.role).lastIndexOf('user')
  for (let i = fromIdx + 1; i < messages.length; i += 1) {
    if (messages[i]?.role === 'assistant' && Array.isArray(messages[i].tool_calls)) callsAfterUser += messages[i].tool_calls.length
  }
  if (callsAfterUser < plan.length) return { step: callsAfterUser, total: plan.length, next: plan[callsAfterUser], matchedText: bestMatched }
  return { step: callsAfterUser, total: plan.length, next: null, matchedText: bestMatched || '(no command user turn)' }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-rr-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-rr' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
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
    const cls = classify(body)
    const seq = ++requestSeq
    const toolNames = Array.isArray(body.tools) ? body.tools.map(item => item?.function?.name ?? item?.name) : []
    log({ event: 'request', seq, step: cls.step, total: cls.total, tool: cls.next?.name ?? null, matchedText: cls.matchedText.slice(0, 300), authOk, toolNames: toolNames.slice(0, 80) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (cls.next) {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_t77_' + toolSeq, type: 'function', function: { name: cls.next.name, arguments: JSON.stringify(cls.next.arguments) } }] }])
      return
    }
    const text = cls.total > 0 ? 'T77-PROBE-DONE：已完成 ' + cls.total + ' 个计划工具步骤，结果以工具读回为准。' : 'T77-PROBE-CHAT：本回合未请求交付或关单，仅作普通答复。'
    sse(res, body, [{ role: 'assistant', content: text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})
server.listen(0, '127.0.0.1', () => {
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port: server.address().port, pid: process.pid }) + '\n')
})
