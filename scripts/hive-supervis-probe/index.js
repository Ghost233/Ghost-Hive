import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { buildManagedSupervisionTarget, supervisionRelationKey } from '../../plugin/dsh-ghost-hive/lib/supervision-session.js'

export const name = 'hive-supervis-probe'
export const inject = ['sessionController', 'sessions', 'agents', 'workspaceRegistry', 'permissionPresets']

const send = (res, status, value) => {
  const body = JSON.stringify(value) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
const bodyOf = req => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  req.on('data', chunk => { size += chunk.length; if (size > 128 * 1024) { reject(new Error('body too large')); req.destroy(); return } chunks.push(chunk) })
  req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); if (!raw) { resolve({}); return } try { resolve(JSON.parse(raw)) } catch (error) { reject(error) } })
  req.on('error', reject)
})

export async function apply(ctx, config = {}) {
  const stateDir = config.stateDir
  const token = config.controlToken
  const workspacePath = config.workspacePath
  if (typeof stateDir !== 'string' || stateDir === '' || typeof token !== 'string' || token.length < 16 || typeof workspacePath !== 'string') throw new Error('hive-supervis-probe: stateDir, workspacePath and a strong controlToken are required')
  const staggerTargets = Array.isArray(config.targets) ? config.targets : []
  const controller = ctx.get('sessionController')
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const registry = ctx.get('workspaceRegistry')
  const directRegistry = ctx.workspaceRegistry
  const pathOf = workspace => workspace?.path ?? (() => { try { return registry.environments.mainDirectory(workspace.defaultEnvironmentId) } catch { return null } })()
  const readAll = sessionId => readSessionEvents(controller, sessionId, AbortSignal.timeout(30000))
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== token) { send(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const hive = getHostEntry('dsh-ghost-hive')
        send(res, 200, { ok: true, pid: process.pid, hasSupervisionSessions: Boolean(hive?.supervisionSessions), hasDiagnosis: Boolean(hive?.diagnosis), sameRegistry: registry === directRegistry, getListCount: registry.list().length, directListCount: directRegistry?.list?.().length ?? null, workspaces: registry.list().map(w => ({ id: w.id, path: pathOf(w), keys: Object.keys(w), sessionIds: [...w.sessionIds], sessionIdsIsArray: Array.isArray(w.sessionIds) })) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prepare') {
        const input = await bodyOf(req)
        const targetDir = typeof input.path === 'string' && input.path !== '' ? input.path : workspacePath
        const number = Number.isSafeInteger(input.number) ? input.number : 115
        const anomaly = input.anomaly !== false
        const existing = registry.list().find(w => pathOf(w) === targetDir)
        const workspace = existing ?? await registry.create(targetDir, 'Synthetic supervision target ' + number)
        const created = await controller.create({ workspaceId: workspace.id })
        const targetId = created.sessionId
        await controller.rename({ sessionId: targetId, title: 'Synthetic executor history ' + number })
        const live = sessions.get(targetId)
        if (live === undefined) throw new Error('target session is not live')
        const existingEvents = await readAll(targetId)
        let seeded = false
        if (!existingEvents.some(event => event.type === 'turn/end')) {
          live.append([['turn/start', { turn: 1 }], ['turn/end', { turn: 1, reason: { kind: 'completed' } }]])
          seeded = true
        }
        const events = await readAll(targetId)
        const workspacePathReal = fs.realpathSync(targetDir)
        if (fs.realpathSync(pathOf(workspace)) !== workspacePathReal) throw new Error('registered workspace does not match synthetic target directory')
        const repoKey = 'github.com/synthetic/hive-115'
        const issueKey = repoKey + '#' + number
        const branch = 'synthetic/issue-' + number
        const baseCommit = '0'.repeat(40)
        const deliveries = anomaly
          ? [{ id: 'synthetic-delivery-1', sessionId: targetId, status: 'observed', endKind: 'completed', endSeq: events.at(-1)?.seq ?? null }]
          : [{ id: 'synthetic-delivery-active', sessionId: targetId, status: 'accepted', endKind: null, endSeq: null }]
        const store = getHostEntry('dsh-ghost-hive').store
        const space = store.listSpaces().find(item => item.name === 'Synthetic probe') ?? store.createSpace({ name: 'Synthetic probe' })
        const record = { id: 'synthetic-execution-' + number, spaceId: space.id, repoKey, number, issueKey, status: 'running', seats: [{ id: 'synthetic-seat', status: 'held' }], sessions: [{ sessionId: targetId, workspaceId: workspace.id }], sessionId: targetId, originalSessionId: targetId, worktreePath: workspacePathReal, branch, baseCommit, deliveries, tests: [], compaction: { count: 0 } }
        const intake = { id: 'synthetic-intake-' + number, spaceId: space.id, repoKey, number, url: 'https://example.invalid/synthetic/hive/issues/' + number, title: 'Deliver checkout total with an automated test', issueState: 'OPEN', bodyExcerpt: config.requirement ?? '', bodyTruncated: false }
        const worktree = { repoKey, number, path: workspacePathReal, branch, baseCommit, initialization: { status: 'done' } }
        const built = buildManagedSupervisionTarget({ record, intake, worktree, workspaceRegistry: registry })
        if (built.error || !built.target) throw new Error('real registered workspace rejected by managed target builder: ' + built.error)
        send(res, 200, { workspaceId: workspace.id, workspacePath: workspacePathReal, targetSessionId: targetId, seeded, events, task: { record, intake, worktree }, target: built.target })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prepare-stagger') {
        // Multiple independent synthetic active targets for issue #117. Each
        // has its own registered workspace, seeded native history and trusted
        // managed intake; the script never touches real Hive state.
        if (staggerTargets.length < 2) throw new Error('stagger probe needs at least two configured targets')
        const prepared = []
        for (const spec of staggerTargets) {
          const targetPath = spec.path
          if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || !fs.existsSync(targetPath)) throw new Error('invalid stagger target path')
          const existing = registry.list().find(w => pathOf(w) === targetPath)
          const workspace = existing ?? await registry.create(targetPath, 'Synthetic supervision target ' + spec.number)
          const created = await controller.create({ workspaceId: workspace.id })
          const targetId = created.sessionId
          await controller.rename({ sessionId: targetId, title: 'Synthetic executor history #' + spec.number })
          const live = sessions.get(targetId)
          if (live === undefined) throw new Error('target session is not live')
          const existingEvents = await readAll(targetId)
          let seeded = false
          if (!existingEvents.some(event => event.type === 'turn/end')) {
            live.append([['turn/start', { turn: 1 }], ['turn/end', { turn: 1, reason: { kind: 'completed' } }]])
            seeded = true
          }
          const events = await readAll(targetId)
          const workspacePathReal = fs.realpathSync(targetPath)
          if (fs.realpathSync(pathOf(workspace)) !== workspacePathReal) throw new Error('registered workspace does not match synthetic target directory')
          const repoKey = spec.repoKey
          const number = spec.number
          const issueKey = repoKey + '#' + number
          const branch = spec.branch
          const baseCommit = '0'.repeat(40)
          const issuedAt = new Date().toISOString()
          const deliveries = [{ id: 'synthetic-delivery-' + number, sessionId: targetId, status: 'accepted', endKind: null, endSeq: null }]
          const record = {
            id: 'synthetic-execution-' + number, spaceId: 'synthetic-space-' + number, repoKey, number, issueKey, dispatchId: 'synthetic-dispatch-' + number,
            status: 'active', seats: [{ id: 'synthetic-seat-' + number, slotId: 'synthetic-slot-' + number, status: 'held', deliveryId: 'synthetic-delivery-' + number, acquiredAt: issuedAt, resources: [] }],
            sessions: [{ sessionId: targetId, workspaceId: workspace.id, openedAt: issuedAt, reason: 'initial', replaces: null }], sessionId: targetId, originalSessionId: targetId,
            worktreePath: workspacePathReal, branch, baseCommit, deliveries, tests: [], compaction: { count: 0 },
          }
          const intake = { id: 'synthetic-intake-' + number, spaceId: 'synthetic-space-' + number, repoKey, number, url: 'https://example.invalid/synthetic/hive/issues/' + number, title: spec.title ?? ('Deliver checkout total #' + number), issueState: 'OPEN', bodyExcerpt: spec.requirement ?? '', bodyTruncated: false }
          const worktree = { repoKey, number, path: workspacePathReal, branch, baseCommit, initialization: { status: 'done' } }
          const built = buildManagedSupervisionTarget({ record, intake, worktree, workspaceRegistry: registry })
          if (built.error || !built.target) throw new Error('real registered workspace rejected by managed target builder: ' + built.error)
          prepared.push({ workspaceId: workspace.id, workspacePath: workspacePathReal, targetSessionId: targetId, seeded, events, task: { record, intake, worktree }, target: built.target })
        }
        send(res, 200, { targets: prepared })
        return
      }
      if (req.method === 'POST' && url.pathname === '/scan') {
        const input = await bodyOf(req)
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.supervision) { send(res, 503, { error: 'production supervision entry unavailable' }); return }
        if (!Array.isArray(input.tasks) || input.tasks.length === 0) throw new Error('tasks required')
        const scan = await hive.supervision.scan(input.origin === 'fallback' ? 'fallback' : 'manual', { tasks: input.tasks, ...(Number.isSafeInteger(input.now) ? { now: input.now } : {}) })
        const entries = hive.supervision.entries().map(entry => ({
          issueKey: entry.issueKey, enabled: entry.enabled, status: entry.status, lastCheckedAt: entry.lastCheckedAt, nextDueAt: entry.nextDueAt,
          checks: entry.checks.length,
        }))
        const settings = hive.supervision.settings
        const relationCount = Object.keys(hive.supervisionSessions?.store?.load?.()?.relations ?? {}).length
        send(res, 200, { scan, entries, supervisorRelationCount: relationCount, fallbackScheduled: hive.supervision.fallbackScheduled(), supervisionStatus: hive.supervision.status(), settings: { fallbackIntervalMs: settings.fallbackIntervalMs, concurrency: settings.concurrency } })
        return
      }
      if (req.method === 'POST' && url.pathname === '/pause-capacity') {
        const input = await bodyOf(req)
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.capacityService) { send(res, 503, { error: 'capacity service unavailable' }); return }
        const snapshot = input.paused === true ? hive.capacityService.pause() : await hive.capacityService.resume()
        send(res, 200, { paused: snapshot?.paused ?? hive.capacityService.settings()?.paused ?? null })
        return
      }
      if (req.method === 'GET' && url.pathname === '/diagnoses') {
        const hive = getHostEntry('dsh-ghost-hive')
        send(res, 200, { requests: hive?.diagnosis?.requests?.() ?? [] })
        return
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId')
        const events = await readAll(sessionId)
        const agent = agents.get(sessionId) ?? null
        send(res, 200, { sessionId, events, agentStatus: agent?.status ?? null, selection: agent?.model?.current?.() ?? null })
        return
      }
      if (req.method === 'POST' && url.pathname === '/observe') {
        const input = await bodyOf(req)
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.supervision || !hive?.supervisionSessions) { send(res, 503, { error: 'production supervision entry unavailable' }); return }
        if (!input.task?.record || !input.task?.intake || !input.task?.worktree) throw new Error('task with trusted intake and registered worktree required')
        if (input.options?.followUp === true) input.task.record.deliveries.push({ id: 'synthetic-delivery-2', sessionId: input.task.record.sessionId, status: 'observed', endKind: 'completed', endSeq: input.task.record.deliveries.at(-1)?.endSeq ?? null })
        // Exercise the normal production scan, never the observer directly. The
        // scan's native result is already the model output of that same entry.
        const scan = await hive.supervision.scan('manual', { tasks: [input.task] })
        const key = supervisionRelationKey({ role: 'executor', id: input.task.record.issueKey, path: input.task.worktree.path })
        const relation = hive.supervisionSessions.relation(key)
        // Return the normal scan summary unchanged. The native fields therein are
        // the evidence emitted by the same production entry, not a parallel call.
        send(res, 200, { ...scan, relation })
        return
      }
      if (req.method === 'POST' && url.pathname === '/inspection-history') {
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.hiveRemote) { send(res, 503, { error: 'hive remote unavailable' }); return }
        send(res, 200, hive.hiveRemote.inspectionHistory(await bodyOf(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/inspection-session') {
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.hiveRemote) { send(res, 503, { error: 'hive remote unavailable' }); return }
        send(res, 200, await hive.hiveRemote.inspectionSession(await bodyOf(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/append-inspection-history') {
        const hive = getHostEntry('dsh-ghost-hive')
        if (!hive?.supervision?.inspectionHistory) { send(res, 503, { error: 'inspection history unavailable' }); return }
        const input = await bodyOf(req)
        send(res, 200, { results: hive.supervision.inspectionHistory.appendMany(input.items ?? []) })
        return
      }
      if (req.method === 'GET' && url.pathname === '/inspection-file') {
        const hive = getHostEntry('dsh-ghost-hive')
        const file = hive?.supervision?.inspectionHistory?.filePath ?? null
        send(res, 200, { file, exists: Boolean(file && fs.existsSync(file)) })
        return
      }
      send(res, 404, { error: 'not-found' })
    } catch (error) { send(res, 500, { error: String(error?.message ?? error) }) }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const controlPath = path.join(stateDir, 'control.json')
  fs.writeFileSync(controlPath, JSON.stringify({ port, token, pid: process.pid }) + '\n', { mode: 0o600 })
  ctx.effect?.(() => () => { server.close(); try { fs.rmSync(controlPath, { force: true }) } catch {} }, 'hive-supervis-probe server')
}

export default { name, inject, apply }
