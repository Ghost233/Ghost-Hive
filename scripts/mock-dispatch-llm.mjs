// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T19 check.
// The real DSH Host, Agent loop, session log, compaction backend and persistence run;
// only the remote model provider is replaced by this loopback stub.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const supervisionLogFile = arg('--supervision-log')
const reportLogFile = arg('--report-log')
const apiKey = process.env.HIVE_DISPATCH_MOCK_KEY ?? 'hive-dispatch-mock-key'

let requestSeq = 0
// Only the optional supervision path can be made to fail; agent requests keep working,
// which is what proves dispatch and continuation do not depend on supervision.
let supervisorMode = 'ok'
// T50b: deterministic structured suggestions the check can switch on demand.
let supervisorSuggestions = []
// The on-demand report has its own switch so a report outage cannot hide behind
// supervision success (and vice versa). 'block' holds every report request until
// the mode changes again, which lets checks freeze a summary mid-flight.
let reportMode = 'ok'
const reportWaiters = []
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

function classify(body, tools = []) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const users = messages.map((message, index) => ({ index, text: message?.role === 'user' ? textOf(message.content) : null })).filter(entry => entry.text !== null)
  // System reminders may follow the real user text, so find the latest message that carries a marker instead of trusting order.
  const marker = [...users].reverse().find(entry => /TOOL-CALL|ASK-DISPATCH|CAP-HOLD|HIVE-SUPERVISE|HIVE-SUPERVISION|CONTEXT CHECKPOINT COMPACTION/.test(entry.text)) ?? users.at(-1) ?? null
  const text = marker?.text ?? ''
  const toolAfterMarker = marker === null ? false : messages.slice(marker.index + 1).some(message => message?.role === 'tool')
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  const lastUser = userTexts.at(-1) ?? ''
  const allUser = userTexts.join('\n')
  const toolMessages = messages.filter(message => message?.role === 'tool')
  // The latest real user text, ignoring injected system/reminder messages, and
  // whether a tool already ran after it (so one turn calls the tool at most once).
  let realIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const line = textOf(message.content)
    if (line.startsWith('<system-reminder>') || line.startsWith('[HIVE-REMINDER]') || line.startsWith('[HIVE-SUPERVISE')) continue
    realIndex = index
    break
  }
  const realUser = realIndex >= 0 ? textOf(messages[realIndex].content) : ''
  const toolAfterRealUser = realIndex >= 0 && messages.slice(realIndex + 1).some(message => message?.role === 'tool')
  const stall = realUser.match(/确认\s+([\w.-]+\/[\w.-]+#\d+)\s+的停滞并停止自动推进/)
  if (stall) {
    if (!toolAfterRealUser && tools.includes('hive_confirm_stall_stop')) return { scenario: 'stall-confirm-tool', reply: { kind: 'tool', id: 'call_stall_confirm_01', name: 'hive_confirm_stall_stop', arguments: { reference: stall[1] } } }
    return { scenario: 'stall-confirm-final', reply: { kind: 'text', text: '停滞确认回合完成 STALL-DONE。' } }
  }
  const reportUserIndex = [...users].reverse().find(entry => entry.text.includes('REPORT-TOOL'))?.index ?? -1
  if (reportUserIndex >= 0) {
    const reportText = textOf(messages[reportUserIndex].content)
    const toolAfterReport = messages.slice(reportUserIndex + 1).some(message => message?.role === 'tool')
    if (!toolAfterReport) {
      const raw = reportText.match(/REPORT-TOOL (\{.*?\})/)?.[1] ?? '{}'
      let args = {}
      try { args = JSON.parse(raw) } catch { args = {} }
      return { scenario: 'report-tool-call', reply: { kind: 'tool', id: 'call_report_tool_01', name: 'hive_space_work_report', arguments: args } }
    }
    return { scenario: 'report-tool-final', reply: { kind: 'text', text: 'REPORT-TOOL-DONE：报告工具已返回。' } }
  }
  if (allUser.includes('PERIODIC-CONFIGURE-ARGS')) {
    if (toolMessages.length === 0) {
      const raw = allUser.match(/PERIODIC-CONFIGURE-ARGS (\{.*?\})/)?.[1] ?? '{}'
      let args = {}
      try { args = JSON.parse(raw) } catch { args = {} }
      return { scenario: 'periodic-configure-tool', reply: { kind: 'tool', id: 'call_periodic_configure_01', name: 'hive_configure_periodic_report', arguments: args } }
    }
    return { scenario: 'periodic-configure-final', reply: { kind: 'text', text: 'PERIODIC-CONFIGURE-DONE：配置工具已返回。' } }
  }
  if (allUser.includes('PERIODIC-STATUS-ARGS')) {
    if (toolMessages.length === 0) {
      const raw = allUser.match(/PERIODIC-STATUS-ARGS (\{.*?\})/)?.[1] ?? '{}'
      let args = {}
      try { args = JSON.parse(raw) } catch { args = {} }
      return { scenario: 'periodic-status-tool', reply: { kind: 'tool', id: 'call_periodic_status_01', name: 'hive_periodic_report_status', arguments: args } }
    }
    return { scenario: 'periodic-status-final', reply: { kind: 'text', text: 'PERIODIC-STATUS-DONE：状态工具已返回。' } }
  }
  if (lastUser.includes('[HIVE-REPORT')) {
    return { scenario: 'report', reply: { kind: 'text', text: 'REPORT-OK：范围内的主要变化与风险已总结。' } }
  }
  if (text.includes('[HIVE-SUPERVISION]')) {
    if (!toolAfterMarker && supervisorMode === 'ok') {
      return { scenario: 'supervisor-read', reply: { kind: 'tool', id: 'call_read_' + requestSeq, name: 'read', arguments: { file_path: 'README.md' } } }
    }
    const suggestions = supervisorSuggestions.map(item => '[HIVE-SUGGESTION] ' + JSON.stringify(item))
    return { scenario: 'supervise', reply: { kind: 'text', text: ['VERDICT=aligned', 'EVIDENCE=README.md', ...suggestions].join('\n') } }
  }
  if (text.includes('[HIVE-SUPERVISE')) {
    const issue = text.match(/\[HIVE-SUPERVISE issue=([^\]\s]+)\]/)?.[1] ?? 'unknown'
    const extra = supervisorMode === 'ok' && supervisorSuggestions.length > 0
      ? '\n' + supervisorSuggestions.map(item => '[HIVE-SUGGESTION] ' + JSON.stringify(item)).join('\n')
      : ''
    return { scenario: 'supervise', issue, lastUser: text, reply: { kind: 'text', text: 'SUPERVISE-OK ' + issue + '：未发现偏离或虚假完成，继续按验收推进。' + extra } }
  }
  if (text.includes('CONTEXT CHECKPOINT COMPACTION')) {
    return { scenario: 'compaction-summary', reply: { kind: 'text', text: '压缩摘要：此前的派单回合已完成，工作树与执行会话保持不变，继续处理后续投递。' } }
  }
  const toolAfterLastUser = messages.slice(messages.findLastIndex(message => message?.role === 'user') + 1).filter(message => message?.role === 'tool').length
  const toolCall = /TOOL-CALL\s+([A-Za-z0-9_-]+)\s+(\{[\s\S]*\})/.exec(text)
  if (toolCall) {
    if (!toolAfterMarker) {
      let parsed = {}
      try { parsed = JSON.parse(toolCall[2]) } catch { parsed = {} }
      return { scenario: 'tool-call', reply: { kind: 'tool', id: 'call_' + toolCall[1] + '_01', name: toolCall[1], arguments: parsed } }
    }
    return { scenario: 'tool-final', reply: { kind: 'text', text: 'TOOL-DONE：工具已处理。' } }
  }
  if (realUser.trim() === '继续 Hive') return { scenario: 'lifecycle-probe-resume', reply: { kind: 'text', text: '已收到继续 Hive 的指令。' } }
  if (!toolAfterRealUser && realUser.includes('核对 Hive 停用现场')) return { scenario: 'lifecycle-call-reconcile', reply: { kind: 'tool', id: 'call_lifecycle_reconcile_01', name: 'hive_lifecycle', arguments: { action: 'reconcile' } } }
  if (!toolAfterRealUser && realUser.includes('Hive 现在能继续吗')) return { scenario: 'lifecycle-call-resume-forged', reply: { kind: 'tool', id: 'call_lifecycle_resume_01', name: 'hive_lifecycle', arguments: { action: 'resume' } } }
  if (!toolAfterRealUser && realUser.includes('继续 Hive 调度')) return { scenario: 'lifecycle-call-resume-authorized', reply: { kind: 'tool', id: 'call_lifecycle_resume_02', name: 'hive_lifecycle', arguments: { action: 'resume', note: '模型参数' } } }
  if (!toolAfterRealUser && realUser.includes('恢复 acme-org/service#22 的派单')) return { scenario: 'recover-call-gated', reply: { kind: 'tool', id: 'call_recover_gated_01', name: 'hive_recover_issue_execution', arguments: { reference: 'acme-org/service#22', action: 'inspect' } } }
  if (toolAfterLastUser === 0 && allUser.includes('HIVE-HOLD-LONG')) return { scenario: 'hold-slow-long', reply: { kind: 'text', text: 'HIVE-HOLD-LONG-REPLY：在途回合自然收尾。' } }
  if (toolAfterLastUser === 0 && allUser.includes('HIVE-HOLD')) return { scenario: 'hold-slow', reply: { kind: 'text', text: 'HIVE-HOLD-REPLY：在途回合自然收尾。' } }
  if (text.includes('ASK-DISPATCH')) {
    if (!toolAfterMarker) return { scenario: 'ask-tool-call', reply: { kind: 'tool', id: 'call_dispatch_ask_01', name: 'ask_user_question', arguments: ASK_QUESTION } }
    return { scenario: 'ask-final', reply: { kind: 'text', text: '待答已返回，派单回合完成 ASK-DONE。' } }
  }
  if (text.includes('CAP-HOLD')) {
    if (!toolAfterMarker) return { scenario: 'capacity-hold-tool', reply: { kind: 'tool', id: 'call_capacity_hold_01', name: 'ask_user_question', arguments: CAP_QUESTION } }
    return { scenario: 'capacity-hold-final', reply: { kind: 'text', text: '容量待答已返回，回合完成 CAP-DONE。' } }
  }
  return { scenario: 'plain', reply: { kind: 'text', text: 'DISPATCH-OK：已处理本回合。' } }
}

