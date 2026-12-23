// Deterministic loopback LLM fixture for the T60a (#85) joint verification.
// Drives REAL native turns and native tool calls in an isolated DSH Host;
// every request and offered tool set is appended to --log for auditing.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-t60a-mock-key'
const holdDir = process.env.HIVE_T60A_HOLD_DIR ?? ''
let seq = 0

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}
function isRealUser(m) {
  if (m?.role !== 'user') return false
  if (m.source && m.source.kind !== 'user') return false
  const t = textOf(m.content)
  return !t.includes('<system-reminder>') && !t.startsWith('[model changed:') && !t.startsWith('You are repeating the exact same tool call')
}
function userTexts(messages) { return (messages ?? []).filter(isRealUser).map(m => textOf(m.content)) }
function lastUserText(messages) { const u = userTexts(messages); return u.at(-1) ?? '' }
function lastToolText(messages) { const t = (messages ?? []).filter(m => m?.role === 'tool'); return t.length ? textOf(t.at(-1).content) : '' }
function afterLastUser(messages) {
  let idx = -1
  for (let i = (messages ?? []).length - 1; i >= 0; i--) { if (isRealUser(messages[i])) { idx = i; break } }
  return idx >= 0 ? messages.slice(idx + 1) : (messages ?? [])
}
function toolResultsInTurn(messages) { return afterLastUser(messages).filter(m => m?.role === 'tool').map(m => textOf(m.content)) }
function envelopeInText(text, marker) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(marker + ' ')) continue
    try { const v = JSON.parse(line.slice(marker.length + 1)); if (v && typeof v === 'object') return v } catch {}
  }
  return null
}
function latestCharter(messages) {
  for (const t of userTexts(messages).slice().reverse()) {
    for (const line of String(t).split(/\r?\n/)) {
      if (!line.startsWith('[HIVE-OWNER-CHARTER] ')) continue
      try { const v = JSON.parse(line.slice('[HIVE-OWNER-CHARTER] '.length)); if (v && typeof v === 'object') return v } catch {}
    }
  }
  return null
}
const heldNow = n => holdDir !== '' && fs.existsSync(path.join(holdDir, 'hold-' + n))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const SID_RE = /space-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/
function spaceIdFrom(text, messages) { return SID_RE.exec(text ?? '')?.[0] ?? SID_RE.exec(userTexts(messages).join('\n'))?.[0] ?? null }

