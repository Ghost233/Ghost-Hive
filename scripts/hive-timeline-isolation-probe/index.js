// Ghost Hive #275 isolated probe plugin.
// Tests per-session Timeline disablement on a real DSH Host with Timeline enabled globally.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const name = 'hive-timeline-isolation-probe'
export const inject = ['agents', 'sessions', 'sessionProjections', 'sessionController', 'tools', 'systemPrompt', 'timeline']

const TIMELINE_TOOLS = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply']
const MAX_BODY_BYTES = 128 * 1024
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
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

async function loadHostModules() {
  const installDir = process.env.DSH_INSTALL_DIR
  if (!installDir) throw new Error('DSH_INSTALL_DIR is required')
  const scopeMod = await import(pathToFileURL(path.join(installDir, '..', 'dsh-scope', 'lib', 'index.js')).href)
  const toolsMod = await import(pathToFileURL(path.join(installDir, '..', 'dsh-tools', 'lib', 'index.js')).href)
  return { scopeOf: scopeMod.scopeOf, scopeChainOf: scopeMod.scopeChainOf, scopeTarget: scopeMod.scopeTarget, defineTool: toolsMod.defineTool }
}

function findAgent(ctx, sessionId) {
  return ctx.agents.list().find(agent => agent.session.id === sessionId) ?? null
}

function readTimelineProjection(ctx, session) {
  let fromService = null
  try {
    const state = ctx.timeline.stateOf(session)
    const reports = Array.isArray(state.view.reports) ? state.view.reports : []
    fromService = {
      activeTreeId: state.view.activeTreeId,
      treeCount: state.view.trees.length,
      trees: state.view.trees.map(t => ({ id: t.id, title: t.title, taskCount: t.tasks.length, tasks: t.tasks.map(x => ({ id: x.id, title: x.title, status: x.status, priority: x.priority })) })),
      toolCount: state.toolCount ?? 0,
      covered: state.covered ?? 0,
      lastReportEnd: state.lastReportEnd ?? null,
      activityOpen: state.activity?.open ?? null,
      activityRangeCount: state.activity?.ranges?.length ?? 0,
      reportCount: reports.length,
      reportError: state.view.error ?? null,
      reports: reports.map(r => ({
        id: r.id,
        level: r.level,
        source: r.source,
        start: r.start,
        end: r.end,
        createdAt: r.createdAt ?? null,
        toolCount: r.toolCount,
        covered: r.covered,
        contextSeq: r.contextSeq,
        workMs: r.workMs ?? null,
        summary: r.summary ?? null,
      })),
    }
  } catch (err) {
    fromService = { error: String(err?.message ?? err) }
  }
  let fromProjection = null
  try {
    const snap = ctx.sessionProjections.stateOf(session, 'timeline')
    if (snap?.view) {
      fromProjection = {
        activeTreeId: snap.view.activeTreeId,
        treeCount: snap.view.trees.length,
        trees: snap.view.trees.map(t => ({ id: t.id, title: t.title, taskCount: t.tasks.length })),
        reportCount: Array.isArray(snap.view.reports) ? snap.view.reports.length : 0,
        reportError: snap.view.error ?? null,
      }
    }
  } catch (err) {
    fromProjection = { error: String(err?.message ?? err) }
  }
  return { fromService, fromProjection }
}