async function sseSlow(res, body, chunks, delayMs = 500) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-dispatch-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-dispatch' }
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
  for (const chunk of chunks) { send({ ...base, choices: [{ index: 0, delta: chunk, finish_reason: null }] }); await new Promise(resolve => setTimeout(resolve, delayMs)) }
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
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
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid, supervisor: supervisorMode, report: reportMode })); return }
    if (req.method === 'POST' && url.pathname === '/control') {
      const body = await readJsonBody(req)
      if (body.supervisor === 'ok' || body.supervisor === 'error' || body.supervisor === '503') supervisorMode = body.supervisor
      if (Array.isArray(body.suggestions)) supervisorSuggestions = body.suggestions.slice(0, 8)
      if (body.report === 'ok' || body.report === 'error' || body.report === 'block') reportMode = body.report
      if (reportMode !== 'block') { const waiters = reportWaiters.splice(0); for (const wake of waiters) wake() }
      log({ event: 'control', supervisor: supervisorMode, suggestions: supervisorSuggestions, report: reportMode })
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ supervisor: supervisorMode, suggestions: supervisorSuggestions, report: reportMode }))
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === `Bearer ${apiKey}`
    const body = await readJsonBody(req)
    const seq = ++requestSeq
    const tools = Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name ?? tool?.name) : []
    const { scenario, reply } = classify(body, tools)
    const userText = (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)) : []).join('\n')
    const capTag = (userText.match(/CAP-[A-Z0-9-]+/) ?? [])[0] ?? null
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, reasoningEffort: body.reasoning_effort ?? body.reasoning?.effort ?? null, stream: body.stream === true, toolCount: tools.length, hasAskUserQuestion: tools.includes('ask_user_question'), capTag, lastUserText: (Array.isArray(body.messages) ? body.messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).at(-1) : '')?.slice(0, 1000) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (scenario === 'supervise') {
      if (supervisionLogFile !== undefined) fs.appendFileSync(supervisionLogFile, JSON.stringify({ seq, time: new Date().toISOString(), mode: supervisorMode, body }) + '\n')
      if (supervisorMode === 'error' || supervisorMode === '503') { const status = supervisorMode === '503' ? 503 : 500; res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: status === 503 ? 'service unavailable (fixture 503)' : 'supervisor fixture failure' } })); return }
      sse(res, body, [{ role: 'assistant', content: reply.text }])
      return
    }
    if (scenario === 'report') {
      if (reportLogFile !== undefined) fs.appendFileSync(reportLogFile, JSON.stringify({ seq, time: new Date().toISOString(), mode: reportMode, body }) + '\n')
      if (reportMode === 'block') await new Promise(resolve => { reportWaiters.push(resolve) })
      if (reportMode === 'error') { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'report fixture failure' } })); return }
      sse(res, body, [{ role: 'assistant', content: reply.text }])
      return
    }
    if (scenario === 'hold-slow' || scenario === 'hold-slow-long' || scenario === 'lifecycle-probe-resume') {
      const repeats = scenario === 'hold-slow-long' ? 12 : 1
      const chunks = [{ role: 'assistant', content: '处理中…' }, ...Array.from({ length: repeats }, () => ({ role: 'assistant', content: '…' })), { role: 'assistant', content: reply.text }]
      await sseSlow(res, body, chunks, 800)
      return
    }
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
