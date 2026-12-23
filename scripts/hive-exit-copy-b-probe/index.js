// In-profile probe for Ghost Hive #89 Copy B isolated verification (no browser).
// Runs inside a throwaway DSH Web Host on 127.0.0.1 with a random control token.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

export const name = 'hive-exit-copy-b-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions', 'pluginManager']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 256 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      try { resolve(raw === '' ? {} : JSON.parse(raw)) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  const controlToken = typeof config?.controlToken === 'string' ? config.controlToken : ''
  const controlPath = typeof config?.controlPath === 'string' ? config.controlPath : ''
  if (!controlToken || !controlPath) throw new Error('hive-exit-copy-b-probe: controlToken and controlPath required')
  let answerLabel = null
  const questionLog = []
  let commandSessionId = null

  // Answer the real userQuestions service waterfall for our confirmation command
  // without a browser tab. Prepend so the web remote forwarder does not park it.
  ctx.on('user-questions/request', async (request, next) => {
    if (answerLabel === null) return next()
    const q = request.questions?.[0] ?? {}
    questionLog.push({ id: q.id ?? null, detail: q.detail ?? null, answerLabel })
    return { answers: [{ id: q.id, selected: [answerLabel] }] }
  }, { prepend: true })

  async function ensureCommandAgent(workspaceId, workspacePath) {
    const agents = ctx.get('agents')
    if (commandSessionId !== null) {
      const live = agents.get(commandSessionId)
      if (live && agents.get(live.id) === live) return live
    }
    const registry = ctx.get('workspaceRegistry')
    let ws = null
    try { ws = await registry.create(workspacePath) } catch (err) { ws = null }
    const list = registry.list()
    ws = ws ?? list.find(w => w.id === workspaceId) ?? list.find(w => w.path === workspacePath) ?? list[0]
    if (!ws) throw new Error('no registered workspace for command agent')
    const created = await ctx.sessionController.create({ workspaceId: ws.id })
    commandSessionId = created.sessionId
    let agent = agents.get(commandSessionId)
    if (!agent) {
      const found = await ctx.sessionController.resolveAgent(commandSessionId)
      agent = found?.agent
    }
    if (!agent) throw new Error('no live agent for command session ' + commandSessionId)
    return agent
  }

  function snapshot(includeInbox = true) {
    const entry = getHostEntry('dsh-ghost-hive')
    if (!entry) return { entryLoaded: false }
    const spaces = entry.store.listSpaces()
    const intakes = entry.intakeStore.listTakeovers()
    const executions = entry.executionStore.list()
    const worktrees = entry.worktreeStore.list()
    const reminders = entry.reminders.ledger()
    const lifecycleSnap = entry.lifecycle.snapshot()
    const firstSpace = spaces[0] ?? null
    let consultSummary = null
    if (firstSpace && entry.consult) {
      try {
        const s = entry.consult.getStatus(firstSpace.id)
        consultSummary = { consults: s.consults.length, pendingCount: s.pendingCount, pendingReplyCount: s.pendingReplyCount }
      } catch (err) { consultSummary = { err: String(err?.message ?? err) } }
    }
    return {
      entryLoaded: true,
      spaces: spaces.map(s => ({ id: s.id, name: s.name, repoWorkspaceId: s.repo?.workspaceId ?? null, ownerSessionId: s.repo?.owner?.sessionId ?? null })),
      intakes: intakes.map(r => ({ id: r.id, repoKey: r.repoKey, number: r.number, activityIds: (r.activity ?? []).map(a => a?.id ?? null), startRequested: r.startIntent?.requested ?? null, issueState: r.issueState, planItems: r.plan?.items?.length ?? null })),
      executions: executions.map(r => ({ id: r.id, status: r.status, seatIds: r.seats.map(s => s.id), deliveryIds: r.deliveries.map(d => d.id) })),
      worktrees: worktrees.map(w => ({ id: w.id, path: w.path, branch: w.branch })),
      reminderIds: [...reminders.keys()].sort(),
      lifecycle: { phase: lifecycleSnap.phase, generation: lifecycleSnap.generation, canAct: entry.lifecycle.canAct(), historyCount: lifecycleSnap.history.length, blocked: lifecycleSnap.blocked },
      consult: consultSummary,
      inbox: includeInbox ? buildInboxSnapshot({ intakes, executions, reminderLedger: reminders }).filters : null,
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/ping') { sendJson(res, 200, { ok: true, entryLoaded: Boolean(getHostEntry('dsh-ghost-hive')) }); return }
      const body = req.method === 'POST' ? await readJsonBody(req) : {}
      if (req.method === 'POST' && url.pathname === '/snapshot') {
        const includeHistory = body.includeHistory !== false
        const snap = snapshot(body.includeInbox !== false)
        if (includeHistory && snap.entryLoaded) snap.historyIds = getHostEntry('dsh-ghost-hive').store.listHistory().map(h => h.id)
        sendJson(res, 200, snap); return
      }
      if (req.method === 'POST' && url.pathname === '/read-history-only') {
        const entry = getHostEntry('dsh-ghost-hive')
        sendJson(res, 200, { historyIds: entry.store.listHistory().map(h => h.id) }); return
      }
      if (req.method === 'POST' && url.pathname === '/run-command') {
        const agent = await ensureCommandAgent(body.workspaceId, body.workspacePath)
        const before = questionLog.length
        answerLabel = body.answerLabel ?? null
        let settled
        try {
          const out = await ctx.get('commands').execute(agent, body.line, [], new AbortController().signal)
          settled = { found: Boolean(out), kind: out?.result?.kind ?? null, text: out?.result?.text ?? null }
        } catch (err) {
          settled = { found: true, kind: 'thrown', text: String(err?.message ?? err), code: err?.code ?? null }
        } finally {
          answerLabel = null
        }
        const sessionEvents = ctx.sessions.get(agent.session.id)?.snapshotEvents?.() ?? []
        sendJson(res, 200, { ...settled, agentId: agent.id, sessionId: agent.session.id, sessionEventCount: sessionEvents.length, questionEvents: questionLog.slice(before) }); return
      }
      if (req.method === 'POST' && url.pathname === '/toggle-bundle') {
        await ctx.get('pluginManager').setBundleEnabled('@local/dsh-ghost-hive', Boolean(body.enabled))
        sendJson(res, 200, { enabled: Boolean(body.enabled) }); return
      }
      if (req.method === 'POST' && url.pathname === '/check-session') {
        const state = await ctx.sessionController.state({ sessionId: body.sessionId }, AbortSignal.timeout(10000)).catch(err => ({ err: String(err?.message ?? err) }))
        const live = ctx.sessions.get(body.sessionId)
        sendJson(res, 200, { sessionId: body.sessionId, liveInSessions: Boolean(live), state }); return
      }
      if (req.method === 'POST' && url.pathname === '/record-blocked') {
        const entry = getHostEntry('dsh-ghost-hive')
        const count = entry.lifecycle.recordBlocked('exit-copy-b-fixture')
        sendJson(res, 200, { count }); return
      }
      if (req.method === 'POST' && url.pathname === '/late-writes') {
        const entry = getHostEntry('dsh-ghost-hive')
        const results = {}
        try { results.progressQuery = entry.intakeStore.recordProgressQuery({ ref: body.ref, sessionId: 'stale-inflight-writer' }) }
        catch (err) { results.progressQueryErr = String(err?.code ?? err?.message ?? err) }
        try { results.refreshPlan = entry.intakeStore.refreshPlan({ ref: body.ref, sessionId: 'stale-inflight-writer', plan: { version: 1, items: [] }, summary: 'stale' }) }
        catch (err) { results.refreshPlanErr = String(err?.code ?? err?.message ?? err) }
        try { entry.store.setOwnerSession({ spaceId: body.spaceId, sessionId: 'stale-owner-session', workspaceId: body.workspaceId }); results.ownerSession = 'unexpectedly-succeeded' }
        catch (err) { results.ownerSessionCode = err?.code ?? 'unknown' }
        sendJson(res, 200, { results, snapshot: snapshot(false) }); return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      sendJson(res, 500, { error: String(err?.stack ?? err?.message ?? err) })
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      fs.mkdirSync(path.dirname(controlPath), { recursive: true })
      fs.writeFileSync(controlPath, JSON.stringify({ pid: process.pid, port: address.port, token: controlToken }) + '\n', { mode: 0o600 })
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  }, 'hive-exit-copy-b-probe: control server')
}
