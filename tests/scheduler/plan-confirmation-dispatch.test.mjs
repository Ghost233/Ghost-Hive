import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { executeCoordinateIteration, summarizePlanAcceptance } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'
import { issueBatchStartAuthorization, reissueBatchStartAuthorization, verifyBatchStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/batch-authorization.js'
import { dispatchIssueExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 20))
const MAIN = 'session-main'
const execFileAsync = promisify(execFile)
const git = (cwd, args) => execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })

// Real local Git fixture. Only fetch is redirected to the fixture's local bare
// remote; no network or user repository is touched.
function localFetchExec(localRemote) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, options)
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], options)
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head])
    return result
  }
}
async function initWorktreeWorkspace(root, name) {
  const base = path.join(root, 'worktree-fixture-' + name)
  const remote = path.join(base, 'remote.git')
  const seed = path.join(base, 'seed')
  const checkout = path.join(root, 'ws-' + name)
  const home = path.join(base, 'home')
  fs.mkdirSync(seed, { recursive: true }); fs.mkdirSync(home, { recursive: true })
  await execFileAsync('git', ['init', '--bare', remote])
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test']); await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n'); fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.']); await git(seed, ['commit', '-m', 'initial']); await git(seed, ['remote', 'add', 'origin', remote]); await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev']); fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n'); await git(seed, ['add', '.']); await git(seed, ['commit', '-m', 'dev base']); await git(seed, ['push', 'origin', 'dev'])
  await git(seed, ['checkout', 'main'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', `https://github.com/acme-org/service-${name}.git`])
  await git(checkout, ['config', 'user.email', 'hive@example.test']); await git(checkout, ['config', 'user.name', 'Hive Test'])
  return { remote, checkout: fs.realpathSync(checkout), exec: localFetchExec(remote), env: { PATH: process.env.PATH, HOME: home, DSH_HOME: path.join(home, '.dsh') } }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-145-dispatch-'))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: '按仓确认调度空间', multiRepoMode: true })
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const members = new Map()
  const workspaces = new Map()
  const bind = name => {
    const workspaceId = 'ws-' + name
    const workspacePath = path.join(root, workspaceId)
    members.set(workspaceId, new Set([MAIN]))
    workspaces.set(workspaceId, { id: workspaceId, title: name + ' 工作区', path: workspacePath })
    const facts = {
        gitRoot: workspacePath, repoName: 'service-' + name,
        remote: { name: 'origin', url: `https://github.com/acme-org/service-${name}.git`, host: 'github.com', owner: 'acme-org', repo: 'service-' + name },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
    }
    const binding = { spaceId: space.id, workspace: workspaces.get(workspaceId), repoFacts: facts }
    if (name === 'coord') store.enableMultiRepo(binding)
    else store.bindWorkspace(binding)
  }
  for (const name of ['coord', 'alpha', 'beta', 'gamma', 'delta']) bind(name)
  store.setManagerSession({ spaceId: space.id, sessionId: MAIN })
  let seq = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const set = members.get(id); const ws = workspaces.get(id); return set && ws ? { ...ws, sessionIds: [...set] } : undefined },
      list() { return [...members.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = 'session-owner-' + String(events.size + 1).padStart(3, '0')
        events.set(sessionId, [])
        members.get(workspaceId).add(sessionId)
        liveSessions.set(sessionId, { id: sessionId, snapshotEvents: () => events.get(sessionId) ?? [] })
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session) { calls.push({ type: 'preset', sessionId: session.id, preset: 'read-only' }) } },
  }
  ctx._listeners = []
  ctx.on = (name, fn) => { if (name === 'session/event') ctx._listeners.push(fn) }
  ctx.effect = fn => { const dispose = fn(); if (typeof dispose === 'function') ctx._disposers.push(dispose) }
  ctx._disposers = []
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners) listener({ id: sessionId }, event)
  }
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const consult = createConsultService({
    ctx, store, intakeStore, executionStore, stateDir: path.join(root, 'consult-state'),
    assertCoordinator: (spaceId, sessionId) => spaceId === space.id && sessionId === MAIN,
  })
  return { root, store, spaceId: space.id, intakeStore, executionStore, ctx, calls, emit, consult }
}

const keyOf = (name, n) => `github.com/acme-org/service-${name}#${n}`
const issueFor = ref => ({
  number: ref.number, title: '工单 ' + ref.number, url: ref.url, state: 'OPEN', labels: [], updatedAt: '2026-12-25T00:00:00.000Z',
  bodyExcerpt: '', bodyTruncated: false,
  blockedBy: ref.number === 2 && ref.repo === 'service-alpha' ? [{ key: keyOf('alpha', 1), number: 1, title: '接口准备' }]
    : ref.number === 4 && ref.repo === 'service-gamma' ? [{ key: keyOf('alpha', 2), number: 2, title: '实现准备' }] : [],
  blockedByTotal: 0, blockedByTruncated: false, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
})
const ownerAgent = (cwd, text) => ({
  session: { id: MAIN, header: { id: MAIN, cwd }, readEvents: async () => [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ] },
  model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
})