function extractSessionSignals(session) {
  const events = Array.isArray(session.events) ? session.events : []
  const messages = []
  if (typeof session.snapshot === 'function') {
    const snap = session.snapshot()
    if (Array.isArray(snap?.messages)) messages.push(...snap.messages)
  }
  const allItems = [...events, ...messages]
  const priorityNotices = []
  const systemUpdates = []
  const toolResults = []
  const timelineReportEvents = []
  const timelineReportRequests = []
  const timelineReportFailures = []
  for (const item of allItems) {
    const kind = item?.source?.kind ?? item?.message?.source?.kind ?? item?.data?.source?.kind
    if (kind === 'timeline-priority') {
      priorityNotices.push({ seq: item.seq ?? null, summary: item?.source?.summary ?? item?.message?.source?.summary ?? null, raw: JSON.stringify(item).slice(0, 600) })
    }
    if (item?.type === 'plugin:timeline/report') {
      const rep = item?.data?.report ?? null
      timelineReportEvents.push({
        seq: item.seq ?? null,
        time: item.time ?? null,
        id: rep?.id ?? null,
        level: rep?.level ?? null,
        source: rep?.source ?? null,
        start: rep?.start ?? null,
        end: rep?.end ?? null,
        createdAt: rep?.createdAt ?? null,
        toolCount: rep?.toolCount ?? null,
        covered: rep?.covered ?? null,
        workMs: rep?.workMs ?? null,
        summary: rep?.summary ?? null,
      })
    }
    if (item?.type === 'plugin:timeline/request') {
      timelineReportRequests.push({
        seq: item.seq ?? null,
        time: item.time ?? null,
        id: item?.data?.id ?? null,
        contextSeq: item?.data?.contextSeq ?? null,
        prefixLength: item?.data?.prefixLength ?? null,
      })
    }
    if (item?.type === 'plugin:timeline/failure') {
      timelineReportFailures.push({
        seq: item.seq ?? null,
        time: item.time ?? null,
        id: item?.data?.id ?? null,
        message: item?.data?.message ?? null,
      })
    }
    if (item?.type === 'system' || item?.role === 'system' || item?.message?.role === 'system') {
      const sec = item?.sections ?? item?.message?.sections ?? item?.data?.sections
      const content = item?.content ?? item?.message?.content ?? item?.data?.content
      systemUpdates.push({ seq: item.seq ?? null, sections: sec ?? null, contentPreview: JSON.stringify(content ?? '').slice(0, 500) })
    }
    if (item?.type === 'tool/result' || item?.type === 'tool_result' || item?.role === 'tool') {
      toolResults.push({ seq: item.seq ?? null, name: item?.name ?? item?.toolName ?? null, isError: item?.isError ?? null, preview: JSON.stringify(item).slice(0, 500) })
    }
  }
  return {
    eventCount: events.length,
    messageCount: messages.length,
    priorityNotices,
    systemUpdates,
    toolResults,
    timelineReportEvents,
    timelineReportRequests,
    timelineReportFailures,
  }
}

