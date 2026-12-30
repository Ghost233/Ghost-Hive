// Ghost Hive #278 isolated Host control probe.
// Exposes a token-protected loopback HTTP server that drives real native DSH
// sessions, permission-preset verification/locking, prompts, tool inspection,
// and recursive parent->child session/tool-trace collection.
// Contains NO hardcoded answers, NO mock defects, and NO daily config access.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'hive-278-probe'
export const inject = ['sessionController', 'sessions', 'tools']

const MAX_BODY_BYTES = 256 * 1024
const MAX_EVENT_PAGES = 20
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch (err) { reject(new Error(`invalid JSON: ${err.message}`)) }
    })
    req.on('error', reject)
  })
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? String(part.text ?? '') : ''))).join('')
}

function preview(value, limit = 1600) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > limit ? text.slice(0, limit) + `…(+${text.length - limit})` : text
}

function parseExitCode(text) {
  const m = String(text ?? '').match(/\[exit code:\s*(-?\d+)\]/)
  return m ? Number(m[1]) : null
}

function findAgent(ctx, sessionId) {
  const agents = ctx.get('agents') ?? ctx.agents
  if (!agents) return null
  if (typeof agents.get === 'function') return agents.get(sessionId) ?? null
  if (typeof agents.list === 'function') {
    return agents.list().find((a) => a?.session?.id === sessionId || a?.sessionId === sessionId) ?? null
  }
  return null
}

function readPermissionInfo(ctx, sessionId) {
  const pp = ctx.get('permissionPresets')
  const live = ctx.sessions.get(sessionId) ?? null
  const available = pp !== undefined && pp !== null
  const presetNames = available && Array.isArray(pp.names) ? [...pp.names] : []
  const defaultPreset = available ? (pp.defaultPreset ?? null) : null
  let currentPreset = null
  let readError = null
  if (available && live) {
    try {
      if (typeof pp.current === 'function') currentPreset = pp.current(live)
      else if (typeof pp.get === 'function') currentPreset = pp.get(live)
    } catch (err) {
      readError = String(err?.message ?? err)
    }
  }
  let resolvedSpec = null
  if (available && currentPreset) {
    try {
      if (typeof pp.resolve === 'function') resolvedSpec = pp.resolve(currentPreset)
    } catch {}
  }
  return {
    available,
    hasLiveSession: Boolean(live),
    presetNames,
    defaultPreset,
    currentPreset,
    sandbox: resolvedSpec?.sandbox ?? null,
    approval: resolvedSpec?.approval ?? null,
    readError,
  }
}

function listVisibleTools(ctx, agent, events = []) {
  const out = new Set()
  const toolsSvc = ctx.get('tools')
  const scope = agent ?? undefined
  try {
    if (toolsSvc && typeof toolsSvc.getAll === 'function') {
      const list = toolsSvc.getAll(scope)
      if (Array.isArray(list)) for (const item of list) if (item?.name) out.add(item.name)
    }
  } catch {}
  try {
    if (toolsSvc?.registrations && typeof toolsSvc.registrations.getAll === 'function') {
      const list = toolsSvc.registrations.getAll(scope)
      if (Array.isArray(list)) for (const item of list) if (item?.name) out.add(item.name)
    }
  } catch {}
  try {
    if (toolsSvc && typeof toolsSvc.schemas === 'function') {
      const list = toolsSvc.schemas(agent ? { agent } : undefined)
      if (Array.isArray(list)) for (const item of list) if (item?.name) out.add(item.name)
    }
  } catch {}
  try {
    if (toolsSvc && typeof toolsSvc.list === 'function') {
      const list = toolsSvc.list(scope)
      if (Array.isArray(list)) for (const item of list) out.add(typeof item === 'string' ? item : item?.name)
    }
  } catch {}
  try {
    if (toolsSvc && toolsSvc.definitions && typeof toolsSvc.definitions.keys === 'function') {
      for (const key of toolsSvc.definitions.keys()) out.add(String(key))
    }
  } catch {}
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev?.type === 'request/header' && Array.isArray(ev?.data?.header?.tools)) {
      for (const t of ev.data.header.tools) if (t?.name) out.add(String(t.name))
    }
  }
  return [...out].filter(Boolean).sort()
}

function normalizeEventRecords(result) {
  const records = Array.isArray(result?.records) ? result.records : (Array.isArray(result?.events) ? result.events : [])
  return records
    .map((r) => (r?.type === 'event' && r?.event ? r.event : r))
    .filter((ev) => ev && Number.isSafeInteger(ev.seq) && typeof ev.type === 'string')
}

