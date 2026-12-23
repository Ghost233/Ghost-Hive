// Headless native-session driver for the T26b/#72 isolated E2E harness ONLY.
// Not part of the shipped plugin package: mounted only inside the temporary
// E2E profile on an isolated loopback port with a per-run token. Drives real
// native DSH sessions through sessionController and workspaceRegistry.
// No browser is used.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getHostEntry } from '../../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-memory-e2e-driver'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(chunk)
    if (Buffer.concat(chunks).length > 256 * 1024) throw new Error('request body too large')
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  return blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
}

function summarize(events) {
  const messages = events.filter(e => e.type === 'user/message' || e.type === 'assistant/message').map(e => ({
    seq: e.seq,
    type: e.type,
    role: e.type === 'assistant/message' ? 'assistant' : 'user',
    kind: e.data?.source?.kind ?? (e.type === 'assistant/message' ? 'assistant' : null),
    rpcId: e.data?.source?.rpcId ?? null,
    text: textOf(e.type === 'assistant/message' ? (e.data?.message ?? e.data) : e.data),
  }))
  const toolResults = events.filter(e => e.type === 'tool/result').map(e => ({ seq: e.seq, text: textOf(e.data?.message ?? e.data) }))
  const turns = events.filter(e => e.type === 'turn/start').map(start => {
    const turn = start.data?.turn
    const end = events.find(e => e.type === 'turn/end' && e.seq > start.seq && e.data?.turn === turn)
    const within = messages.filter(m => m.seq >= start.seq && (end === undefined || m.seq <= end.seq))
    const assistant = within.filter(m => m.role === 'assistant').at(-1)
    return { turn, completed: Boolean(end), endReason: end?.data?.reason ?? null, assistantText: assistant?.text ?? '' }
  })
  return { messages, toolResults, turns }
}

