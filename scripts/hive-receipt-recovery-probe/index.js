// Ghost Hive T56 (#77) receipt-recovery probe Host plugin.
// Owns ONLY a loopback, token-authenticated control server that creates native workspaces/
// session, injects native user turns via ctx.sessionController.prompt, and reports session/
// ledger evidence. Production entries under test are registered by dsh-ghost-hive itself.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'

export const name = 'hive-receipt-recovery-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => { try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  const stateDir = String(config?.stateDir ?? '')
  const homeWorkspacePath = String(config?.homeWorkspacePath ?? '')
  const extraWorkspaces = Array.isArray(config?.extraWorkspaces) ? config.extraWorkspaces : []
  if (!stateDir || !homeWorkspacePath) throw new Error('hive-receipt-recovery-probe: stateDir and homeWorkspacePath are required')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(stateDir, 'host.pid'), String(process.pid) + '\n')

  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }
  async function waitTurnEnd(sessionId, afterSeq, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
      const end = events.findLast(event => event.type === 'turn/end' && event.seq > afterSeq)
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (end && state.running === false) return { endSeq: end.seq, events }
      await sleep(300)
    }
    throw new Error('timeout waiting for turn end in ' + sessionId)
  }

  const controlToken = crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const sessions = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, cwd: item.cwd ?? null }))
        const workspaces = ctx.workspaceRegistry.list().map(item => ({ id: item.id, path: item.path, sessionIds: item.sessionIds ?? [] }))
        sendJson(res, 200, { ok: true, pid: process.pid, sessions, workspaces })
        return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        const homeWs = await ctx.workspaceRegistry.create(homeWorkspacePath, 'hive t77 home (A)')
        const extra = []
        for (const item of extraWorkspaces) {
          const ws = await ctx.workspaceRegistry.create(String(item.path), 'hive t77 ' + String(item.key))
          extra.push({ key: item.key, path: ws.path, id: ws.id })
        }
        const session = await ctx.sessionController.create({ workspaceId: homeWs.id })
        const armed = { mainSessionId: session.sessionId, homeWorkspaceId: homeWs.id, homeWorkspacePath: homeWs.path, extraWorkspaces: extra, hostPid: process.pid }
        fs.writeFileSync(path.join(stateDir, 'armed.json'), JSON.stringify(armed, null, 2) + '\n')
        sendJson(res, 200, { ok: true, ...armed })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const text = String(body.text ?? '')
        const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 180_000, 5_000), 300_000)
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 't77-turn-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurnEnd(sessionId, before, timeoutMs)
        const userEvent = turn.events.find(event => event.type === 'user/message' && event.seq > before && event.data?.role === 'user' && event.data?.source?.kind === 'user')
        const toolEvents = turn.events
          .filter(event => event.seq > before && (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'tool/error'))
          .map(event => ({ type: event.type, seq: event.seq, text: JSON.stringify(event.data ?? {}) }))
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, userEvent: userEvent ? { seq: userEvent.seq, time: userEvent.time ?? null } : null, toolEvents })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-receipt-recovery-probe: ' + (error?.stack ?? error))
      sendJson(res, 500, { error: String(error?.message ?? error).slice(0, 1500) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: server.address().port, token: controlToken }) + '\n', { mode: 0o600 })
  })
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { server.close() } catch { /* ignore */ } })
}
