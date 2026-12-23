// Isolated loopback control probe for Ghost-Hive #89 copy A joint verification.
// Only drives real native Host services and existing production functions; never invents review status.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readSessionEvents, dispatchIssueExecution, syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { acknowledgeManualChanges } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
export const name = 'hive-joint89-probe'
export const inject = ['sessionController', 'workspaceRegistry']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function apply(ctx, config) {
  const stateDir = String(config?.stateDir ?? '')
  if (!stateDir) throw new Error('hive-joint89-probe: stateDir required')
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))

  async function ensureWorkspace(targetPath, title) {
    const real = fs.realpathSync(targetPath)
    const found = ctx.workspaceRegistry.list().find(w => { try { return fs.realpathSync(w.path) === real } catch { return false } })
    if (found) return found
    return ctx.workspaceRegistry.create(targetPath, title)
  }
  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }
  async function waitTurn(sessionId, before) {
    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
      const end = events.find(e => e.type === 'turn/end' && e.seq > before)
      const st = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (end && st.running === false) return { events, endSeq: end.seq }
      await sleep(250)
    }
    throw new Error('timeout waiting turn end for ' + sessionId)
  }

  const token = String(config.controlToken)
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== token) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/health') { sendJson(res, 200, { ok: true }); return }
      if (req.method === 'GET' && url.pathname === '/sessions') {
        const list = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
        sendJson(res, 200, { ok: true, items: (list.items ?? []).map(item => ({ sessionId: item.sessionId, cwd: item.cwd ?? null, running: item.running ?? false })) }); return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        const body = await readJsonBody(req)
        const homeWs = await ensureWorkspace(body.servicePath, 'joint89 service home')
        const otherWs = await ensureWorkspace(body.otherPath, 'joint89 other home')
        const main = await ctx.sessionController.create({ workspaceId: homeWs.id })
        const out = { mainSessionId: main.sessionId, homeWorkspaceId: homeWs.id, businessWorkspaceId: otherWs.id, sessions: {} }
        for (const item of body.worktrees ?? []) {
          const ws = await ensureWorkspace(item.path, item.title ?? 'issue worktree')
          const s = await ctx.sessionController.create({ workspaceId: ws.id })
          out.sessions[String(item.key)] = { sessionId: s.sessionId, workspaceId: ws.id }
        }
        sendJson(res, 200, { ok: true, ...out }); return
      }
      if (req.method === 'POST' && url.pathname === '/dispatch') {
        const body = await readJsonBody(req)
        const store = openHiveStore(path.join(stateDir, 'spaces.json'))
        const space = store.getSpace(body.spaceId)
        const repo = allSpaceRepos(space).find(r => repositoryKey(r) === body.repoKey)
        if (!space || !repo) throw new Error('space/repo not found for ' + body.repoKey)
        const scope = { ...space, repo }
        const intake = intakeStore.getTakeover({ repoKey: body.repoKey, number: body.number })
        if (!intake) throw new Error('intake missing for ' + body.repoKey + '#' + body.number)
        const slot = { slotId: body.slotId, status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number }
        const record = await dispatchIssueExecution({
          space: scope, intake, slot,
          worktreeStore, iterationStore, executionStore,
          sessionController: ctx.sessionController,
          workspaceRegistry: ctx.workspaceRegistry,
          agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') ?? null,
          deliveryId: body.deliveryId, instruction: body.instruction ?? '执行当前工单验收。',
          signal: AbortSignal.timeout(180_000),
        })
        sendJson(res, 200, { ok: true, record }); return
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const body = await readJsonBody(req)
        const cur = executionStore.getByIssue(body.repoKey, body.number)
        if (!cur) throw new Error('no execution for ' + body.repoKey + '#' + body.number)
        await syncExecution({ executionStore, executionId: cur.id, sessionController: ctx.sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') ?? null, signal: AbortSignal.timeout(60_000) })
        const next = executionStore.getByIssue(body.repoKey, body.number)
        sendJson(res, 200, { ok: true, status: next.status, seat: next.seats.at(-1)?.status ?? null, deliveryStatus: next.deliveries.at(-1)?.status ?? null, sessionId: next.sessionId, originalSessionId: next.originalSessionId, deliveries: next.deliveries.map(d => ({ id: d.id, status: d.status })) }); return
      }
      if (req.method === 'POST' && url.pathname === '/diagnostics') {
        const body = await readJsonBody(req)
        const svc = ctx.get('hiveDiagnostics') ?? ctx.hiveDiagnostics
        if (!svc) throw new Error('hiveDiagnostics service not found in Host context')
        if (body.mode === 'snapshot') sendJson(res, 200, { ok: true, result: await svc.diagnostics() })
        else if (body.mode === 'recheck') sendJson(res, 200, { ok: true, result: await svc.recheck(body.key, body.fingerprint, body.deliveryId ?? undefined) })
        else if (body.mode === 'retryPlan') sendJson(res, 200, { ok: true, result: await svc.retryPlan(body.key, body.fingerprint, body.deliveryId ?? undefined) })
        else throw new Error('unknown diagnostics mode ' + body.mode)
        return
      }
      if (req.method === 'POST' && url.pathname === '/acknowledge') {
        const body = await readJsonBody(req)
        const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
        const out = await acknowledgeManualChanges({ reviewStore, reviewId: body.reviewId, exec: execFileAsync, notify: null })
        sendJson(res, 200, { ok: true, kind: out.kind ?? null, reverification: Boolean(out.reverification), cleared: Boolean(out.cleared), paused: Boolean(out.paused), resumed: Boolean(out.resumed), preserved: Boolean(out.preserved), unchanged: Boolean(out.unchanged), recordStatus: out.record.status, reverificationRecord: out.record.reverification ?? null, manualChangesCount: out.record.manualChanges.length }); return
      }
      if (req.method === 'POST' && url.pathname === '/prepare-worktree') {
        const body = await readJsonBody(req)
        try {
          const store = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
          const spStore = openHiveStore(path.join(stateDir, 'spaces.json'))
          const space = spStore.getSpace(body.spaceId)
          const repo = allSpaceRepos(space).find(r => repositoryKey(r) === body.repoKey)
          const intake = openIntakeStore(path.join(stateDir, 'intakes.json')).getTakeover({ repoKey: body.repoKey, number: body.number })
          const slot = { slotId: body.slotId ?? 'slot-prepare-test', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number }
          const result = await prepareIssueWorktree({ space: { ...space, repo }, intake, slot, store, iterationStore, allowRecovery: body.allowRecovery === true, signal: undefined })
          sendJson(res, 200, { ok: true, result: { id: result.record.id, path: result.record.path, created: result.created } })
        } catch (error) {
          sendJson(res, 200, { ok: false, code: error?.code ?? 'ERROR', message: String(error?.message ?? error), evidence: error?.evidence ?? null })
        }
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId)
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 'joint89-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text) }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurn(sessionId, before)
        const toolEvents = turn.events.filter(e => e.seq > before && ['tool/call', 'tool/result', 'tool/error'].includes(e.type)).map(e => ({ type: e.type, seq: e.seq, isError: e.data?.isError ?? null, data: JSON.stringify(e.data ?? {}).slice(0, 8000) }))
        const userEvent = turn.events.find(e => e.type === 'user/message' && e.seq > before && e.data?.source?.kind === 'user')
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, userSeq: userEvent?.seq ?? null, toolEvents }); return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.stack ?? error).slice(0, 3000) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(stateDir, 'joint-control.json'), JSON.stringify({ port: address.port, token }) + '\n')
  })
  return () => { try { server.close() } catch {} }
}
