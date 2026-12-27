// Ghost Hive T21 resume probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server, fixture records and a real git
// "executor work" endpoint. Spaces, sessions, turns, the production capacity
// service (settle listener + resume screener + final verify + default dispatch)
// and persistence are the real native DSH / Hive production code.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'

export const name = 'hive-resume-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024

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
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'issueNumber', 'controlToken']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-resume-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const number = Number.parseInt(config.issueNumber, 10)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  const issueKey = repoKey + '#' + number
  const body = [
    '## 验收标准',
    '',
    '- [x] 环境准备',
    '- [ ] 核心实现',
    '- [ ] 回归验证',
  ].join('\n')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  // Seed a real, fully-bound single-repo space so the production defaultResolveSpace
  // and default dispatcher (with the T21 resume final verify) run unmodified.
  const now = new Date().toISOString()
  const binding = {
    workspaceId: 'ws-resume-main',
    workspaceTitle: 'resume main checkout',
    workspacePath,
    repoName: repo,
    displayName: repo,
    remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'probe', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    owner: { id: 'owner-resume', role: 'repo-owner', displayName: 'Resume Owner', createdAt: now, sessionId: null },
    boundAt: now,
  }
  const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Resume Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
  fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })

  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

  const space = spaceStore.getSpace(config.spaceId)
  const ref = { host: 'github.com', owner, repo, number, repoKey, key: issueKey, url: 'https://' + repoKey + '/issues/' + number }
  intakeStore.takeOver({
    space,
    ref,
    issue: { url: ref.url, title: 'T21 resume from evidence', state: 'OPEN', labels: [], bodyExcerpt: body, bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' },
    sessionId: 'session-main-resume',
    startRequested: true,
    queue: { ready: true, blockers: [] },
  })
  const intakes = { listTakeovers: () => intakeStore.listTakeovers() }

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 500) log.shift() }

  // Production capacity service: no resolver/dispatcher overrides, so the real
  // defaultResolveSpace, dispatchDefault (final resume verify + metadata note)
  // and the settle listener all run as in the shipping plugin.
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey },
    store: spaceStore,
    intakeStore,
    executionStore,
    worktreeStore,
    nativeServices: () => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }),
  }, {
    capacity: 1,
    capacityIntakeStore: intakes,
    capacityExecutionStore: executionStore,
  })
  note({ kind: 'assemble', capacity: capacityBackfill.capacity })

  function recordOrThrow() {
    const record = executionStore.getByIssue(repoKey, number)
    if (!record) throw new Error('execution record not found for ' + issueKey)
    return record
  }

  async function status() {
    const record = executionStore.getByIssue(repoKey, number) ?? null
    const rows = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))
    let headCommit = null
    if (record?.worktreePath && fs.existsSync(record.worktreePath)) {
      try { headCommit = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { headCommit = null }
    }
    return {
      ok: true,
      pid: process.pid,
      issueKey,
      record,
      resume: record?.resume ?? null,
      headCommit,
      baseCommit: record?.baseCommit ?? null,
      deliveries: record?.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind, sessionId: delivery.sessionId })) ?? [],
      seat: record?.seats.at(-1)?.status ?? null,
      sessionId: record?.sessionId ?? null,
      rows: rows.items.filter(row => record && (record.sessions ?? []).some(entry => entry.sessionId === row.sessionId)).map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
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
        const bodyText = await readJsonBody(req)
        const record = recordOrThrow()
        const message = typeof bodyText.message === 'string' && bodyText.message !== '' ? bodyText.message : 'progress'
        const file = path.join(record.worktreePath, 'progress-' + log.length + '.txt')
        fs.writeFileSync(file, message + '\n')
        execFileSync('git', ['-C', record.worktreePath, 'add', '-A'], { stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync('git', ['-C', record.worktreePath, 'commit', '-m', message], { stdio: ['ignore', 'pipe', 'pipe'] })
        const head = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        note({ kind: 'commit', message, head })
        sendJson(res, 200, { ok: true, head })
        return
      }
      if (req.method === 'POST' && url.pathname === '/backfill') { sendJson(res, 200, await capacityService.tick()); return }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const record = recordOrThrow()
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-resume-probe: ' + (error?.stack ?? error))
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
      ctx.logger.info('hive-resume-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
