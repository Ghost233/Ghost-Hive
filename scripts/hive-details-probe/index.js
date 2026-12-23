// Ghost Hive T43a details probe (DSH 0.3.0-rc.4).
//
// Loopback control only. It exercises the HOST's native sessionController to
// (a) fork one real native side child session under a given execution session —
// the only creation path that records parentSessionId — and (b) read the raw
// session list back, so the read-only task-detail derivation is verified against
// genuine native parent/child membership instead of inferred bookkeeping.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'

export const name = 'hive-details-probe'
export const inject = ['sessionController']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

export function apply(ctx, config) {
  for (const key of ['stateDir']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-details-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const controller = () => (typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController) ?? null
  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessions = controller()
      if (!sessions) { sendJson(res, 409, { error: 'sessionController unavailable' }); return }
      if (req.method === 'GET' && url.pathname === '/sessions') {
        const listed = await sessions.list({})
        sendJson(res, 200, { ok: true, items: listed?.items ?? [] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/manager-prompt') {
      const body = await readBody(req)
      fs.writeFileSync(path.join(stateDir, 'manager-prompt-debug.json'), JSON.stringify(body))
      const intakes = JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
      const sessionId = (intakes.intakes ?? []).find(item => item.number === 18)?.mainSessionId
      if (typeof sessionId !== 'string' || sessionId === '') { sendJson(res, 409, { error: 'manager session missing' }); return }
      try {
        const value = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(30000))
        sendJson(res, 200, { value })
      } catch (error) {
        sendJson(res, 500, { error: String(error?.message ?? error), sent: body })
      }
      return
    }
    if (req.method === 'POST' && url.pathname === '/session/child') {
        const body = await readBody(req)
        const parentSessionId = typeof body?.parentSessionId === 'string' ? body.parentSessionId : ''
        if (parentSessionId === '') { sendJson(res, 400, { error: 'parentSessionId required' }); return }
        // session.fork is the verified native creation path that records a side
        // child's source as parentSessionId; the source needs one completed turn.
        const forked = await sessions.fork({ sessionId: parentSessionId, origin: 'side' })
        const childId = typeof forked === 'string' ? forked : forked?.sessionId
        sendJson(res, 200, { ok: true, parentSessionId, childSessionId: childId })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger?.warn?.(`hive-details-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'details-control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger?.info?.(`hive-details-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