test('#145 production wiring: consult+intake+ready queue+capacity holds unnotified or unverified work, dispatches only confirmed tickets, respects real dependencies, supplements remaining and never resends duplicates', async () => {
  const f = setup()
  try {
    const space = f.store.getSpace(f.spaceId)
    const refs = ['acme-org/service-alpha#1', 'acme-org/service-alpha#2', 'acme-org/service-beta#3', 'acme-org/service-gamma#4']
    const expectedKeys = [keyOf('alpha', 1), keyOf('alpha', 2), keyOf('beta', 3), keyOf('gamma', 4)]
    const run = text => executeCoordinateIteration({
      listSpaces: () => f.store.listSpaces(),
      workspaceRegistry: f.ctx.workspaceRegistry,
      agent: ownerAgent(space.coordinationRepo.workspacePath, text),
      spaceId: f.spaceId,
      references: refs,
      intakeStore: f.intakeStore,
      consult: f.consult,
      readIssue: async ({ ref }) => issueFor(ref),
    })
    const text = '制定迭代计划：' + refs.join(' ') + '，并开工，协商'
    const first = await run(text)
    assert.equal(first.plan.dispatch.started, true)
    assert.equal(first.plan.dispatch.dispatched, false, 'planning itself never dispatches')
    assert.equal(first.deliveries.length, 3)
    assert.ok(first.deliveries.every(item => item.delivered === true))
    assert.equal(first.registration.records.length, 4)
    assert.deepEqual(f.intakeStore.listTakeovers().map(record => [record.number, record.role, record.parentKey, record.directParentKey]), [
      [1, 'root', null, null], [2, 'root', null, null], [3, 'root', null, null], [4, 'root', null, null],
    ], 'a batch of previously unowned tasks creates independent roots, never a synthetic parent or children')
    assert.deepEqual(first.registration.createdKeys.slice().sort(), expectedKeys.slice().sort())
    assert.ok(f.intakeStore.listTakeovers().every(record => record.plan === undefined), 'handoff evidence is not stored as a fake ownership plan')
    const evidence = f.intakeStore.getPlanHandoff({ spaceId: f.spaceId, issueKey: keyOf('beta', 3) })
    assert.equal(evidence.planId, first.plan.planId)
    assert.deepEqual(evidence.issueKeys, expectedKeys.slice().sort())
    assert.equal(openIntakeStore(path.join(f.root, 'intakes.json')).getPlanHandoff({ spaceId: f.spaceId, issueKey: keyOf('beta', 3) }).planId, first.plan.planId, 'handoff evidence persists across a fresh store handle without touching ownership records')
    // Unrelated standalone task: never part of this per-repository handoff.
    const standaloneRef = { host: 'github.com', owner: 'acme-org', repo: 'service-delta', number: 9, repoKey: 'github.com/acme-org/service-delta', key: keyOf('delta', 9), url: 'https://github.com/acme-org/service-delta/issues/9' }
    f.intakeStore.takeOver({ space, ref: standaloneRef, issue: issueFor(standaloneRef), sessionId: MAIN, startRequested: true, queue: { ready: true, blockers: [] }, claimMainSession: true })
    const dispatched = []
    const { capacityBackfill, capacityService } = createCapacityService({}, {
      store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore,
    }, {
      capacity: 5, capacityConsult: f.consult,
      capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
      capacitySpaceLifecycle: () => 'active',
      capacityDispatchOverride: async ({ space, intake, slot, deliveryId }) => {
        dispatched.push(intake.repoKey + '#' + intake.number)
        const { record } = f.executionStore.acquireSeat({ space, intake, slot })
        f.executionStore.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: 'exec-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
          next.seats.at(-1).deliveryId = deliveryId
        })
        return f.executionStore.getById(record.id)
      },
    })
    const fullRepo = name => name.startsWith('github.com/') ? name : 'github.com/acme-org/service-' + name
    const envelopeOf = name => first.plan.handoff.ownerEnvelopes.find(item => item.repoKey === fullRepo(name))
    const sessionOf = name => first.deliveries.find(item => item.repoKey === fullRepo(name)).ownerSessionId
    const receipt = (repoKey, results, subset = null) => {
      const envelope = envelopeOf(repoKey)
      const normalizedRepo = fullRepo(repoKey)
      const issueKeys = subset ?? envelope.issueKeys
      return {
        repoKey: normalizedRepo, ownerId: envelope.ownerId, issueKeys,
        items: issueKeys.map(key => ({ issueKey: key, ownerId: envelope.ownerId, result: results[Number(key.split('#')[1])], splitSummary: '核对依赖与安排后处理 ' + key.split('#')[1] })),
      }
    }
    const speak = async (repoKey, answer, planReceipt = undefined) => {
      const payload = { consultId: envelopeOf(repoKey).consultId, answer, ...(planReceipt ? { planReceipt } : {}) }
      f.emit(sessionOf(repoKey), 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify(payload) }] } })
      await flush()
    }
    const acceptance = () => summarizePlanAcceptance({ plan: first.plan, consultStatus: f.consult.getStatus(f.spaceId), mainSessionId: MAIN })
    const mainRoutes = () => f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === MAIN).length
    const heldKeys = () => f.executionStore.list().filter(item => item.seats.at(-1)?.status === 'held').map(item => item.repoKey + '#' + item.number).sort()

    const preview0 = capacityBackfill.preview()
    assert.deepEqual(preview0.wouldGrant, [keyOf('delta', 9)], 'notified work waits while the unrelated standalone task is unaffected')
    assert.equal(dispatched.length, 0, 'read-only preview neither reserves nor dispatches')
    const tick0 = await capacityService.tick()
    assert.deepEqual(tick0.granted, [keyOf('delta', 9)])
    assert.deepEqual(dispatched, [keyOf('delta', 9)])
    assert.deepEqual(heldKeys(), [keyOf('delta', 9)], 'only notification receipts never reserve a seat')

    await speak('alpha', '已收到，稍后逐单确认。')
    const afterOrdinary = acceptance()
    assert.equal(afterOrdinary.repos.find(item => item.repoKey === 'github.com/acme-org/service-alpha').status, 'pending-acceptance')
    assert.equal(afterOrdinary.confirmation.items.find(item => item.issueKey === keyOf('alpha', 1)).state, 'awaiting-confirmation')
    const routesAfterOrdinary = mainRoutes()
    assert.equal(routesAfterOrdinary, 1)
    await speak('alpha', '已收到，稍后逐单确认。')
    const retryOrdinary = await f.consult.retryReply({ spaceId: f.spaceId, replyId: 'reply:' + envelopeOf('github.com/acme-org/service-alpha').consultId })
    assert.equal(retryOrdinary.duplicate, true)
    assert.equal(mainRoutes(), routesAfterOrdinary, 'ordinary acknowledgement is not resent')
    assert.equal(capacityBackfill.preview().wouldGrant.length, 0)
    assert.deepEqual(heldKeys(), [keyOf('delta', 9)])

    // A routed malformed formal reply stays fail-closed and does not reserve or dispatch.
    const malformed = receipt('github.com/acme-org/service-alpha', { 1: 'accepted', 2: 'deferred' })
    malformed.ownerId = 'forged-owner'
    await speak('alpha', '先提交一份有误的回执。', malformed)
    const afterMalformed = acceptance()
    assert.equal(afterMalformed.repos.find(item => item.repoKey === 'github.com/acme-org/service-alpha').status, 'invalid')
    assert.equal(afterMalformed.confirmation.items.find(item => item.issueKey === keyOf('alpha', 1)).state, 'awaiting-verification')
    const afterMalformedPreview = capacityBackfill.preview()
    assert.deepEqual(afterMalformedPreview.wouldGrant, [])
    assert.ok(afterMalformedPreview.skipped.some(item => item.issueKey === keyOf('alpha', 1) && item.reason === 'plan-confirmation' && item.state === 'awaiting-verification'))
    assert.deepEqual(heldKeys(), [keyOf('delta', 9)])

    // Partial formal acceptance: alpha 1 accepted / alpha 2 deferred; beta 3 frozen; gamma 4 confirmed but its real prerequisite alpha 2 is not.
    await speak('beta', '本仓确认。', receipt('github.com/acme-org/service-beta', { 3: 'accepted' }))
    await speak('gamma', '本仓确认，按真实前置执行。', receipt('github.com/acme-org/service-gamma', { 4: 'accepted' }))
    await speak('alpha', '先接 alpha 1，alpha 2 暂缓。', receipt('github.com/acme-org/service-alpha', { 1: 'accepted', 2: 'deferred' }))
    const partial = acceptance()
    assert.equal(partial.confirmation.items.find(item => item.issueKey === keyOf('alpha', 1)).state, 'confirmed')
    assert.equal(partial.confirmation.items.find(item => item.issueKey === keyOf('alpha', 2)).state, 'deferred')
    assert.equal(partial.confirmation.items.find(item => item.issueKey === keyOf('gamma', 4)).state, 'awaiting-dependency')
    assert.deepEqual(partial.confirmation.items.find(item => item.issueKey === keyOf('gamma', 4)).waitingFor, [keyOf('alpha', 2)])
    const partialPreview = capacityBackfill.preview()
    assert.deepEqual(partialPreview.wouldGrant.slice().sort(), [keyOf('alpha', 1), keyOf('beta', 3)].sort(), 'real dependency waits while unrelated confirmed work proceeds')
    assert.ok(partialPreview.skipped.some(item => item.issueKey === keyOf('gamma', 4) && item.state === 'awaiting-dependency'))
    const tickPartial = await capacityService.tick()
    assert.deepEqual(tickPartial.granted.slice().sort(), [keyOf('alpha', 1), keyOf('beta', 3)].sort())
    assert.deepEqual(dispatched.slice().sort(), [keyOf('delta', 9), keyOf('alpha', 1), keyOf('beta', 3)].sort())
    assert.deepEqual(heldKeys(), [keyOf('delta', 9), keyOf('alpha', 1), keyOf('beta', 3)].sort())

    // Duplicate delivery/tick/retry never sends a held task or routed reply again.
    const routesBefore = mainRoutes()
    await f.consult.retryReply({ spaceId: f.spaceId, replyId: 'reply:' + envelopeOf('github.com/acme-org/service-beta').consultId })
    await speak('beta', '本仓确认。', receipt('github.com/acme-org/service-beta', { 3: 'accepted' }))
    assert.equal(mainRoutes(), routesBefore, 'duplicate formal reply is not rerouted')
    const idle = await capacityService.tick()
    assert.deepEqual(idle.granted, [])
    assert.equal(dispatched.filter(key => key === keyOf('alpha', 1)).length, 1)
    assert.equal(dispatched.filter(key => key === keyOf('beta', 3)).length, 1)
    assert.equal(dispatched.filter(key => key === keyOf('delta', 9)).length, 1)

    // Supplement only the previously deferred ticket. The earlier formal receipt and ordinary reply stay in history.
    await speak('alpha', '补充确认剩余的 alpha 2。', receipt('github.com/acme-org/service-alpha', { 2: 'accepted' }, [keyOf('alpha', 2)]))
    const completed = acceptance()
    assert.equal(completed.complete, true)
    assert.deepEqual(completed.confirmation.dispatchableIssueKeys.slice().sort(), expectedKeys.sort())
    const alphaHistory = f.consult.getStatus(f.spaceId).replies.filter(item => item.consultId === envelopeOf('github.com/acme-org/service-alpha').consultId)
    assert.equal(alphaHistory.length, 4, 'ordinary, malformed formal, partial formal and supplement are preserved')
    assert.equal(alphaHistory[0].replyId, 'reply:' + envelopeOf('github.com/acme-org/service-alpha').consultId)
    assert.equal(Object.hasOwn(alphaHistory[0], 'planReceipt'), false)
    assert.deepEqual(alphaHistory[2].planReceipt, receipt('github.com/acme-org/service-alpha', { 1: 'accepted', 2: 'deferred' }))
    assert.deepEqual(alphaHistory[3].planReceipt.issueKeys, [keyOf('alpha', 2)])
    const tickSupplement = await capacityService.tick()
    assert.deepEqual(tickSupplement.granted.slice().sort(), [keyOf('alpha', 2), keyOf('gamma', 4)].sort())
    assert.deepEqual(dispatched, [keyOf('delta', 9), keyOf('alpha', 1), keyOf('beta', 3), keyOf('alpha', 2), keyOf('gamma', 4)], 'each confirmed ticket dispatches exactly once')
    assert.deepEqual(heldKeys(), [keyOf('delta', 9), ...expectedKeys].sort())
    assert.deepEqual((await capacityService.tick()).granted, [])
    assert.equal(capacityBackfill.snapshot().reservations.length, 0)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('#145 handoff evidence is separate from ownership: existing root/child plans and shared authorization stay unchanged, reverse batches agree, and confirmed existing records dispatch through the real scheduler', async () => {
  const refOf = (name, number) => ({ host: 'github.com', owner: 'acme-org', repo: 'service-' + name, number, repoKey: `github.com/acme-org/service-${name}`, key: keyOf(name, number), url: `https://github.com/acme-org/service-${name}/issues/${number}` })
  const build = () => {
    const f = setup()
    const space = f.store.getSpace(f.spaceId)
    const rootRef = refOf('alpha', 1)
    const childRef = refOf('beta', 3)
    const realPlan = {
      version: 1, planId: 'existing-real-ownership-plan', items: [
        { key: rootRef.key, repoKey: rootRef.repoKey, number: 1, role: 'root', included: true, summary: false, executableScope: 'ready', dependencies: [], dependenciesMissing: [], externalDependencies: [] },
        { key: childRef.key, repoKey: childRef.repoKey, number: 3, role: 'child', parentKey: rootRef.key, included: true, summary: false, executableScope: 'ready', dependencies: [], dependenciesMissing: [], externalDependencies: [] },
      ],
    }
    f.intakeStore.takeOverPlan({
      space, rootRef, rootIssue: issueFor(rootRef), plan: realPlan,
      included: [{ item: realPlan.items[1], ref: childRef, issue: issueFor(childRef) }],
      sessionId: MAIN, startRequested: true, claimMainSession: true,
    })
    const ledgerRef = refOf('delta', 9)
    f.intakeStore.takeOver({ space, ref: ledgerRef, issue: issueFor(ledgerRef), sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true })
    const before = new Map(f.intakeStore.listTakeovers().map(record => [record.repoKey + '#' + record.number, structuredClone(record)]))
    assert.equal(before.size, 3, 'fixture pre-registers a real root, its child and a shared-auth standalone record')
    const run = async names => {
      const references = names.map(text => text.replace(':', '#').replace('alpha', 'acme-org/service-alpha').replace('beta', 'acme-org/service-beta').replace('gamma', 'acme-org/service-gamma').replace('delta', 'acme-org/service-delta'))
      const text = '制定迭代计划：' + references.join(' ') + '，并开工，协商'
      const result = await executeCoordinateIteration({
        listSpaces: () => f.store.listSpaces(), workspaceRegistry: f.ctx.workspaceRegistry,
        agent: ownerAgent(space.coordinationRepo.workspacePath, text), spaceId: f.spaceId,
        references, intakeStore: f.intakeStore, consult: f.consult, readIssue: async ({ ref }) => issueFor(ref),
      })
      return result
    }
    return { f, space, before, run }
  }
  const forward = build()
  const worktreeWorkspace = await initWorktreeWorkspace(forward.f.root, 'delta')
  const realWorktreeStore = openWorktreeStore(path.join(forward.f.root, 'worktree-registrations.json'))
  let reverse = null
  try {
    const first = await forward.run(['alpha:1', 'beta:3', 'gamma:3', 'delta:9'])
    assert.deepEqual(first.registration.createdKeys, [keyOf('gamma', 3)], 'only an absent ticket gets a new record')
    assert.deepEqual(first.registration.existingKeys.slice().sort(), [keyOf('alpha', 1), keyOf('beta', 3), keyOf('delta', 9)].sort())
    const after = new Map(forward.f.intakeStore.listTakeovers().map(record => [record.repoKey + '#' + record.number, record]))
    for (const existingKey of [keyOf('alpha', 1), keyOf('beta', 3), keyOf('delta', 9)]) {
      assert.deepEqual(after.get(existingKey), forward.before.get(existingKey), `${existingKey} ownership, real plan and shared start authorization are byte-identical`)
    }
    assert.equal(after.get(keyOf('alpha', 1)).plan.planId, 'existing-real-ownership-plan', 'the real root plan is not overwritten')
    assert.equal(after.get(keyOf('beta', 3)).parentKey, keyOf('alpha', 1), 'the existing real child keeps its original parent')
    assert.equal(after.get(keyOf('gamma', 3)).role, 'root')
    assert.equal(after.get(keyOf('gamma', 3)).parentKey, null, 'a new item does not become a child of the first batch entry')
    assert.equal(after.get(keyOf('delta', 9)).startIntent.requested, false, 'shared authorization is not rewritten')
    assert.equal(forward.f.intakeStore.getPlanHandoff({ spaceId: forward.space.id, issueKey: keyOf('gamma', 3) }).planId, first.plan.planId)
    assert.equal(forward.f.intakeStore.getPlanHandoff({ spaceId: forward.space.id, issueKey: keyOf('delta', 9) }).planId, first.plan.planId, 'confirmation evidence lives in the separate handoff ledger for existing records too')

    // Confirm every ticket through the real consult service. Existing records retain their
    // original plans/parents/start flags while the scheduler consumes the handoff consent directly.
    const fullRepo = name => 'github.com/acme-org/service-' + name
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
      const repoKey = fullRepo(name)
      const envelope = first.plan.handoff.ownerEnvelopes.find(item => item.repoKey === repoKey)
      const delivery = first.deliveries.find(item => item.repoKey === repoKey)
      const receipt = {
        repoKey, ownerId: envelope.ownerId, issueKeys: envelope.issueKeys,
        items: envelope.issueKeys.map(issueKey => ({ issueKey, ownerId: envelope.ownerId, result: 'accepted', splitSummary: '保留真实归属，逐单确认安排' })),
      }
      forward.f.emit(delivery.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: envelope.consultId, answer: '逐单正式确认。', planReceipt: receipt }) }] } })
    }
    await flush()
    const dispatched = []
    let deltaPreparationError = null
    let deltaPrepared = null
    let deltaDispatchInput = null
    let deltaDispatchSlot = null
    const { capacityService } = createCapacityService({}, { store: forward.f.store, intakeStore: forward.f.intakeStore, executionStore: forward.f.executionStore }, {
      capacity: 4, capacityConsult: forward.f.consult,
      capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
      capacitySpaceLifecycle: () => 'active',
      capacityDispatchOverride: async ({ space, intake, slot, deliveryId }) => {
        if (intake.number === 9) {
          deltaDispatchInput = intake
          deltaDispatchSlot = slot
          try {
            deltaPrepared = await prepareIssueWorktree({ space: forward.space, intake, slot, store: realWorktreeStore, exec: worktreeWorkspace.exec, env: worktreeWorkspace.env })
          } catch (error) {
            deltaPreparationError = error
            throw error
          }
        }
        dispatched.push(intake.repoKey + '#' + intake.number)
        const { record } = forward.f.executionStore.acquireSeat({ space, intake, slot })
        forward.f.executionStore.update(record.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: 'exec-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
          next.seats.at(-1).deliveryId = deliveryId
        })
        return forward.f.executionStore.getById(record.id)
      },
    })
    const tick = await capacityService.tick()
    assert.deepEqual(tick.granted.slice().sort(), [keyOf('alpha', 1), keyOf('beta', 3), keyOf('gamma', 3), keyOf('delta', 9)].sort(), JSON.stringify(tick.skipped))
    assert.equal(deltaPreparationError, null, `existing ticket authorized by this handoff must pass production prepareIssueWorktree: ${deltaPreparationError?.code} ${deltaPreparationError?.message}`)
    assert.equal(deltaPrepared?.prepared, true, 'real worktree preparation completed for the batch-authorized existing record')
    assert.equal(realWorktreeStore.list().length, 1, 'real production preparation registered exactly the prepared worktree')
    assert.equal(tick.results.find(result => result.issueKey === keyOf('delta', 9))?.ok, true, 'real preparation result is a successful dispatch, not a masked preparation failure')
    assert.equal(dispatched.length, 4, 'confirmed tickets dispatch once, including an existing record authorized separately by this handoff')
    for (const existingKey of [keyOf('alpha', 1), keyOf('beta', 3), keyOf('delta', 9)]) {
      const persisted = forward.f.intakeStore.listTakeovers().find(record => record.repoKey + '#' + record.number === existingKey)
      assert.deepEqual(persisted, forward.before.get(existingKey), `${existingKey} remains unchanged after confirmation and dispatch`)
    }

    // Negative control: an old takeover with startIntent=false that is not backed by
    // this verified, started and owner-confirmed handoff remains strictly rejected.
    const controlRef = refOf('delta', 8)
    forward.f.intakeStore.takeOver({ space: forward.space, ref: controlRef, issue: issueFor(controlRef), sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true })
    const controlIntake = forward.f.intakeStore.getTakeover(controlRef)
    const controlSlot = { slotId: 'control-slot-8', status: 'granted', spaceId: forward.space.id, issueKey: controlRef.key }
    await assert.rejects(
      () => prepareIssueWorktree({ space: forward.space, intake: controlIntake, slot: controlSlot, store: realWorktreeStore, exec: worktreeWorkspace.exec, env: worktreeWorkspace.env }),
      error => error?.code === 'START_NOT_REQUESTED',
      'unrelated old takeover without start intent stays rejected by production preparation',
    )
    // Forged in-memory markers on a clone do not carry the verified authorization proof.
    await assert.rejects(
      () => prepareIssueWorktree({
        space: forward.space,
        intake: { ...deltaDispatchInput, batchStartAuthorization: { authorized: true, confirmed: true }, handoffAuthorization: { authorized: true }, startIntent: { ...deltaDispatchInput.startIntent } },
        slot: deltaDispatchSlot, store: realWorktreeStore, exec: worktreeWorkspace.exec, env: worktreeWorkspace.env,
      }),
      error => error?.code === 'START_NOT_REQUESTED',
      'forged authorization markers cannot replace verified persistent handoff evidence',
    )

    // Reverse reference order in a fresh isolated fixture. Existing rows and new ownership identity agree.
    reverse = build()
    const reversed = await reverse.run(['delta:9', 'gamma:3', 'beta:3', 'alpha:1'])
    assert.deepEqual(reversed.registration.createdKeys, [keyOf('gamma', 3)])
    assert.deepEqual(reversed.registration.existingKeys.slice().sort(), first.registration.existingKeys.slice().sort())
    const shape = ctx => ctx.f.intakeStore.listTakeovers()
      .filter(record => record.repoKey + '#' + record.number !== keyOf('delta', 8))
      .map(record => [record.repoKey + '#' + record.number, record.role, record.parentKey, record.directParentKey, record.startIntent.requested, record.plan?.planId ?? null]).sort((a, b) => a[0].localeCompare(b[0]))
    assert.deepEqual(shape(reverse), shape(forward), 'same batch reversed yields the same ownership/authorization shape')
    for (const existingKey of [keyOf('alpha', 1), keyOf('beta', 3), keyOf('delta', 9)]) {
      assert.deepEqual(reverse.f.intakeStore.listTakeovers().find(record => record.repoKey + '#' + record.number === existingKey), reverse.before.get(existingKey))
    }
  } finally {
    fs.rmSync(forward.f.root, { recursive: true, force: true })
    if (reverse) fs.rmSync(reverse.f.root, { recursive: true, force: true })
  }
})

