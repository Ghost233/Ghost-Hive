// Ghost Hive T54b (issue #74, Q95) model-limit probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server, fixture records and explicit
// retry/model-selection endpoints. Spaces, sessions, turns, the production
// capacity service (settle listener + resume screener + T54b/Q95 gates +
// default dispatch), the production reminder service (#59 channel) and
// persistence are the real native DSH / Hive production code. Model failures
// arrive from the loopback stub via scenario files — never from a real
// provider, plan, quota or credential. Five issues across TWO configured
// provider routes exercise same-subscription aggregation (#7/#8/#10 on
// provider A, #9/#11 on provider B).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { syncExecution, readSessionEvents, dispatchIssueExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { deriveIssueEvents } from '../../plugin/dsh-ghost-hive/lib/events.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

export const name = 'hive-model-limit-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'subagents', 'jobs', 'llm', 'agentDefaultModel']

const MAX_BODY_BYTES = 128 * 1024

// Registered planned models per issue: provider A (sol/terra — one shared
// subscription route) and provider B (luna — an independent route). These
// mirror what intake records from the manager session's current selection.
const ISSUES = [
  { number: 7, provider: 'hive-model-limit-mock', model: 'sol' },
  { number: 8, provider: 'hive-model-limit-mock', model: 'terra' },
  { number: 9, provider: 'hive-model-limit-other', model: 'luna' },
  { number: 10, provider: 'hive-model-limit-mock', model: 'terra' },
  { number: 11, provider: 'hive-model-limit-other', model: 'luna' },
].map(entry => ({ ...entry, key: 'github.com/acme-org/service#' + entry.number }))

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

