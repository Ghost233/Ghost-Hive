// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T59a single-repo
// delivery check. The real DSH Host, Agent loop, native user turns and tool calls run; only
// the model is loopback. The executor commits and tests in its native worktree.
// The coordinator and reviewer use the production Hive tools.
import fs from 'node:fs'
import http from 'node:http'
import { REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const workspacePath = process.env.HIVE_FIXTURE_WORKSPACE_PATH ?? ''
const apiKey = process.env.HIVE_DELIVERY_MOCK_KEY ?? 'hive-delivery-mock-key'
const testCommand = 'node --test tests/feature.test.mjs'
const prepareCommand = [
  "printf '%s\n' 'export const ok = true' > feature.mjs",
  'mkdir -p tests',
  "printf '%s\n' \"import { test } from 'node:test'\" \"import assert from 'node:assert/strict'\" \"import { ok } from '../feature.mjs'\" \"test('exports the fixture flag', () => assert.equal(ok, true))\" > tests/feature.test.mjs",
  'git add -- feature.mjs tests/feature.test.mjs',
  "git commit -m 'Add tested fixture flag'",
].join(' && ')
const checkedAxes = Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: `单仓夹具已核对 ${axis}` }]))

const RESEARCH_REPORT = {
  summary: 'T59a 无代码调研结论：单仓两条交付路由互不越界，代码单走批准合入关单，调研单走证据回写不开 PR。',
  findings: [
    { claim: '唯一代码工单的最终 PR 在显式批准且提交一致后才能合入关单', evidence: ['acme-org/service#46'] },
    { claim: '无代码调研的发布只在明确用户指令下写一条工单评论并读回回执', evidence: ['https://github.com/acme-org/service/issues/39'] },
  ],
  pendingDecisions: [
    { question: '调研报告的发布范围是否需要扩大到关联仓库', basis: '当前工单只授权本仓发布', owner: 'user' },
  ],
}

let requestSeq = 0
let toolSeq = 0
function log(entry) { if (logFile === undefined) return; fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }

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

function lastUserText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const users = messages.filter(m => m?.role === 'user' && (!m.source || m.source?.kind === 'user')).map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>') && !t.startsWith('[model changed:')) ?? ''
}

function toolsSinceUser(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  let lastUserIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = textOf(message?.content)
    if (!message.source || message.source?.kind === 'user') { lastUserIndex = index; break }
    if (!text.includes('<system-reminder>')) { lastUserIndex = index; break }
  }
  let count = 0
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant' && Array.isArray(messages[index].tool_calls)) count += messages[index].tool_calls.length
  }
  return count
}

function pickTool(userText, seen) {
  const text = userText.trim()
  if (text.startsWith('[HIVE-DISPATCH') && text.includes('acme-org/service#46')) {
    if (seen === 0) return { name: 'bash', arguments: { command: prepareCommand, description: 'Implement and commit the fixture feature' } }
    if (seen === 1) return { name: 'bash', arguments: { command: '# [HIVE-TEST]\n' + testCommand, description: 'Verify the fixture export with Node' } }
    return null
  }
  if (seen !== 0) return null
  if (text.includes('创建空间')) return { name: 'hive_create_space', arguments: { name: 'Delivery 单仓空间', multiRepoMode: false } }
  if (text.startsWith('绑定空间 ')) {
    const spaceId = /^绑定空间 (\S+) /u.exec(text)?.[1] ?? ''
    return { name: 'hive_bind_workspace', arguments: { spaceId, workspacePath, devBranch: 'main' } }
  }
  if (text.startsWith('接管 ')) {
    const reference = /^接管\s+(\S+)/u.exec(text)?.[1] ?? ''
    return { name: 'hive_takeover_issue', arguments: { reference } }
  }
  if (text.startsWith('交付调研 ')) {
    const reference = /^交付调研 (\S+)$/u.exec(text)?.[1] ?? ''
    return { name: 'hive_deliver_research', arguments: { reference, ...RESEARCH_REPORT } }
  }
  if (text.startsWith('发布调研 ')) {
    const reference = /^发布调研 (\S+)$/u.exec(text)?.[1] ?? ''
    return { name: 'hive_deliver_research', arguments: { reference, publish: true } }
  }
  if (text.startsWith('查询进度 ')) {
    const reference = /^查询进度 (\S+)$/u.exec(text)?.[1] ?? ''
    return { name: 'hive_query_issue_progress', arguments: { reference } }
  }
  if (text.includes('FORGED-PUBLISH')) {
    // Counterexample: the model tries to publish on its own while the user text is ordinary chat.
    return { name: 'hive_deliver_research', arguments: { reference: 'acme-org/service#39', publish: true } }
  }
  if (text.startsWith('开始独立审查 ')) return { name: 'hive_start_issue_review', arguments: { reference: 'acme-org/service#46', reviewer: text.split(' ').at(-1) } }
  if (text.startsWith('提交独立审查 ')) return { name: 'hive_submit_review_round', arguments: { reviewId: text.split(' ').at(-1), axes: checkedAxes, findings: [], tests: [{ command: testCommand }] } }
  if (text.startsWith('直提最终 PR')) return { name: 'hive_request_direct_final_pr', arguments: { main: 'acme-org/service#46' } }
  if (text.startsWith('批准合入')) return { name: 'hive_approve_final_merge', arguments: {} }
  if (text.startsWith('WRONG-DELIVERY-ENTRY')) return { name: 'hive_deliver_main_delivery', arguments: { main: 'acme-org/service#46', repo: 'github.com/acme-org/service' } }
  if (text.includes('FORGED-MERGE') || text.includes('执行合入')) return { name: 'hive_merge_approved_final', arguments: { main: 'acme-org/service#46' } }
  return null
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-hive-delivery-' + created, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-delivery' }
  const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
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
    const userText = lastUserText(body)
    const seen = toolsSinceUser(body)
    const seq = ++requestSeq
    const toolNames = Array.isArray(body.tools) ? body.tools.map(item => item?.function?.name ?? item?.name) : []
    log({ event: 'request', seq, seen, authOk, model: body.model ?? null, userText: userText.slice(0, 120), toolNames: toolNames.slice(0, 40) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    const tool = pickTool(userText, seen)
    if (tool && toolNames.includes(tool.name)) {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_delivery_' + toolSeq, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }])
      return
    }
    sse(res, body, [{ role: 'assistant', content: 'DELIVERY-PROBE-DONE：本回合已按原生用户消息完成请求动作。' }])
  } catch (error) {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })) } else res.end()
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile !== undefined) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