test('batch proof rebind only accepts the same non-empty takeover identity from the real intake store', t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const space = f.store.getSpace(f.spaceId)
  const aRef = batchRef('alpha', 1)
  const bRef = batchRef('beta', 3)
  f.intakeStore.takeOver({ space, ref: aRef, issue: issueFor(aRef), sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true })
  f.intakeStore.takeOver({ space, ref: bRef, issue: issueFor(bRef), sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true })
  const a = f.intakeStore.getTakeover(aRef)
  const b = f.intakeStore.getTakeover(bRef)
  assert.ok(a.id && b.id && a.id !== b.id, 'real intake records carry distinct non-empty ids')
  assert.equal(issueBatchStartAuthorization(a, { planId: 'batch-a', recheck: () => ({ ok: true, planId: 'batch-a' }) }), true)
  assert.equal(reissueBatchStartAuthorization(a, b), false, 'proof of ticket A must never rebind onto ticket B')
  assert.equal(verifyBatchStartAuthorization({ space, intake: b }), null)
  const aFresh = f.intakeStore.getTakeover(aRef)
  const incomplete = { ...aFresh, id: '' }
  assert.equal(issueBatchStartAuthorization(incomplete, { planId: 'batch-a', recheck: () => ({ ok: true, planId: 'batch-a' }) }), false)
  incomplete.id = aFresh.id
  assert.equal(verifyBatchStartAuthorization({ space, intake: incomplete }), null)
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, id: '' }), false, 'empty identity is rejected')
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, id: '   ' }), false, 'blank identity is rejected')
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, spaceId: 'other-space' }), false, 'different space is rejected')
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, repoKey: b.repoKey }), false, 'different repository is rejected')
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, number: 3 }), false, 'different issue number is rejected')
  assert.equal(reissueBatchStartAuthorization(a, { ...aFresh, takeover: { state: 'released' } }), false, 'non-taken-over target is rejected')
  assert.equal(reissueBatchStartAuthorization({ ...a }, aFresh), false, 'only an object that actually carries a proof can be a rebind source')
  assert.equal(reissueBatchStartAuthorization(a, aFresh), true, 'same real persisted intake identity rebinds')
  assert.deepEqual(verifyBatchStartAuthorization({ space, intake: aFresh }), { authorized: true, planId: 'batch-a' })
  assert.equal(reissueBatchStartAuthorization(aFresh, a), true, 'rebind is symmetric only for the identical identity')
})

