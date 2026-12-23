#!/usr/bin/env node
// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T22 check.
// The real DSH Host, Agent loop, session log and persistence run; only the remote
// model provider is replaced by this loopback stub. The stub never commits code:
// executor work arrives through the probe control plane as an explicit input.
// --hold-file <path>: while the file exists, requests whose last user text matches
// --hold-match <substring> block (up to --hold-timeout ms) so the check can apply
// a native manual stop mid-turn deterministically.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const holdFile = arg('--hold-file')
// Comma-separated substrings: a request is held while the hold file exists and
// its last user text contains ANY of them (single-match behavior unchanged).
const holdMatches = (arg('--hold-match') ?? '').split(',').map(value => value.trim()).filter(Boolean)
const holdTimeout = Number.parseInt(arg('--hold-timeout') ?? '30000', 10)
const apiKey = process.env.HIVE_MANUAL_MOCK_KEY ?? 'hive-manual-mock-key'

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  const lastUser = userTexts.at(-1) ?? ''
  if (lastUser.includes('CONTEXT CHECKPOINT COMPACTION')) return { scenario: 'compaction-summary', text: '压缩摘要：验收现场保持不变。' }
  if (lastUser.includes('HIVE-RESUME')) return { scenario: 'resume-round', text: 'ROUND-DONE：本轮续做完成，未产生新提交。' }
  if (lastUser.includes('HIVE-DISPATCH')) return { scenario: 'dispatch-round', text: 'BASE-OK：首轮完成，未产生新提交。' }
  if (/^\s*(继续|请继续|接着做|往下做)/.test(lastUser)) return { scenario: 'user-continue', text: 'CONTINUED-OK：按用户指示继续，未产生新提交。' }
  if (lastUser.trim().endsWith('？') || lastUser.trim().endsWith('?')) return { scenario: 'user-question', text: 'ANSWER：当前无新提交，剩余验收两项。' }
  return { scenario: 'plain', text: 'PLAIN-OK。' }
}

function sse(res, body, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-manual-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-manual' }
  const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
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
    const { scenario, text } = classify(body)
    const seq = ++requestSeq
    const userTexts = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : [])
    const lastUserText = userTexts.at(-1) ?? ''
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, lastUserText: lastUserText.slice(0, 4000) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    const holdMatch = holdMatches.find(match => lastUserText.includes(match)) ?? null
    if (holdFile !== undefined && holdMatch !== null && fs.existsSync(holdFile)) {
      log({ event: 'hold', seq, match: holdMatch })
      const deadline = Date.now() + holdTimeout
      while (fs.existsSync(holdFile) && Date.now() < deadline) await sleep(150)
      log({ event: 'hold-released', seq, stillHeld: fs.existsSync(holdFile) })
    }
    sse(res, body, text)
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})