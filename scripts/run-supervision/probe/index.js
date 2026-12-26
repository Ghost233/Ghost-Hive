// Ghost Hive #198 supervision probe host plugin.
//
// The probe owns only a loopback control server and fixture records. Native
// DSH sessions/turns, the production capacity service (settle listener + final
// verify + dispatch) and the production supervision reconcile loop are real.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIntakeStore } from '../../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../../plugin/dsh-ghost-hive/lib/store.js'
import { createCapacityService } from '../../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createSupervisionService, resolveSupervisionConfig } from '../../../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { registerExecutionWait } from '../../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { allSpaceRepos, repositoryKey } from '../../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { syncExecution, readSessionEvents } from '../../../plugin/dsh-ghost-hive/lib/execution.js'

export const name = 'hive-supervision-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024
const NUMBERS = [7, 8]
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
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-supervision-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  const body = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const now = new Date().toISOString()
  const binding = {
    workspaceId: 'ws-supervision-main', workspaceTitle: 'supervision main checkout', workspacePath,
    repoName: repo, displayName: repo,
    remote: { name: 'origin', url: 'https://' + repoKey + '.git', host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'probe', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    owner: { id: 'owner-supervision', role: 'repo-owner', displayName: 'Supervision Owner', createdAt: now, sessionId: null },
    boundAt: now,
  }
  fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify({ version: 1, spaces: [{ id: config.spaceId, name: 'Hive Supervision Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }, null, 2) + '\n', { mode: 0o600 })
  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const space = spaceStore.getSpace(config.spaceId)
  // Seed #7 before #8 so the deterministic ready order is #7 then #8.
  for (const number of NUMBERS) {
    const url = 'https://' + repoKey + '/issues/' + number
    intakeStore.takeOver({
      space,
      ref: { host: 'github.com', owner, repo, number, repoKey, key: repoKey + '#' + number, url },
      issue: { url, title: '#198 handoff omission acceptance #' + number, state: 'OPEN', labels: [], bodyExcerpt: body, bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' },
      sessionId: 'session-main-supervision', startRequested: true, queue: { ready: true, blockers: [] },
    })
    if (number === NUMBERS[0]) { const until = Date.now() + 30; while (Date.now() < until) { /* distinct takeover timestamp */ } }
  }
  const intakes = { listTakeovers: () => intakeStore.listTakeovers() }
  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 500) log.shift() }
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey }, store: spaceStore, intakeStore, executionStore, worktreeStore, reviewStore: null,
    nativeServices: () => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }),
  }, { capacity: 1, capacityIntakeStore: intakes, capacityExecutionStore: executionStore })
  const supervision = createSupervisionService({
    stateDir, intakeStore, executionStore, worktreeStore, reviewStore: null, offlineStore: null,
    nativeServices: () => ({ agents: ctx.get('agents'), sessionController: ctx.get('sessionController'), workspaceRegistry: ctx.get('workspaceRegistry') }),
    spaces: spaceStore, reminders: null,
    config: resolveSupervisionConfig({ supervisorEnabled: false }), llm: null,
    readEvents: sessionId => readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20000)),
    requestHandoffRecall: async () => { await capacityService.tick() },
    logger: ctx.logger,
  })
  ctx.effect(() => () => supervision.dispose())
  note({ kind: 'assemble', capacity: capacityBackfill.capacity })
  function recordOrThrow(number) {
    if (!NUMBERS.includes(number)) throw new Error('unsupported issue number: ' + number)
    const record = executionStore.getByIssue(repoKey, number)
    if (!record) throw new Error('execution record not found for ' + repoKey + '#' + number)
    return record
  }
  function headOf(record) {
    if (!record?.worktreePath || !fs.existsSync(record.worktreePath)) return null
    try { return execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
  }
  async function status(number) {
    const record = executionStore.getByIssue(repoKey, number) ?? null
    const rows = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))
    const summary = supervision.summary()
    return {
      ok: true, pid: process.pid, number, issueKey: record?.issueKey ?? repoKey + '#' + number,
      supervisionReady: typeof supervision.scan === 'function' && typeof supervision.summary === 'function' && typeof capacityService.tick === 'function' && supervision.status()?.status === 'disabled',
      record, resume: record?.resume ?? null, registeredWait: record?.registeredWait ?? null,
      handoffRecall: record?.handoffRecall ?? null, headCommit: headOf(record), baseCommit: record?.baseCommit ?? null,
      deliveries: record?.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind, sessionId: delivery.sessionId })) ?? [],
      seat: record?.seats.at(-1)?.status ?? null, sessionId: record?.sessionId ?? null,
      sessions: (record?.sessions ?? []).map(entry => entry.sessionId),
      rows: rows.items.filter(row => record && (record.sessions ?? []).some(entry => entry.sessionId === row.sessionId)).map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
      supervisionSummary: summary, log: [...log],
    }
  }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const number = Number.parseInt(url.searchParams.get('number') ?? '7', 10)
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status(number)); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), url.searchParams.get('sessionId') ?? '', AbortSignal.timeout(20000))); return
      }
      if (req.method === 'POST' && url.pathname === '/backfill') { sendJson(res, 200, await capacityService.tick()); return }
      if (req.method === 'POST' && url.pathname === '/scan') { sendJson(res, 200, await supervision.scan('manual')); return }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const record = recordOrThrow(number)
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') })); return
      }
      if (req.method === 'POST' && url.pathname === '/commit') {
        const bodyText = await readJsonBody(req)
        const record = recordOrThrow(number)
        if (!record.worktreePath || !fs.existsSync(record.worktreePath)) throw new Error('worktree missing for ' + record.issueKey)
        const message = typeof bodyText.message === 'string' && bodyText.message !== '' ? bodyText.message : 'progress #' + number
        const file = path.join(record.worktreePath, 'progress-' + number + '-' + log.length + '.txt')
        fs.writeFileSync(file, message + '\n')
        execFileSync('git', ['-C', record.worktreePath, 'add', '-A'], { stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync('git', ['-C', record.worktreePath, 'commit', '-m', message], { stdio: ['ignore', 'pipe', 'pipe'] })
        const head = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        note({ kind: 'commit', number, message, head })
        sendJson(res, 200, { ok: true, number, head }); return
      }
      if (req.method === 'POST' && url.pathname === '/register-wait') {
        const bodyText = await readJsonBody(req)
        const record = recordOrThrow(number)
        const condition = typeof bodyText.condition === 'string' ? bodyText.condition : '等待外部 CI 结果'
        const result = registerExecutionWait({ executionStore, sessionId: record.sessionId, condition })
        note({ kind: 'register-wait', number, condition })
        sendJson(res, 200, { ok: true, number, ...result }); return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-supervision-probe: ' + (error?.stack ?? error))
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) }); else res.end()
    }
  })
  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const info = { pid: process.pid, port: server.address().port, token: config.controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info('hive-supervision-probe: control server listening on 127.0.0.1:' + info.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
