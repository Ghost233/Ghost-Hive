// In-profile probe for Ghost Hive #104 isolated real-Host verification.
// It only drives public native services (real slash commands and real user
// turns) and reads production stores; it never calls capacityService.tick().
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

export const name = 'hive-start-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions', 'commands']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => { size += chunk.length; if (size > 256 * 1024) { reject(new Error('body too large')); req.destroy(); return } chunks.push(chunk) })
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); try { resolve(raw === '' ? {} : JSON.parse(raw)) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  const controlToken = typeof config?.controlToken === 'string' ? config.controlToken : ''
  const controlPath = typeof config?.controlPath === 'string' ? config.controlPath : ''
  const stateDir = typeof config?.stateDir === 'string' ? config.stateDir : ''
  if (!controlToken || !controlPath || !stateDir) throw new Error('hive-start-probe: controlToken, controlPath and stateDir required')
  let commandSessionId = null
  const sessions = new Map()
  const eventsOf = sessionId => ctx.sessions.get(sessionId)?.snapshotEvents?.() ?? []
  const policySnapshot = () => {
    try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'start-authorization.json'), 'utf8')) } catch { return null }
  }
  function snapshot() {
    const entry = getHostEntry('dsh-ghost-hive')
    if (!entry) return { entryLoaded: false }
    let preview = null
    try { preview = entry.capacityBackfill?.preview?.() ?? null } catch (error) { preview = { error: String(error?.message ?? error) } }
    return {
      entryLoaded: true,
      policy: policySnapshot(),
      intakes: entry.intakeStore.listTakeovers().map(record => ({
        id: record.id, repoKey: record.repoKey, number: record.number, issueState: record.issueState,
        startIntent: record.startIntent, queue: record.queue ?? null, scope: record.scope ?? null,
      })),
      workspaceCount: ctx.workspaceRegistry.list().length,
      executions: entry.executionStore.list().map(record => ({
        workspaceId: record.sessionId ? ctx.workspaceRegistry.resolveBySession(record.sessionId)?.id : null,
        sandbox: record.sessionId && ctx.sessions.get(record.sessionId)
          ? ctx.get('sandboxPolicy')?.resolve({ session: ctx.sessions.get(record.sessionId) }) : null,
        id: record.id, issueKey: `${record.repoKey}#${record.number}`, repoKey: record.repoKey, number: record.number, sessionId: record.sessionId ?? null,
        status: record.status, branch: record.branch ?? null, worktreePath: record.worktreePath ?? null,
        autoResendBlocked: record.autoResendBlocked === true,
        authorizationStop: record.authorizationStop ? structuredClone(record.authorizationStop) : null,
        seats: (record.seats ?? []).map(seat => ({ id: seat.id, status: seat.status, releaseReason: seat.releaseReason ?? null, releasedAt: seat.releasedAt ?? null })),
        deliveries: (record.deliveries ?? []).map(delivery => ({ id: delivery.id, status: delivery.status, userSeq: delivery.userSeq ?? null, turn: delivery.turn ?? null, endSeq: delivery.endSeq ?? null, endKind: delivery.endKind ?? null, acceptedAt: delivery.acceptedAt ?? null, observedAt: delivery.observedAt ?? null, error: delivery.error ?? null })),
      })),
      preview,
      integrationReady: Boolean(entry.capacityService && typeof entry.capacityService.notifyStartAuthorizationChanged === 'function'),
    }
  }
  async function ensureWorkspace(workspacePath) {
    const registry = ctx.get('workspaceRegistry')
    let created = null
    try { created = await registry.create(workspacePath) } catch { created = null }
    const list = registry.list()
    const real = fs.realpathSync(workspacePath)
    const found = [created, ...list].find(item => item && typeof item.id === 'string')
    if (!found) throw new Error('workspace registry did not expose the probe workspace')
    // Native registry rows carry the id plus a record; Hive's store binder expects id/path/title.
    return { id: found.id, path: real, title: found.record?.title ?? found.title ?? path.basename(real) }
  }
  async function ensureCommandAgent(workspacePath) {
    const agents = ctx.get('agents')
    if (commandSessionId !== null) {
      const live = agents.get(commandSessionId)
      if (live && agents.get(live.id) === live) return live
    }
    const ws = await ensureWorkspace(workspacePath)
    const created = await ctx.sessionController.create({ workspaceId: ws.id })
    commandSessionId = created.sessionId
    let agent = agents.get(commandSessionId)
    if (!agent) { const found = await ctx.sessionController.resolveAgent(commandSessionId); agent = found?.agent }
    if (!agent) throw new Error('no live native agent for slash command session ' + commandSessionId)
    return agent
  }
  async function seedIntake(body) {
    const entry = getHostEntry('dsh-ghost-hive')
    const space = entry.store.getSpace(body.spaceId)
    if (!space) throw new Error('probe space not found')
    const events = eventsOf(body.sessionId)
    const userIndex = events.findLastIndex(event => event?.type === 'user/message' && event.data?.role === 'user' && event.data?.source?.kind === 'user')
    if (userIndex < 0) throw new Error('no real native user message in source session')
    const userEvent = events[userIndex]
    let turnStart = null
    for (let before = userIndex - 1; before >= 0; before--) if (events[before]?.type === 'turn/start') { turnStart = events[before]; break }
    const turnClosed = events.slice(userIndex + 1).some(event => event?.type === 'turn/end' && (turnStart === null || event.data?.turn === turnStart.data?.turn))
    const ref = parseIssueReference(`acme/repo#${body.number}`)
    const at = new Date().toISOString()
    const issue = {
      number: body.number, url: `https://github.com/acme/repo/issues/${body.number}`, title: body.title ?? `隔离开工验证工单 ${body.number}`,
      state: 'OPEN', labels: [], bodyExcerpt: 'isolated probe issue', bodyTruncated: false, updatedAt: at, closedAt: null,
    }
    const result = entry.intakeStore.takeOver({
      space, ref, issue, sessionId: body.sessionId, model: null, startRequested: true, claimMainSession: true,
      startSource: { userSeq: userEvent.seq, turnSeq: turnStart?.seq ?? null, turn: turnStart?.data?.turn ?? null },
      queue: { ready: true, blockers: [], manualPriority: 0, resume: false, unlockCount: 0 },
    })
    return { record: result.record, turnClosed, source: result.record.startIntent?.source ?? null, userSeq: userEvent.seq, turnSeq: turnStart?.seq ?? null }
  }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/ping') { sendJson(res, 200, { ok: true, pid: process.pid, entryLoaded: Boolean(getHostEntry('dsh-ghost-hive')) }); return }
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, snapshot()); return }
      const body = req.method === 'POST' ? await readJsonBody(req) : {}
      if (req.method === 'GET' && url.pathname === '/events') { sendJson(res, 200, { sessionId: url.searchParams.get('sessionId'), events: eventsOf(url.searchParams.get('sessionId')) }); return }
      if (req.method === 'POST' && url.pathname === '/seed-space') {
        const entry = getHostEntry('dsh-ghost-hive')
        if (body.resumeIsolated === true && path.basename(path.dirname(stateDir)).startsWith('hive-formal-dispatch-144-')) {
          const service = entry.hiveRemote
          let scheduling = await service.schedulingStatus()
          if (scheduling.phase !== 'active' && !scheduling.checkedAt) scheduling = await service.changeScheduling('reconcile', scheduling, false)
          if (scheduling.phase !== 'active') await service.changeScheduling('resume', scheduling, true)
        }
        const ws = await ensureWorkspace(body.workspacePath)
        let space = entry.store.listSpaces().find(item => item.name === '隔离开工验证空间') ?? null
        if (!space) space = entry.store.createSpace({ name: '隔离开工验证空间', multiRepoMode: false })
        if (!entry.store.getSpace(space.id)?.repo) {
          entry.store.bindWorkspace({
            spaceId: space.id, workspace: ws,
            repoFacts: {
              gitRoot: body.workspacePath, repoName: 'repo',
              remote: { host: 'github.com', owner: 'acme', repo: 'repo', url: 'https://github.com/acme/repo.git' },
              account: { login: 'probe', verified: true },
              devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
            },
          })
        }
        sendJson(res, 200, { space: entry.store.getSpace(space.id), workspace: { id: ws.id, path: ws.path } }); return
      }
      if (req.method === 'POST' && url.pathname === '/run-command') {
        const agent = await ensureCommandAgent(body.workspacePath)
        let settled
        try {
          const out = await ctx.get('commands').execute(agent, body.line, [], new AbortController().signal)
          settled = { found: Boolean(out), kind: out?.result?.kind ?? null, text: out?.result?.text ?? null }
        } catch (error) { settled = { found: true, kind: 'thrown', text: String(error?.message ?? error), code: error?.code ?? null } }
        sendJson(res, 200, { ...settled, agentId: agent.id, sessionId: agent.session.id }); return
      }
      if (req.method === 'POST' && url.pathname === '/start-user-turn') {
        let sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : null
        if (!sessionId) {
          const ws = await ensureWorkspace(body.workspacePath)
          const created = await ctx.sessionController.create({ workspaceId: ws.id })
          sessionId = created.sessionId
        }
        const requestId = 'probe-user-' + Date.now() + '-' + Math.random().toString(16).slice(2)
        let promptOutcome = null
        ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, AbortSignal.timeout(30000))
          .then(value => { promptOutcome = { ok: true, value } }, error => { promptOutcome = { ok: false, error: String(error?.message ?? error), code: error?.code ?? null } })
        await sleep(250)
        sessions.set(sessionId, { requestId, startedAt: new Date().toISOString() })
        sendJson(res, 200, { sessionId, requestId, promptOutcome }); return
      }
      if (req.method === 'POST' && url.pathname === '/seed-intake') { sendJson(res, 200, await seedIntake(body)); return }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) { sendJson(res, 500, { error: String(error?.stack ?? error?.message ?? error) }) }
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
  }, 'hive-start-probe: loopback control server')
}