export async function apply(ctx, config = {}) {
  const { stateDir, workspacePath, controlToken } = config
  if (!stateDir || !workspacePath || !controlToken) throw new Error('probe requires stateDir, workspacePath, controlToken')
  const { scopeOf, scopeChainOf, scopeTarget, defineTool } = await loadHostModules()
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const todoCalls = []
  const holdEvents = []
  const toolResultLog = []
  const priorityEventsSeen = []
  const timelineReportEvents = []
  const timelineReportRequests = []
  const timelineReportFailures = []
  const isolations = new Map()
  const pendingCreateMode = { mode: null }

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id ?? null
    if (!sessionId || !event?.type) return
    if (event.type === 'plugin:timeline/report') {
      const rep = event.data?.report ?? null
      timelineReportEvents.push({
        sessionId,
        seq: event.seq ?? null,
        time: event.time ?? null,
        id: rep?.id ?? null,
        level: rep?.level ?? null,
        source: rep?.source ?? null,
        start: rep?.start ?? null,
        end: rep?.end ?? null,
        createdAt: rep?.createdAt ?? null,
        toolCount: rep?.toolCount ?? null,
        covered: rep?.covered ?? null,
        workMs: rep?.workMs ?? null,
        summary: rep?.summary ?? null,
      })
    } else if (event.type === 'plugin:timeline/request') {
      timelineReportRequests.push({
        sessionId,
        seq: event.seq ?? null,
        time: event.time ?? null,
        id: event.data?.id ?? null,
        contextSeq: event.data?.contextSeq ?? null,
        prefixLength: event.data?.prefixLength ?? null,
      })
    } else if (event.type === 'plugin:timeline/failure') {
      timelineReportFailures.push({
        sessionId,
        seq: event.seq ?? null,
        time: event.time ?? null,
        id: event.data?.id ?? null,
        message: event.data?.message ?? null,
      })
    }
  }, { global: true })

  ctx.on('tools/result', (exec, result) => {
    const sessionId = exec.agent?.session?.id ?? null
    toolResultLog.push({
      at: new Date().toISOString(),
      sessionId,
      name: exec.name,
      isError: Boolean(result?.isError),
      contentPreview: JSON.stringify(result?.content ?? '').slice(0, 400),
      error: result?.error ?? null,
    })
    return undefined
  }, { global: true })

  ctx.on('timeline/priority', (session) => {
    priorityEventsSeen.push({ at: new Date().toISOString(), sessionId: session.id })
  })

  // Track real built-in todo_write executions via tools/result without shadowing it.
  ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'todo_write' && !result?.isError) {
      todoCalls.push({ at: new Date().toISOString(), sessionId: exec.agent?.session?.id ?? null })
    }
    return undefined
  }, { global: true })

  // Deterministic hold tool: keeps agent.status === 'running' past the 750ms priority debounce.
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'probe_hold',
    description: 'Pause briefly inside the host so priority notices can be injected while running.',
    parameters: {
      ms: { type: 'number', required: true },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { heldMs: { type: 'number', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const ms = Math.min(Math.max(Number(args.ms) || 1500, 100), 90000)
      holdEvents.push({ at: new Date().toISOString(), phase: 'start', sessionId: exec.agent?.session?.id ?? null, ms })
      await sleep(ms)
      holdEvents.push({ at: new Date().toISOString(), phase: 'end', sessionId: exec.agent?.session?.id ?? null, ms })
      return { heldMs: ms }
    },
    presentCall: () => ({ card: 'generic', title: 'Probe hold', kind: 'other' }),
  })), 'probe: hold tool')

  function attachIsolation(agent, mode) {
    const sessionId = agent.session.id
    const existing = isolations.get(sessionId)
    if (existing) {
      for (const dispose of existing.disposers.reverse()) { try { dispose() } catch {} }
      isolations.delete(sessionId)
    }
    if (mode === 'ordinary') return { mode: 'ordinary', scopePresent: scopeOf(agent.ctx) !== undefined, attached: false }
    const disposers = []
    const agentScope = scopeOf(agent.ctx)
    if (mode === 'public-only' || mode === 'installation-claim') {
      disposers.push(agent.ctx.systemPrompt.section({ name: 'timeline:planning', order: 120, text: '', interpolate: false }))
      disposers.push(agent.ctx.systemPrompt.context({ name: 'timeline:state', order: 120, required: true, text: '', interpolate: false }))
      disposers.push(agent.ctx.systemPrompt.context({ name: 'timeline:maintenance', order: 121, required: true, text: '', interpolate: false }))
      disposers.push(agent.ctx.tools.restrict({ deny: TIMELINE_TOOLS }))
      disposers.push(agent.ctx.tools.guard(exec =>
        exec.agent === agent && TIMELINE_TOOLS.includes(exec.name)
          ? { reason: 'Managed Hive session disables duplicate Timeline planning tools.', info: { name: 'HiveIsolationError', code: 'TIMELINE_DISABLED_FOR_MANAGED' } }
          : undefined
      ))
    }
    let installationClaimed = false
    if (mode === 'installation-claim') {
      const own = { scope: agentScope }
      disposers.push(agent.ctx.on('timeline/installation', (installations) => {
        installations.push(own)
      }))
      installationClaimed = true
      // Trigger a refresh in Timeline's todo_write mask listener (guidance.ts listens to tools/change).
      const dummy = agent.ctx.tools.restrict({ deny: ['__hive_probe_noop_refresh__'] })
      dummy()
    }
    const installations = []
    ctx.emit(scopeTarget(agent, agent), 'timeline/installation', installations)
    const rec = { mode, attachedAt: new Date().toISOString(), agentScopePresent: agentScope !== undefined, installationClaimed, installationCount: installations.length, disposers }
    isolations.set(sessionId, rec)
    return { mode, agentScopePresent: agentScope !== undefined, installationClaimed, installationCount: installations.length, ownership: installations.map(i => ({ isGlobal: i.scope === undefined, isAgentScope: i.scope === agentScope })) }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (pendingCreateMode.mode && pendingCreateMode.mode !== 'ordinary') {
      attachIsolation(agent, pendingCreateMode.mode)
    }
    return undefined
  }, { global: true })

  async function waitIdle(sessionId, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const agent = findAgent(ctx, sessionId)
      if (agent && agent.status === 'idle') return { ok: true, status: agent.status }
      await sleep(80)
    }
    const agent = findAgent(ctx, sessionId)
    return { ok: false, status: agent?.status ?? 'missing' }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if ((req.headers['x-probe-token'] ?? '') !== controlToken) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/status') {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          nodeVersion: process.version,
          services: {
            timeline: ctx.get('timeline') !== undefined,
            systemPrompt: ctx.get('systemPrompt') !== undefined,
            tools: ctx.get('tools') !== undefined,
            sessionController: ctx.get('sessionController') !== undefined,
          },
          agentCount: ctx.agents.list().length,
          sessions: [...isolations.entries()].map(([id, rec]) => ({ id, mode: rec.mode, installationClaimed: rec.installationClaimed })),
        })
      }

      if (req.method === 'POST' && url.pathname === '/session') {
        const body = await readJsonBody(req)
        const mode = body.mode ?? 'ordinary'
        pendingCreateMode.mode = mode
        let created
        try {
          created = await ctx.sessionController.create({ cwd: workspacePath })
        } finally {
          pendingCreateMode.mode = null
        }
        const sessionId = created.sessionId ?? created.session?.id
        const agent = findAgent(ctx, sessionId)
        const rec = isolations.get(sessionId) ?? null
        const installations = []
        if (agent) ctx.emit(scopeTarget(agent, agent), 'timeline/installation', installations)
        return sendJson(res, 200, {
          ok: true,
          sessionId,
          mode,
          hasAgent: agent !== null,
          scopeChainLength: agent ? scopeChainOf(agent).length : 0,
          agentScopeDefined: agent ? scopeOf(agent.ctx) !== undefined : false,
          isolation: rec ? { mode: rec.mode, installationClaimed: rec.installationClaimed, installationCount: rec.installationCount } : null,
          ownership: agent ? installations.map(i => ({ isGlobal: i.scope === undefined, isAgentScope: i.scope === scopeOf(agent.ctx) })) : [],
        })
      }

      if (req.method === 'POST' && url.pathname === '/isolate') {
        const body = await readJsonBody(req)
        const agent = findAgent(ctx, body.sessionId)
        if (!agent) return sendJson(res, 404, { ok: false, error: 'agent not found' })
        const info = attachIsolation(agent, body.mode ?? 'installation-claim')
        return sendJson(res, 200, { ok: true, sessionId: body.sessionId, ...info })
      }

      if (req.method === 'POST' && url.pathname === '/import-tree') {
        const body = await readJsonBody(req)
        const checkpoint = JSON.stringify({
          format: 'dsh-timeline-tree',
          version: 1,
          title: body.title ?? 'Seeded plan',
          tasks: [{ id: body.taskId ?? 't1', title: body.taskTitle ?? 'Seeded task', status: 'active' }],
        })
        const result = await ctx.timeline.edit({
          action: 'import',
          sessionId: body.sessionId,
          id: 'import-' + randomUUID(),
          content: checkpoint,
          copy: false,
          continue: false,
        })
        return sendJson(res, 200, { ok: true, result })
      }

      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const result = await ctx.sessionController.prompt({
          requestId: body.requestId ?? ('req-' + randomUUID()),
          sessionId: body.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: body.text }],
        }, AbortSignal.timeout(body.timeoutMs ?? 60000))
        let idle = null
        if (body.waitIdle !== false) idle = await waitIdle(body.sessionId, body.timeoutMs ?? 30000)
        return sendJson(res, 200, { ok: true, accepted: result?.accepted ?? null, idle })
      }

      if (req.method === 'POST' && url.pathname === '/wait-idle') {
        const body = await readJsonBody(req)
        const idle = await waitIdle(body.sessionId, body.timeoutMs ?? 30000)
        return sendJson(res, 200, idle)
      }

      if (req.method === 'POST' && url.pathname === '/priority') {
        const body = await readJsonBody(req)
        const agent = findAgent(ctx, body.sessionId)
        const statusBefore = agent?.status ?? 'missing'
        const result = await ctx.timeline.edit({
          action: 'priority',
          sessionId: body.sessionId,
          tree: body.tree,
          task: body.task,
          priority: body.priority ?? 'P0',
        })
        return sendJson(res, 200, { ok: true, statusBefore, result })
      }

      if (req.method === 'GET' && url.pathname.startsWith('/inspect/')) {
        const sessionId = decodeURIComponent(url.pathname.slice('/inspect/'.length))
        const session = ctx.sessions.get(sessionId)
        const agent = findAgent(ctx, sessionId)
        if (!session) return sendJson(res, 404, { ok: false, error: 'session not found' })
        const installations = []
        if (agent) ctx.emit(scopeTarget(agent, agent), 'timeline/installation', installations)
        const agentScope = agent ? scopeOf(agent.ctx) : undefined
        return sendJson(res, 200, {
          ok: true,
          sessionId,
          header: session.header,
          agentStatus: agent?.status ?? 'missing',
          ownership: agent ? installations.map(i => ({ isGlobal: i.scope === undefined, isAgentScope: i.scope === agentScope })) : [],
          isolation: isolations.get(sessionId) ? { mode: isolations.get(sessionId).mode, installationClaimed: isolations.get(sessionId).installationClaimed } : { mode: 'ordinary', installationClaimed: false },
          timeline: readTimelineProjection(ctx, session),
          signals: extractSessionSignals(session),
          toolResults: toolResultLog.filter(entry => entry.sessionId === sessionId),
          todoCalls: todoCalls.filter(entry => entry.sessionId === sessionId),
          holdEvents: holdEvents.filter(entry => entry.sessionId === sessionId),
          priorityEventsSeen: priorityEventsSeen.filter(entry => entry.sessionId === sessionId),
          timelineReportEvents: timelineReportEvents.filter(entry => entry.sessionId === sessionId),
          timelineReportRequests: timelineReportRequests.filter(entry => entry.sessionId === sessionId),
          timelineReportFailures: timelineReportFailures.filter(entry => entry.sessionId === sessionId),
        })
      }

      if (req.method === 'POST' && url.pathname === '/direct-tool-check') {
        const body = await readJsonBody(req)
        const agent = findAgent(ctx, body.sessionId)
        if (!agent) return sendJson(res, 404, { ok: false, error: 'agent not found' })
        const toolName = body.toolName
        const args = body.args ?? {}
        try {
          const batch = await ctx.tools.execute({
            calls: [{ id: 'direct-' + randomUUID(), name: toolName, arguments: args }],
            signal: AbortSignal.timeout(10000),
            agent,
          })
          const first = batch?.results?.[0]?.result ?? null
          return sendJson(res, 200, {
            ok: true,
            isError: Boolean(first?.isError),
            content: first?.content ?? null,
            error: first?.error ?? null,
            thrown: false,
          })
        } catch (err) {
          return sendJson(res, 200, { ok: true, isError: true, thrown: true, error: String(err?.message ?? err), code: err?.code ?? null })
        }
      }

      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message ?? err), stack: String(err?.stack ?? '') })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port, pid: process.pid, token: controlToken }) + '\n', { mode: 0o600 })
  ctx.effect(() => () => { server.close() }, 'probe: control server')
}