async function readEventsSafe(ctx, sessionId, parentSessionId = undefined) {
  const live = ctx.sessions.get(sessionId)
  if (typeof ctx.sessionController?.events === 'function') {
    try {
      const address = parentSessionId
        ? { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
        : { kind: 'session', sessionId }
      const events = []
      let beforeSeq
      let hasMore = false
      for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
        const req = { address, maxMessages: 500 }
        if (beforeSeq !== undefined) req.beforeSeq = beforeSeq
        const result = await ctx.sessionController.events(req, AbortSignal.timeout(20_000))
        hasMore = Boolean(result?.hasMore)
        const entries = normalizeEventRecords(result)
        events.unshift(...entries)
        if (!hasMore || entries.length === 0) break
        const first = entries[0].seq
        if (beforeSeq !== undefined && first >= beforeSeq) break
        beforeSeq = first
      }
      return { events, source: 'sessionController.events', complete: !hasMore, error: null }
    } catch (err) {
      if (live && Array.isArray(live.events)) {
        return { events: live.events, source: 'live.events-fallback', complete: true, error: String(err?.message ?? err) }
      }
      return { events: [], source: 'unavailable', complete: false, error: String(err?.message ?? err) }
    }
  }
  if (live && Array.isArray(live.events)) {
    return { events: live.events, source: 'live.events', complete: true, error: null }
  }
  if (live && typeof live.getEvents === 'function') {
    try {
      const evs = await live.getEvents()
      if (Array.isArray(evs)) return { events: evs, source: 'live.getEvents', complete: true, error: null }
    } catch (err) {
      return { events: [], source: 'unavailable', complete: false, error: String(err?.message ?? err) }
    }
  }
  return { events: [], source: 'unavailable', complete: false, error: 'no event reader available' }
}

function extractTraceFromEvents(events) {
  const list = Array.isArray(events) ? events : []
  const permissionEvents = []
  const approvalEvents = []
  const toolCalls = []
  const toolResults = []
  const assistantTexts = []
  const userMessages = []
  const modelRefs = []
  const headerTools = new Set()
  for (const ev of list) {
    const type = ev?.type ?? null
    const seq = ev?.seq ?? null
    const data = ev?.data ?? {}
    if (type === 'permission/preset' || type === 'sandbox/mode' || type === 'approval/policy') {
      permissionEvents.push({ seq, type, data })
    }
    if (type === 'approval/asked' || type === 'approval/decided') {
      approvalEvents.push({ seq, type, data })
    }
    if (type === 'request/header') {
      if (data?.header?.config) modelRefs.push({ seq, type, config: data.header.config })
      if (Array.isArray(data?.header?.tools)) {
        for (const t of data.header.tools) if (t?.name) headerTools.add(String(t.name))
      }
    }
    if (type === 'request/context' || type === 'model/selected' || type === 'agent/model') {
      modelRefs.push({ seq, type, data })
    }
    if (type === 'user/message') {
      const text = textOfContent(data?.content ?? data?.message?.content)
      userMessages.push({ seq, text: preview(text, 600), rpcId: data?.source?.rpcId ?? null })
    }
    if (type === 'assistant/message') {
      const text = textOfContent(data?.message?.content ?? data?.content)
      if (text) assistantTexts.push({ seq, text })
      const content = Array.isArray(data?.message?.content) ? data.message.content : []
      for (const part of content) {
        if (part?.type === 'toolCall' || part?.type === 'tool_use' || part?.type === 'tool-call') {
          toolCalls.push({
            seq,
            source: 'assistant/message',
            id: part.id ?? part.callId ?? null,
            name: part.name ?? null,
            arguments: part.arguments ?? part.input ?? null,
          })
        }
      }
    }
    if (type === 'tool/call') {
      toolCalls.push({
        seq,
        source: 'tool/call',
        id: data?.callId ?? data?.id ?? null,
        name: data?.name ?? data?.toolName ?? null,
        arguments: data?.arguments ?? data?.args ?? data?.input ?? null,
      })
    }
    if (type === 'tool/result') {
      const msg = data?.message ?? data
      const rawText = textOfContent(msg?.content ?? data?.content)
      const text = rawText || String(data?.error ?? data?.result ?? '')
      const exitCode = parseExitCode(text)
      toolResults.push({
        seq,
        callId: msg?.toolCallId ?? data?.callId ?? data?.id ?? null,
        name: msg?.toolName ?? msg?.name ?? data?.name ?? null,
        isError: Boolean(data?.isError ?? msg?.isError),
        exitCode,
        sandboxDenied: /\[sandbox:\s*file access denied/i.test(text),
        permissionDenied: /\bEPERM\b|operation not permitted/i.test(text),
        text: preview(text, 4000),
        preview: preview(text, 800),
      })
    }
  }
  return {
    eventCount: list.length,
    eventTypes: [...new Set(list.map((e) => e?.type).filter(Boolean))],
    permissionEvents,
    approvalEvents,
    modelRefs,
    headerTools: [...headerTools].sort(),
    userMessages,
    toolCalls,
    toolResults,
    assistantTexts,
    finalAssistantText: assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1].text : '',
  }
}