test('discard after preparation at the final pre-prompt gate releases only this round and never falls back to ordinary startIntent', async (t) => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const space = f.store.getSpace(f.spaceId)
  const ref = batchRef('delta', 9)
  f.intakeStore.takeOver({ space, ref, issue: issueFor(ref), sessionId: MAIN, startRequested: true, queue: { ready: true, blockers: [] }, claimMainSession: true })
  const intake = f.intakeStore.getTakeover(ref)
  assert.equal(intake.startIntent.requested, true)
  let checks = 0
  assert.equal(issueBatchStartAuthorization(intake, {
    planId: 'live-batch',
    recheck: () => ({ ok: ++checks === 1, planId: 'live-batch' }),
  }), true)
  const worktreePath = fs.mkdtempSync(path.join(f.root, 'prepared-'))
  const slot = { slotId: 'final-gate-slot', status: 'granted', spaceId: space.id, issueKey: ref.key }
  const canonicalWorktree = fs.realpathSync(worktreePath)
  const ws = { id: 'ws-exec-final', title: 'final gate', path: canonicalWorktree, sessionIds: [], attachSession: async id => { ws.sessionIds.push(id) } }
  const workspaceRegistry = { create: async () => ws, get: id => id === ws.id ? ws : undefined, list: () => [ws] }
  let prompts = 0
  const sessionController = {
    async create() { return { sessionId: 'exec-final-1' } },
    async list() { return { items: [{ sessionId: 'exec-final-1', cwd: canonicalWorktree }] } },
    async prompt() { prompts += 1; return { accepted: true } },
    async state() { return { running: false, queue: [], pendingInput: [] } },
    async events() { return { records: [], hasMore: false } },
  }
  await assert.rejects(
    () => dispatchIssueExecution({
      space, intake, slot, intakeStore: f.intakeStore, worktreeStore: openWorktreeStore(path.join(f.root, 'wt-final.json')),
      executionStore: f.executionStore, sessionController, workspaceRegistry,
      prepareWorktree: async () => ({ prepared: true, created: true, record: { id: 'wt-final', path: worktreePath, branch: 'issue/9-final', baseCommit: 'abc' } }),
    }),
    error => error?.code === 'START_NOT_REQUESTED',
    'revocation during execution must fail at the final pre-prompt recheck even though startIntent=true',
  )
  assert.equal(checks, 2, 'preflight passed once, then final pre-prompt recheck saw the revocation')
  assert.equal(prompts, 0, 'no native prompt was written after revocation')
  const record = f.executionStore.getByIssue(ref.repoKey, ref.number)
  assert.equal(record.deliveries.length, 0)
  assert.equal(record.seats.length, 1, 'only this round seat existed')
  assert.equal(record.seats.at(-1).status, 'released', 'revocation released only this round undelivered seat')
})

