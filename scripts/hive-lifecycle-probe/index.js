// Ghost Hive T48 space-lifecycle probe (loopback control only, isolated checks).
//
// Runs INSIDE the real isolated Web Host: the production plugin is active with
// its real sessionController, and this probe drives REAL native user turns
// (sessionController.prompt + session event log) so the formal hive_pause_space /
// hive_archive_space / hive_resume_space / hive_unbind_space tools execute
// through the genuine tool pipeline and authorization gate. It also serves the
// FORMAL Remote layer (the same HiveRemoteService methods the Web UI calls) for
// before/after board/inbox/seat comparisons. Token-auth loopback HTTP only; no
// browser, no external network. Test fixture: never loaded in production.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { HiveRemoteService } from '../../plugin/dsh-ghost-hive/lib/service.js'

export const name = 'hive-lifecycle-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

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

function textOfMessage(message) {
  if (typeof message === 'string') return message
  if (Array.isArray(message)) return message.map(part => (part?.text ?? '')).join('')
  // Real session event: data.message is a protocol message object.
  if (Array.isArray(message?.content)) return message.content.filter(part => part?.type === 'text').map(part => part.text).join('')
  return ''
}

async function readSessionEvents(sessionController, sessionId, signal) {
  const page = await sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 500 }, signal)
  const records = Array.isArray(page?.records) ? page.records : []
  return records.map(record => (record?.type === 'event' ? record.event : record)).filter(Boolean)
}

export function apply(ctx, config) {
  for (const key of ['stateDir', 'managerCwd', 'controlToken']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-lifecycle-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const production = () => getHostEntry('dsh-ghost-hive') ?? null
  const sessionFile = path.join(stateDir, 'lifecycle-manager-session.json')

  // The formal Remote layer over the SAME stores the production host entry owns:
  // identical projection code to the Web UI surface.
  const remoteThis = () => {
    const entry = production()
    if (!entry) throw new Error('dsh-ghost-hive host entry unavailable')
    return {
      store: entry.store,
      intakeStore: entry.intakeStore,
      executionStore: entry.executionStore,
      reminders: entry.reminders ?? null,
      inboxReads: entry.inboxReads ?? null,
      decisions: entry.decisions ?? null,
      capacityService: null,
      registry: ctx.get('workspaceRegistry'),
      ctx,
    }
  }

  let managerSessionId = null
  try { managerSessionId = JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sessionId ?? null } catch { /* first boot */ }

  async function ensureManagerSession() {
    if (managerSessionId) return managerSessionId
    const sessionController = ctx.get('sessionController')
    const created = await sessionController.create({ cwd: config.managerCwd })
    // The native API may return the id directly or a session record: keep the id.
    managerSessionId = typeof created === 'string' ? created : (created?.sessionId ?? created?.id ?? null)
    if (typeof managerSessionId !== 'string' || managerSessionId === '') throw new Error('sessionController.create returned no session id')
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: managerSessionId, cwd: config.managerCwd }, null, 2) + '\n', { mode: 0o600 })
    return managerSessionId
  }

  // A REAL native user turn on the manager session. The fixture model chooses to
  // call the registered production tool; parsing, authorization gate and
  // rendering all run in the plugin's own production code.
  async function nativeTurn(body) {
    const sessionController = ctx.get('sessionController')
    const sessionId = await ensureManagerSession()
    const before = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20_000))
    const afterSeq = before.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)
    const requestId = 'hive-lifecycle-' + Math.random().toString(16).slice(2)
    await sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(120_000))
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20_000))
      const fresh = events.filter(event => (event.seq ?? 0) > afterSeq)
      if (fresh.some(event => event.type === 'turn/end')) {
        return {
          ok: true, sessionId, requestId,
          toolCalls: fresh.filter(event => event.type === 'tool/call').map(event => ({ seq: event.seq, name: event.data?.name ?? event.data?.toolName ?? null })),
          toolResults: fresh.filter(event => event.type === 'tool/result').map(event => ({ seq: event.seq, tool: event.data?.name ?? event.data?.toolName ?? null, text: textOfMessage(event.data?.message) })),
          userMessages: fresh.filter(event => event.type === 'user/message').map(event => ({ seq: event.seq, text: textOfMessage(event.data?.message ?? event.data) })),
          events: fresh.map(event => ({ seq: event.seq, type: event.type })),
        }
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    throw new Error('native turn did not finish: ' + String(body.text ?? ''))
  }

  const controlToken = config.controlToken
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, { ok: true, pid: process.pid, managerSessionId }); return }
      if (req.method === 'POST' && url.pathname === '/turn') { sendJson(res, 200, await nativeTurn(await readBody(req))); return }
      if (req.method === 'GET' && url.pathname === '/remote/board') { sendJson(res, 200, HiveRemoteService.prototype.board.call(remoteThis())); return }
      if (req.method === 'GET' && url.pathname === '/remote/inbox') { sendJson(res, 200, HiveRemoteService.prototype.inbox.call(remoteThis())); return }
      if (req.method === 'GET' && url.pathname === '/remote/taskDetail') {
        sendJson(res, 200, await HiveRemoteService.prototype.taskDetail.call(remoteThis(), String(url.searchParams.get('repoKey') ?? ''), Number(url.searchParams.get('number'))))
        return
      }
      if (req.method === 'GET' && url.pathname === '/store/spaces') { sendJson(res, 200, production().store.listSpaces({ includeArchived: true })); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = String(url.searchParams.get('sessionId') ?? managerSessionId ?? '')
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20_000)))
        return
      }
      sendJson(res, 404, { error: 'unknown route' })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.stack ?? error) })
    }
  })

  ctx.effect(() => async () => { await new Promise(resolve => server.close(resolve)) }, 'hive-lifecycle-probe: control server')
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
    fs.writeFileSync(path.join(stateDir, 'lifecycle-control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
    ctx.logger.info('hive-lifecycle-probe: control server listening on 127.0.0.1:' + address.port)
  })
}