async function listSessionsSafe(ctx) {
  try {
    const res = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
    const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : [])
    return items.map((item) => ({
      sessionId: item.sessionId ?? item.id ?? null,
      parentSessionId: item.parentSessionId ?? null,
      origin: item.origin ?? null,
      cwd: item.cwd ?? null,
      running: Boolean(item.running),
      agentPreset: item.agentPreset ?? null,
    }))
  } catch {
    return []
  }
}

async function waitIdle(ctx, sessionId, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let lastStatus = null
  while (Date.now() < deadline) {
    const agent = findAgent(ctx, sessionId)
    if (agent) {
      lastStatus = agent.status ?? null
      if (agent.status === 'idle') return { ok: true, status: agent.status, source: 'agent' }
    } else {
      const rows = await listSessionsSafe(ctx)
      const row = rows.find((r) => r.sessionId === sessionId)
      if (row) {
        lastStatus = row.running ? 'running' : 'idle'
        if (!row.running) return { ok: true, status: 'idle', source: 'sessionController' }
      }
    }
    await sleep(250)
  }
  return { ok: false, status: lastStatus ?? 'timeout', timedOut: true }
}

function collectDescendants(allRows, rootSessionId) {
  const childrenByParent = new Map()
  for (const row of allRows) {
    if (!row.parentSessionId) continue
    const list = childrenByParent.get(row.parentSessionId) ?? []
    list.push(row)
    childrenByParent.set(row.parentSessionId, list)
  }
  const visited = new Set([rootSessionId])
  const out = []
  const queue = [rootSessionId]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of childrenByParent.get(current) ?? []) {
      if (!child.sessionId || visited.has(child.sessionId)) continue
      visited.add(child.sessionId)
      out.push(child)
      queue.push(child.sessionId)
    }
  }
  return out
}

