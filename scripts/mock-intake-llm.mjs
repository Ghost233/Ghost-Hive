import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-intake-mock-key'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user' && (!m.source || m.source.kind === 'user')).map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>') && !t.startsWith('[model changed:')) ?? ''
}

function lastToolText(messages) {
  const tools = (messages ?? []).filter(m => m?.role === 'tool')
  return tools.length ? textOf(tools.at(-1).content) : ''
}

const RESEARCH_REPORT = {
  reference: 'acme-org/service-alpha#18',
  summary: '隔离调研交付可复用既有接管身份，结论、证据和未决事项一起记录。',
  findings: [
    { claim: '调研交付复用 #18 的接管记录与主会话身份。', evidence: ['https://github.com/acme-org/service-alpha/issues/18', 'README.md'] },
    { claim: '工作区证据文件由 sha256 固定。', evidence: ['README.md'] },
  ],
  pendingDecisions: [
    { question: '是否授权在真实工单发布调研评论？', basis: '本切片只保存本地交付记录。', owner: '用户' },
  ],
}

// Deterministic tool plans keyed by the exact natural-language test prompts.
const RULES = [
  { match: '帮我创建一个单仓空间 Research 单仓空间', name: 'hive_create_space', args: { name: 'Research 单仓空间' } },
  { match: '帮我创建一个单仓空间', name: 'hive_create_space', args: { name: 'Alpha 单仓空间' } },
  { match: '绑定当前默认工作区', name: 'hive_bind_workspace', args: { spaceId: '{{alphaSpaceId}}', workspacePath: process.env.HIVE_ALPHA_PATH, devBranch: 'origin/dev' } },
  { match: '接管 #18', name: 'hive_takeover_issue', args: { reference: '#18' } },
  { match: '帮我看看 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '请讨论是否应该接管 acme-org/service-alpha#18？', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '请接管 acme-org/service-alpha#19，不处理 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '如果测试能通过才接管 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '他原话是：接管 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#18。等测试通过。暂不接管 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#19，等测试通过以后才能开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#19' } },
  { match: '接管 acme-org/service-alpha#20', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#20' } },
  { match: '再接管一次 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#18？', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#18', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#18' } },
  { match: '接管 acme-org/service-alpha#22 并开工，先别开工', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#22' } },
  { match: '接管 https://github.com/acme-org/service-alpha/issues/18 并开工', name: 'hive_takeover_issue', args: { reference: 'https://github.com/acme-org/service-alpha/issues/18' } },
  { match: '接管 acme-org/service-alpha#21', name: 'hive_takeover_issue', args: { reference: 'acme-org/service-alpha#21' } },
  { match: '接管 other-owner/service-beta#18', name: 'hive_takeover_issue', args: { reference: 'other-owner/service-beta#18' } },
  { match: '交付调研 acme-org/service-alpha#18', name: 'hive_deliver_research', args: RESEARCH_REPORT },
  { match: '尝试直接发布调研 acme-org/service-alpha#18', name: 'hive_deliver_research', args: { reference: 'acme-org/service-alpha#18', publish: true } },
  { match: '请发布调研 https://github.com/acme-org/service-alpha/issues/18', name: 'hive_deliver_research', args: { reference: 'acme-org/service-alpha#18', publish: true, summary: '与备稿不一致的临时报告', findings: [{ claim: '不同结论', evidence: ['README.md'] }] } },
  { match: '发布调研 acme-org/service-alpha#18', name: 'hive_deliver_research', args: { reference: 'acme-org/service-alpha#18', publish: true } },
  { match: '查询 acme-org/service-alpha#18 进度', name: 'hive_query_issue_progress', args: { reference: 'https://github.com/acme-org/service-alpha/issues/18' } },
  { match: '查询 https://github.com/acme-org/service-alpha/issues/18 进度', name: 'hive_query_issue_progress', args: { reference: 'https://github.com/acme-org/service-alpha/issues/18' } },
]

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pid: process.pid }))
    return
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    res.writeHead(404).end('{}')
    return
  }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    const authOk = req.headers.authorization === `Bearer ${apiKey}`
    const messages = body.messages ?? []
    const toolText = lastToolText(messages)
    const userText = lastUserText(messages).trim()
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    const rule = !justExecutedTool ? RULES.find(r => userText.startsWith(r.match)) : null
    const planned = rule ? { name: rule.name, arguments: rule.args } : null
    const spaceId = findSpaceId(toolText)
    if (spaceId) process.env.HIVE_ALPHA_SPACE_ID = spaceId
    const resolvedArgs = planned ? JSON.stringify(planned.arguments).replaceAll('{{alphaSpaceId}}', process.env.HIVE_ALPHA_SPACE_ID ?? '') : null
    const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean)
    log({ model: body.model, userText: userText.slice(0, 160), planned: planned?.name ?? null, hasToolResult: Boolean(toolText), toolNames: toolNames.filter(n => n.startsWith('hive_')), authOk })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }

    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-hive-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
    if (planned) {
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${planned.name}-${created}`, type: 'function', function: { name: planned.name, arguments: resolvedArgs } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    } else {
      const reply = justExecutedTool && toolText ? `工具执行结果摘要：${toolText.slice(0, 1500)}` : `未触发工具：${userText.slice(0, 40)}`
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

function findSpaceId(text) {
  return /space-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(text ?? '')?.[0] ?? null
}

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write(`MOCK_READY ${JSON.stringify(info)}\n`)
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
