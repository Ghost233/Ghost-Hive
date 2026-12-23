// Ghost Hive T53a first-run wizard probe (loopback control only).
//
// Exercises the SAME production Remote facade (hive/onboarding, completeOnboarding,
// skipOnboarding) and the board/snapshot reads the Web panel uses, via the registered
// dsh-ghost-hive host entry. No LLM route, no sessions, no GitHub access.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-onboarding-probe'
export const inject = ['sessions', 'agents']

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk; if (raw.length > 16 * 1024) reject(new Error('body too large')) })
    req.on('end', () => { try { resolve(raw === '' ? {} : JSON.parse(raw)) } catch { resolve({}) } })
    req.on('error', reject)
  })
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function apply(ctx, config) {
  for (const key of ['stateDir']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-onboarding-probe: config.${key} is required`)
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
      if (!entry || typeof entry.hiveRemote?.onboarding !== 'function') { sendJson(res, 409, { error: 'dsh-ghost-hive production entry unavailable' }); return }
      if (req.method === 'GET' && url.pathname === '/status') {
        const agents = ctx.get('agents')
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          onboarding: await entry.hiveRemote.onboarding(),
          board: entry.hiveRemote.board(),
          snapshotSpaces: entry.store.listSpaces().length,
          spaces: entry.store.listSpaces(),
          intakes: typeof entry.intakeStore?.listTakeovers === 'function' ? entry.intakeStore.listTakeovers().length : null,
          sessions: (agents?.list?.() ?? []).map(agent => ({ id: agent.id, status: agent.status })),
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/onboarding/reset') {
        if (typeof entry.onboardingStore?.reset !== 'function') { sendJson(res, 409, { error: 'onboarding store unavailable' }); return }
        sendJson(res, 200, { state: entry.onboardingStore.reset() })
        return
      }
      // Registers a native workspace exactly like the sidebar "add workspace" flow,
      // so the Web binding UI can be driven without a directory-picker dialog.
      // The caller supplies the path; nothing is scanned.
      if (req.method === 'POST' && url.pathname === '/workspaces/register') {
        const body = await readJsonBody(req)
        const registry = ctx.get('workspaceRegistry')
        if (typeof registry?.create !== 'function') { sendJson(res, 409, { error: 'workspaceRegistry unavailable' }); return }
        const wsPath = typeof body.path === 'string' && body.path !== '' ? body.path : null
        if (!wsPath) { sendJson(res, 400, { error: 'path is required' }); return }
        const existing = registry.list().find(workspace => workspace.path === fs.realpathSync(wsPath))
        const workspace = existing ?? await registry.create(wsPath, typeof body.title === 'string' && body.title !== '' ? body.title : 'Fixture workspace')
        sendJson(res, 200, { workspace: { id: workspace.id, title: workspace.title, path: workspace.path } })
        return
      }
      if (req.method === 'POST' && url.pathname === '/onboarding/complete') { sendJson(res, 200, entry.hiveRemote.completeOnboarding()); return }
      if (req.method === 'POST' && url.pathname === '/onboarding/skip') { sendJson(res, 200, entry.hiveRemote.skipOnboarding()); return }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-onboarding-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'onboarding-control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info(`hive-onboarding-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
