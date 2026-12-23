// Ghost Hive T53b isolated Host probe. Loopback control HTTP server with token auth;
// uses the production plugin's live stores/Remote facade via host-registry and the
// real DSH sessionController, workspaceRegistry and llm services.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'
import { superviseIssue, openSupervisorStore } from '../../plugin/dsh-ghost-hive/lib/supervisor.js'
import { readModelCatalog, validateRoleSelection } from '../../plugin/dsh-ghost-hive/lib/model-settings.js'
import { repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-degradation-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'llm']

function sendJson(res, status, value) {
  const body = JSON.stringify(value ?? null, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  const stateDir = config.stateDir
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const supervisorStore = openSupervisorStore(path.join(stateDir, 'probe-supervision.json'))
  const mainSessions = new Map()
  const supervisorConfig = { enabled: true, provider: config.supervisionProvider, model: config.supervisionModel, timeoutMs: config.supervisionTimeoutMs ?? 10000 }

  const hive = () => {
    const entry = getHostEntry('dsh-ghost-hive')
    if (!entry) throw Object.assign(new Error('dsh-ghost-hive host entry not ready'), { statusCode: 503 })
    return entry
  }

  async function ensureCallerSession(workspaceId, sessionId = null) {
    let id = sessionId
    if (!id) { const created = await ctx.sessionController.create({ workspaceId }); id = created.sessionId }
    let row = ctx.workspaceRegistry.get(workspaceId)
    if (row && !row.sessionIds?.includes(id) && typeof row.attachSession === 'function') await row.attachSession(id)
    row = ctx.workspaceRegistry.get(workspaceId)
    return { sessionId: id, inWorkspace: Boolean(row?.sessionIds?.includes(id)), row }
  }

  async function setup(body) {
    const out = []
    for (const spec of body.spaces) {
      const existing = ctx.workspaceRegistry.list().find(w => w.path === spec.workspacePath)
      const ws = existing ?? await ctx.workspaceRegistry.create(spec.workspacePath, spec.name)
      const { space: created } = await hive().hiveRemote.createSpace(spec.name, false)
      const boundRes = await hive().hiveRemote.bindWorkspace(created.id, ws.id, spec.devBranch, spec.name)
      const bound = boundRes.space ?? boundRes
      const repoKey = repositoryKey(bound.repo)
      hive().modelSettings.setRepository({ spaceId: bound.id, repoKey, role: 'execution', selection: spec.modelSelection })
      const caller = await ensureCallerSession(ws.id)
      mainSessions.set(bound.id, caller.sessionId)
      out.push({ spaceId: bound.id, name: bound.name, repoKey, workspaceId: ws.id, workspacePath: bound.repo.workspacePath, account: bound.repo.account, devBranch: bound.repo.devBranch, mainSessionId: caller.sessionId, callerInWorkspace: caller.inWorkspace })
    }
    return { spaces: out }
  }

  async function takeover(body) {
    try {
      let sessionId = body.sessionId ?? mainSessions.get(body.spaceId)
      if (!sessionId) {
        const existingMain = hive().intakeStore.listTakeovers().find(r => r.spaceId === body.spaceId && r.mainSessionId)?.mainSessionId
        if (existingMain) {
          sessionId = existingMain
        } else {
          const space = hive().store.listSpaces().find(s => s.id === body.spaceId)
          if (!space?.repo?.workspaceId) throw new Error('space workspace not bound')
          const created = await ensureCallerSession(space.repo.workspaceId)
          sessionId = created.sessionId
        }
        mainSessions.set(body.spaceId, sessionId)
      }
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      const nativeAgent = resolved?.agent ?? resolved
      if (!nativeAgent?.session?.header) { const e = new Error('native agent session header unavailable: ' + String(resolved?.error?.message ?? resolved?.error?.code ?? JSON.stringify(Object.keys(resolved ?? {})))); e.code = resolved?.error?.code ?? null; throw e }
      const header = nativeAgent.session.header
      const promptText = body.promptText
      const callerAgent = {
        session: {
          id: sessionId,
          header,
          readEvents: async () => [{ type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: promptText }] } }],
        },
        model: nativeAgent.model,
      }
      const result = await executeTakeover({
        listSpaces: () => hive().store.listSpaces(),
        workspaceRegistry: ctx.workspaceRegistry,
        intakeStore: hive().intakeStore,
        agent: callerAgent,
        reference: body.reference,
      })
      return { ok: true, result }
    } catch (error) {
      let stored = null
      try { stored = hive().intakeStore.getTakeover(parseIssueReference(body.reference)) ?? null } catch {}
      return { ok: false, error: { name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) }, storedTakeover: stored }
    }
  }

  const modelForRole = async ({ role, space: targetSpace }) => {
    const catalog = await readModelCatalog(ctx.get('llm'))
    return hive().modelSettings.resolveRole({ role, spaceId: targetSpace.id, repoKey: repositoryKey(targetSpace.repo), catalog })
  }
  // Use explicit local branch start point so worktree preparation never runs git fetch.
  const localStartWorktree = opts => prepareIssueWorktree({ ...opts, startPoint: opts.startPoint ?? 'refs/heads/dev' })

  async function dispatch(body) {
    const ref = parseIssueReference(body.reference)
    const intake = hive().intakeStore.getTakeover(ref)
    if (!intake) return { ok: false, error: { message: `intake missing for ${ref.key}` } }
    const space = hive().store.listSpaces().find(s => s.id === body.spaceId)
    if (!space) return { ok: false, error: { message: `space missing ${body.spaceId}` } }
    const slot = { slotId: body.slotId ?? `slot-${ref.number}-${body.spaceId.slice(-4)}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${intake.number}` }
    try {
      const record = await dispatchIssueExecution({
        space, intake, slot,
        worktreeStore: hive().worktreeStore, executionStore: hive().executionStore,
        sessionController: ctx.sessionController, workspaceRegistry: ctx.workspaceRegistry,
        agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
        deliveryId: body.deliveryId, instruction: body.instruction ?? 'LOCAL-DEGRADATION-CHECK',
        modelForRole, prepareWorktree: localStartWorktree, env: process.env,
      })
      return { ok: true, record }
    } catch (error) {
      return { ok: false, error: { name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) }, record: hive().executionStore.getByIssue(intake.repoKey, intake.number) ?? null }
    }
  }

  async function sync(body) {
    const record = hive().executionStore.getByIssue(body.repoKey, body.number)
    if (!record) return { ok: false, error: { message: 'execution record not found' } }
    const next = await syncExecution({ executionStore: hive().executionStore, executionId: record.id, sessionController: ctx.sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') })
    return { ok: true, record: next }
  }

  async function supervise(body) {
    const record = hive().executionStore.getByIssue(body.repoKey, body.number)
    if (!record) return { ok: false, error: { message: 'execution record not found for supervise' } }
    const intake = hive().intakeStore.getTakeover({ repoKey: record.repoKey, number: record.number }) ?? null
    let events = []
    if (record.sessionId) { try { events = await readSessionEvents(ctx.sessionController, record.sessionId, AbortSignal.timeout(20000)) } catch {} }
    try {
      const result = await superviseIssue({
        record, intake, config: { ...supervisorConfig, enabled: body.enabled ?? true }, store: supervisorStore,
        llm: ctx.get('llm'), supervisionSelection: { provider: supervisorConfig.provider, model: supervisorConfig.model }, events,
      })
      return { ok: true, result }
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? null, message: String(error?.message ?? error) } }
    }
  }

  const routes = {
    'GET /health': async () => ({ ok: true, hostEntryReady: Boolean(getHostEntry('dsh-ghost-hive')), skillsServicePresent: Boolean(ctx.get('skills')), pid: process.pid, dshHome: process.env.DSH_HOME }),
    'POST /setup': body => setup(body),
    'POST /takeover': body => takeover(body),
    'POST /dispatch': body => dispatch(body),
    'POST /sync': body => sync(body),
    'POST /supervise': body => supervise(body),
    'GET /capabilities': async () => hive().hiveRemote.capabilities(),
    'GET /skills-catalog': async () => { const s = ctx.get('skills'); if (!s) return { servicePresent: false, skills: [] }; const list = await s.list(); return { servicePresent: true, count: list.length, skills: list.map(x => ({ name: x.name, description: typeof x.description === 'string' ? x.description.slice(0, 80) : null, source: x.source ?? null })) } },
    'GET /snapshot': async () => hive().hiveRemote.snapshot(),
    'GET /board': async () => hive().hiveRemote.board(),
    'GET /intakes': async () => hive().intakeStore.listTakeovers(),
    'POST /model-catalog': async () => ({ catalog: await readModelCatalog(ctx.get('llm')) }),
    'POST /validate-model': async body => {
      try { validateRoleSelection(await readModelCatalog(ctx.get('llm')), body.selection); return { ok: true } }
      catch (error) { return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error) } }
    },
    'POST /model-override': async body => {
      hive().modelSettings.setRepository({ spaceId: body.spaceId, repoKey: body.repoKey, role: 'execution', selection: body.selection })
      return { ok: true }
    },
    'POST /events': async body => ({ sessionId: body.sessionId, events: await readSessionEvents(ctx.sessionController, body.sessionId, AbortSignal.timeout(20000)) }),
    'POST /session-diag': async body => {
      const intakes = hive().intakeStore.listTakeovers().filter(r => r.spaceId === body.spaceId).map(r => ({ number: r.number, mainSessionId: r.mainSessionId, sessionId: r.sessionId, takeoverSessionId: r.takeover?.sessionId }))
      const row = ctx.workspaceRegistry.get(body.workspaceId)
      const out = { mainSessions: Object.fromEntries(mainSessions), intakes, workspaceSessionIds: row?.sessionIds, resolutions: {} }
      for (const id of [body.sessionId, ...row?.sessionIds ?? [], ...intakes.map(i => i.mainSessionId).filter(Boolean)].filter(Boolean)) {
        try { const r = await ctx.sessionController.resolveAgent(id); const a = r?.agent ?? r; out.resolutions[id] = { hasHeader: Boolean(a?.session?.header), error: r?.error ? { code: r.error.code, message: r.error.message } : null } } catch (err) { out.resolutions[id] = { error: { message: String(err?.message ?? err) } } }
      }
      return out
    },
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'probe token mismatch' }); return }
      const key = `${req.method} ${url.pathname}`
      const handler = routes[key]
      if (!handler) { sendJson(res, 404, { error: `no route ${key}` }); return }
      const body = req.method === 'POST' ? await readBody(req) : undefined
      sendJson(res, 200, await handler(body))
    } catch (error) {
      sendJson(res, error?.statusCode ?? 500, { error: String(error?.message ?? error) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: server.address().port, token: config.controlToken, pid: process.pid }) + '\n', { mode: 0o600 })
  })
  ctx.on('dispose', () => new Promise(resolve => server.close(() => resolve())))
}
