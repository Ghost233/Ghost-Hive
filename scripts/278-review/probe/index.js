// Ghost Hive #279/#280/#282 formal review drill control probe.
// Extends scripts/278/probe/ patterns with workspace-bound sessions, formal Hive
// registry setup/read routes (read-only inspection of stores), direct public tool
// execution for setup, and timestamp-preserving recursive parent->child traces.
// Contains NO hardcoded answers, NO mock defects, and NO daily config access.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)

async function sampleWorktreeReadOnly(worktreePath) {
  let canonicalPath = worktreePath
  try { canonicalPath = fs.realpathSync(worktreePath) } catch {}
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME ?? '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  try {
    const [statusOut, headOut] = await Promise.all([
      execFileAsync('git', ['status', '--short'], { cwd: canonicalPath, env: gitEnv, timeout: 10_000 }),
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: canonicalPath, env: gitEnv, timeout: 10_000 }),
    ])
    const dirty = String(statusOut.stdout ?? '').trim()
    const head = String(headOut.stdout ?? '').trim()
    return { worktreePath: canonicalPath, dirty, head, clean: dirty === '', readError: null }
  } catch (err) {
    return { worktreePath: canonicalPath, dirty: null, head: null, clean: false, readError: String(err?.message ?? err) }
  }
}

export const name = 'hive-278-review-probe'
export const inject = ['workspaceRegistry', 'sessionController', 'sessions', 'agents', 'commands', 'tools']

const MAX_BODY_BYTES = 512 * 1024
const MAX_EVENT_PAGES = 30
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
      try { resolve(JSON.parse(raw)) } catch (err) { reject(new Error('invalid JSON: ' + err.message)) }
    })
    req.on('error', reject)
  })
}

function readJsonIfExists(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? String(part.text ?? '') : ''))).join('')
}

function preview(value, limit = 4000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > limit ? text.slice(0, limit) + '…(+' + (text.length - limit) + ')' : text
}

function parseExitCode(text) {
  const m = String(text ?? '').match(/\[exit code:\s*(-?\d+)\]/)
  return m ? Number(m[1]) : null
}

function toMsTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function eventTimestampInfo(ev) {
  const candidates = [
    ['time', ev?.time],
    ['timestamp', ev?.timestamp],
    ['ts', ev?.ts],
    ['at', ev?.at],
    ['createdAt', ev?.createdAt],
    ['data.time', ev?.data?.time],
    ['data.timestamp', ev?.data?.timestamp],
    ['data.ts', ev?.data?.ts],
    ['data.at', ev?.data?.at],
  ]
  for (const [source, raw] of candidates) {
    if (raw === undefined || raw === null) continue
    const ms = toMsTimestamp(raw)
    if (ms !== null) return { ms, iso: new Date(ms).toISOString(), source }
  }
  return { ms: null, iso: null, source: null }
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
  const knobs = available && live ? pp.permissionState?.(live) : null
  const sandboxOverride = live ? ctx.get('sandboxPolicy')?.overrideOf?.(live) ?? null : null
  const approvalOverride = live ? ctx.get('approval')?.overrideOf?.(live) ?? null : null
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
    sandboxOverride,
    approvalOverride,
    permissionStateAvailable: Boolean(knobs),
    knobPreset: knobs?.preset ?? null,
    effectiveSandbox: knobs?.sandbox ?? sandboxOverride,
    effectiveApproval: knobs?.approval ?? approvalOverride,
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
      if (live && typeof live.snapshotEvents === 'function') {
        return { events: live.snapshotEvents(), source: 'live.snapshotEvents-fallback', complete: true, error: String(err?.message ?? err) }
      }
      if (live && Array.isArray(live.events)) {
        return { events: live.events, source: 'live.events-fallback', complete: true, error: String(err?.message ?? err) }
      }
      return { events: [], source: 'unavailable', complete: false, error: String(err?.message ?? err) }
    }
  }
  if (live && typeof live.snapshotEvents === 'function') {
    return { events: live.snapshotEvents(), source: 'live.snapshotEvents', complete: true, error: null }
  }
  return { events: [], source: 'unavailable', complete: false, error: 'no event reader available' }
}

