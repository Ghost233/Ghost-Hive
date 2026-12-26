// Isolated Host probe for native main-issue delivery.
//
// Owns only a loopback control server: it creates REAL native workspaces and one main
// session, injects REAL native user turns, and reports persisted delivery state. The
// approval / delivery / settlement entries under test are the PRODUCTION hive_* tools
// registered by the dsh-ghost-hive plugin itself.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openMainSettleStore } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'

export const name = 'hive-main-settle-probe'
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
function compact(value, limit = 400) { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit) + '…' : text }

export function apply(ctx, config) {
  const stateDir = String(config?.stateDir ?? '')
  const workspacePath = String(config?.workspacePath ?? '')
  const businessWorkspacePath = String(config?.businessWorkspacePath ?? '')
  const servicePath = String(config?.servicePath ?? '')
  if (!stateDir || !workspacePath || !businessWorkspacePath || !servicePath) throw new Error('Missing isolated delivery workspace')
  const notes = []
  const note = entry => { notes.push({ at: new Date().toISOString(), ...entry }); if (notes.length > 200) notes.shift() }

  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }
  async function waitTurnEnd(sessionId, afterSeq, timeoutMs = 240_000) {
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

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const sessions = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, cwd: item.cwd ?? null }))
        const workspaces = ctx.workspaceRegistry.list().map(item => ({ id: item.id, path: item.path, sessionIds: item.sessionIds ?? [] }))
        const store = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
        sendJson(res, 200, { ok: true, sessions, workspaces, deliveries: store.list(), notes: [...notes] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        const coordination = await ctx.workspaceRegistry.create(workspacePath, 'hive main-settle coordination')
        const service = await ctx.workspaceRegistry.create(servicePath, 'hive main-settle service')
        const bizWs = await ctx.workspaceRegistry.create(businessWorkspacePath, 'hive main-settle business')
        const session = await ctx.sessionController.create({ workspaceId: coordination.id })
        sendJson(res, 200, { ok: true, mainSessionId: session.sessionId, serviceWorkspaceId: service.id, coordinationWorkspaceId: coordination.id, businessWorkspaceId: bizWs.id })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const text = String(body.text ?? '')
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 'main-settle-turn-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurnEnd(sessionId, before)
        const userEvent = turn.events.find(event => event.type === 'user/message' && event.seq > before && event.data?.role === 'user' && event.data?.source?.kind === 'user')
        const toolEvents = turn.events
          .filter(event => event.seq > before && (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'tool/error'))
          .map(event => ({ type: event.type, seq: event.seq, data: compact(JSON.stringify(event.data ?? {}), 2000) }))
        note({ kind: 'prompt', text: compact(text, 200), userSeq: userEvent?.seq ?? null, toolEvents: toolEvents.length })
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, userEvent: userEvent ? { seq: userEvent.seq, time: userEvent.time ?? null } : null, toolEvents })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-main-settle-probe: ' + (error?.stack ?? error))
      sendJson(res, 500, { error: compact(error?.stack ?? error, 1200) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    ctx.logger.info('hive-main-settle-probe: control server listening on 127.0.0.1:' + address.port)
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: address.port, token: controlToken }) + '\n')
  })
}