test('a coordination root informs business readiness without occupying a development seat', t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const space = f.store.getSpace(f.spaceId)
  const ref = (name, number) => ({ host: 'github.com', owner: 'acme-org', repo: 'service-' + name, number, repoKey: `github.com/acme-org/service-${name}`, key: keyOf(name, number), url: `https://github.com/acme-org/service-${name}/issues/${number}` })
  const rootRef = ref('coord', 8)
  const child = ref('beta', 3)
  const items = [rootRef, child].map((r, i) => ({ ...r, role: i ? 'child' : 'root', included: true, executableScope: 'ready', dependencies: [] }))
  f.intakeStore.takeOverPlan({ space, rootRef, rootIssue: issueFor(rootRef), plan: { version: 1, items }, included: [{ item: items[1], ref: child, issue: issueFor(child) }], sessionId: MAIN, startRequested: true })
  const { capacityBackfill } = createCapacityService({}, f, { capacityDispatchOverride: async () => assert.fail('preview must not dispatch') })
  assert.deepEqual(capacityBackfill.preview().wouldGrant, [child.key])
})

test('stale batch proof recheck is fail-closed at seat, worktree entry and preparation lock even with persisted startIntent=true', async (t) => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  await initWorktreeWorkspace(f.root, 'delta')
  const space = f.store.getSpace(f.spaceId)
  const ref = { host: 'github.com', owner: 'acme-org', repo: 'service-delta', number: 9, repoKey: 'github.com/acme-org/service-delta', key: keyOf('delta', 9), url: 'https://github.com/acme-org/service-delta/issues/9' }
  f.intakeStore.takeOver({ space, ref, issue: issueFor(ref), sessionId: MAIN, startRequested: true, queue: { ready: true, blockers: [] }, claimMainSession: true })
  const slot = { slotId: 'stale-slot-9', status: 'granted', spaceId: space.id, issueKey: ref.key }
  const wtStore = openWorktreeStore(path.join(f.root, 'wt-recheck.json'))
  let gitCalls = 0
  const stopExec = async () => { gitCalls += 1; throw new Error('stale-proof-exec-touched') }

  // A bound proof whose recheck now fails must win over the persisted ordinary start intent.
  const stale = f.intakeStore.getTakeover(ref)
  assert.equal(stale.startIntent.requested, true)
  assert.equal(issueBatchStartAuthorization(stale, { planId: 'expired-batch', recheck: () => null }), true)
  await assert.rejects(
    () => dispatchIssueExecution({
      space, intake: stale, slot, intakeStore: f.intakeStore, worktreeStore: wtStore,
      executionStore: f.executionStore, sessionController: f.ctx.sessionController, workspaceRegistry: f.ctx.workspaceRegistry,
      prepareWorktree: opts => prepareIssueWorktree({ ...opts, store: wtStore, intakeStore: f.intakeStore, exec: stopExec, env: { PATH: process.env.PATH } }),
    }),
    error => error?.code === 'START_NOT_REQUESTED',
    'execution preflight must recheck the bound batch proof before acquireSeat even when startIntent=true',
  )
  assert.equal(f.executionStore.list().length, 0, 'no seat is acquired for a revoked batch proof')
  assert.equal(gitCalls, 0, 'no worktree preparation is attempted before seat acquisition')

  // Direct production preparation rejects at entry; a revocation after entry is caught again inside the preparation lock.
  await assert.rejects(
    () => prepareIssueWorktree({ space, intake: stale, slot, store: wtStore, intakeStore: f.intakeStore, exec: stopExec, env: { PATH: process.env.PATH } }),
    error => error?.code === 'START_NOT_REQUESTED',
  )
  assert.equal(gitCalls, 0)
  assert.equal(wtStore.list().length, 0)
  const racing = f.intakeStore.getTakeover(ref)
  let checks = 0
  assert.equal(issueBatchStartAuthorization(racing, { planId: 'racing-batch', recheck: () => ({ ok: ++checks === 1, planId: 'racing-batch' }) }), true)
  await assert.rejects(
    () => prepareIssueWorktree({ space, intake: racing, slot, store: wtStore, intakeStore: f.intakeStore, exec: stopExec, env: { PATH: process.env.PATH } }),
    error => error?.code === 'START_NOT_REQUESTED',
  )
  assert.ok(checks >= 2, 'preparation lock rechecked authorization after entry: ' + checks)
  assert.equal(gitCalls, 0, 'locked recheck rejects before any git mutation')
  assert.equal(wtStore.list().length, 0)

  // Ordinary standalone control: without any handoff/bound proof the persisted start intent keeps its existing path.
  const ordinary = f.intakeStore.getTakeover(ref)
  await assert.rejects(
    () => prepareIssueWorktree({ space, intake: ordinary, slot, store: wtStore, intakeStore: f.intakeStore, exec: stopExec, env: { PATH: process.env.PATH } }),
    error => /stale-proof-exec-touched/.test(String(error?.message ?? error)),
    'ordinary startIntent=true reaches worktree git preparation unchanged',
  )
  assert.equal(gitCalls, 1)
})

