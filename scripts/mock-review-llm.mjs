// Deterministic OpenAI Chat Completions stub for the isolated Ghost Hive T30 check.
// The real DSH Host, Agent loop, tool calls, session log and persistence run;
// only the remote model provider is replaced by this loopback stub.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_REVIEW_MOCK_KEY ?? 'hive-review-mock-key'
const TEST_COMMAND = 'node --test tests/feature.test.mjs'

let requestSeq = 0
let toolSeq = 0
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

const AXES = Object.fromEntries([
  'requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression',
].map(key => [key, { checked: true, evidence: `reviewer checked ${key} against the issue and the candidate` }]))

function tool(name, toolArgs) {
  return { kind: 'tool', name, arguments: toolArgs }
}

function classify(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userTexts = messages.filter(message => message?.role === 'user').map(message => textOf(message.content))
  // System reminders arrive as user messages after the real instruction: scan recent ones.
  const lastUser = userTexts.slice(-8).join('\n')
  const lastUserIndex = messages.map(message => message?.role).lastIndexOf('user')
  let toolsSinceUser = 0
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant' && Array.isArray(messages[index].tool_calls)) toolsSinceUser += messages[index].tool_calls.length
  }
  // Turn-unique probe tokens win over any keyword in the session history:
  // the LAST [HIVE-PROBE-TASK <token>] in the recent messages names this turn.
  const tokenMatches = [...lastUser.matchAll(/\[HIVE-PROBE-TASK ([A-Za-z0-9-]+)\]/g)]
  const token = tokenMatches.length > 0 ? tokenMatches[tokenMatches.length - 1][1] : null
  if (token !== null) {
    if (/^candidate-(\d+)$/.test(token)) {
      const issue = Number(token.split('-')[1])
      if (toolsSinceUser === 0) return { scenario: 'executor-broken-candidate', reply: tool('hive_probe_apply_candidate', { issue }) }
      if (toolsSinceUser === 1) return { scenario: 'executor-broken-candidate-test', reply: tool('hive_probe_run_command', { command: TEST_COMMAND, issue }) }
      return { scenario: 'executor-broken-candidate-final', reply: { kind: 'text', text: 'CANDIDATE-DONE：已提交候选并运行测试。' } }
    }
    const fixToken = /^fix-(\d+)-s(\d+)-(\d+)$/.exec(token)
    const refreshToken = /^refresh-(\d+)-(\d+)$/.exec(token)
    if (fixToken || refreshToken) {
      const issue = Number((fixToken ?? refreshToken)[1])
      const prefix = refreshToken ? 'executor-refresh' : 'executor-broken-fix'
      if (toolsSinceUser === 0) return { scenario: `${prefix}`, reply: tool('hive_probe_apply_broken_fix', { issue }) }
      if (toolsSinceUser === 1) return { scenario: `${prefix}-test`, reply: tool('hive_probe_run_command', { command: TEST_COMMAND, issue }) }
      return { scenario: `${prefix}-final`, reply: { kind: 'text', text: 'FIX-DONE：已提交修复尝试。' } }
    }
    if (/^return-(?:misjudged|missed-fix|infeasible|ambiguous|undecidable)-\d+$/.test(token)) {
      const issue = Number(token.split('-').at(-1))
      if (toolsSinceUser === 0) return { scenario: 'executor-return-fix', reply: tool('hive_probe_apply_broken_fix', { issue }) }
      if (toolsSinceUser === 1) return { scenario: 'executor-return-fix-test', reply: tool('hive_probe_run_command', { command: TEST_COMMAND, issue }) }
      return { scenario: 'executor-return-fix-final', reply: { kind: 'text', text: 'RETURN-DONE：已处理退回指令。' } }
    }
    if (token === 'handoff') return { scenario: 'handoff-received', reply: { kind: 'text', text: 'HANDOFF-RECEIVED：已收到交接。' } }
    const loopToken = /^reviewer-loop-(\d+)-(\d+)$/.exec(token)
    if (loopToken) {
      const issue = Number(loopToken[1])
      const set = loopToken[2]
      const prefix = `fix-${issue}-s${set}`
      const loop = [
        ['round-1', () => tool('hive_review_submit', { issue, axes: AXES, findings: [{ id: 'finding-r1-f1', category: 'requirement-omission', summary: '失败时没有保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' }], tests: [{ command: TEST_COMMAND }] })],
        ['request-fix-1', () => tool('hive_review_request_fix', { issue, deliveryId: `${prefix}-1` })],
        ['resubmit-1', () => tool('hive_review_resubmit', { issue })],
        ['round-2', () => tool('hive_review_submit', { issue, axes: AXES, findings: [{ id: 'finding-r2-f1', category: 'requirement-omission', summary: '第 2 轮仍未保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' }], tests: [{ command: TEST_COMMAND }] })],
        ['request-fix-2', () => tool('hive_review_request_fix', { issue, deliveryId: `${prefix}-2` })],
        ['resubmit-2', () => tool('hive_review_resubmit', { issue })],
        ['round-3', () => tool('hive_review_submit', { issue, axes: AXES, findings: [{ id: 'finding-r3-f1', category: 'requirement-omission', summary: '第 3 轮仍未保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' }], tests: [{ command: TEST_COMMAND }] })],
        ['request-fix-3', () => tool('hive_review_request_fix', { issue, deliveryId: `${prefix}-3` })],
        ['resubmit-3', () => tool('hive_review_resubmit', { issue })],
        ['round-4', () => tool('hive_review_submit', { issue, axes: AXES, findings: [{ id: 'finding-r4-f1', category: 'requirement-omission', summary: '第 4 轮仍未保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' }], tests: [{ command: TEST_COMMAND }] })],
      ]
      if (toolsSinceUser < loop.length) return { scenario: `review${issue}-${loop[toolsSinceUser][0]}`, reply: loop[toolsSinceUser][1]() }
      return { scenario: `review${issue}-loop-done`, reply: { kind: 'text', text: 'LOOP-DONE：初审与三轮修复复审均未通过，循环已停止。' } }
    }
    const adjudicate = /^adjudicate-(\d+)-(misjudged|missed-fix|infeasible|ambiguous|undecidable)$/.exec(token)
    if (adjudicate) {
      const issue = Number(adjudicate[1])
      const conclusion = adjudicate[2]
      if (toolsSinceUser === 0) {
        const items = conclusion === 'missed-fix'
          ? [{ round: 4, findingId: 'finding-r4-f1', summary: '失败现场保留缺失属实且四轮未修复', basis: '对照工单正文与四轮候选，onFailure 持续抛错，属漏修。' }]
          : conclusion === 'misjudged'
            ? [
              { round: 1, findingId: 'finding-r1-f1', summary: '第 1 轮拦截不成立', basis: '工单正文未要求该验收项，把未写内容当成遗漏，属误审。' },
              { round: 4, findingId: 'finding-r4-f1', summary: '第 4 轮同一拦截不成立', basis: '四轮拦截描述相同，均超出工单正文原文。' },
            ]
            : [{ round: 4, summary: '四轮证据指向该结论', basis: '对照工单正文、四轮审查台账与原生测试事件，证据足以支撑本结论。' }]
        return { scenario: `adjudicate-${conclusion}`, reply: tool('hive_adjudication_submit', { issue, conclusion, deliveryId: `return-${conclusion}-${issue}`, items, evidence: '对照工单正文、四轮审查台账与原生测试事件，结论如上；不放行、不改需求、不重置轮次。' }) }
      }
      return { scenario: 'adjudicator-done', reply: { kind: 'text', text: `ADJUDICATION-DONE：${conclusion}。` } }
    }
  }
  if (lastUser.includes('REVIEWER-TASK')) {
    if (toolsSinceUser === 0) {
      return { scenario: 'review-round-1', reply: tool('hive_review_submit', {
        axes: AXES,
        findings: [
          { category: 'over-restriction', summary: '擅自把数量限制为 10', evidence: '需求没有数量上限。', location: 'feature.js:2' },
          { category: 'requirement-omission', summary: '失败时没有保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' },
          { category: 'invalid-test', summary: '测试没有断言', evidence: "test('value exists') 只读取变量。", location: 'tests/feature.test.mjs:4' },
          { category: 'regression', summary: '既有失败路径行为改变', evidence: '原导出承诺返回 null。', location: 'feature.js:3' },
        ],
        tests: [{ command: TEST_COMMAND }],
        skills: ['code-review'],
      }) }
    }
    if (toolsSinceUser === 1) return { scenario: 'review-request-fix', reply: tool('hive_review_request_fix', { deliveryId: 'fix-1' }) }
    if (toolsSinceUser === 2) return { scenario: 'review-resubmit', reply: tool('hive_review_resubmit', {}) }
    if (toolsSinceUser === 3) return { scenario: 'review-round-2', reply: tool('hive_review_submit', { axes: AXES, findings: [], tests: [{ command: TEST_COMMAND }] }) }
    return { scenario: 'review-final', reply: { kind: 'text', text: 'REVIEW-DONE：首轮拦截并交原执行者修复，第二轮复审通过；未获合入授权。' } }
  }
  // T30 (#36) fix instructions carry no probe token; keep the legacy keyword path.
  if (lastUser.includes('HIVE-REVIEW-FIX')) {
    if (toolsSinceUser === 0) return { scenario: 'executor-fix', reply: tool('hive_probe_apply_fix', {}) }
    if (toolsSinceUser === 1) return { scenario: 'executor-fix-test', reply: tool('hive_probe_run_command', { command: TEST_COMMAND }) }
    return { scenario: 'executor-fix-final', reply: { kind: 'text', text: 'FIX-DONE：已修复并重跑测试。' } }
  }
  if (lastUser.includes('CANDIDATE-1')) {
    if (toolsSinceUser === 0) return { scenario: 'executor-candidate', reply: tool('hive_probe_apply_candidate', {}) }
    if (toolsSinceUser === 1) return { scenario: 'executor-candidate-test', reply: tool('hive_probe_run_command', { command: TEST_COMMAND }) }
    return { scenario: 'executor-candidate-final', reply: { kind: 'text', text: 'CANDIDATE-DONE：已提交候选并运行测试。' } }
  }
  if (lastUser.includes('[HIVE-CONFLICT')) {
    // T34 host probe: the owner/executor agent echoes a decision-shaped reply for the notice it received.
    const conflictId = /merge-conflict-[0-9a-f-]{8,}/i.exec(lastUser)?.[0] ?? 'unknown-conflict'
    const files = /合入冲突（([^）]+)）/.exec(lastUser)?.[1] ?? '争议文件'
    return { scenario: 'conflict-notice-reply', reply: { kind: 'text', text: `对冲突 ${conflictId} 回执：同意按通知处理。范围：${files} 保留双方改动` } }
  }
  return { scenario: 'plain', reply: { kind: 'text', text: 'PROBE-OK：已处理本回合。' } }
}

function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-review-${created}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-review' }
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
    const { scenario, reply } = classify(body)
    const seq = ++requestSeq
    const toolNames = Array.isArray(body.tools) ? body.tools.map(item => item?.function?.name ?? item?.name) : []
    log({ event: 'request', seq, scenario, authOk, model: body.model ?? null, stream: body.stream === true, toolCount: toolNames.length, toolNames: toolNames.slice(0, 40) })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid key' } })); return }
    if (reply.kind === 'tool') {
      toolSeq += 1
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: `call_review_${toolSeq}`, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] }])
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