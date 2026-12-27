// Ghost Hive T58b recheck/retry probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server, fixture records and explicit
// ledger seeding. Sessions, workspaces, turns, dispatch and persistence are the
// REAL native DSH services and the REAL production plugin code; the isolated
// launcher later copies this probe world into the production plugin stateDir so
// the diagnostics settings page (production entry) reads exactly these records.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { dispatchIssueExecution, syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'

export const name = 'hive-recheck-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024
const ISSUES = [101, 102, 103, 104, 105, 106]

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
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-recheck-probe: config.' + key + ' is required')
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

  let readyPromise = null
  let spaceStore = null
  let space = null
  let mainSessionId = null

  async function ensureReady() {
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      const registry = ctx.get('workspaceRegistry')
      let workspace = registry.list().find(item => item.path === workspacePath)
      if (!workspace) workspace = await registry.create(workspacePath, 'recheck main checkout')
      // T58b 重试交底需要已认领的总管主会话（#55 认领纪律）：在同一协调工作区
      // 建立并固定一个真实原生会话，接管记录的总管身份指向它。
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
          workspaceTitle: workspace.title ?? 'recheck main checkout',
          workspacePath,
          repoName: repo,
          displayName: repo,
          remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
          account: { status: 'verified', login: 'probe', host: 'github.com' },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          owner: { id: 'owner-recheck', role: 'repo-owner', displayName: 'Recheck Owner', createdAt: now, sessionId: null },
          boundAt: now,
        }
        const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Recheck Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
        fs.writeFileSync(spacesFile, JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })
      }
      spaceStore = openHiveStore(spacesFile)
      space = spaceStore.getSpace(config.spaceId)
      const issueBody = '## 验收标准\n\n- [x] 环境准备\n- [ ] 核心实现\n- [ ] 回归验证'
      const already = intakeStore.listTakeovers().some(item => item.spaceId === space.id)
      if (!already) {
        for (const number of ISSUES) {
          const ref = { host: 'github.com', owner, repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
          intakeStore.takeOver({
            space,
            ref,
            issue: { url: ref.url, title: 'T58b recheck retry #' + number, state: 'OPEN', labels: [], bodyExcerpt: issueBody, bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
            sessionId: mainSessionId,
            startRequested: true,
            queue: { ready: true, blockers: [] },
          })
        }
      }
      return { workspaceId: workspace.id }
    })().catch(error => { readyPromise = null; throw error })
    return readyPromise
  }

  const numberOf = value => {
    const number = Number.parseInt(value, 10)
    if (!ISSUES.includes(number)) throw new Error('unknown issue number: ' + String(value))
    return number
  }
  const intakeOf = number => {
    const intake = intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === number)
    if (!intake) throw new Error('intake not found for ' + repoKey + '#' + number)
    return intake
  }
  const recordOf = number => {
    const record = executionStore.getByIssue(repoKey, number)
    if (!record) throw new Error('execution record not found for ' + repoKey + '#' + number)
    return record
  }

  async function status() {
    await ensureReady()
    const records = {}
    for (const number of ISSUES) {
      const record = executionStore.getByIssue(repoKey, number)
      if (!record) { records[String(number)] = null; continue }
      records[String(number)] = {
        status: record.status,
        seat: record.seats.at(-1)?.status ?? null,
        releaseReason: record.seats.at(-1)?.releaseReason ?? null,
        sessionId: record.sessionId,
        manualGate: record.manualGate ?? null,
        lastError: record.lastError ?? null,
        deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null, userSeq: delivery.userSeq ?? null, error: delivery.error ?? null })),
      }
    }
    const listed = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000)).catch(() => null)
    const rows = listed?.items ?? []
    return {
      ok: true,
      pid: process.pid,
      mainSessionId,
      records,
      sessions: rows.map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running })),
    }
  }

  async function dispatch(number, deliveryId) {
    await ensureReady()
    const intake = intakeOf(number)
    const slot = { slotId: 'slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number }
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
      instruction: '',
      env: process.env,
    })
  }

  async function sync(number) {
    await ensureReady()
    const record = recordOf(number)
    return syncExecution({
      executionStore,
      executionId: record.id,
      sessionController: ctx.get('sessionController'),
      agents: ctx.get('agents'),
      subagents: ctx.get('subagents'),
      jobs: ctx.get('jobs'),
      signal: AbortSignal.timeout(30_000),
    })
  }

  // Ledger seeding for the five diagnostic scenes. Secrets are synthetic and
  // only prove the redaction boundary; nothing here touches a real remote.
  function seed(number, scenario, secret, deliveryId = null) {
    const record = recordOf(number)
    const worktreePath = record.worktreePath ?? path.join(workspacePath, '.worktree', 'issue-' + number)
    const pushGhost = (id, status, error) => {
      executionStore.acquireSeat({ space, intake: intakeOf(number), slot: { slotId: 'ghost-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number } })
      executionStore.update(record.id, next => {
        next.deliveries.push({ id, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status, error })
      })
    }
    if (scenario === 'stale-error') {
      executionStore.update(record.id, next => {
        next.lastError = { code: 'NETWORK', message: 'dispatch failed once token=' + secret + ' near ' + worktreePath }
      })
      return { ok: true }
    }
    if (scenario === 'ghost-unknown') {
      pushGhost('hive-ghost-' + number, 'unknown', { code: 'NETWORK', message: 'receipt lost for rpc near /Users/fixture/private/' + number + ' with ' + secret })
      executionStore.update(record.id, next => {
        // The scheduler has already latched this unknown delivery in the restored fixture.
        // Keep an unrelated latching pass from racing the byte-for-byte recovery assertion.
        next.autoResendBlocked = true
        next.lastError = { code: 'NETWORK', message: 'receipt never confirmed; token=' + secret }
      })
      return { ok: true }
    }
    if (scenario === 'ghost-rejected' || scenario === 'gate-rejected') {
      pushGhost('hive-rejected-' + number, 'rejected', 'manual-stop-withdrawn：已核实撤回（原生负判定） token=' + secret)
      executionStore.update(record.id, next => {
        next.lastError = { code: 'RATE_LIMIT', message: 'provider rejected ' + secret + ' at ' + worktreePath }
      })
      if (scenario === 'gate-rejected') {
        executionStore.update(record.id, next => {
          next.manualGate = { active: true, reason: 'manual-stop', sinceSeq: 1, turns: 2, sources: ['user-stop'], updatedAt: new Date().toISOString() }
        })
      }
      return { ok: true }
    }
    if (scenario === 'resolve-ghost') {
      // 模拟回执已被恢复入口核回：该投递的身份变化 → 旧页面按钮的指纹过期。
      const targetDelivery = typeof deliveryId === 'string' && deliveryId !== '' ? deliveryId : ('hive-rejected-' + number)
      executionStore.update(record.id, next => {
        const delivery = next.deliveries.find(item => item.id === targetDelivery)
        if (!delivery) throw new Error('delivery not found: ' + targetDelivery)
        delivery.userSeq = 900
        delivery.endSeq = 901
        delivery.endKind = 'completed'
      })
      return { ok: true }
    }
    if (scenario === 'bump-error') {
      executionStore.update(record.id, next => {
        next.lastError = { code: 'NETWORK', message: 'raised again ' + secret, at: new Date().toISOString() }
      })
      return { ok: true }
    }
    throw new Error('unknown scenario: ' + String(scenario))
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      await ensureReady()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'POST' && url.pathname === '/dispatch') {
        const body = await readJsonBody(req)
        sendJson(res, 200, await dispatch(numberOf(body.number), typeof body.deliveryId === 'string' ? body.deliveryId : undefined))
        return
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const body = await readJsonBody(req)
        await sync(numberOf(body.number))
        sendJson(res, 200, await status())
        return
      }
      if (req.method === 'POST' && url.pathname === '/instruct') {
        const body = await readJsonBody(req)
        const text = typeof body.text === 'string' && body.text !== '' ? body.text : '现在进度如何？'
        const requestId = 'user-instruct-' + Date.now()
        const result = await ctx.get('sessionController').prompt({ requestId, sessionId: mainSessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(10000))
        sendJson(res, 200, { ok: true, requestId, mainSessionId, result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/seed') {
        const body = await readJsonBody(req)
        sendJson(res, 200, seed(numberOf(body.number), String(body.scenario ?? ''), String(body.secret ?? ''), typeof body.deliveryId === 'string' ? body.deliveryId : null))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message ?? error) })
    }
  })

  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const controlPath = path.join(stateDir, 'control.json')
    fs.writeFileSync(controlPath, JSON.stringify({ port: address.port, token: config.controlToken }, null, 2) + '\n', { mode: 0o600 })
  })
}
