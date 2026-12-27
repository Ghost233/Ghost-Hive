// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T28 check.
// The real DSH Host, Agent loop, session log, inbox and persistence run; only the
// remote model provider is replaced. Replies echo the exchange id they received so
// concurrent exchanges can be checked for cross-routing.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_EXCHANGE_MOCK_KEY ?? 'hive-exchange-mock-key'

let requestSeq = 0
function log(entry) { if (logFile !== undefined) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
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

function envelopeAfter(text, marker) {
  const index = text.indexOf(marker)
  if (index < 0) return null
  const raw = text.slice(index + marker.length).trim().split(/\r?\n/)[0]
  try { const value = JSON.parse(raw); return value !== null && typeof value === 'object' ? value : null } catch { return null }
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  // The harness may append a system-reminder as a later user message, so take the
  // most recent user message that carries a Hive marker instead of the literal last one.
  const markerText = userTexts.filter(text => text.includes('[HIVE-EXCHANGE-') || text.includes('[HIVE-COALESCE-BATCH ')).at(-1) ?? ''
  if (markerText.includes('[HIVE-COALESCE-BATCH ')) {
    const items = markerText.split(/\r?\n/).filter(line => line.startsWith('原请求元数据：')).map(line => envelopeAfter(line, '原请求元数据：')).filter(item => item?.exchangeId)
    const text = items.map(item => 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: item.exchangeId, ticket: item.ticket, answer: 'evidence-accepted:' + item.message, verdict: 'accepted' })).join('\n')
    return { scenario: 'exchange-batch', exchangeId: items.map(item => item.exchangeId).join(','), reply: { kind: 'text', text } }
  }
  const request = envelopeAfter(markerText, '[HIVE-EXCHANGE-REQUEST]')
  if (request !== null) {
    const reply = { exchangeId: request.exchangeId, answer: `evidence-accepted:${String(request.message ?? '').slice(0, 120)}`, verdict: 'accepted' }
    if (request.contract) {
      reply.contractStatus = 'accepted'
      if (request.contract.contractRef) reply.contractRef = request.contract.contractRef
      if (String(request.message ?? '').includes('[MOCK-INTERNAL]')) {
        reply.answer = 'owner-classified-internal-implementation'
        reply.contractScope = 'internal-implementation'
        reply.contractRef = 'src/retry.js#L20'
      } else if (String(request.message ?? '').includes('[MOCK-REJECT]')) {
        reply.answer = 'rejected: 公共契约仍规定原类型，修改会破坏兼容性'
        reply.verdict = 'rejected'
        reply.contractStatus = 'rejected'
        reply.contractRef = request.contract.contractRef ?? 'docs/public-api.md'
        reply.evidence = [{ command: 'node scripts/check-contract.mjs orders', exitCode: 1, summary: '公开契约字段类型不一致' }]
      }
    }
    return { scenario: 'exchange-request', exchangeId: request.exchangeId, reply: { kind: 'text', text: `HIVE-EXCHANGE-REPLY ${JSON.stringify(reply)}` } }
  }
  const routed = envelopeAfter(markerText, '[HIVE-EXCHANGE-REPLY]')
  if (routed !== null) return { scenario: 'exchange-reply-ack', exchangeId: routed.exchangeId, reply: { kind: 'text', text: `EXCHANGE-ACK ${routed.exchangeId}` } }
  const escalation = envelopeAfter(markerText, '[HIVE-EXCHANGE-ESCALATION]')
  if (escalation !== null) {
    if (escalation.reason === 'contract-dispute' && typeof escalation.adjudicationHint === 'string') {
      const proposerReason = String(escalation.detail?.dispute?.positions?.proposer?.contract?.reason ?? '')
      const decision = proposerReason.includes('[MOCK-USER-REFERRAL]') ? 'escalate-user' : 'accepted'
      const adjudication = {
        exchangeId: escalation.exchangeId, adjudicationId: `adj-mock-${escalation.exchangeId}`, decision,
        basis: decision === 'accepted' ? '依据公共契约兼容承诺裁决接受，不扩大原工单授权。' : '涉及公共契约版本与业务取舍，超出主管授权，交用户决定。',
        evidence: [{ command: 'git show dev:docs/public-api.md', exitCode: 0, summary: '核对公开契约与授权范围' }],
      }
      return { scenario: 'exchange-adjudication', exchangeId: escalation.exchangeId, reply: { kind: 'text', text: `HIVE-EXCHANGE-ADJUDICATION ${JSON.stringify(adjudication)}` } }
    }
    return { scenario: 'exchange-escalation-ack', exchangeId: escalation.exchangeId, reply: { kind: 'text', text: `ESCALATION-ACK ${escalation.exchangeId}` } }
  }
  return { scenario: 'plain', reply: { kind: 'text', text: 'EXCHANGE-OK' } }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-exchange-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-exchange' }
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
    const { scenario, exchangeId, reply } = classify(body)
    log({ event: 'request', seq: ++requestSeq, scenario, exchangeId: exchangeId ?? null, authOk, model: body.model ?? null, lastUserText: (Array.isArray(body.messages) ? body.messages.filter(message => message?.role === 'user').map(message => textOf(message.content)).at(-1) : '')?.slice(0, 300) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    // Keep the owner in a real running turn while the probe submits two more questions.
    if (scenario === 'exchange-request' && exchangeId === 'ex-owner') await new Promise(resolve => setTimeout(resolve, 1800))
    sse(res, body, [{ role: 'assistant', content: reply.text }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
