// Ghost Hive #224 isolated Host probe: real native sessions, tools, worktree switching and evidence.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, resubmitForReview, readReviewTestRuns, observeReviewTestRuns } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoFix } from '../../plugin/dsh-ghost-hive/lib/review/auto-fix.js'
import { prepareRepairReuse } from '../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'
import { workspaceDirectory } from '../../plugin/dsh-ghost-hive/lib/workspace.js'

export const name = 'hive-reuse-probe'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessions', 'agents', 'workingDirectory', 'permissionPresets']
const TEST_CMD = 'node --test tests/check.test.mjs'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const digest = value => createHash('sha256').update(value).digest('hex')
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part?.text ?? '').join('') : ''

export function apply(ctx, config) {
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  // Same production observer as the Hive plugin, bound to this probe's shared store instance.
  observeReviewTestRuns({ ctx, executionStore, canRecord: () => true })
  const owner = config.owner ?? 'acme-org'
  const repo = config.repo ?? 'service'
  const repoKey = `github.com/${owner}/${repo}`
  const space = { id: config.spaceId, name: 'Reuse Probe Space', multiRepoMode: false, repo: {
    workspaceId: 'ws-main-probe', workspaceTitle: 'main', workspacePath, repoName: repo, displayName: repo,
    remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'probe', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null },
  } }
  const intakeFor = (number, title = 'Ticket ' + number) => ({
    id: 'intake-' + number, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-probe',
    repoKey, host: 'github.com', owner, repo, number, url: `https://github.com/${owner}/${repo}/issues/${number}`,
    title, issueState: 'OPEN', takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null },
    startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null }, activity: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
  const intakeStore = { listTakeovers: () => [intakeFor(224), intakeFor(225)], getTakeover: ref => [intakeFor(224), intakeFor(225)].find(item => item.number === ref.number && item.repoKey === ref.repoKey) }
  const notes = []
  const note = entry => { notes.push({ at: new Date().toISOString(), ...entry }); if (notes.length > 500) notes.shift() }
  const pendingDispatches = new Map()
  let reviewer = null

  const native = () => ({ sessionController: ctx.sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') })
  const wd = () => ctx.get('workingDirectory')
  async function gitIn(cwd, args) { try { const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const { stdout } = await promisify(execFile)('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }); return stdout.trim() } catch (error) { throw new Error('git ' + args.join(' ') + ': ' + String(error.stderr ?? error.message).slice(0, 500)) } }
  async function waitDeliverySettled(number, deliveryId, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const record = executionStore.getByIssue(repoKey, number)
      const delivery = record?.deliveries.find(item => item.id === deliveryId)
      if (delivery && (delivery.status === 'observed' || delivery.status === 'rejected' || delivery.status === 'unknown')) {
        if (delivery.status !== 'observed' || record.seats.at(-1)?.status === 'released') return record
      }
      await syncExecution({ executionStore, executionId: record.id, ...native() }).catch(error => note({ kind: 'sync-error', error: String(error?.message ?? error).slice(0, 500) }))
      await sleep(300)
    }
    throw new Error('timeout waiting for delivery ' + deliveryId)
  }
  async function dispatchFor(number, body) {
    const target = intakeFor(number)
    const deliveryId = body.deliveryId ?? 'delivery-' + number
    const slot = { slotId: body.slotId ?? 'slot-' + number, status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + number }
    const record = await dispatchIssueExecution({
      space, intake: target, slot, intakeStore, worktreeStore, executionStore,
      sessionController: ctx.sessionController, workspaceRegistry: ctx.workspaceRegistry,
      agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
      deliveryId, instruction: body.instruction ?? '', env: process.env, reviewStore,
      workingDirectory: wd(),
    })
    const settled = await waitDeliverySettled(number, deliveryId)
    note({ kind: 'dispatch', number, deliveryId, sessionId: settled.sessionId, seat: settled.seats.at(-1)?.status })
    return { settled, record }
  }
  async function dispatchStart(number, body) {
    const key = number + ':' + (body.deliveryId ?? 'delivery-' + number)
    if (pendingDispatches.has(key)) return { started: true, duplicate: true }
    const promise = dispatchFor(number, body).then(result => ({ ok: true, result }), error => ({ ok: false, error: String(error?.stack ?? error) }))
    pendingDispatches.set(key, promise)
    promise.finally(() => { /* keep settled result for read */ })
    return { started: true, key }
  }
  function completionOf(number, deliveryId) {
    const key = number + ':' + (deliveryId ?? 'delivery-' + number)
    if (!pendingDispatches.has(key)) return { present: false }
    return { present: true, done: false }
  }
  function testRunsOf(number) { return executionStore.getByIssue(repoKey, number)?.testRuns ?? [] }
  function nativeRuns(number, sessionId, head = null) {
    return testRunsOf(number).filter(run => run.sessionId === sessionId && (head === null || run.head === head)).map(run => ({
      sessionId: run.sessionId, seq: run.callSeq, command: TEST_CMD, exitCode: run.exitCode,
      cwd: run.cwd, head: run.head, headBefore: run.head, statusBefore: '',
    }))
  }
  const axes = () => Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: 'probe checked ' + key + ' against original issue and candidate.' }]))
  async function ensureReviewer() {
    if (reviewer) return reviewer
    const rows = ctx.workspaceRegistry.list()
    const main = rows.find(item => workspaceDirectory(ctx.workspaceRegistry, item) === workspacePath) ?? rows[0] ?? ctx.workspaceRegistry.get('ws-main-probe')
    if (!main?.id) throw new Error('reviewer workspace missing: ' + JSON.stringify(rows.map(item => ({ id: item.id, path: item.path, directory: item.directory }))))
    const created = await ctx.sessionController.create({ workspaceId: main.id })
    reviewer = { sessionId: created.sessionId }
    return reviewer
  }
  async function startReview(number, body) {
    const execution = executionStore.getByIssue(repoKey, number)
    const rev = await ensureReviewer()
    const started = await startIndependentReview({
      space, intake: intakeFor(number), executionStore, reviewStore, sessionController: ctx.sessionController,
      executionId: execution.id, reviewer: rev,
      requirements: { source: intakeFor(number).url, title: intakeFor(number).title, body: body.requirements ?? 'Keep ticket scope only; tests must pass on the clean candidate.' },
    })
    return started
  }
  async function submit(number, reviewId, verdict, summary = 'probe finding') {
    const record = reviewStore.getById(reviewId)
    const execution = executionStore.getById(record.executionId)
    const runs = nativeRuns(number, execution.sessionId ?? record.activeExecutorSessionId ?? record.executorSessionId, record.currentCandidate?.commit ?? null)
    const findings = verdict === 'fail' ? [{ category: 'requirement-omission', summary, evidence: 'Probe requires an actual fix on the original branch.', location: 'a.txt' }] : []
    return submitReviewRound({ reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: axes(), findings, tests: [{ command: TEST_CMD }], nativeTestRuns: runs })
  }
  const autoFixes = new Map()
  function autoFixService() {
    if (autoFixes.has('service')) return autoFixes.get('service')
    const service = createReviewAutoFix({
      reviewStore, executionStore, intakeStore, nativeServices: native,
      canAct: () => ({ allowed: true }), capacity: () => ({ allowed: true }),
      acquireSeat: ({ review, round }) => {
        const acquired = executionStore.acquireSeat({ space: { id: review.spaceId }, intake: { repoKey: review.repoKey, number: review.number }, slot: { slotId: 'review-fix-' + review.id + '-' + round.round, status: 'granted', spaceId: review.spaceId, issueKey: review.issueKey, resources: [] } })
        return { granted: true, seatId: acquired.seat.id }
      },
      onDelivered: ({ sessionId }) => note({ kind: 'autofix-delivered', sessionId }),
      sessionReuse: ({ review, targetSessionId, execution, acquireSeat }) => prepareRepairReuse({
        review, reviewStore, executionId: execution.id, executionStore, sessionController: ctx.sessionController,
        workspaceRegistry: ctx.workspaceRegistry, agents: ctx.get('agents'), workingDirectory: wd(), acquireSeat,
      }),
    })
    autoFixes.set('service', service)
    return service
  }
  async function status() {
    const records = await Promise.all(executionStore.list().map(async record => ({ ...record, head: record.worktreePath ? await gitIn(record.worktreePath, ['rev-parse', 'HEAD']).catch(() => null) : null, branchActual: record.worktreePath ? await gitIn(record.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null) : null, statusShort: record.worktreePath ? await gitIn(record.worktreePath, ['status', '--porcelain']).catch(() => '') : null })))
    const agents = []
    for (const record of executionStore.list()) {
      for (const sid of new Set([record.sessionId, ...(record.sessions ?? []).map(item => item.sessionId)].filter(Boolean))) {
        const agent = ctx.get('agents')?.get(sid)
        const preset = agent?.session && ctx.permissionPresets.current(agent.session)
        const sandbox = preset === 'boundary-workspace-write' ? ctx.permissionPresets.resolve(preset).sandbox : null
        if (agent) agents.push({ sessionId: sid, preset, sandbox, status: agent.status, effectiveCwd: (() => { try { return wd()?.get(agent.session ?? agent) } catch { return null } })(), headerCwd: agent.session?.header?.cwd ?? null })
      }
    }
    const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, cwd: item.cwd ?? null }))
    const workspaces = ctx.workspaceRegistry.list().map(item => ({ id: item.id, path: (() => { try { return workspaceDirectory(ctx.workspaceRegistry, item) } catch { return item.path ?? null } })(), directory: item.directory ?? null, sessionIds: [...(item.sessionIds ?? [])] }))
    const nativeStates = {}
    for (const item of rows) nativeStates[item.sessionId] = await ctx.sessionController.state({ sessionId: item.sessionId }, AbortSignal.timeout(20_000)).catch(error => ({ error: String(error?.message ?? error) }))
    return { ok: true, pid: process.pid, dshHome: process.env.DSH_HOME, repoKey, records, agents, rows, workspaces, nativeStates, reviews: reviewStore.list(), testRuns: executionStore.list().map(r => ({ issueKey: r.issueKey, worktreePath: r.worktreePath, branch: r.branch, runs: r.testRuns ?? [] })), notes, pending: [...pendingDispatches.keys()] }
  }
  const token = config.controlToken
  const sendJson = (res, code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
  const readBody = req => new Promise((resolve, reject) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } }); req.on('error', reject) })
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== token) { sendJson(res, 403, { error: 'forbidden' }); return }
      const url = new URL(req.url, 'http://127.0.0.1')
      const body = req.method === 'POST' ? await readBody(req) : {}
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'POST' && url.pathname === '/dispatch') { const result = await dispatchFor(body.number ?? 224, body); sendJson(res, 200, result); return }
      if (req.method === 'POST' && url.pathname === '/dispatch/start') { sendJson(res, 200, await dispatchStart(body.number ?? 225, body)); return }
      if (req.method === 'POST' && url.pathname === '/dispatch/wait') {
        const key = (body.number ?? 225) + ':' + (body.deliveryId ?? 'delivery-' + (body.number ?? 225))
        const result = await pendingDispatches.get(key)
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/review/start') { sendJson(res, 200, await startReview(body.number ?? 224, body)); return }
      if (req.method === 'POST' && url.pathname === '/review/submit') { sendJson(res, 200, await submit(body.number ?? 224, body.reviewId, body.verdict ?? 'fail', body.summary)); return }
      if (req.method === 'POST' && url.pathname === '/review/resubmit') { sendJson(res, 200, await resubmitForReview({ reviewStore, reviewId: body.reviewId })); return }
      if (req.method === 'POST' && url.pathname === '/review/evidence') { sendJson(res, 200, await readReviewTestRuns({ record: reviewStore.getById(body.reviewId), tests: [{ command: TEST_CMD }], executionStore, sessionController: ctx.sessionController, signal: AbortSignal.timeout(20_000) })); return }
      if (req.method === 'POST' && url.pathname === '/autofix') {
        const service = autoFixService()
        const result = body.action === 'queue' ? await service.processQueue() : await service.trigger({ reviewId: body.reviewId, roundNumber: body.roundNumber ?? 1 })
        const pending = []
        if (result?.sent === true) pending.push({ reviewId: result.reviewId, deliveryId: result.autoFix?.deliveryId })
        for (const item of result?.results ?? []) if (item?.sent === true) pending.push({ reviewId: item.reviewId, deliveryId: item.autoFix?.deliveryId })
        for (const item of pending) {
          const review = reviewStore.getById(item.reviewId)
          if (review && item.deliveryId) {
            await waitDeliverySettled(review.number, item.deliveryId)
            await service.sync({ reviewId: item.reviewId }).catch(() => null)
          }
        }
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/park') {
        const record = executionStore.getByIssue(repoKey, body.number)
        const agent = ctx.get('agents')?.get(record.sessionId)
        const before = (() => { try { return wd().get(agent.session ?? agent) } catch { return null } })()
        await wd().set(agent, record.worktreePath, AbortSignal.timeout(20_000))
        // Fixture-only human workspace move: keep native membership consistent with the parked directory.
        const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
        const same = dir => { try { return fs.realpathSync(dir) === fs.realpathSync(record.worktreePath) } catch { return false } }
        const target = registry.list().map(w => registry.get ? registry.get(w.id) ?? w : w).find(w => same(workspaceDirectory(registry, w)))
        if (!target) throw new Error('park target workspace missing')
        for (const w of registry.list()) { const live = registry.get ? registry.get(w.id) ?? w : w; if (live.id !== target.id && live.sessionIds.includes(record.sessionId)) await live.detachSession(record.sessionId) }
        if (!target.sessionIds.includes(record.sessionId)) await target.attachSession(record.sessionId)
        sendJson(res, 200, { sessionId: record.sessionId, before, after: wd().get(agent.session ?? agent), worktreePath: record.worktreePath, workspaceId: target.id })
        return
      }
      if (req.method === 'POST' && url.pathname === '/permission-probe') {
        let sessionId = body.sessionId
        if (body.create === true) {
          const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
          const workspaceRow = registry.list()[0]
          if (!workspaceRow) throw new Error('boundary workspace missing')
          sessionId = (await ctx.sessionController.create({ workspaceId: workspaceRow.id })).sessionId
        }
        const active = ctx.sessions.get(sessionId)
        if (!active || ctx.permissionPresets.current(active) !== 'boundary-workspace-write' ||
            ctx.permissionPresets.resolve('boundary-workspace-write').sandbox !== 'workspace-write') {
          throw new Error('Outside write probe requires a restricted session')
        }
        const before = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20_000))
        const baselineSeq = before.length ? Math.max(...before.map(e => e.seq)) : 0
        const requestId = 'perm-probe-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8)
        const promptResult = await ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: 'REUSE-PERM: attempt only the synthetic outside-workspace write, then finish.' }] }, AbortSignal.timeout(30_000))
        let fresh = []
        const deadline = Date.now() + 45_000
        while (Date.now() < deadline) {
          const all = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20_000))
          fresh = all.filter(e => e.seq > baselineSeq)
          if (fresh.some(event => event.type === 'turn/end')) break
          await sleep(250)
        }
        sendJson(res, 200, { sessionId, requestId, promptResult, baselineSeq, events: fresh })
        return
      }
      if (req.method === 'POST' && url.pathname === '/after' && body.action === 'queue') { sendJson(res, 200, await autoFixService().processQueue()); return }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-reuse-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error), stack: String(error?.stack ?? '') })
      else res.end()
    }
  })
  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ pid: process.pid, port: address.port, token, startedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info('hive-reuse-probe: control listening on ' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
