// Ghost Hive T61a (#88) joint verification probe (isolated Host only).
// Drives the REAL production hiveDiagnostics service instance methods, native
// user turns, production dispatchIssueExecution/syncExecution model-limit
// pipeline, and production offline store/gates. Never touches daily profiles.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readSessionEvents, dispatchIssueExecution, syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { modelLimitEvidenceOf, planModelLimitWait, sharedModelLimitGate } from '../../plugin/dsh-ghost-hive/lib/model-limits.js'
import { classifyResume } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { beginOfflineWork, gateOfflineAction, reconcileReconnect } from '../../plugin/dsh-ghost-hive/lib/offline.js'
import { openOfflineStore } from '../../plugin/dsh-ghost-hive/lib/offline-store.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-service-receipt-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function sha256File(file) { return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'missing' }

function sendJson(res, status, value) {
  const body = JSON.stringify(value ?? null, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => { try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}
function gitOut(cwd, args) {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim() } catch { return null }
}

function findDiagService(ctx) {
  const tried = []
  for (const key of ['hiveDiagnostics', 'hive/diagnostics', 'hiveDiagnosticsService']) {
    let candidate = null
    try { candidate = ctx.get(key) } catch { /* ignore */ }
    if (!candidate) { try { candidate = ctx[key] } catch { /* ignore */ } }
    tried.push(key)
    if (candidate && typeof candidate.diagnostics === 'function' && typeof candidate.recheck === 'function' && typeof candidate.retryPlan === 'function') {
      return { service: candidate, foundVia: key }
    }
  }
  // Fallback: scan enumerable own properties of Cordis context for the service shape.
  for (const key of Object.getOwnPropertyNames(ctx)) {
    let v = null
    try { v = ctx[key] } catch { continue }
    if (v && typeof v.diagnostics === 'function' && typeof v.recheck === 'function' && typeof v.retryPlan === 'function') {
      return { service: v, foundVia: 'prop:' + key }
    }
  }
  return { service: null, foundVia: null, tried }
}

export function apply(ctx, config) {
  const stateDir = String(config?.stateDir ?? '')
  const homeWorkspacePath = String(config?.homeWorkspacePath ?? '')
  const extraWorkspaces = Array.isArray(config?.extraWorkspaces) ? config.extraWorkspaces : []
  if (!stateDir || !homeWorkspacePath) throw new Error('hive-service-receipt-probe: stateDir and homeWorkspacePath required')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(stateDir, 'host.pid'), String(process.pid) + '\n')
  let cachedOfflineStore = null
  const offlineStore = () => {
    const entry = getHostEntry('dsh-ghost-hive')
    const live = entry?.capacityService?.offline?.store
    if (live && typeof live.getByIssue === 'function') return live
    if (!cachedOfflineStore) cachedOfflineStore = openOfflineStore(path.join(stateDir, 'offline.json'))
    return cachedOfflineStore
  }
  const armedFile = path.join(stateDir, 'armed.json')

  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }
  async function waitTurnEnd(sessionId, afterSeq, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
      const end = events.findLast(event => event.type === 'turn/end' && event.seq > afterSeq)
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (end && state.running === false) return { endSeq: end.seq, events, endReason: end.data?.reason ?? null }
      await sleep(300)
    }
    throw new Error('timeout waiting for turn end in ' + sessionId)
  }
  function mlView(spaceId, repoKey, number, body = {}) {
    const entry = getHostEntry('dsh-ghost-hive')
    const record = entry?.executionStore?.getByIssue(repoKey, number) ?? null
    if (!record) return { record: null, evidence: null, error: 'no execution record for ' + repoKey + '#' + number }
    const nowMs = Number.isFinite(body.now) ? body.now : Date.now()
    const evidence = modelLimitEvidenceOf(record)
    const limitAtMs = Date.parse(evidence?.at ?? '')
    const wait = planModelLimitWait(evidence, { now: nowMs, at: Number.isNaN(limitAtMs) ? null : limitAtMs })
    const intakeRecord = entry.intakeStore.getTakeover({ repoKey, number })
    const resume = classifyResume({ record, intake: intakeRecord ? { ...intakeRecord, issueState: 'OPEN' } : null, evidence: { issueState: 'OPEN' } })
    const records = entry.executionStore.list().filter(r => r.spaceId === spaceId)
    const sharedForA = body.providerA ? sharedModelLimitGate({ records, spaceId, provider: body.providerA, now: nowMs, verifiedProviders: () => true }) : null
    const sharedForB = body.providerB ? sharedModelLimitGate({ records, spaceId, provider: body.providerB, now: nowMs, verifiedProviders: () => true }) : null
    return { record, intakeModel: intakeRecord?.startIntent?.model ?? intakeRecord?.model ?? null, deliveriesSummary: (record.deliveries ?? []).map(d => ({ id: d.id, status: d.status, endKind: d.endKind ?? null, provider: d.provider ?? null, model: d.model ?? null, modelFailureClass: d.modelFailure?.class ?? null, retryAfterSeconds: d.modelFailure?.retryAfterSeconds ?? null, hasEndError: Boolean(d.endError) })), evidence, wait, resume, sharedForA, sharedForB, nowMs }
  }

  const controlToken = crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const sessions = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, running: item.running }))
        const workspaces = ctx.workspaceRegistry.list().map(item => ({ id: item.id, path: item.path, sessionIds: item.sessionIds ?? [] }))
        const diag = findDiagService(ctx)
        sendJson(res, 200, { ok: true, pid: process.pid, sessions, workspaces, diagReady: Boolean(diag.service), diagFoundVia: diag.foundVia, hostEntryReady: Boolean(getHostEntry('dsh-ghost-hive')) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        if (fs.existsSync(armedFile)) {
          const saved = JSON.parse(fs.readFileSync(armedFile, 'utf8'))
          const wsList = ctx.workspaceRegistry.list()
          if (wsList.some(w => w.id === saved.homeWorkspaceId) && wsList.some(w => w.id === saved.mlWorkspaceId) && wsList.some(w => w.id === saved.offWorkspaceId)) {
            sendJson(res, 200, { ok: true, reused: true, ...saved })
            return
          }
        }
        const homeWs = await ctx.workspaceRegistry.create(homeWorkspacePath, 't88 joint home A')
        const bItem = extraWorkspaces.find(item => item.key === 'B')
        const mlItem = extraWorkspaces.find(item => item.key === 'ML')
        const offItem = extraWorkspaces.find(item => item.key === 'OFF')
        const bWs = await ctx.workspaceRegistry.create(String(bItem.path), 't88 B untouched checkout')
        const mlWs = await ctx.workspaceRegistry.create(String(mlItem.path), 't88 ML local checkout')
        const offWs = await ctx.workspaceRegistry.create(String(offItem.path), 't88 offline local checkout')
        const session = await ctx.sessionController.create({ workspaceId: homeWs.id })
        const mlSession = await ctx.sessionController.create({ workspaceId: mlWs.id })
        const armed = { mainSessionId: session.sessionId, homeWorkspaceId: homeWs.id, homeWorkspacePath: homeWs.path, bWorkspaceId: bWs.id, bWorkspacePath: bWs.path, mlWorkspaceId: mlWs.id, mlWorkspacePath: mlWs.path, mlManagerSessionId: mlSession.sessionId, offWorkspaceId: offWs.id, offWorkspacePath: offWs.path, hostPid: process.pid }
        fs.writeFileSync(armedFile, JSON.stringify(armed, null, 2) + '\n')
        sendJson(res, 200, { ok: true, reused: false, ...armed })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId ?? '')
        const text = String(body.text ?? '')
        const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 180_000, 5_000), 300_000)
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 't88-turn-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurnEnd(sessionId, before, timeoutMs)
        const userEvent = turn.events.find(event => event.type === 'user/message' && event.seq > before && event.data?.role === 'user' && event.data?.source?.kind === 'user')
        const toolEvents = turn.events
          .filter(event => event.seq > before && (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'tool/error'))
          .map(event => {
            const d = event.data ?? {}
            let parsed = null
            try { parsed = d.arguments ? JSON.parse(d.arguments) : null } catch { parsed = d.arguments ?? null }
            return { type: event.type, seq: event.seq, name: d.name ?? null, arguments: parsed, isError: d.isError ?? null, callId: d.callId ?? d.toolCallId ?? null, raw: JSON.stringify(d).slice(0, 1600) }
          })
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, endReason: turn.endReason, userEvent: userEvent ? { seq: userEvent.seq, time: userEvent.time ?? null } : null, toolEvents })
        return
      }
      if (req.method === 'POST' && url.pathname === '/diag') {
        const body = await readJsonBody(req)
        const diag = findDiagService(ctx)
        if (!diag.service) { sendJson(res, 503, { error: 'production hiveDiagnostics instance not found', tried: diag.tried }); return }
        // Delivery-critical stores only: the supervision service writes its own
        // status/lastError timestamps on ambient ticks, which must not be attributed
        // to the strictly read-only diagnostics entries. Supervision hashes are
        // reported separately for the record.
        const watched = ['main-settles.json', 'executions.json', 'spaces.json', 'intakes.json'].map(f => path.join(stateDir, f))
        const supervisionFile = path.join(stateDir, 'supervision.json')
        const supervisionBefore = sha256File(supervisionFile)
        const before = watched.map(f => sha256File(f))
        let result
        if (body.op === 'snapshot') result = await diag.service.diagnostics()
        else if (body.op === 'recheck') result = await diag.service.recheck(String(body.key ?? ''), body.fingerprint ?? null, body.deliveryId ?? null)
        else if (body.op === 'retryPlan') result = await diag.service.retryPlan(String(body.key ?? ''), body.fingerprint ?? null, body.deliveryId ?? null)
        else { sendJson(res, 400, { error: 'unknown diag op' }); return }
        const after = watched.map(f => sha256File(f))
        sendJson(res, 200, { result, foundVia: diag.foundVia, storesUnchanged: JSON.stringify(before) === JSON.stringify(after), hashesBefore: before, hashesAfter: after, supervisionHashes: [supervisionBefore, sha256File(supervisionFile)] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/model-dispatch') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        if (!entry) throw new Error('production host entry missing')
        const space = entry.store.getSpace(String(body.spaceId))
        const repoKey = String(body.repoKey)
        const number = Number(body.number)
        const repoBinding = allSpaceRepos(space).find(item => repositoryKey(item) === repoKey)
        if (!space || !repoBinding) throw new Error('model-limit space/repo binding missing')
        let intake = entry.intakeStore.getTakeover({ repoKey, number })
        if (!intake || body.freshTakeover === true) {
          const parts = repoKey.split('/')
          const ref = { host: parts[0], owner: parts[1], repo: parts[2], number, repoKey, key: repoKey + '#' + number, url: 'https://github.com/' + parts[1] + '/' + parts[2] + '/issues/' + number }
          entry.intakeStore.takeOver({
            space, ref,
            issue: { url: ref.url, title: body.issueTitle ?? ('T88 model-limit joint #' + number), state: 'OPEN', labels: [], bodyExcerpt: body.issueBodyExcerpt ?? '## 验收标准\n\n- [ ] 核心实现', bodyTruncated: false },
            sessionId: String(body.managerSessionId),
            model: { provider: String(body.provider), model: String(body.model) },
            startRequested: true, queue: { ready: true, blockers: [] },
          })
          intake = entry.intakeStore.getTakeover({ repoKey, number })
        }
        const deliveryId = 'ml-d-' + number + '-' + crypto.randomBytes(4).toString('hex')
        const slot = { status: 'granted', slotId: 'slot-joint-' + number + '-' + Date.now(), issueKey: repoKey + '#' + number, spaceId: space.id, resources: [] }
        await ctx.get('agentDefaultModel').saveSelection({ provider: String(body.provider), model: String(body.model) })
        let dispatchError = null
        let dispatchSummary = null
        try {
          const res = await dispatchIssueExecution({
            space: { ...space, repo: repoBinding },
            intake,
            slot,
            worktreeStore: entry.worktreeStore,
            executionStore: entry.executionStore,
            sessionController: ctx.sessionController,
            workspaceRegistry: ctx.workspaceRegistry,
            agents: ctx.get('agents'),
            subagents: ctx.get('subagents'),
            jobs: ctx.get('jobs') ?? null,
            deliveryId,
            instruction: '',
            env: process.env,
          })
          dispatchSummary = { keys: Object.keys(res ?? {}), sessionId: res?.sessionId ?? null, ok: res?.ok ?? null }
        } catch (error) {
          dispatchError = String(error?.message ?? error).slice(0, 600)
        }
        // dispatchIssueExecution queues the native prompt and syncs once immediately;
        // drive production syncExecution until this delivery's native round ends.
        const deadline = Date.now() + 120_000
        while (Date.now() < deadline) {
          const cur = entry.executionStore.getByIssue(repoKey, number)
          if (cur) {
            await syncExecution({ executionStore: entry.executionStore, executionId: cur.id, sessionController: ctx.sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') ?? null }).catch(() => null)
            const fresh = entry.executionStore.getByIssue(repoKey, number)
            const del = fresh?.deliveries?.find(d => d.id === deliveryId)
            if (del && del.endKind !== null && del.endKind !== undefined) break
          }
          await sleep(500)
        }
        sendJson(res, 200, { ...mlView(space.id, repoKey, number, body), deliveryId, dispatchError, dispatchSummary })
        return
      }
      if (req.method === 'POST' && url.pathname === '/default-model') {
        const body = await readJsonBody(req)
        await ctx.get('agentDefaultModel').saveSelection({ provider: String(body.provider), model: String(body.model) })
        sendJson(res, 200, { ok: true, provider: String(body.provider), model: String(body.model) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/manual-gate') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        const repoKey = String(body.repoKey), number = Number(body.number)
        if (body.active === undefined) {
          const cur = entry.executionStore.getByIssue(repoKey, number)
          sendJson(res, 200, { exists: Boolean(cur), id: cur?.id ?? null, manualGate: cur?.manualGate ?? null })
          return
        }
        const active = body.active === true
        let rec = entry.executionStore.getByIssue(repoKey, number)
        if (!rec) {
          const space = entry.store.getSpace(String(body.spaceId))
          const intake = entry.intakeStore.getTakeover({ repoKey, number })
          if (!space || !intake) throw new Error('manual-gate fixture needs bound space and intake for ' + repoKey + '#' + number)
          const created = entry.executionStore.acquireSeat({ space, intake, slot: { status: 'granted', slotId: 'manual-gate-' + number + '-' + Date.now(), issueKey: repoKey + '#' + number, spaceId: space.id, resources: [] } })
          rec = created.record ?? created
        }
        entry.executionStore.update(rec.id, next => {
          next.manualGate = active
            ? { active: true, reason: 'stopped', untilSeq: null, updatedAt: new Date().toISOString() }
            : { ...(next.manualGate ?? { reason: 'stopped', untilSeq: null }), active: false, updatedAt: new Date().toISOString() }
        })
        const after = entry.executionStore.getByIssue(repoKey, number)
        sendJson(res, 200, { exists: true, id: after.id, manualGate: after.manualGate ?? null })
        return
      }
      if (req.method === 'POST' && url.pathname === '/model-inspect') {
        const body = await readJsonBody(req)
        sendJson(res, 200, mlView(String(body.spaceId), String(body.repoKey), Number(body.number), body))
        return
      }
      if (req.method === 'POST' && url.pathname === '/offline-begin') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        const repoKey = String(body.repoKey), number = Number(body.number)
        const intake = entry.intakeStore.getTakeover({ repoKey, number })
        const execution = entry.executionStore.getByIssue(repoKey, number)
        const wtPath = execution?.worktreePath || body.worktreePath
        const worktree = { available: true, path: wtPath, branch: gitOut(wtPath, ['branch', '--show-current']), head: gitOut(wtPath, ['rev-parse', 'HEAD']), uncommitted: [] }
        const result = beginOfflineWork({ store: offlineStore(), intake, execution: execution ? { ...execution, branch: worktree.branch } : execution, worktree, receipts: [], reason: 'github-transport-unavailable' })
        sendJson(res, 200, { ...result, episodeAfter: offlineStore().getByIssue(repoKey, number) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/offline-gate') {
        const body = await readJsonBody(req)
        const episode = offlineStore().getByIssue(String(body.repoKey), Number(body.number))
        const decisions = (Array.isArray(body.actions) ? body.actions : []).map(action => ({ action, decision: gateOfflineAction(episode, action) }))
        sendJson(res, 200, { state: episode?.state ?? 'missing', decisions, episode })
        return
      }
      if (req.method === 'POST' && url.pathname === '/offline-reconcile') {
        const body = await readJsonBody(req)
        const entry = getHostEntry('dsh-ghost-hive')
        const repoKey = String(body.repoKey), number = Number(body.number)
        const store = offlineStore()
        const episode = store.getByIssue(repoKey, number)
        if (!episode) { sendJson(res, 404, { error: 'offline episode not found' }); return }
        const intake = entry.intakeStore.getTakeover({ repoKey, number })
        const wtPath = episode.worktree.path
        const local = { available: true, path: wtPath, branch: gitOut(wtPath, ['branch', '--show-current']), head: gitOut(wtPath, ['rev-parse', 'HEAD']), uncommitted: gitOut(wtPath, ['status', '--porcelain'])?.split('\n').filter(Boolean) ?? [] }
        const remote = body.remoteIssue ? { available: true, issue: body.remoteIssue } : { available: false }
        const report = reconcileReconnect({ episode, remote, local, intake, receipts: episode.receipts ?? [] })
        const updated = store.recordReconnect(episode.id, report)
        sendJson(res, 200, { report, episodeAfter: updated })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-service-receipt-probe: ' + (error?.stack ?? error))
      sendJson(res, 500, { error: String(error?.message ?? error).slice(0, 1500) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: server.address().port, token: controlToken }) + '\n', { mode: 0o600 })
  })
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { server.close() } catch { /* ignore */ } })
}