function batchRef(name, number) {
  return { host: 'github.com', owner: 'acme-org', repo: 'service-' + name, number, repoKey: 'github.com/acme-org/service-' + name, key: keyOf(name, number), url: `https://github.com/acme-org/service-${name}/issues/${number}` }
}
async function runConfirmedBatch(f, space, refs) {
  const references = refs.map(ref => `acme-org/service-${ref.repo.split('-').at(-1)}#${ref.number}`)
  const result = await executeCoordinateIteration({
    listSpaces: () => f.store.listSpaces(), workspaceRegistry: f.ctx.workspaceRegistry,
    agent: ownerAgent(space.coordinationRepo.workspacePath, '制定迭代计划：' + references.join(' ') + '，并开工，协商'), spaceId: f.spaceId,
    references, intakeStore: f.intakeStore, consult: f.consult, readIssue: async ({ ref }) => issueFor(ref),
  })
  for (const delivery of result.deliveries) {
    const envelope = result.plan.handoff.ownerEnvelopes.find(item => item.repoKey === delivery.repoKey)
    const receipt = {
      repoKey: envelope.repoKey, ownerId: envelope.ownerId, issueKeys: envelope.issueKeys,
      items: envelope.issueKeys.map(issueKey => ({ issueKey, ownerId: envelope.ownerId, result: 'accepted', splitSummary: '确认安排' })),
    }
    f.emit(delivery.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: envelope.consultId, answer: '确认。', planReceipt: receipt }) }] } })
  }
  await flush()
  return result
}
function captureService(f, { capacity = 5 } = {}) {
  const captured = new Map()
  const { capacityService } = createCapacityService({}, { store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore }, {
    capacity, capacityConsult: f.consult,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ intake, slot }) => {
      captured.set(`${intake.repoKey}#${intake.number}`, { intake, slot })
      throw new Error('capture-without-dispatch')
    },
  })
  return { captured, capacityService }
}