export async function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'controlToken']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-model-limit-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const repoKey = 'github.com/' + owner + '/' + repo
  const body = [
    '## 验收标准',
    '',
    '- [x] 环境准备',
    '- [ ] 核心实现',
    '- [ ] 回归验证',
  ].join('\n')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  // The manager main session must be a REAL native session inside the bound
  // workspace so the production reminder resolution (#59 rules) delivers the
  // model-limit alert into it through the native non-waking notice channel.
  const workspace = await ctx.get('workspaceRegistry').create(workspacePath, 'Hive Model Limit Main')
  const manager = await ctx.get('sessionController').create({ workspaceId: workspace.id })
  const managerSessionId = manager.sessionId

  const now = new Date().toISOString()
  const binding = {
    workspaceId: workspace.id,
    workspaceTitle: workspace.title ?? 'Hive Model Limit Main',
    workspacePath,
    repoName: repo,
    displayName: repo,
    remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'probe', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
    owner: { id: 'owner-model-limit', role: 'repo-owner', displayName: 'Model Limit Owner', createdAt: now, sessionId: null },
    boundAt: now,
  }
  const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Model Limit Probe Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
  fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })

  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

  const space = spaceStore.getSpace(config.spaceId)
  // Issues are taken over ON DEMAND via /intake so the check controls exactly
  // when a not-yet-run task enters the ready queue (true 未运行的新任务).
  function takeIssue(number, provider, model) {
    const issue = issueOf(number)
    const ref = { host: 'github.com', owner, repo, number: issue.number, repoKey, key: issue.key, url: 'https://' + repoKey + '/issues/' + issue.number }
    return intakeStore.takeOver({
      space,
      ref,
      issue: { url: ref.url, title: 'T54b model limits and auth #' + issue.number, state: 'OPEN', labels: [], bodyExcerpt: body, bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
      sessionId: managerSessionId,
      model: { provider: provider ?? issue.provider, model: model ?? issue.model },
      startRequested: true,
      queue: { ready: true, blockers: [] },
    })
  }
  // (no eager seeding: /intake drives every takeover so the check lines up
  // the saved default model with each task's first session)
  const intakes = { listTakeovers: () => intakeStore.listTakeovers() }

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 800) log.shift() }

  // Production capacity service: no resolver/dispatcher overrides, so the real
  // defaultResolveSpace, dispatchDefault (final resume verify + T54b/Q95 gates)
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
  note({ kind: 'assemble', capacity: capacityBackfill.capacity, managerSessionId })

  // Production reminder service (#59 channel): scan is invoked on demand via
  // the control plane; no write hooks fire it implicitly.
  const reminders = createReminderService({
    ctx,
    stateDir,
    intakeStore,
    executionStore,
    store: spaceStore,
  })

  function issueOf(number) {
    const found = ISSUES.find(issue => issue.number === Number(number))
    if (!found) throw new Error('unknown issue number ' + number)
    return found
  }

  function recordOrThrow(number) {
    const issue = issueOf(number)
    const record = executionStore.getByIssue(repoKey, issue.number)
    if (!record) throw new Error('execution record not found for ' + issue.key)
    return record
  }

  function intakeRecord(number) {
    return intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === Number(number)) ?? null
  }

  function issueView(number) {
    const record = executionStore.getByIssue(repoKey, Number(number)) ?? null
    return {
      sessionId: record?.sessionId ?? null,
      seat: record?.seats.at(-1)?.status ?? null,
      deliveries: record?.deliveries.map(delivery => ({
        id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null,
        endError: delivery.endError ?? null,
        modelFailure: delivery.modelFailure ?? null,
        provider: delivery.provider ?? null, model: delivery.model ?? null,
      })) ?? [],
    }
  }

  async function status() {
    const issues = {}
    for (const issue of ISSUES) issues[issue.number] = issueView(issue.number)
    return {
      ok: true,
      pid: process.pid,
      managerSessionId,
      issues,
      capacity: capacityBackfill.snapshot(),
      reminders: reminders.summary(),
      providers: (() => { try { return ctx.get('llm').listProviders().map(entry => entry.id) } catch { return null } })(),
      defaultModel: (() => { try { return ctx.get('agentDefaultModel').current() ?? null } catch { return null } })(),
      log: [...log],
    }
  }

  function modelLimitEvents(number) {
    const record = executionStore.getByIssue(repoKey, Number(number)) ?? null
    return deriveIssueEvents(intakeRecord(number), record).filter(event => event.type === 'model-limit')
  }

  function modelLimitLedger() {
    return [...reminders.ledger().entries()]
      .filter(([id]) => id.includes('model-limit/'))
      .map(([id, row]) => ({ id, status: row.status, attempts: row.attempts, error: row.error ?? null }))
  }

  let explicitSeq = 0
  async function explicitDispatch(number, deliveryId) {
    const issue = issueOf(number)
    recordOrThrow(issue.number)
    const intake = intakeRecord(issue.number)
    const resolvedSpace = spaceStore.getSpace(config.spaceId)
    const repoBinding = allSpaceRepos(resolvedSpace).find(candidate => repositoryKey(candidate) === repoKey)
    explicitSeq += 1
    const slot = { status: 'granted', slotId: 'slot-explicit-' + explicitSeq, issueKey: issue.key, spaceId: config.spaceId, resources: [] }
    return dispatchIssueExecution({
      space: { ...resolvedSpace, repo: repoBinding },
      intake,
      slot,
      worktreeStore,
      executionStore,
      sessionController: ctx.get('sessionController'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
      agents: ctx.get('agents'),
      subagents: ctx.get('subagents'),
      jobs: ctx.get('jobs') ?? null,
      deliveryId: typeof deliveryId === 'string' && deliveryId !== '' ? deliveryId : 'hive-explicit-' + issue.number + '-' + explicitSeq,
      instruction: '',
      env: process.env,
    })
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== config.controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'GET' && url.pathname === '/inbox') {
        // The visible actual projection: derived from the REAL stores, with the
        // real reminder ledger, so duplicates or missed merges show up here.
        const snapshot = buildInboxSnapshot({
          intakes: intakeStore.listTakeovers(),
          executions: executionStore.list(),
          reminderLedger: reminders.ledger(),
          nowMs: Date.now(),
        })
        sendJson(res, 200, {
          filters: snapshot.filters,
          reminderSummary: snapshot.reminderSummary,
          modelLimit: snapshot.events.filter(event => event.type === 'model-limit').map(event => ({
            id: event.id, at: event.at, lane: event.lane, issueKey: event.issueKey,
            issueKeys: event.evidence?.issueKeys ?? null,
            occurrences: event.evidence?.occurrences ?? null,
            limitClass: event.evidence?.limitClass ?? null,
            provider: event.evidence?.provider ?? null,
            reminder: event.reminder ?? null,
          })),
          modelLimitReminders: snapshot.reminders.filter(row => String(row.eventId).includes('model-limit/')).map(row => ({ eventId: row.eventId, lane: row.lane, reminder: row.reminder })),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/model-limit-events') { sendJson(res, 200, modelLimitEvents(url.searchParams.get('issue') ?? 7)); return }
      if (req.method === 'GET' && url.pathname === '/reminders') { sendJson(res, 200, { summary: reminders.summary(), ledger: modelLimitLedger() }); return }
      if (req.method === 'POST' && url.pathname === '/reminders/scan') { await reminders.scan(); sendJson(res, 200, { summary: reminders.summary(), ledger: modelLimitLedger() }); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/default-model') {
        const bodyText = await readJsonBody(req)
        await ctx.get('agentDefaultModel').saveSelection({ provider: bodyText.provider, model: bodyText.model })
        note({ kind: 'default-model', provider: bodyText.provider, model: bodyText.model })
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/intake') {
        const bodyText = await readJsonBody(req)
        sendJson(res, 200, takeIssue(bodyText.issue ?? 10, bodyText.provider, bodyText.model))
        return
      }
      if (req.method === 'POST' && url.pathname === '/backfill') { sendJson(res, 200, await capacityService.tick()); return }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const bodyText = await readJsonBody(req)
        const record = recordOrThrow(bodyText.issue ?? 7)
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/dispatch') {
        const bodyText = await readJsonBody(req)
        sendJson(res, 200, await explicitDispatch(bodyText.issue ?? 7, bodyText.deliveryId))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-model-limit-probe: ' + (error?.stack ?? error))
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
      ctx.logger.info('hive-model-limit-probe: control server listening on 127.0.0.1:' + address.port)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); reminders.dispose(); server.close() }
  })
}