export function apply(ctx, config) {
  const stateDir = config?.stateDir
  if (!stateDir) throw new Error('hive-memory-e2e-driver: stateDir required')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const token = config?.controlToken
  if (!token) throw new Error('hive-memory-e2e-driver: controlToken required')

  // Test-only fetch hook scoped by AsyncLocalStorage to capabilities() executions.
  const capAls = new AsyncLocalStorage()
  let lastCapAudit = { at: null, durationMs: 0, fetchCount: 0, fetches: [] }
  const origFetch = globalThis.fetch
  globalThis.fetch = function (...args) {
    const bag = capAls.getStore()
    if (Array.isArray(bag)) bag.push(String(args[0]?.url ?? args[0]))
    return origFetch.apply(this, args)
  }
  const restoreFetch = () => { if (globalThis.fetch !== origFetch) globalThis.fetch = origFetch }
  void restoreFetch
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  function liveEvents(sessionId) {
    const session = ctx.sessions.get(sessionId)
    if (!session) return []
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
    return Array.isArray(session.events) ? session.events : []
  }
  async function runPrompt({ sessionId, prompt, timeoutMs = 90000 }) {
    const requestId = `hive-e2e-${randomUUID()}`
    await ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] }, new AbortController().signal)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ev = liveEvents(sessionId)
      const userMsg = ev.find(e => e.type === 'user/message' && e.data?.source?.rpcId === requestId)
      if (userMsg) {
        const turnStart = ev.filter(e => e.type === 'turn/start' && e.seq <= userMsg.seq).at(-1) ?? ev.find(e => e.type === 'turn/start' && e.seq > userMsg.seq)
        const turnNum = turnStart?.data?.turn
        const end = (turnNum !== undefined ? ev.find(e => e.type === 'turn/end' && e.data?.turn === turnNum && e.seq > userMsg.seq) : null) ?? ev.find(e => e.type === 'turn/end' && e.seq > userMsg.seq)
        if (end) {
          const windowStart = turnStart ? Math.min(turnStart.seq, userMsg.seq) : userMsg.seq
          const within = ev.filter(e => e.seq >= windowStart && e.seq <= end.seq)
          return { sessionId, userSeq: userMsg.seq, baseline: userMsg.seq - 1, endSeq: end.seq, ...summarize(within) }
        }
      }
      await sleep(200)
    }
    throw new Error(`timed out waiting for turn/end on ${sessionId}`)
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-driver-token'] !== token) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const ws = ctx.workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path, sessionIds: [...(w.sessionIds ?? [])] }))
        const sessions = ctx.sessions.list?.() ?? []
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          workspaces: ws,
          sessions: (Array.isArray(sessions) ? sessions : []).map(s => ({ id: s.id, cwd: s.header?.cwd ?? null })),
          memoryPluginServiceMounted: Boolean(typeof ctx.get === 'function' && ctx.get('openvikingMemory')),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/capabilities') {
        // Exercise the exact production Remote method used by Settings hive/capabilities,
        // with AsyncLocalStorage-causal fetch tracking so background plugin timers are
        // never confused with fetches initiated by capabilities() itself.
        const hiveEntry = getHostEntry('dsh-ghost-hive')
        if (!hiveEntry?.hiveRemote) { sendJson(res, 503, { error: 'dsh-ghost-hive remote not ready' }); return }
        const bag = []
        const t0 = Date.now()
        const report = await capAls.run(bag, () => hiveEntry.hiveRemote.capabilities())
        lastCapAudit = { at: new Date(t0).toISOString(), durationMs: Date.now() - t0, fetchCount: bag.length, fetches: [...bag] }
        sendJson(res, 200, report)
        return
      }
      if (req.method === 'GET' && url.pathname === '/last-capabilities-audit') {
        sendJson(res, 200, lastCapAudit)
        return
      }
      if (req.method === 'POST' && url.pathname === '/workspace') {
        const body = await readJsonBody(req)
        const existing = ctx.workspaceRegistry.list().find(w => w.path === body.path)
        const workspace = existing ?? await ctx.workspaceRegistry.create(body.path, body.title || path.basename(body.path))
        sendJson(res, 200, { id: workspace.id, title: workspace.title, path: workspace.path })
        return
      }
      if (req.method === 'POST' && url.pathname === '/session') {
        const body = await readJsonBody(req)
        const created = await ctx.sessionController.create({ workspaceId: body.workspaceId })
        const sessionId = created.sessionId
        if (body.title) await ctx.sessionController.rename({ sessionId, title: body.title })
        const out = body.prompt ? await runPrompt({ sessionId, prompt: body.prompt }) : { sessionId, messages: [], turns: [], toolResults: [] }
        sendJson(res, 201, { sessionId, ...out })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const out = await runPrompt({ sessionId: body.sessionId, prompt: body.prompt, timeoutMs: body.timeoutMs })
        sendJson(res, 200, out)
        return
      }
      if (req.method === 'POST' && url.pathname === '/events') {
        const body = await readJsonBody(req)
        const all = liveEvents(body.sessionId)
        const sinceSeq = body.sinceSeq ?? -1
        const filtered = all.filter(e => e.seq > sinceSeq)
        sendJson(res, 200, summarize(filtered))
        return
      }
      if (req.method === 'POST' && url.pathname === '/wait') {
        const body = await readJsonBody(req)
        const contains = String(body.contains ?? '')
        const sinceSeq = body.sinceSeq ?? -1
        const deadline = Date.now() + (body.timeoutMs ?? 60000)
        while (Date.now() < deadline) {
          const all = liveEvents(body.sessionId)
          const hit = all.filter(e => e.seq > sinceSeq && (e.type === 'assistant/message' || e.type === 'user/message')).find(e => textOf(e.type === 'assistant/message' ? (e.data?.message ?? e.data) : e.data).includes(contains))
          if (hit) {
            sendJson(res, 200, { ok: true, foundSeq: hit.seq, text: textOf(hit.type === 'assistant/message' ? (hit.data?.message ?? hit.data) : hit.data), ...summarize(all.filter(e => e.seq > sinceSeq)) })
            return
          }
          await sleep(250)
        }
        sendJson(res, 200, { ok: false, reason: `timeout waiting for ${contains.slice(0, 80)}`, ...summarize(liveEvents(body.sessionId).filter(e => e.seq > sinceSeq)) })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-memory-e2e-driver: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(Number(config?.controlPort ?? 0), '127.0.0.1')
    server.on('listening', () => {
      const address = server.address()
      fs.writeFileSync(path.join(stateDir, 'driver.json'), JSON.stringify({ pid: process.pid, port: address.port, startedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
      fs.writeFileSync(path.join(stateDir, 'driver.token'), token + '\n', { mode: 0o600 })
    })
    return () => { if (globalThis.fetch !== origFetch) globalThis.fetch = origFetch; server.close() }
  })
}
