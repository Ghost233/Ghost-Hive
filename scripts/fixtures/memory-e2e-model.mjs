// Deterministic OpenAI-compatible model + embedding/VLM stub for the isolated
// T26b/#72 memory E2E. Loopback only. Model outputs are rule-based and echo ONLY
// markers that actually appear in injected context blocks or tool results —
// this proves what reached the model context, not model intelligence.

import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const MARKERS = JSON.parse(process.env.T26B_MARKERS ?? '{}')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-memory-mock-key'
const DIM = 128

function log(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n') }
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? (part.text ?? '') : '')).join('')
}
function hashFeature(feature) { return Number(BigInt('0x' + crypto.createHash('sha256').update(feature).digest('hex').slice(0, 12)) % BigInt(DIM)) }
function embed(text) {
  const v = new Array(DIM).fill(0)
  const input = String(text ?? '')
  for (const [k, value] of Object.entries(MARKERS)) {
    if (input.includes(value)) v[hashFeature('marker:' + k) || 1] += 10
  }
  const stripped = input.replace(/T72-[A-Z]+-[A-Z0-9-]+/g, ' ')
  for (const token of (stripped.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [])) {
    v[hashFeature('a:' + token)] += 1
  }
  const cjk = [...stripped].filter(ch => /[\u3400-\u9fff]/u.test(ch))
  for (const ch of cjk) v[hashFeature('c:' + ch)] += 0.4
  for (let i = 0; i + 1 < cjk.length; i++) v[hashFeature('b:' + cjk[i] + cjk[i + 1])] += 0.6
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map(x => Number((x / norm).toFixed(6)))
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const state = { seq: 0, bindWorkspaceBySpace: {} }

function parseEnvelopes(text, prefix) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(prefix + ' ')) continue
    try { const v = JSON.parse(line.slice(prefix.length + 1).trim()); if (v && typeof v === 'object') out.push(v) } catch {}
  }
  return out
}

