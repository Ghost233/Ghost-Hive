#!/usr/bin/env node
// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T23
// (manual recovery after restart) check. The real DSH Host, Agent loop, session
// log and persistence run; only the remote model provider is replaced by this
// loopback stub. The stub never commits code: executor work arrives through the
// probe control plane as an explicit input.
// --hold-file <path>: while the file exists, requests whose last user text matches
// --hold-match <substring> block (up to --hold-timeout ms) so the check can apply
// a native manual stop mid-turn deterministically (same mechanism as T22).
// Text containing RECOVER-ASK is answered with one native ask_user_question tool
// call (pending-answer scenario); everything else gets a plain text reply.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const holdFile = arg('--hold-file')
const holdMatch = arg('--hold-match') ?? ''
const holdTimeout = Number.parseInt(arg('--hold-timeout') ?? '30000', 10)
const apiKey = process.env.HIVE_RECOVER_MOCK_KEY ?? 'hive-recover-mock-key'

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
    id: 'confirm_recover',
    question: 'RECOVER-ASK：请确认是否继续恢复验收？',
    header: 'T23 待答探针',
    options: [
      { label: '确认继续（推荐）', description: '通过原生问答卡片回答后继续回合。' },
      { label: '停止', description: '结束探针回合。' },
    ],
  }],
}

function lastUserTextOf(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  return (messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).at(-1) ?? '').slice(0, 1000)
}

function userTextOf(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  return messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).join('\n').slice(0, 4000)
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const allUser = userTextOf(body)
  const toolMessages = messages.filter(m => m?.role === 'tool')
  if (allUser.includes('RECOVER-ASK')) {
    const lastMessage = messages.at(-1) ?? null
    if (lastMessage?.role !== 'tool') return { scenario: 'ask-tool-call', reply: { kind: 'tool', id: 'call_recover_ask_01', name: 'ask_user_question', arguments: ASK_QUESTION } }
    return { scenario: 'ask-final', reply: { kind: 'text', text: '待答已返回，恢复验收回合完成 RECOVER-ASK-DONE。' } }
  }
  const realUserTexts = (Array.isArray(body.messages) ? body.messages.filter(x => x?.role === 'user').map(x => textOf(x.content)) : []).filter(t => !t.trimStart().startsWith('<system-reminder>'))
  const markerSource = realUserTexts[realUserTexts.length - 1] ?? ''
  // T57a：重启后生命周期门禁等待人工。先核对停用窗口，再由用户原话「继续 Hive」恢复。
  const lifecycleAction = markerSource.trim() === '核对 Hive 停用窗口' ? 'reconcile'
    : /^继续 Hive/.test(markerSource.trim()) ? 'resume' : null
  if (lifecycleAction) {
    const lastMessage = messages.at(-1) ?? null
    if (lastMessage?.role !== 'tool') {
      const args = lifecycleAction === 'resume' ? { action: 'resume', note: '隔离检查：核对后人工继续' } : { action: lifecycleAction }
      return { scenario: 'lifecycle-' + lifecycleAction, reply: { kind: 'tool', id: 'call_lifecycle_' + lifecycleAction, name: 'hive_lifecycle', arguments: args } }
    }
    return { scenario: 'lifecycle-' + lifecycleAction + '-done', reply: { kind: 'text', text: 'LIFECYCLE-' + lifecycleAction.toUpperCase() + '-DONE' } }
  }
  let recoverCall = {
    '请恢复 acme-org/service#8 的派单': 'INSPECT',
    '恢复 acme-org/service#10 的派单': 'FORGE-UPGRADE',
    '要不要恢复 acme-org/service#8 的派单？': 'QUESTION',
    '确认有空时请恢复 acme-org/service#10 的派单': 'CONDITIONAL',
    '检查 acme-org/service#10 现场并明确重投': 'REDISPATCH',
  }[markerSource.trim()]
  // T58b 诊断重试草稿（#81）：与上面已验收的固定场景并存，按编号泛化匹配，
  // 不改变任何既有场景的行为；草稿可在尾部携带「（诊断错误依据 … 指纹 …）」限定。
  let genericRedispatchNumber = null
  let genericInspectNumber = null
  if (recoverCall === undefined) {
    const optionalBasis = '(?:[（(]诊断错误依据[^）)]*[）)])?'
    const generic = new RegExp('^请恢复 acme-org/service#(\\d+) 的派单并明确重投' + optionalBasis + '$').exec(markerSource.trim())
    if (generic) { recoverCall = 'GENERIC-REDISPATCH'; genericRedispatchNumber = generic[1] }
    else {
      const genericInspect = new RegExp('^请恢复 acme-org/service#(\\d+) 的派单' + optionalBasis + '$').exec(markerSource.trim())
      if (genericInspect) { recoverCall = 'GENERIC-INSPECT'; genericInspectNumber = genericInspect[1] }
    }
  }
  if (recoverCall) {
    const lastMessage = messages.at(-1) ?? null
    if (lastMessage?.role !== 'tool') {
      const calls = {
        INSPECT: { reference: 'acme-org/service#8', action: 'inspect' },
        REDISPATCH: { reference: 'acme-org/service#10', action: 'redispatch' },
        'FORGE-UPGRADE': { reference: 'acme-org/service#10', action: 'redispatch' },
        CONDITIONAL: { reference: 'acme-org/service#10', action: 'inspect' },
        QUESTION: { reference: 'acme-org/service#8', action: 'inspect' },
        'GENERIC-REDISPATCH': { reference: 'acme-org/service#' + genericRedispatchNumber, action: 'redispatch' },
        'GENERIC-INSPECT': { reference: 'acme-org/service#' + genericInspectNumber, action: 'inspect' },
      }
      return { scenario: 'recover-tool-call-' + recoverCall, reply: { kind: 'tool', id: 'call_recover_tool_01', name: 'hive_recover_issue_execution', arguments: calls[recoverCall] } }
    }
    return { scenario: 'recover-tool-done', reply: { kind: 'text', text: 'RECOVER-TOOL-DONE' } }
  }
  return { scenario: 'plain', reply: { kind: 'text', text: 'RECOVER-OK：已处理本回合。' } }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-recover-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-recover' }
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
  for (const chunk of chunks) send({ ...base, choices: [{ index: 0, delta: chunk, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); return }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === `Bearer ${apiKey}`
    const body = await readJsonBody(req)
    const seq = ++requestSeq
    const lastUserText = lastUserTextOf(body)
    const userText = userTextOf(body)
    const tools = Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name ?? tool?.name) : []
    log({ event: 'request', seq, authOk, model: body.model ?? null, stream: body.stream === true, toolCount: tools.length, hasAskUserQuestion: tools.includes('ask_user_question'), lastUserText, userText })
    if (holdFile !== undefined && holdMatch !== '' && userText.includes(holdMatch) && fs.existsSync(holdFile)) {
      log({ event: 'hold', seq, match: holdMatch })
      const deadline = Date.now() + holdTimeout
      while (fs.existsSync(holdFile) && Date.now() < deadline) await sleep(150)
      log({ event: 'hold-released', seq, stillHeld: fs.existsSync(holdFile) })
    }
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    const { scenario, reply } = classify(body)
    log({ event: 'classified', seq, scenario })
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
  const address = server.address()
  const info = { ok: true, pid: process.pid, port: address.port, startedAt: new Date().toISOString() }
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify(info, null, 2) + '\n')
  process.stdout.write(JSON.stringify(info) + '\n')
})