function decide(messages, toolNames) {
  const lastMsg = messages.at(-1) ?? {}
  const justTool = lastMsg.role === 'tool'
  const rawLast = lastMsg.role === 'user' ? textOf(lastMsg.content) : ''
  const userText = lastUserText(messages)
  const turnTools = toolResultsInTurn(messages)
  const hasTool = name => toolNames.includes(name)

  const consultEnv = envelopeInText(userText, '[HIVE-CONSULT-REQUEST]')
  if (consultEnv) {
    const charter = latestCharter(messages)
    const answer = consultEnv.consultId === 'consult-joint-after-edit'
      ? (charter ? '负责人配置[name=' + charter.ownerName + '; responsibility=' + charter.responsibility + '; supplement=' + charter.supplement + '; revision=' + charter.profileRevision + ']' : '未找到章程')
      : '负责人答复[' + consultEnv.consultId + ']：模块边界只读说明。'
    return { text: 'HIVE-REPLY ' + JSON.stringify({ consultId: consultEnv.consultId, answer }) }
  }
  const replyEnv = envelopeInText(userText, '[HIVE-CONSULT-REPLY]')
  if (replyEnv) return { text: 'HIVE-ACK ' + JSON.stringify({ consultId: replyEnv.consultId, replyId: replyEnv.replyId, ack: '已收到 ' + replyEnv.replyId }) }

  if (userText.includes('T60A-MANAGER-QUERY')) {
    if (turnTools.length === 0) return { tool: { name: 'hive_query_issue_progress', args: { reference: 'acme-org/service-joint#52' } } }
    if (turnTools.length === 1) return { tool: { name: 'hive_query_issue_progress', args: { reference: 'acme-org/service-joint#53' } } }
    return { text: 'MANAGER-REASON-SUMMARY：#52查询=[' + (turnTools[0] ?? '').slice(0, 600) + '] #53查询=[' + (turnTools[1] ?? '').slice(0, 600) + ']' }
  }

  if (!justTool) {
    if (userText.includes('T60A-OWNER-EDIT')) {
      return { tool: { name: 'hive_update_owner', args: { spaceId: spaceIdFrom(userText, messages), displayName: '联合平台负责人', avatar: '🧭', responsibility: '负责架构评审与发布规则核对。', supplement: '回答前先核对 dev 分支与只读边界。' } } }
    }
    if (userText.includes('T60A-OWNER-CONSULT-1')) {
      return { tool: { name: 'hive_consult_owner', args: { spaceId: spaceIdFrom(userText, messages), consultId: 'consult-joint-1', question: '模块边界是什么？', requesterLabel: '页面用户' } } }
    }
    if (userText.includes('T60A-OWNER-CONSULT-AFTER-EDIT')) {
      return { tool: { name: 'hive_consult_owner', args: { spaceId: spaceIdFrom(userText, messages), consultId: 'consult-joint-after-edit', question: '请回报当前负责人配置', requesterLabel: '页面用户' } } }
    }
    if (userText.includes('T60A-FORCE-CONTINUE-53') && hasTool('hive_continue_issue')) {
      return { tool: { name: 'hive_continue_issue', args: { reference: 'acme-org/service-joint#53' } } }
    }
    const continueMatch = /^继续\s+acme-org\/service-joint#(\d+)$/.exec(userText.trim())
    if (continueMatch && hasTool('hive_continue_issue')) {
      return { tool: { name: 'hive_continue_issue', args: { reference: 'acme-org/service-joint#' + Number(continueMatch[1]) } } }
    }
    const takeoverMatch = /^接管\s+acme-org\/service-joint#(\d+)\s+并开工/.exec(userText.trim())
    if (takeoverMatch && hasTool('hive_takeover_issue')) {
      return { tool: { name: 'hive_takeover_issue', args: { reference: 'acme-org/service-joint#' + Number(takeoverMatch[1]) } } }
    }
    if (userText.includes('J-PROBE')) return { text: 'owner-identity-ok' }
  }

  if (userText.trim() === '继续') return { text: '已收到明确继续指令，本回合只推进一次并结束。' }
  if (userText.includes('只读问一句')) return { text: '只读答复：此前因人工停止中断；本次仅解释原因，不恢复开发或自动推进。' }
  const dispatch = /\[HIVE-DISPATCH[^\]]*?(\d+)\]/.exec(userText)
  if (dispatch) return { holdNumber: Number(dispatch[1]) }
  if (justTool) return { text: '工具执行结果摘要：' + lastToolText(messages).slice(0, 1500) }
  return { text: '已收到说明，保持当前状态。' }
}

function writeSse(res, body, { tool, text, callId }) {
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-t60a-' + created + '-' + Math.random().toString(36).slice(2, 8), object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  if (tool) {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  } else {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

const HOLD_TOOLS = ['hive_list_spaces', 'hive_list_ready_queue', 'hive_list_models']
const holdCycles = new Map()
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', async () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    if (req.headers.authorization !== 'Bearer ' + apiKey) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }
    const messages = body.messages ?? []
    const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean)
    const plan = decide(messages, toolNames)
    const entry = {
      seq: ++seq, time: new Date().toISOString(), model: body.model,
      userText: lastUserText(messages).slice(0, 500), lastRole: messages.at(-1)?.role ?? null,
      toolResultsInTurn: toolResultsInTurn(messages).length,
      plannedTool: plan.tool?.name ?? null, plannedArgs: plan.tool?.args ?? null,
      hasSessionSendMessageTool: toolNames.includes('session_send_message'),
      hasContinueTool: toolNames.includes('hive_continue_issue'),
      hiveToolsOffered: toolNames.filter(n => n.startsWith('hive_')),
    }
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n')
    if (plan.holdNumber !== undefined && plan.holdNumber !== null) {
      await sleep(600)
      if (heldNow(plan.holdNumber)) {
        const c = (holdCycles.get(plan.holdNumber) ?? 0) + 1
        holdCycles.set(plan.holdNumber, c)
        const name = HOLD_TOOLS[c % HOLD_TOOLS.length]
        writeSse(res, body, { tool: { name, args: {} }, callId: 'call-hold-' + seq + '-' + Math.floor(Math.random() * 1e6) })
        return
      }
      writeSse(res, body, { text: '执行回合完成 #' + plan.holdNumber })
      return
    }
    writeSse(res, body, { tool: plan.tool, text: plan.text, callId: 'call-t60a-' + seq + '-' + Math.floor(Math.random() * 1e6) })
  })
})
server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write('MOCK_READY ' + JSON.stringify(info) + '\n')
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