test('same-space disjoint batches keep their own proof; same-ticket replacement and real pause revoke only the stale proof', async (t) => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const space = f.store.getSpace(f.spaceId)
  const alpha1 = batchRef('alpha', 1)
  const beta3 = batchRef('beta', 3)
  f.intakeStore.takeOver({ space, ref: alpha1, issue: issueFor(alpha1), sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true })
  const first = await runConfirmedBatch(f, space, [alpha1, beta3])
  const capture1 = captureService(f)
  const tick1 = await capture1.capacityService.tick()
  assert.ok(tick1.granted.includes(alpha1.key) && tick1.granted.includes(beta3.key), JSON.stringify(tick1))
  const alphaProofBefore = capture1.captured.get(alpha1.key)
  const betaProofBefore = capture1.captured.get(beta3.key)
  assert.ok(alphaProofBefore && betaProofBefore, 'real scheduler issued proofs for batch 1')

  // A second batch in the same space with no overlapping tickets must not revoke batch 1.
  const gamma4 = batchRef('gamma', 6)
  const delta8 = batchRef('delta', 8)
  await runConfirmedBatch(f, space, [gamma4, delta8])
  const worktreeWorkspace = await initWorktreeWorkspace(f.root, 'alpha')
  const realWorktreeStore = openWorktreeStore(path.join(f.root, 'worktree-registrations.json'))
  const alphaPrepared = await prepareIssueWorktree({
    space, intake: alphaProofBefore.intake, slot: alphaProofBefore.slot, store: realWorktreeStore,
    intakeStore: f.intakeStore, exec: worktreeWorkspace.exec, env: worktreeWorkspace.env,
  })
  assert.equal(alphaPrepared.prepared, true, 'older disjoint batch proof still prepares after newer disjoint batch exists')

  // Same-ticket replacement by a newer batch invalidates the old proof even when startIntent=true.
  await runConfirmedBatch(f, space, [beta3])
  let betaGitCalls = 0
  const stopBeta = async () => { betaGitCalls += 1; throw new Error('beta-must-not-touch-git') }
  await assert.rejects(
    () => prepareIssueWorktree({
      space, intake: betaProofBefore.intake, slot: betaProofBefore.slot, store: realWorktreeStore,
      intakeStore: f.intakeStore, exec: stopBeta, env: { PATH: process.env.PATH },
    }),
    error => error?.code === 'START_NOT_REQUESTED',
    'same ticket moved to a newer batch rejects the earlier proof despite persisted startIntent=true',
  )
  assert.equal(betaGitCalls, 0)

  // Real pause evidence (external review hold) revokes an otherwise fresh proof before git mutation.
  const capture2 = captureService(f)
  const tick2 = await capture2.capacityService.tick()
  const gammaProof = capture2.captured.get(gamma4.key)
  assert.ok(gammaProof, 'scheduler issued gamma proof: ' + JSON.stringify({ granted: tick2.granted, skipped: tick2.skipped, results: tick2.results, captured: [...capture2.captured.keys()] }))
  const held = f.intakeStore.recordExternalReview({
    ref: gamma4, sessionId: MAIN,
    review: { version: 1, checkedAt: new Date().toISOString(), requestedKey: gamma4.key, fingerprint: 'pause-fp', decision: 'pause-verify', targets: [], items: [] },
    holds: [{ key: gamma4.key, code: 'external-blocked', reason: 'paused' }],
  })
  assert.deepEqual(held.heldKeys, [gamma4.key])
  let gammaGitCalls = 0
  const stopGamma = async () => { gammaGitCalls += 1; throw new Error('gamma-must-not-touch-git') }
  await assert.rejects(
    () => prepareIssueWorktree({
      space, intake: gammaProof.intake, slot: gammaProof.slot, store: realWorktreeStore,
      intakeStore: f.intakeStore, exec: stopGamma, env: { PATH: process.env.PATH },
    }),
    error => error?.code === 'START_NOT_REQUESTED',
    'active hold makes the proof recheck fail before worktree preparation',
  )
  assert.equal(gammaGitCalls, 0)
  assert.equal(first.plan.planId !== undefined, true)
})