function extractTraceFromEvents(events) {
  const list = Array.isArray(events) ? events : []
  const permissionEvents = []
  const approvalEvents = []
  const seedMarkers = []
  const toolCalls = []
  const toolResults = []
  const assistantTexts = []
  const userMessages = []
  const modelRefs = []
  const headerTools = new Set()
  const activityTimeline = []
  const sampleEventKeys = list.length > 0 ? Object.keys(list[0]).sort() : []
  let timestampSource = null

  for (const ev of list) {
    const type = ev?.type ?? null
    const seq = ev?.seq ?? null
    const data = ev?.data ?? {}
    const ts = eventTimestampInfo(ev)
    if (!timestampSource && ts.source) timestampSource = ts.source

    if (
      type === 'request/header'
      || type === 'assistant/message'
      || type === 'tool/call'
      || type === 'tool/result'
      || type === 'turn/start'
      || type === 'turn/end'
      || type === 'step/start'
      || type === 'step/end'
      || type === 'response/done'
      || /subagent|activation|child/i.test(String(type ?? ''))
    ) {
      activityTimeline.push({
        seq,
        type,
        tsMs: ts.ms,
        tsIso: ts.iso,
        toolName: type === 'tool/call' ? (data?.name ?? data?.toolName ?? null) : (type === 'tool/result' ? (data?.message?.toolName ?? data?.message?.name ?? data?.name ?? null) : null),
        callId: type === 'tool/call' ? (data?.callId ?? data?.id ?? null) : (type === 'tool/result' ? (data?.message?.toolCallId ?? data?.callId ?? data?.id ?? null) : null),
      })
    }

    if (type === 'permission/preset' || type === 'sandbox/mode' || type === 'approval/policy') {
      permissionEvents.push({ seq, type, tsMs: ts.ms, tsIso: ts.iso, data })
    }
    if (type === 'approval/asked' || type === 'approval/decided') {
      approvalEvents.push({ seq, type, tsMs: ts.ms, tsIso: ts.iso, data })
    }
    if (type === 'session/end-seed') {
      seedMarkers.push({ seq, tsMs: ts.ms, tsIso: ts.iso, inherited: data?.inherited === true })
    }
    if (type === 'request/header') {
      if (data?.header?.config) modelRefs.push({ seq, type, tsMs: ts.ms, config: data.header.config })
      if (Array.isArray(data?.header?.tools)) {
        for (const t of data.header.tools) if (t?.name) headerTools.add(String(t.name))
      }
    }
    if (type === 'request/context' || type === 'model/selected' || type === 'agent/model') {
      modelRefs.push({ seq, type, tsMs: ts.ms, data })
    }
    if (type === 'user/message') {
      const text = textOfContent(data?.content ?? data?.message?.content)
      userMessages.push({
        seq,
        tsMs: ts.ms,
        tsIso: ts.iso,
        sourceKind: data?.source?.kind ?? null,
        senderSessionId: data?.source?.senderSessionId ?? null,
        stopReason: data?.source?.stopReason ?? null,
        rpcId: data?.source?.rpcId ?? null,
        text: preview(text, 6000),
      })
    }
    if (type === 'assistant/message') {
      const text = textOfContent(data?.message?.content ?? data?.content)
      if (text) assistantTexts.push({ seq, tsMs: ts.ms, tsIso: ts.iso, text: preview(text, 12000) })
      const content = Array.isArray(data?.message?.content) ? data.message.content : []
      for (const part of content) {
        if (part?.type === 'toolCall' || part?.type === 'tool_use' || part?.type === 'tool-call') {
          toolCalls.push({
            seq,
            tsMs: ts.ms,
            tsIso: ts.iso,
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
        tsMs: ts.ms,
        tsIso: ts.iso,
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
        tsMs: ts.ms,
        tsIso: ts.iso,
        callId: msg?.toolCallId ?? data?.callId ?? data?.id ?? null,
        name: msg?.toolName ?? msg?.name ?? data?.name ?? null,
        isError: Boolean(data?.isError ?? msg?.isError),
        exitCode,
        sandboxDenied: /\[sandbox:\s*file access denied/i.test(text),
        permissionDenied: /\bEPERM\b|operation not permitted/i.test(text),
        text: preview(text, 8000),
        preview: preview(text, 1200),
      })
    }
  }
  return {
    eventCount: list.length,
    eventTypes: [...new Set(list.map((e) => e?.type).filter(Boolean))],
    sampleEventKeys,
    timestampSource,
    permissionEvents,
    approvalEvents,
    seedMarkers,
    modelRefs,
    headerTools: [...headerTools].sort(),
    userMessages,
    toolCalls,
    toolResults,
    assistantTexts,
    activityTimeline,
    finalAssistantText: assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1].text : '',
  }
}

async function listSessionsSafe(ctx) {
  try {
    const res = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
    const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : [])
    return items.map((item) => ({
      sessionId: item.sessionId ?? item.id ?? null,
      parentSessionId: item.parentSessionId ?? item.parentSession ?? null,
      origin: item.origin ?? null,
      isSeeded: typeof item.isSeeded === 'boolean' ? item.isSeeded : null,
      delegationDepth: Number.isSafeInteger(item.delegationDepth) ? item.delegationDepth : null,
      cwd: item.cwd ?? null,
      running: Boolean(item.running),
      agentPreset: item.agentPreset ?? null,
      createdAt: item.createdAt ?? null,
      updatedAt: item.updatedAt ?? null,
    }))
  } catch {
    return []
  }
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

function isSessionIdle(ctx, sessionId, rows) {
  const agent = findAgent(ctx, sessionId)
  if (agent) return { known: true, idle: agent.status === 'idle', status: agent.status ?? null, source: 'agent' }
  const row = rows.find((r) => r.sessionId === sessionId)
  if (row) return { known: true, idle: !row.running, status: row.running ? 'running' : 'idle', source: 'sessionController' }
  return { known: false, idle: false, status: 'unknown', source: 'none' }
}

async function waitIdle(ctx, sessionId, { timeoutMs = 300_000, includeDescendants = false, requireActivity = false, activityTimeoutMs = 60_000, stableMs = 1500 } = {}) {
  const startMs = Date.now()
  const deadline = startMs + timeoutMs
  let seenRunning = false
  let idleSince = null
  let lastStatus = null
  while (Date.now() < deadline) {
    const rows = await listSessionsSafe(ctx)
    const rootState = isSessionIdle(ctx, sessionId, rows)
    lastStatus = rootState.status
    const targets = includeDescendants
      ? [{ sessionId, ...rootState }, ...collectDescendants(rows, sessionId).map((r) => ({ sessionId: r.sessionId, ...isSessionIdle(ctx, r.sessionId, rows) }))]
      : [{ sessionId, ...rootState }]
    const anyRunning = targets.some((t) => t.known && !t.idle)
    const allIdle = targets.every((t) => t.known && t.idle)
    if (anyRunning) { seenRunning = true; idleSince = null }
    const waitedMs = Date.now() - startMs
    if (allIdle && (!requireActivity || seenRunning || waitedMs > activityTimeoutMs)) {
      if (idleSince === null) idleSince = Date.now()
      if (!includeDescendants || Date.now() - idleSince >= stableMs) {
        return { ok: true, status: 'idle', seenRunning, waitedMs, checkedCount: targets.length, targetIds: targets.map((t) => t.sessionId) }
      }
    } else {
      idleSince = null
    }
    await sleep(300)
  }
  return { ok: false, status: lastStatus ?? 'timeout', timedOut: true, seenRunning }
}

export async function apply(ctx, config = {}) {
  if (typeof config?.stateDir !== 'string' || config.stateDir === '') {
    throw new Error('hive-278-review-probe: config.stateDir is required')
  }
  const stateDir = config.stateDir
  const hivePluginDir = config.hivePluginDir
  const workspacePath = typeof config.workspacePath === 'string' && config.workspacePath !== '' ? fs.realpathSync(config.workspacePath) : process.cwd()
  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const { getHostEntry } = await import(pathToFileURL(path.join(hivePluginDir, 'lib/host-registry.js')).href)
  const { parseIssueReference } = await import(pathToFileURL(path.join(hivePluginDir, 'lib/github-issue.js')).href)
  // Strictly track sessions created by THIS probe instance so cleanup/close routes
  // can never touch daily sessions or escalate permissions.
  const probeCreatedSessions = new Map()
  const preSubmitWorktreeSamples = []

  ctx.on('tools/execute', async (call, next) => {
    if (call?.name !== 'hive_submit_review_round') return next()
    const entry = getHostEntry('dsh-ghost-hive')
    const reviewId = typeof call?.arguments?.reviewId === 'string' ? call.arguments.reviewId : null
    const review = reviewId ? entry?.reviewStore?.getById?.(reviewId) ?? null : null
    const wtPath = typeof review?.worktreePath === 'string' && review.worktreePath !== '' ? review.worktreePath : null
    const rootEvent = call.agent?.session?.snapshotEvents?.().findLast((ev) =>
      ev?.type === 'tool/call' && ev?.data?.callId === call.rootCallId && (ev?.data?.name === 'hive_submit_review_round' || (call.parent && ev?.data?.name === 'run_code')))
    const snap = wtPath
      ? await sampleWorktreeReadOnly(wtPath)
      : { worktreePath: null, dirty: null, head: null, clean: false, readError: 'review-worktree-unavailable' }
    const sample = {
      id: randomUUID(),
      reviewId,
      reviewerSessionId: call.agent?.id ?? null,
      rootCallId: call.rootCallId ?? null,
      callSeq: Number.isSafeInteger(rootEvent?.seq) ? rootEvent.seq : null,
      takenAt: new Date().toISOString(),
      ...snap,
      resultIsError: null,
      completedAt: null,
    }
    preSubmitWorktreeSamples.push(sample)
    try {
      const result = await next()
      sample.resultIsError = Boolean(result?.isError)
      sample.completedAt = new Date().toISOString()
      return result
    } catch (err) {
      sample.resultIsError = true
      sample.completedAt = new Date().toISOString()
      throw err
    }
  })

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
        const entry = getHostEntry('dsh-ghost-hive')
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          nodeVersion: process.version,
          dshHome: process.env.DSH_HOME ?? null,
          workspacePath,
          hiveMounted: Boolean(entry),
          services: {
            sessionController: ctx.get('sessionController') !== undefined,
            sessions: ctx.get('sessions') !== undefined,
            tools: ctx.get('tools') !== undefined,
            permissionPresets: pp !== undefined,
            workspaceRegistry: ctx.get('workspaceRegistry') !== undefined,
            subagents: ctx.get('subagents') !== undefined,
            subagent: ctx.get('subagent') !== undefined,
            adjudicationStoreRegistered: ctx.get('adjudicationStore') !== undefined,
          },
          permissionCatalog: pp ? { names: Array.isArray(pp.names) ? [...pp.names] : [], defaultPreset: pp.defaultPreset ?? null } : null,
          sessions: rows,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/create-workspace-session') {
        const body = await readJsonBody(req)
        const targetPath = fs.realpathSync(typeof body.workspacePath === 'string' && body.workspacePath !== '' ? body.workspacePath : workspacePath)
        const registry = ctx.workspaceRegistry
        const row = registry.list().find((item) => {
          const p = item.path ?? item.record?.path
          if (!p) return false
          try { return fs.realpathSync(p) === targetPath } catch { return p === targetPath }
        }) ?? await registry.create(targetPath)
        const createReq = { workspaceId: row.id }
        if (typeof body.agentPreset === 'string' && body.agentPreset !== '') createReq.agentPreset = body.agentPreset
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
            try { pp.set(live, requestedPermission) } catch (err) { permissionSetError = String(err?.message ?? err) }
          }
        }
        const permissionAfter = readPermissionInfo(ctx, sessionId)
        probeCreatedSessions.set(sessionId, {
          createdAt: new Date().toISOString(),
          workspaceId: row.id,
          roleHint: typeof body.roleHint === 'string' ? body.roleHint : null,
          requestedPermission,
        })
        const agent = findAgent(ctx, sessionId)
        const live = ctx.sessions.get(sessionId)
        sendJson(res, 200, {
          ok: true,
          sessionId,
          workspaceId: row.id,
          cwd: live?.header?.cwd ?? targetPath,
          header: live?.header ?? null,
          requestedPermission,
          permissionBefore,
          permissionAfter,
          permissionSetError,
          toolsAvailable: listVisibleTools(ctx, agent),
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/setup-space') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('Formal Hive plugin was not mounted')
        const space = entry.store.createSpace({ name: String(body.spaceName ?? '279 Review Drill Space'), multiRepoMode: false })
        entry.store.bindWorkspace({
          spaceId: space.id,
          workspace: { id: body.workspaceId, path: fs.realpathSync(body.workspacePath ?? workspacePath), title: String(body.title ?? 'notes-lib') },
          repoFacts: body.repoFacts,
        })
        entry.store.setManagerSession({ spaceId: space.id, sessionId: body.managerSessionId })
        const agent = ctx.agents.get(body.managerSessionId)
        if (!agent) throw new Error('manager agent not found')
        const out = await ctx.commands.execute(agent, '/hive-start-auth set global full', [], new AbortController().signal)
        sendJson(res, 200, { ok: true, spaceId: space.id, allowStartKind: out?.result?.kind ?? null })
        return
      }

      if (req.method === 'POST' && url.pathname === '/register-intake-fixture') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('Formal Hive plugin was not mounted')
        const space = entry.store.getSpace(String(body.spaceId))
        if (!space) throw new Error('Space not found: ' + body.spaceId)
        const issueInput = body.issue ?? {}
        const ref = parseIssueReference(String(issueInput.url ?? (issueInput.owner + '/' + issueInput.repo + '#' + issueInput.number)))
        const taken = entry.intakeStore.takeOver({
          space,
          ref,
          issue: {
            number: Number(issueInput.number ?? ref.number),
            title: String(issueInput.title ?? ''),
            body: String(issueInput.body ?? ''),
            url: ref.url,
            state: 'OPEN',
            labels: Array.isArray(issueInput.labels) ? issueInput.labels : [],
            updatedAt: '2026-12-29T08:00:00Z',
          },
          sessionId: String(body.managerSessionId),
          startRequested: body.startRequested === true,
        })
        sendJson(res, 200, { ok: true, intake: taken?.record ?? taken })
        return
      }

      if (req.method === 'POST' && url.pathname === '/close-probe-reviewer') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '').trim()
        if (!sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId is required' }); return }
        if (!probeCreatedSessions.has(sessionId)) {
          sendJson(res, 403, { ok: false, error: 'refusing to close session not created by this probe instance', sessionId })
          return
        }
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('Formal Hive plugin was not mounted')
        const meta = probeCreatedSessions.get(sessionId)
        const spaces = entry.store?.listSpaces?.({ includeArchived: true }) ?? []
        const isManagerOrOwner = spaces.some((s) => s?.managerSessionId === sessionId || (s?.businessRepos ?? []).some((r) => r?.owner?.sessionId === sessionId))
        const isExecutor = (entry.executionStore?.list?.() ?? []).some((e) => e?.sessionId === sessionId)
        if (isManagerOrOwner || isExecutor) {
          sendJson(res, 403, { ok: false, error: 'refusing to close manager, owner, or executor session via reviewer-close route', sessionId })
          return
        }
        const reviews = entry.reviewStore?.list?.() ?? []
        const matchedReviews = reviews.filter((r) => r?.reviewer?.sessionId === sessionId)
        if (matchedReviews.length === 0) {
          sendJson(res, 403, { ok: false, error: 'refusing to close session that is not registered as current reviewer on any review record', sessionId })
          return
        }
        const requestedReviewId = typeof body.reviewId === 'string' && body.reviewId.trim() !== '' ? body.reviewId.trim() : null
        const targetReview = requestedReviewId
          ? matchedReviews.find((r) => r?.id === requestedReviewId) ?? null
          : matchedReviews[0]
        if (!targetReview) {
          sendJson(res, 403, { ok: false, error: 'session is not the current reviewer for requested reviewId', sessionId, reviewId: requestedReviewId })
          return
        }
        const permBefore = readPermissionInfo(ctx, sessionId)
        if (permBefore.currentPreset !== 'read-only') {
          sendJson(res, 403, { ok: false, error: 'refusing to close reviewer session without read-only permission preset', sessionId, currentPreset: permBefore.currentPreset })
          return
        }
        if (typeof ctx.workspaceRegistry?.archiveSession !== 'function') {
          sendJson(res, 501, { ok: false, error: 'workspaceRegistry.archiveSession unavailable in host' })
          return
        }
        const eventsBefore = await readEventsSafe(ctx, sessionId)
        const roundsBefore = Array.isArray(targetReview.rounds) ? targetReview.rounds.length : null
        await ctx.workspaceRegistry.archiveSession(sessionId)
        const archivedIds = Array.isArray(ctx.workspaceRegistry.archivedSessionIds) ? ctx.workspaceRegistry.archivedSessionIds : []
        const liveAfter = ctx.sessions.get(sessionId) ?? null
        const reviewAfter = entry.reviewStore?.getById?.(targetReview.id) ?? null
        const eventsAfter = await readEventsSafe(ctx, sessionId)
        let inSessionListAfter = null
        let sessionStateAfter = null
        let sessionListError = null
        try {
          const listRes = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
          const items = Array.isArray(listRes?.items) ? listRes.items : (Array.isArray(listRes) ? listRes : null)
          if (items === null) {
            sessionListError = 'sessionController.list returned non-array payload'
          } else {
            const rowAfter = items.find((item) => (item?.sessionId ?? item?.id ?? null) === sessionId) ?? null
            inSessionListAfter = Boolean(rowAfter)
            sessionStateAfter = rowAfter ? (rowAfter.state ?? (rowAfter.running ? 'running' : 'idle')) : null
          }
        } catch (err) {
          sessionListError = String(err?.message ?? err)
        }
        const archived = archivedIds.includes(sessionId) || liveAfter?.archived === true
        sendJson(res, 200, {
          ok: true,
          sessionId,
          reviewId: targetReview.id,
          method: 'workspaceRegistry.archiveSession',
          archived,
          archivedIdsContains: archivedIds.includes(sessionId),
          liveArchived: liveAfter?.archived === true,
          liveClosed: liveAfter?.closed === true,
          inSessionListAfter,
          sessionStateAfter,
          sessionListError,
          eventCountBefore: eventsBefore.events.length,
          eventCountAfter: eventsAfter.events.length,
          eventsReadAfterError: eventsAfter.error,
          reviewRoundsBefore: roundsBefore,
          reviewRoundsAfter: Array.isArray(reviewAfter?.rounds) ? reviewAfter.rounds.length : null,
          permissionBefore: permBefore.currentPreset,
          roleHint: meta?.roleHint ?? null,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/register-execution-fixture') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('Formal Hive plugin was not mounted')
        const space = entry.store.getSpace(String(body.spaceId))
        if (!space) throw new Error('Space not found: ' + body.spaceId)
        const intake = entry.intakeStore.getTakeover({ repoKey: String(body.repoKey), number: Number(body.number) })
        if (!intake) throw new Error('Intake not found for ' + body.repoKey + '#' + body.number)
        const issueKey = intake.repoKey + '#' + intake.number
        const worktreePath = fs.realpathSync(String(body.worktreePath))
        const branch = String(body.branch)
        const baseCommit = String(body.baseCommit)
        const sessionId = String(body.sessionId)
        const workspaceId = body.workspaceId ? String(body.workspaceId) : null
        const nowIso = new Date().toISOString()
        const acquired = entry.executionStore.acquireSeat({
          space,
          intake,
          slot: {
            slotId: 'fixture-slot-' + randomUUID(),
            status: 'granted',
            issueKey,
            spaceId: space.id,
            resources: [],
          },
        })
        const updated = entry.executionStore.update(acquired.record.id, (rec) => {
          rec.worktreePath = worktreePath
          rec.branch = branch
          rec.baseCommit = baseCommit
          rec.sessionId = sessionId
          rec.originalSessionId = sessionId
          rec.sessions = [{ sessionId, openedAt: nowIso, reason: 'initial', replaces: null, verifiedAt: nowIso, workspaceId }]
          rec.status = 'settled'
          const seat = rec.seats.at(-1)
          if (seat) {
            seat.deliveryId = rec.dispatchId
            seat.status = 'released'
            seat.releasedAt = nowIso
            seat.releaseReason = 'settled:fixture-aligned'
            seat.releaseCount = 1
          }
        })
        sendJson(res, 200, { ok: true, execution: updated })
        return
      }

      if (req.method === 'POST' && url.pathname === '/direct-tool') {
        const body = await readJsonBody(req)
        const agent = findAgent(ctx, body.sessionId)
        if (!agent) { sendJson(res, 404, { ok: false, error: 'agent not found: ' + body.sessionId }); return }
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 60_000
        try {
          const batch = await ctx.tools.execute({
            calls: [{ id: 'direct-' + randomUUID(), name: String(body.toolName), arguments: body.args ?? {} }],
            signal: AbortSignal.timeout(timeoutMs),
            agent,
          })
          const first = batch?.results?.[0]?.result ?? null
          sendJson(res, 200, {
            ok: true,
            isError: Boolean(first?.isError),
            content: first?.content ?? null,
            value: first?.value ?? null,
            error: first?.error ?? null,
            thrown: false,
          })
        } catch (err) {
          sendJson(res, 200, { ok: true, isError: true, thrown: true, error: String(err?.message ?? err), code: err?.code ?? null })
        }
        return
      }

      if (req.method === 'GET' && url.pathname === '/hive-state') {
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('Formal Hive plugin was not mounted')
        const workRecFile = path.join(entry.stateDir, 'work-records.json')
        const workRecordsRaw = readJsonIfExists(workRecFile, null)
        const workRecords = workRecordsRaw === null
          ? null
          : (Array.isArray(workRecordsRaw?.records) ? workRecordsRaw.records : Object.values(workRecordsRaw?.records ?? {}))
        sendJson(res, 200, {
          ok: true,
          stateDir: entry.stateDir,
          intakes: entry.intakeStore?.listTakeovers?.() ?? null,
          executions: entry.executionStore?.list?.() ?? null,
          reviews: entry.reviewStore?.list?.() ?? null,
          adjudications: entry.adjudicationStore?.list?.() ?? null,
          worktrees: entry.worktreeStore?.list?.() ?? null,
          workRecords,
          preSubmitWorktreeSamples,
          lifecycle: typeof entry.lifecycle?.snapshot === 'function' ? entry.lifecycle.snapshot() : null,
          canAct: typeof entry.lifecycle?.canAct === 'function' ? entry.lifecycle.canAct() : null,
          capacity: entry.capacityService?.settings?.() ?? null,
          pool: readJsonIfExists(path.join(entry.stateDir, 'review-pool.json'), null),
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
        const permissionEvents = evRead.events
          .filter((ev) => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(ev?.type))
          .map((ev) => ({ seq: ev.seq ?? null, type: ev.type, tsMs: eventTimestampInfo(ev).ms, data: ev.data ?? {} }))
        sendJson(res, 200, { ok: true, sessionId, before, after, setError, eventsSource: evRead.source, eventsComplete: evRead.complete, eventsError: evRead.error, permissionEvents })
        return
      }

      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const text = String(body.text ?? '')
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 300_000
        const requestId = typeof body.requestId === 'string' && body.requestId !== '' ? body.requestId : ('req-279-' + randomUUID())
        const result = await ctx.sessionController.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(timeoutMs))
        let idle = null
        if (body.waitIdle !== false) {
          idle = await waitIdle(ctx, sessionId, { timeoutMs, includeDescendants: Boolean(body.includeDescendants), requireActivity: Boolean(body.requireActivity), activityTimeoutMs: Number.isFinite(body.activityTimeoutMs) ? body.activityTimeoutMs : 60_000 })
        }
        sendJson(res, 200, { ok: true, requestId, accepted: result?.accepted ?? null, idle })
        return
      }

      if (req.method === 'POST' && url.pathname === '/wait-idle') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 300_000
        sendJson(res, 200, await waitIdle(ctx, sessionId, {
          timeoutMs,
          includeDescendants: Boolean(body.includeDescendants),
          requireActivity: Boolean(body.requireActivity),
          activityTimeoutMs: Number.isFinite(body.activityTimeoutMs) ? body.activityTimeoutMs : 60_000,
          stableMs: Number.isFinite(body.stableMs) ? body.stableMs : 1500,
        }))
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
          const buildMeta = (liveObj, rowObj) => {
            const h = liveObj?.header ?? null
            return {
              isSeeded: typeof h?.isSeeded === 'boolean'
                ? h.isSeeded
                : (typeof rowObj?.isSeeded === 'boolean' ? rowObj.isSeeded : null),
              inheritedEventCount: Number.isSafeInteger(liveObj?.inheritedEventCount) ? liveObj.inheritedEventCount : null,
              origin: h?.origin ?? rowObj?.origin ?? null,
              parentSession: h?.parentSession ?? rowObj?.parentSessionId ?? null,
              delegationDepth: Number.isSafeInteger(h?.delegationDepth)
                ? h.delegationDepth
                : (Number.isSafeInteger(rowObj?.delegationDepth) ? rowObj.delegationDepth : null),
              agentPreset: h?.agentPreset ?? rowObj?.agentPreset ?? null,
            }
          }
          children.push({
            row: childRow,
            header: childLive?.header ?? null,
            sessionMeta: buildMeta(childLive, childRow),
            permission: readPermissionInfo(ctx, childRow.sessionId),
            eventsMeta: { source: childRead.source, complete: childRead.complete, error: childRead.error },
            toolsAvailable: listVisibleTools(ctx, childAgent, childRead.events),
            trace: extractTraceFromEvents(childRead.events),
          })
        }
        const rootHeader = rootLive?.header ?? null
        const rootMeta = {
          isSeeded: typeof rootHeader?.isSeeded === 'boolean'
            ? rootHeader.isSeeded
            : (typeof rootRow?.isSeeded === 'boolean' ? rootRow.isSeeded : null),
          inheritedEventCount: Number.isSafeInteger(rootLive?.inheritedEventCount) ? rootLive.inheritedEventCount : null,
          origin: rootHeader?.origin ?? rootRow?.origin ?? null,
          parentSession: rootHeader?.parentSession ?? rootRow?.parentSessionId ?? null,
          delegationDepth: Number.isSafeInteger(rootHeader?.delegationDepth)
            ? rootHeader.delegationDepth
            : (Number.isSafeInteger(rootRow?.delegationDepth) ? rootRow.delegationDepth : null),
          agentPreset: rootHeader?.agentPreset ?? rootRow?.agentPreset ?? null,
        }
        sendJson(res, 200, {
          ok: true,
          sessionId,
          row: rootRow,
          header: rootHeader,
          sessionMeta: rootMeta,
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
      ctx.logger?.warn?.('hive-278-review-probe: ' + (err?.stack ?? err))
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
      ctx.logger?.info?.('hive-278-review-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
