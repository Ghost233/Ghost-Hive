// Ghost Hive T22 manual-respect probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server, fixture records, a real git
// "executor work" endpoint and user-simulation endpoints (ask / continue / stop
// / manual dispatch / release seat / enqueue stale instruction). Spaces, sessions,
// turns, the production capacity service (settle listener + resume screener +
// final verify + default dispatch), the T22 manual gate, queue withdrawal and
// persistence are the real native DSH / Hive production code.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'

export const name = 'hive-manual-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024
const ISSUES = [7, 8, 9, 10, 11]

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
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error('invalid JSON: ' + error.message)) }
    })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'controlToken']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-manual-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  const issueBody = [
    '## 验收标准',
    '',
    '- [x] 环境准备',
    '- [ ] 核心实现',
    '- [ ] 回归验证',
  ].join('\n')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const now = new Date().toISOString()
  const binding = {
    workspaceId: 'ws-manual-main',
    workspaceTitle: 'manual main checkout',
    workspacePath,
    repoName: repo,
    displayName: repo,
    remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'probe', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    owner: { id: 'owner-manual', role: 'repo-owner', displayName: 'Manual Owner', createdAt: now, sessionId: null },
    boundAt: now,
  }
  const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Manual Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
  fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })

  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const space = spaceStore.getSpace(config.spaceId)

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 800) log.shift() }

  function takeover(number, { ready = false } = {}) {
    const key = repoKey + '#' + number
    const ref = { host: 'github.com', owner, repo, number, repoKey, key, url: 'https://' + repoKey + '/issues/' + number }
    return intakeStore.takeOver({
      space,
      ref,
      issue: { url: ref.url, title: 'T22 manual respect #' + number, state: 'OPEN', labels: [], bodyExcerpt: issueBody, bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
      sessionId: 'session-main-manual',
      startRequested: ready,
      queue: ready ? { ready: true, blockers: [] } : null,
    })
  }
  // Only #7 is ready + authorized at boot; the rest are activated on demand so
  // each capacity scenario starts from a deterministic queue.
  for (const number of ISSUES) takeover(number, { ready: number === 7 })

  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey },
    store: spaceStore,
    intakeStore,
    executionStore,
    worktreeStore,
    nativeServices: () => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }),
  }, {
    capacity: 2,
    capacityExecutionStore: executionStore,
  })
  note({ kind: 'assemble', capacity: capacityBackfill.capacity })

  const numberOf = value => {
    const number = Number.parseInt(value, 10)
    if (!ISSUES.includes(number)) throw new Error('unknown issue number: ' + String(value))
    return number
  }
  const recordOf = number => {
    const record = executionStore.getByIssue(repoKey, number)
    if (!record) throw new Error('execution record not found for ' + repoKey + '#' + number)
    return record
  }
  const intakeOf = number => intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === number) ?? null

  async function status() {
    const records = {}
    for (const number of ISSUES) {
      const record = executionStore.getByIssue(repoKey, number)
      if (!record) { records[number] = null; continue }
      let headCommit = null
      if (record.worktreePath && fs.existsSync(record.worktreePath)) {
        try { headCommit = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { headCommit = null }
      }
      let queueLength = null
      if (record.sessionId) {
        try {
          const sessionState = await ctx.get('sessionController').state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
          queueLength = Array.isArray(sessionState?.queue) ? sessionState.queue.length : null
        } catch { queueLength = null }
      }
      records[number] = {
        headCommit,
        baseCommit: record.baseCommit,
        status: record.status,
        seat: record.seats.at(-1)?.status ?? null,
        releaseReason: record.seats.at(-1)?.releaseReason ?? null,
        queueLength,
        sessionId: record.sessionId,
        manualGate: record.manualGate ?? null,
        lastWithdrawal: record.lastWithdrawal ?? null,
        resume: record.resume ?? null,
        deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null, userSeq: delivery.userSeq ?? null, error: delivery.error ?? null })),
      }
    }
    const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000)).catch(() => null)
    const rows = listed?.items ?? []
    return {
      ok: true,
      pid: process.pid,
      records,
      capacity: capacityBackfill.snapshot(),
      sessions: rows.map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
      log: [...log],
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/commit') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const message = typeof body.message === 'string' && body.message !== '' ? body.message : 'progress'
        const file = path.join(record.worktreePath, 'progress-' + Date.now() + '.txt')
        fs.writeFileSync(file, message + '\n')
        execFileSync('git', ['-C', record.worktreePath, 'add', '-A'], { stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync('git', ['-C', record.worktreePath, 'commit', '-m', message], { stdio: ['ignore', 'pipe', 'pipe'] })
        const head = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        note({ kind: 'commit', number, message, head })
        sendJson(res, 200, { ok: true, head })
        return
      }
      if (req.method === 'POST' && url.pathname === '/backfill') { sendJson(res, 200, await capacityService.tick()); return }
      if (req.method === 'POST' && url.pathname === '/backfill-async') {
        const { pending, ...summary } = capacityService.start()
        for (const promise of pending) promise.catch(() => {})
        sendJson(res, 200, summary)
        return
      }
      if (req.method === 'POST' && url.pathname === '/ready') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        takeover(number, { ready: true })
        note({ kind: 'ready', number })
        sendJson(res, 200, { ok: true })
        return
      }
      // Genuine user messages: rpcIds that are NOT Hive delivery ids.
      if (req.method === 'POST' && (url.pathname === '/ask' || url.pathname === '/continue')) {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const text = url.pathname === '/continue' ? '继续' : (typeof body.text === 'string' && body.text !== '' ? body.text : '现在进度如何？')
        const requestId = 'user-' + url.pathname.slice(1) + '-' + number + '-' + Date.now()
        const result = await ctx.get('sessionController').prompt({
          requestId,
          sessionId: record.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(10000))
        note({ kind: url.pathname.slice(1), number, text, requestId })
        sendJson(res, 200, { ok: true, requestId, result })
        return
      }
      // Native manual stop: cancel the active turn, keep the inbox.
      if (req.method === 'POST' && url.pathname === '/stop') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const result = await ctx.get('sessionController').cancel({ sessionId: record.sessionId })
        note({ kind: 'stop', number })
        sendJson(res, 200, { ok: true, result })
        return
      }
      // Manual (user-requested) dispatch: takes a seat WITHOUT a capacity check,
      // which is exactly how manual work can over-fill the pool.
      if (req.method === 'POST' && url.pathname === '/manual-dispatch') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('manual-' + number + '-' + Date.now())
        const intake = intakeOf(number)
        if (!intake) throw new Error('no intake for ' + number)
        const slot = { slotId: 'manual-slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number, resources: [], expiresAt: null }
        const record = await dispatchIssueExecution({
          space,
          intake,
          slot,
          worktreeStore,
          executionStore,
          sessionController: ctx.get('sessionController'),
          workspaceRegistry: ctx.get('workspaceRegistry'),
          agents: ctx.get('agents'),
          subagents: ctx.get('subagents'),
          jobs: ctx.get('jobs'),
          deliveryId,
          instruction: '',
          env: process.env,
        })
        note({ kind: 'manual-dispatch', number, deliveryId })
        sendJson(res, 200, { ok: true, deliveryId, seat: record.seats.at(-1)?.status })
        return
      }
      // Simulate a stale automatic instruction: registered as an accepted-but-
      // undelivered Hive delivery, then queued natively behind the open turn.
      if (req.method === 'POST' && url.pathname === '/enqueue-stale') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('hive-stale-' + number)
        executionStore.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
        })
        const text = typeof body.text === 'string' && body.text !== '' ? body.text : ('[HIVE-STALE issue=' + repoKey + '#' + number + '] 旧自动指令')
        const result = await ctx.get('sessionController').prompt({
          requestId: deliveryId,
          sessionId: record.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(10000))
        note({ kind: 'enqueue-stale', number, deliveryId })
        sendJson(res, 200, { ok: true, deliveryId, result })
        return
      }
      // Register a delivery that was never prompted: neither in the native queue
      // nor in the log (claimed/unknown source) — the T22 withdrawal must keep it
      // unverifiable instead of guessing.
      if (req.method === 'POST' && url.pathname === '/register-ghost') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('hive-ghost-' + number)
        executionStore.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
        })
        note({ kind: 'register-ghost', number, deliveryId })
        sendJson(res, 200, { ok: true, deliveryId })
        return
      }
      // Release one seat (manual work finished / user closed the session).
      if (req.method === 'POST' && url.pathname === '/release-seat') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        if (record.seats.at(-1)?.status !== 'held') throw new Error('seat not held for ' + number)
        const reason = typeof body.reason === 'string' && body.reason !== '' ? body.reason : 'manual-finished'
        executionStore.releaseSeat(record.id, { reason, evidence: { manual: true } })
        const after = capacityService.start()
        note({ kind: 'release-seat', number, reason })
        sendJson(res, 200, { ok: true, granted: after.granted })
        return
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-manual-probe: ' + (error?.stack ?? error))
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: config.controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info('hive-manual-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
