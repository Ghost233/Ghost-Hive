// Ghost Hive T42a board probe (DSH 0.3.0-rc.4).
//
// Loopback control only. It drives the PRODUCTION capacity entry registered by
// the dsh-ghost-hive plugin itself (same store instances, same dispatch path),
// so POST /capacity/backfill starts real native execution sessions whose seat,
// session and delivery records are immediately visible to the task board.
// Falls back to refusing when the production entry is absent.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-board-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function apply(ctx, config) {
  for (const key of ['stateDir']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-board-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const production = () => getHostEntry('dsh-ghost-hive') ?? null

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const entry = production()
      if (!entry || typeof entry.capacityService?.tick !== 'function') { sendJson(res, 409, { error: 'dsh-ghost-hive production entry unavailable' }); return }
      if (req.method === 'POST' && url.pathname === '/capacity/backfill') { sendJson(res, 200, await entry.capacityService.tick()); return }
      // Native manual stop for one managed issue: cancel the active native turn
      // so the T22 manual gate latches exactly like a real user stop (used by
      // the T44b joint capacity checks). Read-only against every Hive store.
      if (req.method === 'POST' && url.pathname === '/stop') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const record = entry.executionStore.getByIssue(String(body.repoKey ?? ''), Number(body.number))
        if (!record?.sessionId) { sendJson(res, 404, { error: 'no managed session for issue' }); return }
        const result = await ctx.get('sessionController').cancel({ sessionId: record.sessionId })
        sendJson(res, 200, { ok: true, result })
        return
      }
      // Seed one brand-new managed intake through the production store API so a
      // long-idle check can observe a real change that happened AFTER the idle.
      if (req.method === 'POST' && url.pathname === '/seed-intake') {
        const body = await readJsonBody(req)
        const recorded = entry.intakeStore.listTakeovers().find(item => item.mainSessionId)
        if (!recorded) { sendJson(res, 409, { error: 'no recorded main session to seed against' }); return }
        const space = entry.store.listSpaces().find(item => item.id === recorded.spaceId)
        const [host, owner, repo] = recorded.repoKey.split('/')
        const number = Number(body.number)
        const startRequested = body.startRequested === true
        const result = entry.intakeStore.takeOver({
          space,
          ref: { repoKey: recorded.repoKey, host, owner, repo, number },
          issue: { url: `https://github.com/${owner}/${repo}/issues/${number}`, title: String(body.title ?? `T42b 静置后新单 #${number}`), state: 'OPEN', labels: [], bodyExcerpt: '静置后真实新增', bodyTruncated: false, updatedAt: new Date().toISOString() },
          sessionId: recorded.mainSessionId,
          startRequested,
          queue: startRequested ? { ready: true } : null,
        })
        sendJson(res, 200, { number, repoKey: recorded.repoKey, created: result.created })
        return
      }
      // Joint verification only: change a space's lifecycle through the real store
      // so the Web client projection (sidebar entry vs default board) can be observed
      // archiving and resuming. The tool authorization gate is covered separately by
      // the isolated Host check; this route grants nothing.
      if (req.method === 'POST' && url.pathname === '/space/lifecycle') {
        const body = await readJsonBody(req)
        if (!['active', 'paused', 'archived'].includes(body.state)) { sendJson(res, 400, { error: 'bad lifecycle state' }); return }
        sendJson(res, 200, entry.store.setSpaceLifecycle({ spaceId: String(body.spaceId ?? ''), state: body.state, reason: body.reason ?? null }))
        return
      }
      // Test transport only: deliver a user turn to the manager session through the
    // real session controller, so the mock model drives the real lifecycle tool
    // exactly like a human instruction (no direct gate access).
    if (req.method === 'POST' && url.pathname === '/manager-prompt') {
      const body = await readJsonBody(req)
      const intakes = JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
      const sessionId = (intakes.intakes ?? []).find(item => item.number === 18)?.mainSessionId
      if (typeof sessionId !== 'string' || sessionId === '') { sendJson(res, 409, { error: 'manager session missing' }); return }
      const value = await ctx.sessionController.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(30000))
      sendJson(res, 200, { value })
      return
    }
    if (req.method === 'GET' && url.pathname === '/status') {
        const agents = ctx.get('agents')
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          snapshot: entry.capacityBackfill?.snapshot?.() ?? null,
          intakes: entry.intakeStore.listTakeovers().length,
          records: entry.executionStore.list(),
          sessions: (agents?.list?.() ?? []).map(agent => ({ id: agent.id, status: agent.status, model: agent.model?.current?.()?.model ?? null })),
        })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-board-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'board-control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info(`hive-board-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