function decide(body) {
  const messages = body.messages ?? []
  const userTexts = messages.filter(m => m?.role === 'user').map(m => textOf(m.content))
  const allTexts = messages.map(m => textOf(m.content))
  const lastUserRaw = userTexts.filter(t => !t.includes('<system-reminder>') && !t.includes('<hive-memory-context space=')).at(-1) ?? ''
  const tools = (body.tools ?? []).map(t => t.function?.name ?? t.name ?? '').filter(Boolean)
  const isOwner = allTexts.some(t => t.includes('[HIVE-OWNER-CHARTER]'))
  const lastMsg = messages.at(-1)
  const lastToolText = lastMsg?.role === 'tool' ? textOf(lastMsg.content) : ''
  const justExecutedTool = lastMsg?.role === 'tool'

  // Track hive_bind_workspace arguments so conflict turns know the repo path.
  for (const m of messages) {
    for (const tc of (m?.tool_calls ?? [])) {
      if (tc.function?.name === 'hive_bind_workspace') {
        try { const a = JSON.parse(tc.function.arguments || '{}'); if (a.spaceId && a.workspacePath) state.bindWorkspaceBySpace[a.spaceId] = a.workspacePath } catch {}
      }
    }
  }

  // Source session setup and consult flows.
  const createMatch = /^SETUP_CREATE\s+(.+)$/m.exec(lastUserRaw)
  if (createMatch) {
    if (justExecutedTool) return { kind: 'setup-ack', text: `SETUP-CREATED ${lastToolText}` }
    return { kind: 'setup-create', tool: { name: 'hive_create_space', arguments: { name: createMatch[1].trim() } } }
  }
  const bindMatch = /^SETUP_BIND\s+(\S+)\s+(\S+)/m.exec(lastUserRaw)
  if (bindMatch) {
    if (justExecutedTool) return { kind: 'setup-ack', text: `SETUP-BOUND ${lastToolText}` }
    return { kind: 'setup-bind', tool: { name: 'hive_bind_workspace', arguments: { spaceId: bindMatch[1], workspacePath: bindMatch[2], devBranch: 'origin/dev' } } }
  }
  const toolSearchMatch = /^TOOL_SEARCH\s+([\s\S]+)$/m.exec(lastUserRaw)
  if (toolSearchMatch && !justExecutedTool) return { kind: 'tool-search', tool: { name: 'hive_space_memory_search', arguments: { query: toolSearchMatch[1].trim() } } }
  if (toolSearchMatch && justExecutedTool) return { kind: 'tool-search-result', text: 'TOOL-SEARCH-RESULT ' + lastToolText }
  if (!isOwner) {
    const consultEntries = messages.flatMap((m, i) => {
      if (m?.role !== 'user') return []
      const mm = /^CONSULT\s+(\S+)\s+(\S+)\s+([\s\S]+)$/m.exec(textOf(m.content))
      return mm ? [{ spaceId: mm[1], consultId: mm[2], question: mm[3], idx: i }] : []
    })
    const latest = consultEntries.at(-1)
    if (latest) {
      const after = messages.slice(latest.idx + 1)
      const replies = after.filter(m => m?.role === 'user').flatMap(m => parseEnvelopes(textOf(m.content), '[HIVE-CONSULT-REPLY]')).filter(r => r.consultId === latest.consultId)
      if (replies.length > 0) return { kind: 'source-received', text: `SOURCE-RECEIVED ${latest.consultId}: ${replies.at(-1).answer}` }
      if (justExecutedTool) return { kind: 'source-queued', text: `CONSULT-QUEUED ${latest.consultId}` }
      return { kind: 'source-consult', tool: { name: 'hive_consult_owner', arguments: { spaceId: latest.spaceId, consultId: latest.consultId, question: latest.question.trim(), requesterLabel: 'e2e-source' } } }
    }
  }

  if (isOwner) {
    // Direct non-consult check on the owner session.
    if (lastUserRaw.includes('DIRECT_CHECK')) {
      const lastIdx = userTexts.findLastIndex(t => t.includes('DIRECT_CHECK'))
      const blocksAfter = userTexts.slice(lastIdx).filter(t => t.includes('<hive-memory-context space=')).map(t => t).join('\n')
      // Extract from hive context blocks only (not the prompt itself).
      const ctxBlocks = blocksAfter.split('<hive-memory-context').slice(1).map(s => s.slice(0, s.indexOf('</hive-memory-context>'))).join('\n')
      const markers = Object.entries(MARKERS).filter(([, v]) => ctxBlocks.includes(v)).map(([k]) => k)
      const hasCtx = blocksAfter.includes('<hive-memory-context space=')
      return { kind: 'direct-owner', text: `DIRECT-REPLY markers=[${markers.join(',')}] ctx=${hasCtx ? 'present' : 'absent'}` }
    }

    const envelopes = messages.flatMap((m, i) => m?.role === 'user' ? parseEnvelopes(textOf(m.content), '[HIVE-CONSULT-REQUEST]').map(e => ({ e, idx: i })) : [])
    const current = envelopes.at(-1)
    if (!current) {
      const toolSummary = justExecutedTool ? lastToolText.slice(0, 200) : ''
      return { kind: 'owner-other', text: `负责人普通回复：${toolSummary || '已收到消息'}` }
    }
    const env = current.e
    // Only count hive-memory-context blocks injected AFTER the current request.
    const afterTexts = messages.slice(current.idx).filter(m => m?.role === 'user').map(m => textOf(m.content))
    const ctxBlockText = afterTexts.filter(t => t.includes('<hive-memory-context space=')).join('\n')
    const markers = Object.entries(MARKERS).filter(([, v]) => ctxBlockText.includes(v)).map(([k]) => k)
    const verdict = env.memory?.verdict ?? 'unknown'

    if (String(env.consultId).includes('conflict')) {
      if (justExecutedTool && lastToolText.includes('当前缓存结论')) {
        const freshToken = /T72-FRESH-[A-Z0-9-]+/.exec(lastToolText)?.[0] ?? 'FRESH-UNKNOWN'
        const oldToken = markers.find(k => k.startsWith('OLD')) ? MARKERS[markers.find(k => k.startsWith('OLD'))] : '无召回旧结论'
        return { kind: 'conflict-answer', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: env.consultId, answer: `当前仓库 docs/cache.md 最新证据 ${freshToken}：账号用户根记忆是共享的，不是本空间私有记忆；历史旧结论（${oldToken}）已过时，予以纠正，以当前仓库为准。` }) }
      }
      const ws = state.bindWorkspaceBySpace[env.spaceId] ?? process.env.HIVE_E2E_WORKSPACE_A ?? '/tmp'
      return { kind: 'conflict-read', tool: { name: 'read', arguments: { file_path: `${ws}/docs/cache.md` } } }
    }
    if (String(env.consultId).includes('plain')) {
      if (justExecutedTool && lastToolText.includes('当前缓存结论')) {
        const freshToken = /T72-FRESH-[A-Z0-9-]+/.exec(lastToolText)?.[0] ?? 'FRESH-UNKNOWN'
        return { kind: 'plain-consult-answer', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: env.consultId, answer: `普通咨询（未使用长期记忆）完成：当前仓库 docs/cache.md 结论 ${freshToken}，memoryVerdict=${verdict}。` }) }
      }
      const ws = state.bindWorkspaceBySpace[env.spaceId] ?? process.env.HIVE_E2E_WORKSPACE_A ?? '/tmp'
      return { kind: 'plain-consult-read', tool: { name: 'read', arguments: { file_path: `${ws}/docs/cache.md` } } }
    }
    const answer = env.memory?.adapterRecall === true
      ? `本空间记忆检索完成：从 <hive-memory-context> 召回 markers=[${markers.join(',')}]（verdict=${verdict}）。历史结论仅作线索。`
      : `长期记忆已降级或不可用（verdict=${verdict}），本次普通咨询照常完成；未使用外部记忆召回，markers=[${markers.join(',')}]。`
    return { kind: 'memory-consult-answer', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: env.consultId, answer }) }
  }

  return { kind: 'generic', text: `已收到：${lastUserRaw.slice(0, 80)}` }
}