export async function apply(ctx, config = {}) {
  if (typeof config?.stateDir !== 'string' || config.stateDir === '') {
    throw new Error('hive-278-probe: config.stateDir is required')
  }
  const stateDir = config.stateDir
  const workspacePath = typeof config.workspacePath === 'string' && config.workspacePath !== '' ? fs.realpathSync(config.workspacePath) : process.cwd()
  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-probe-token'] !== controlToken) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/status') {
        const rows = await listSessionsSafe(ctx)
        const pp = ctx.get('permissionPresets')
        const adjudicationStoreSvc = ctx.get('adjudicationStore')
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          nodeVersion: process.version,
          dshHome: process.env.DSH_HOME ?? null,
          workspacePath,
          services: {
            sessionController: ctx.get('sessionController') !== undefined,
            sessions: ctx.get('sessions') !== undefined,
            tools: ctx.get('tools') !== undefined,
            permissionPresets: pp !== undefined,
            timeline: ctx.get('timeline') !== undefined,
            workspaceRegistry: ctx.get('workspaceRegistry') !== undefined,
            subagent: ctx.get('subagent') !== undefined,
            adjudicationStoreRegistered: adjudicationStoreSvc !== undefined,
          },
          permissionCatalog: pp ? { names: Array.isArray(pp.names) ? [...pp.names] : [], defaultPreset: pp.defaultPreset ?? null } : null,
          sessions: rows,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/session') {
        const body = await readJsonBody(req)
        const cwd = typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : workspacePath
        const createReq = { cwd }
        if (typeof body.agentPreset === 'string' && body.agentPreset !== '') {
          createReq.agentPreset = body.agentPreset
        }
        const created = await ctx.sessionController.create(createReq)
        const sessionId = created?.sessionId ?? created?.session?.id ?? null
        if (!sessionId) throw new Error('sessionController.create returned no sessionId')
        const permissionBefore = readPermissionInfo(ctx, sessionId)
        let permissionSetError = null
        let requestedPermission = null
        if (typeof body.permissionPreset === 'string' && body.permissionPreset !== '') {
          requestedPermission = body.permissionPreset
          const pp = ctx.get('permissionPresets')
          const live = ctx.sessions.get(sessionId)
          if (!pp || typeof pp.set !== 'function' || !live) {
            permissionSetError = 'permissionPresets.set or live session unavailable'
          } else {
            try {
              pp.set(live, requestedPermission)
            } catch (err) {
              permissionSetError = String(err?.message ?? err)
            }
          }
        }
        const permissionAfter = readPermissionInfo(ctx, sessionId)
        const agent = findAgent(ctx, sessionId)
        const live = ctx.sessions.get(sessionId)
        const toolsAvailable = listVisibleTools(ctx, agent)
        sendJson(res, 200, {
          ok: true,
          sessionId,
          cwd,
          header: live?.header ?? null,
          requestedPermission,
          permissionBefore,
          permissionAfter,
          permissionSetError,
          toolsAvailable,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/permission/check') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const before = readPermissionInfo(ctx, sessionId)
        let setError = null
        if (typeof body.setPreset === 'string' && body.setPreset !== '') {
          const pp = ctx.get('permissionPresets')
          const live = ctx.sessions.get(sessionId)
          if (!pp || typeof pp.set !== 'function' || !live) setError = 'permissionPresets.set or live session unavailable'
          else {
            try { pp.set(live, body.setPreset) } catch (err) { setError = String(err?.message ?? err) }
          }
        }
        const after = readPermissionInfo(ctx, sessionId)
        const evRead = await readEventsSafe(ctx, sessionId)
        const permissionEvents = evRead.events.filter((ev) => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(ev?.type)).map((ev) => ({ seq: ev.seq ?? null, type: ev.type, data: ev.data ?? {} }))
        sendJson(res, 200, { ok: true, sessionId, before, after, setError, eventsSource: evRead.source, eventsComplete: evRead.complete, eventsError: evRead.error, permissionEvents })
        return
      }

      if (req.method === 'GET' && url.pathname === '/tools') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const agent = sessionId ? findAgent(ctx, sessionId) : null
        const evRead = sessionId ? await readEventsSafe(ctx, sessionId) : { events: [] }
        sendJson(res, 200, { ok: true, sessionId: sessionId || null, tools: listVisibleTools(ctx, agent, evRead.events) })
        return
      }

      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const text = String(body.text ?? '')
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 180_000
        const requestId = typeof body.requestId === 'string' && body.requestId !== '' ? body.requestId : ('req-278-' + randomUUID())
        const result = await ctx.sessionController.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(timeoutMs))
        let idle = null
        if (body.waitIdle !== false) idle = await waitIdle(ctx, sessionId, timeoutMs)
        sendJson(res, 200, { ok: true, requestId, accepted: result?.accepted ?? null, idle })
        return
      }

      if (req.method === 'POST' && url.pathname === '/wait-idle') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 120_000
        sendJson(res, 200, await waitIdle(ctx, sessionId, timeoutMs))
        return
      }

      if (req.method === 'GET' && url.pathname === '/trace') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (!sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId is required' }); return }
        const allRows = await listSessionsSafe(ctx)
        const rootRow = allRows.find((r) => r.sessionId === sessionId) ?? null
        const rootRead = await readEventsSafe(ctx, sessionId)
        const rootLive = ctx.sessions.get(sessionId) ?? null
        const rootAgent = findAgent(ctx, sessionId)
        const descendants = collectDescendants(allRows, sessionId)
        const children = []
        for (const childRow of descendants) {
          const childRead = await readEventsSafe(ctx, childRow.sessionId, childRow.parentSessionId ?? sessionId)
          const childLive = ctx.sessions.get(childRow.sessionId) ?? null
          const childAgent = findAgent(ctx, childRow.sessionId)
          children.push({
            row: childRow,
            header: childLive?.header ?? null,
            permission: readPermissionInfo(ctx, childRow.sessionId),
            eventsMeta: { source: childRead.source, complete: childRead.complete, error: childRead.error },
            toolsAvailable: listVisibleTools(ctx, childAgent, childRead.events),
            trace: extractTraceFromEvents(childRead.events),
          })
        }
        sendJson(res, 200, {
          ok: true,
          sessionId,
          row: rootRow,
          header: rootLive?.header ?? null,
          permission: readPermissionInfo(ctx, sessionId),
          eventsMeta: { source: rootRead.source, complete: rootRead.complete, error: rootRead.error },
          toolsAvailable: listVisibleTools(ctx, rootAgent, rootRead.events),
          trace: extractTraceFromEvents(rootRead.events),
          children,
          allSessionCount: allRows.length,
        })
        return
      }

      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      ctx.logger?.warn?.(`hive-278-probe: ${err?.stack ?? err}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err?.message ?? err) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger?.info?.(`hive-278-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
