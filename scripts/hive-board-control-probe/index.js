// Ghost Hive T43c board-control probe Host plugin (DSH 0.3.0-rc.4).
//
// Loopback control only. Unlike the T22 manual probe (which owns private store
// copies), this probe drives the PRODUCTION dsh-ghost-hive entry via
// getHostEntry — the same store instances and capacity service the plugin's
// Web Remote and task board use — so ground truth and UI always agree. It only
// seeds takeovers, provides /status, /backfill and real git /commit evidence;
// stop/continue come exclusively from the task board (the feature under test).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

export const name = 'hive-board-control-probe'
export const inject = ['sessionController']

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
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-board-control-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' && config.owner !== '' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' && config.repo !== '' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  const issueBody = [
    '## 验收标准',
    '',
    '- [x] 环境准备',
    '- [ ] 核心实现',
    '- [ ] 回归验证',
  ].join('\n')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const production = () => {
    const entry = getHostEntry('dsh-ghost-hive') ?? null
    if (!entry || typeof entry.capacityService?.tick !== 'function' || !entry.executionStore || !entry.intakeStore || !entry.store) {
      throw new Error('dsh-ghost-hive production entry unavailable')
    }
    return entry
  }

  let seeded = false
  function seed() {
    const entry = production()
    const space = entry.store.getSpace(config.spaceId)
    if (!space) throw new Error('space missing: ' + config.spaceId)
    for (const number of ISSUES) {
      const key = repoKey + '#' + number
      const existing = entry.intakeStore.listTakeovers().some(item => item.repoKey === repoKey && item.number === number)
      if (existing) continue
      const ref = { host: 'github.com', owner, repo, number, repoKey, key, url: 'https://' + repoKey + '/issues/' + number }
      entry.intakeStore.takeOver({
        space,
        ref,
        issue: { url: ref.url, title: 'T43c board control #' + number, state: 'OPEN', labels: [], bodyExcerpt: issueBody, bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
        sessionId: 'session-board-control-main',
        startRequested: number === 7,
        queue: number === 7 ? { ready: true, blockers: [] } : null,
      })
    }
    seeded = true
  }

  const numberOf = value => {
    const number = Number.parseInt(value, 10)
    if (!ISSUES.includes(number)) throw new Error('unknown issue number: ' + String(value))
    return number
  }

  async function status() {
    const entry = production()
    const records = {}
    for (const number of ISSUES) {
      const record = entry.executionStore.getByIssue(repoKey, number)
      if (!record) { records[number] = null; continue }
      let headCommit = null
      if (record.worktreePath && fs.existsSync(record.worktreePath)) {
        try { headCommit = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { headCommit = null }
      }
      let queueLength = null
      let queuedRequests = null
      if (record.sessionId) {
        try {
          const sessionState = await ctx.get('sessionController').state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
          queueLength = Array.isArray(sessionState?.queue) ? sessionState.queue.length : null
          queuedRequests = Array.isArray(sessionState?.queue) ? sessionState.queue.map(item => item?.rpcId).filter(id => typeof id === 'string') : null
        } catch { queueLength = null }
      }
      records[number] = {
        headCommit,
        baseCommit: record.baseCommit,
        status: record.status,
        seat: record.seats.at(-1)?.status ?? null,
        releaseReason: record.seats.at(-1)?.releaseReason ?? null,
        queueLength,
        queuedRequests,
        sessionId: record.sessionId,
        manualGate: record.manualGate ?? null,
        boardContinue: record.boardContinue ?? null,
        boardContinueInvalidated: record.boardContinueInvalidated ?? [],
        lastWithdrawal: record.lastWithdrawal ?? null,
        resume: record.resume ?? null,
        deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null, userSeq: delivery.userSeq ?? null, error: delivery.error ?? null })),
      }
    }
    const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000)).catch(() => null)
    const rows = listed?.items ?? []
    return {
      ok: true, pid: process.pid, seeded,
      records,
      capacity: entry.capacityBackfill?.snapshot?.() ?? null,
      sessions: rows.map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/seed') { seed(); sendJson(res, 200, { ok: true, seeded }); return }
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'POST' && url.pathname === '/backfill') { sendJson(res, 200, await production().capacityService.tick()); return }
      // Genuine user message (NOT a Hive delivery and NOT a board continue):
      // used by the T43c race regression to prove other users' queued speech
      // survives a board stop.
      if (req.method === 'POST' && url.pathname === '/ask') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = production().executionStore.getByIssue(repoKey, number)
        if (!record) throw new Error('execution record not found for ' + repoKey + '#' + number)
        const text = typeof body.text === 'string' && body.text !== '' ? body.text : '现在进度如何？'
        const requestId = 'user-ask-' + number + '-' + Date.now()
        const result = await ctx.get('sessionController').prompt({
          requestId,
          sessionId: record.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(10_000))
        sendJson(res, 200, { ok: true, requestId, result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/commit') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = production().executionStore.getByIssue(repoKey, number)
        if (!record) throw new Error('execution record not found for ' + repoKey + '#' + number)
        const message = typeof body.message === 'string' && body.message !== '' ? body.message : 'progress'
        const file = path.join(record.worktreePath, 'progress-' + Date.now() + '.txt')
        fs.writeFileSync(file, message + '\n')
        execFileSync('git', ['-C', record.worktreePath, 'add', '-A'], { stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync('git', ['-C', record.worktreePath, 'commit', '-m', message], { stdio: ['ignore', 'pipe', 'pipe'] })
        const head = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        sendJson(res, 200, { ok: true, head })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-board-control-probe: ' + (error?.stack ?? error))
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
      ctx.logger.info('hive-board-control-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