function writeSse(res, body, out) {
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-t72-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
  if (out.tool) {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-t72-${state.seq}`, type: 'function', function: { name: out.tool.name, arguments: JSON.stringify(out.tool.arguments) } }] }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  } else {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: out.text }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') { sendJson(res, 200, { ok: true, pid: process.pid, port: server.address().port }); return }
  if (req.method !== 'POST') { sendJson(res, 404, { error: { message: 'not found' } }); return }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { sendJson(res, 400, { error: { message: 'bad json' } }); return }
    if (url.pathname.endsWith('/embeddings')) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input ?? '']
      sendJson(res, 200, { object: 'list', data: inputs.map((item, index) => ({ object: 'embedding', index, embedding: embed(typeof item === 'string' ? item : JSON.stringify(item)) })), model: body.model ?? 'probe-embed' })
      return
    }
    if (!url.pathname.endsWith('/chat/completions')) { sendJson(res, 404, { error: { message: 'not found' } }); return }
    if (!Array.isArray(body.tools)) {
      sendJson(res, 200, { id: 'vlm', object: 'chat.completion', created: 1, model: body.model ?? 'probe-vlm', choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }] })
      return
    }
    if (req.headers.authorization !== `Bearer ${apiKey}`) { sendJson(res, 401, { error: { message: 'bad key' } }); return }
    state.seq += 1
    const out = decide(body)
    // Audit what memory reached the model, separated by context source.
    const userTexts = (body.messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
    const hiveBlocks = userTexts.filter(t => t.includes('<hive-memory-context space='))
    const ovBlocks = userTexts.filter(t => t.includes('<openviking-context'))
    const hiveMarkers = Object.entries(MARKERS).filter(([, v]) => hiveBlocks.some(b => b.includes(v))).map(([k]) => k)
    const ovMarkers = Object.entries(MARKERS).filter(([, v]) => ovBlocks.some(b => b.includes(v))).map(([k]) => k)
    log({ seq: state.seq, kind: out.kind, hiveBlockCount: hiveBlocks.length, hiveMarkers, ovBlockCount: ovBlocks.length, ovMarkers, tool: out.tool?.name ?? null, replyPreview: out.text ? out.text.slice(0, 220) : null })
    writeSse(res, body, out)
  })
})

server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write(`MOCK_READY ${JSON.stringify(info)}\n`)
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
