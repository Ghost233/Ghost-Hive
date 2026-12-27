// Ghost Hive T23 recovery probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server, fixture records and explicit
// inputs (commits / user simulation / ghost deliveries / held seats / real
// user instructions into the native main session). Recovery itself is the REAL
// production code; the authorization gate under test is the production tool
// entry hive_recover_issue_execution, driven by REAL user words delivered to
// the native main session via /instruct. The coordination workspace and the
// space main session are resolved against the REAL workspace registry and
// session controller (never fabricated ids): seeding is lazy and restart-safe.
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
import { readGitHubIssue } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { recoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/recovery.js'

export const name = 'hive-recover-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024
const ISSUES = [7, 8, 9, 10]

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
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-recover-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 800) log.shift() }

  let readyPromise = null
  let spaceStore = null
  let space = null
  let capacityService = null
  let capacityBackfill = null
  let mainSessionId = null
  let coordinationWorkspaceId = null

  async function ensureReady() {
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      const registry = ctx.get('workspaceRegistry')
      let workspace = registry.list().find(item => item.path === workspacePath)
      if (!workspace) workspace = await registry.create(workspacePath, 'recover main checkout')
      try { mainSessionId = JSON.parse(fs.readFileSync(path.join(stateDir, 'main-session.json'), 'utf8')).sessionId } catch { mainSessionId = null }
      if (mainSessionId) {
        const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000)).catch(() => null)
        const row = Array.isArray(listed?.items) ? listed.items.find(item => item.sessionId === mainSessionId) : null
        if (!row) mainSessionId = null
      }
      if (!mainSessionId) {
        const created = await ctx.get('sessionController').create({ workspaceId: workspace.id })
        mainSessionId = created.sessionId
        fs.writeFileSync(path.join(stateDir, 'main-session.json'), JSON.stringify({ sessionId: mainSessionId }, null, 2) + '\n', { mode: 0o600 })
      }
      if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(mainSessionId)) await workspace.attachSession(mainSessionId)
      const spacesFile = path.join(stateDir, 'spaces.json')
      if (!fs.existsSync(spacesFile)) {
        const now = new Date().toISOString()
        const binding = {
          workspaceId: workspace.id,
          workspaceTitle: workspace.title ?? 'recover main checkout',
          workspacePath,
          repoName: repo,
          displayName: repo,
          remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
          account: { status: 'verified', login: 'probe', host: 'github.com' },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          owner: { id: 'owner-recover', role: 'repo-owner', displayName: 'Recover Owner', createdAt: now, sessionId: null },
          boundAt: now,
        }
        const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Recover Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
        fs.writeFileSync(spacesFile, JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })
      }
      spaceStore = openHiveStore(spacesFile)
      space = spaceStore.getSpace(config.spaceId)
      const issueBody = '## 验收标准\n\n- [x] 环境准备\n- [ ] 核心实现\n- [ ] 回归验证'
      const takeover = (number, ready) => {
        const key = repoKey + '#' + number
        const ref = { host: 'github.com', owner, repo, number, repoKey, key, url: 'https://' + repoKey + '/issues/' + number }
        return intakeStore.takeOver({
          space,
          ref,
          issue: { url: ref.url, title: 'T23 recover dispatch #' + number, state: 'OPEN', labels: [], bodyExcerpt: issueBody, bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
          sessionId: mainSessionId,
          startRequested: ready === true,
          queue: ready === true ? { ready: true, blockers: [] } : null,
        })
      }
      const alreadySeeded = intakeStore.listTakeovers().some(item => item.spaceId === space.id)
      if (!alreadySeeded) for (const number of ISSUES) takeover(number, number === 7)
      const built = createCapacityService(ctx, {
        multiRepo: { allSpaceRepos, repositoryKey },
        store: spaceStore,
        intakeStore,
        executionStore,
        worktreeStore,
        nativeServices: () => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }),
      }, {
        capacity: 3,
        capacityExecutionStore: executionStore,
      })
      capacityService = built.capacityService
      capacityBackfill = built.capacityBackfill
      note({ kind: 'assemble', capacity: capacityBackfill.capacity, mainSessionId, workspaceId: workspace.id })
      coordinationWorkspaceId = workspace.id
      return { mainSessionId }
    })().catch(error => { readyPromise = null; throw error })
    return readyPromise
  }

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
    await ensureReady()
    const records = {}
    for (const number of ISSUES) {
      const record = executionStore.getByIssue(repoKey, number)
      if (!record) { records[number] = null; continue }
      let headCommit = null
      if (record.worktreePath && fs.existsSync(record.worktreePath)) {
        try { headCommit = execFileSync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { headCommit = null }
      }
      let queueLength = null
      let sessionRunning = null
      let agentStatus = null
      let rowInfo = null
      if (record.sessionId) {
        try {
          const sessionState = await ctx.get('sessionController').state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
          queueLength = Array.isArray(sessionState?.queue) ? sessionState.queue.length : null
          sessionRunning = sessionState?.running ?? null
        } catch { queueLength = null }
        try {
          const agent = ctx.get('agents')?.get?.(record.sessionId)
          agentStatus = agent ? agent.status : null
        } catch { agentStatus = null }
        try {
          const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))
          const row = (listed?.items ?? []).find(item => item.sessionId === record.sessionId)
          rowInfo = row ? { running: row.running ?? null, agentAvailable: row.agentAvailable ?? null, blank: row.blank ?? null } : null
        } catch { rowInfo = null }
      }
      records[number] = {
        headCommit,
        baseCommit: record.baseCommit,
        status: record.status,
        seat: record.seats.at(-1)?.status ?? null,
        slotId: record.seats.at(-1)?.slotId ?? null,
        releaseReason: record.seats.at(-1)?.releaseReason ?? null,
        queueLength,
        sessionRunning,
        agentStatus,
        rowInfo,
        sessionId: record.sessionId,
        originalSessionId: record.originalSessionId,
        worktreePath: record.worktreePath,
        sessionMissing: record.sessionMissing ?? false,
        manualGate: record.manualGate ?? null,
        deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null, userSeq: delivery.userSeq ?? null, error: delivery.error ?? null })),
        sessions: record.sessions.map(entry => ({ sessionId: entry.sessionId, reason: entry.reason, replaces: entry.replaces ?? null })),
      }
    }
    const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000)).catch(() => null)
    const rows = listed?.items ?? []
    return {
      ok: true,
      pid: process.pid,
      mainSessionId,
      coordinationWorkspaceId,
      records,
      capacity: capacityBackfill.snapshot(),
      sessions: rows.map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
      log: [...log],
    }
  }

  async function recoverDispatch(number, deliveryId, instruction, slot) {
    const intake = intakeOf(number)
    return dispatchIssueExecution({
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
      instruction,
      env: process.env,
    })
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      await ensureReady()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/instruct') {
        const body = await readJsonBody(req)
        const text = typeof body.text === 'string' && body.text !== '' ? body.text : '现在进度如何？'
        const requestId = 'user-instruct-' + Date.now()
        const result = await ctx.get('sessionController').prompt({ requestId, sessionId: mainSessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(10000))
        note({ kind: 'instruct', text, requestId })
        sendJson(res, 200, { ok: true, requestId, mainSessionId, result })
        return
      }
      if (req.method === 'GET' && url.pathname === '/prod-records') {
        const prodDir = path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive')
        const read = name => { try { return JSON.parse(fs.readFileSync(path.join(prodDir, name), 'utf8')) } catch { return null } }
        const prodExecutions = read('executions.json')
        const prodIntakes = read('intakes.json')
        const records = {}
        for (const record of prodExecutions?.executions ?? []) {
          records[record.number] = {
            seat: record.seats.at(-1)?.status ?? null,
            releaseReason: record.seats.at(-1)?.releaseReason ?? null,
            manualGate: record.manualGate ?? null,
            sessionId: record.sessionId,
            deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, userSeq: delivery.userSeq ?? null, error: delivery.error ?? null })),
          }
        }
        sendJson(res, 200, { prodDir, records, intakeCount: prodIntakes?.intakes?.length ?? 0 })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prod-hold-seat') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const prodExecutions = openExecutionStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'executions.json'))
        const prodIntakes = openIntakeStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'intakes.json'))
        const intake = prodIntakes.listTakeovers().find(item => item.repoKey === repoKey && item.number === number) ?? null
        if (!intake) throw new Error('no production intake for ' + number)
        const acquired = prodExecutions.acquireSeat({ space, intake, slot: { slotId: 'prod-slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number, resources: [], expiresAt: null } })
        note({ kind: 'prod-hold-seat', number })
        sendJson(res, 200, { ok: true, seat: acquired.seat.status })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prod-register-delivery') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const prodExecutions = openExecutionStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'executions.json'))
        const record = prodExecutions.getByIssue(repoKey, number)
        if (!record) throw new Error('no production record for ' + number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('prod-ghost-' + number)
        const status = body.status === 'rejected' ? 'rejected' : (body.status === 'accepted' ? 'accepted' : 'unknown')
        const error = typeof body.error === 'string' && body.error !== '' ? body.error : null
        prodExecutions.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status, error })
        })
        note({ kind: 'prod-register-delivery', number, deliveryId, status })
        sendJson(res, 200, { ok: true, deliveryId })
        return
      }
      if (req.method === 'POST' && url.pathname === '/prod-sync') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const prodExecutions = openExecutionStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'executions.json'))
        const record = prodExecutions.getByIssue(repoKey, number)
        if (!record) throw new Error('no production record for ' + number)
        sendJson(res, 200, await syncExecution({ executionStore: prodExecutions, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/prod-recover') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const action = typeof body.action === 'string' ? body.action : 'inspect'
        const prodExecutions = openExecutionStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'executions.json'))
        const prodIntakes = openIntakeStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'intakes.json'))
        const prodWorktrees = openWorktreeStore(path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive', 'worktrees.json'))
        const record = prodExecutions.getByIssue(repoKey, number)
        if (!record) throw new Error('no production record for ' + number)
        const repoBinding = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === record.repoKey)
        const result = await recoverIssueExecution({
          repoKey: record.repoKey,
          number,
          action,
          executionStore: prodExecutions,
          intakeStore: prodIntakes,
          sessionController: ctx.get('sessionController'),
          agents: ctx.get('agents'),
          subagents: ctx.get('subagents'),
          jobs: ctx.get('jobs'),
          workspaceRegistry: ctx.get('workspaceRegistry'),
          worktreeStore: prodWorktrees,
          resolveSpace: () => ({ ...space, repo: repoBinding }),
          checkIssueFresh: async () => ({ state: 'OPEN' }),
          onReconciled: () => {},
        })
        note({ kind: 'prod-recover', number, action, state: result.classification?.state })
        sendJson(res, 200, result)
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
        const started = capacityService.start()
        for (const promise of started.pending) promise.then(item => note({ kind: 'backfill-result', ok: item?.ok, issueKey: item?.issueKey, deliveryId: item?.deliveryId, error: item?.error ?? null, sessionId: item?.sessionId ?? null })).catch(() => {})
        sendJson(res, 200, { capacity: started.capacity, occupied: started.occupied, free: started.free, granted: started.granted, skipped: started.skipped, covered: started.covered })
        return
      }
      if (req.method === 'POST' && url.pathname === '/ready') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const key = repoKey + '#' + number
        const ref = { host: 'github.com', owner, repo, number, repoKey, key, url: 'https://' + repoKey + '/issues/' + number }
        intakeStore.takeOver({
          space,
          ref,
          issue: { url: ref.url, title: 'T23 recover dispatch #' + number, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n\n- [x] 环境准备\n- [ ] 核心实现\n- [ ] 回归验证', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
          sessionId: mainSessionId,
          startRequested: true,
          queue: { ready: true, blockers: [] },
        })
        note({ kind: 'ready', number })
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && (url.pathname === '/ask' || url.pathname === '/continue')) {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const text = url.pathname === '/continue' ? '继续' : (typeof body.text === 'string' && body.text !== '' ? body.text : '现在进度如何？')
        const requestId = 'user-' + url.pathname.slice(1) + '-' + number + '-' + Date.now()
        const result = await ctx.get('sessionController').prompt({ requestId, sessionId: record.sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(10000))
        note({ kind: url.pathname.slice(1), number, text, requestId })
        sendJson(res, 200, { ok: true, requestId, result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/stop') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const result = await ctx.get('sessionController').cancel({ sessionId: record.sessionId })
        note({ kind: 'stop', number })
        sendJson(res, 200, { ok: true, result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/manual-dispatch') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('manual-' + number + '-' + Date.now())
        const instruction = typeof body.instruction === 'string' ? body.instruction : ''
        const intake = intakeOf(number)
        if (!intake) throw new Error('no intake for ' + number)
        const slot = { slotId: 'manual-slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number, resources: [], expiresAt: null }
        const record = await recoverDispatch(number, deliveryId, instruction, slot)
        note({ kind: 'manual-dispatch', number, deliveryId })
        sendJson(res, 200, { ok: true, deliveryId, seat: record.seats.at(-1)?.status })
        return
      }
      if (req.method === 'POST' && url.pathname === '/recover') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const action = typeof body.action === 'string' ? body.action : 'inspect'
        const record = recordOf(number)
        const repoBinding = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === record.repoKey)
        const result = await recoverIssueExecution({
          repoKey: record.repoKey,
          number,
          action,
          executionStore,
          intakeStore,
          sessionController: ctx.get('sessionController'),
          agents: ctx.get('agents'),
          subagents: ctx.get('subagents'),
          jobs: ctx.get('jobs'),
          workspaceRegistry: ctx.get('workspaceRegistry'),
          worktreeStore,
          resolveSpace: () => ({ ...space, repo: repoBinding }),
          checkIssueFresh: async () => {
            const issue = await readGitHubIssue({
              repoPath: repoBinding.workspacePath,
              originUrl: repoBinding.remote?.url ?? null,
              ref: { host: record.host, owner: record.owner, repo: record.repo, number, repoKey: record.repoKey, url: 'https://' + record.repoKey + '/issues/' + number, key: record.issueKey },
              env: process.env,
            })
            if (issue.bodyTruncated === true) throw new Error('工单正文读取不完整')
            return { state: issue.state }
          },
          onReconciled: sessionId => { if (capacityService) capacityService.managedSessions.add(sessionId) },
        })
        note({ kind: 'recover', number, action, state: result.classification?.state })
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/hold-seat') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const intake = intakeOf(number)
        const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'probe-slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number, resources: [], expiresAt: null } })
        note({ kind: 'hold-seat', number })
        sendJson(res, 200, { ok: true, seat: acquired.seat.status })
        return
      }
      if (req.method === 'POST' && url.pathname === '/register-ghost') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const deliveryId = typeof body.deliveryId === 'string' && body.deliveryId !== '' ? body.deliveryId : ('hive-ghost-' + number)
        const status = body.status === 'rejected' ? 'rejected' : (body.status === 'accepted' ? 'accepted' : 'unknown')
        const error = typeof body.error === 'string' && body.error !== '' ? body.error : null
        executionStore.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status, error })
        })
        note({ kind: 'register-ghost', number, deliveryId, status })
        sendJson(res, 200, { ok: true, deliveryId })
        return
      }
      if (req.method === 'POST' && url.pathname === '/rename-worktree') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        const aside = record.worktreePath + '.aside-' + Date.now()
        fs.renameSync(record.worktreePath, aside)
        note({ kind: 'rename-worktree', number, aside })
        sendJson(res, 200, { ok: true, aside })
        return
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const body = await readJsonBody(req)
        const number = numberOf(body.number)
        const record = recordOf(number)
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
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
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-recover-probe: ' + (error?.stack ?? error))
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error), code: error?.code ?? null })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: config.controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info('hive-recover-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
