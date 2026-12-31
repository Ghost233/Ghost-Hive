// Loopback OpenAI-compatible model stub for #109 only. It emits real native tool calls;
// Auto review decisions come from this separate model request, while execution and
// approval remain entirely inside the installed DSH Host.
import fs from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p === 'string' ? p : p?.text ?? '').join('') : ''
let seq = 0
const log = row => { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), seq: ++seq, ...row }) + '\n') }
function sse(res, body, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const base = { id: 'chatcmpl-approval-shared-' + seq, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model ?? 'mock-approval-shared' }
  for (const c of chunks) res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: c, finish_reason: null }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }) + '\n\n')
  res.write('data: [DONE]\n\n'); res.end()
}
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { res.writeHead(400); res.end(); return }
    const messages = Array.isArray(body.messages) ? body.messages : []
    const tools = Array.isArray(body.tools) ? body.tools.map(t => t?.function?.name ?? t?.name).filter(Boolean) : []
    const users = messages.filter(m => m.role === 'user').map(m => textOf(m.content))
    const all = users.join('\n')
    const verdict = tools.length === 1 && tools[0] === 'verdict'
    const review = verdict || tools.length === 0
    const marker = [...all.matchAll(/\[HIVE-APPROVAL mode=([a-z0-9-]+) slot=([a-z0-9-]+)\]/g)].at(-1)
    const mode = marker?.[1] ?? null
    const slot = marker?.[2] ?? null
    let call = null; let text = null; let decision = null
    if (review) {
      decision = /deny|ask/.test(mode ?? '') ? 'deny' : 'allow'
      if (verdict) {
        const index = Number([...all.matchAll(/<tool-call[^>]*index=["']([0-9]+)["']/g)].at(-1)?.[1])
        call = { name: 'verdict', arguments: { verdicts: [{ index, risk: decision === 'allow' ? 'low' : 'high', userApproval: 'direct', outcome: decision, rationale: 'Isolated test verdict.' }] } }
      } else text = decision === 'allow' ? '{"risk":"low","decision":"allow"}' : '{"risk":"high","decision":"deny","reason":"Isolated #109 reviewer explicitly denies fixture"}'
    } else if (marker) {
      const lastUser = messages.map((m, i) => [m, i]).filter(([m]) => m.role === 'user').at(-1)?.[1] ?? 0
      let calls = 0; for (let i = lastUser + 1; i < messages.length; i++) if (messages[i].role === 'assistant' && messages[i].tool_calls) calls += messages[i].tool_calls.length
      if (calls === 0 && mode.startsWith('cmd-')) {
        const commands = { 'cmd-exact': 'printf hive-ok', 'cmd-other': 'printf hive-other', 'cmd-chain': 'printf hive-ok && printf next' }
        call = { name: 'bash', arguments: { description: 'Print isolated fixture marker', command: commands[mode] } }
      } else if (calls === 0 && mode.startsWith('ptc')) {
        const name = tools.find(n => n === 'run_code') ?? tools.find(n => /ptc|code/i.test(n)) ?? 'run_code'
        const args = JSON.stringify({ mode, slot })
        const callText = 'await tools.hive_probe_effect(' + args + ')'
        const code = mode.includes('repeat') ? 'for (let i = 0; i < 2; i++) { const r = ' + callText + '; inspect(r) }' : 'const r = ' + callText + '; inspect(r)'
        call = { name, arguments: { description: '#109 isolated nested fixture call', code } }
      } else if (calls === 0 || (mode.startsWith('native') && mode.includes('repeat') && calls < 2)) call = { name: 'hive_probe_effect', arguments: { mode, slot } }
      else text = 'APPROVAL_DONE ' + slot
    } else text = 'No action.'
    log({ model: body.model ?? null, review, mode, slot, toolCount: tools.length, ptcCandidates: tools.filter(n => /run_code|ptc|sandbox|cua/i.test(n)), tools: tools.slice(0, 80), userTail: users.at(-1)?.slice(-4000) ?? '', call, decision })
    if (call) {
      ++seq
      sse(res, body, [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call-approval-' + seq, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }])
    } else sse(res, body, [{ role: 'assistant', content: text }])
  })
})
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
  process.stdout.write('mock approval shared LLM on ' + port + '\n')
})
