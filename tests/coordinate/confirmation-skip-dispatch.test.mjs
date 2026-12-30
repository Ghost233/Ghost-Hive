import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { executeCoordinateIteration } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { createSessionController } from '../start/host-fixture.mjs'

const MAIN = 'session-main'
const SHORT_A1 = 'acme-org/service-alpha#1'
const SHORT_B3 = 'acme-org/service-beta#3'
const keyOf = (name, n) => `github.com/acme-org/service-${name}#${n}`
const A1 = keyOf('alpha', 1)
const B3 = keyOf('beta', 3)

function makeGitCheckout(dir, label) {
  fs.mkdirSync(dir, { recursive: true })
  const run = args => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  run(['init', '-b', 'dev'])
  run(['config', 'user.email', 'skip-test@example.invalid'])
  run(['config', 'user.name', 'Skip Test'])
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(dir, 'README.md'), label + '\n')
  run(['add', '.'])
  run(['commit', '-m', 'base'])
  return fs.realpathSync(dir)
}

function issueFor(ref) {
  return {
    number: ref.number, title: '工单 ' + ref.number, url: ref.url, state: 'OPEN', labels: [], updatedAt: '2026-12-26T00:00:00.000Z',
    bodyExcerpt: '', bodyTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
  }
}

function makeFixture(t, { policyMode = 'full', presetStart = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-146-dispatch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: '跳过确认调度空间', multiRepoMode: true })
  const workspaces = new Map()
  const makeWorkspace = (id, workspacePath, title, sessionIds = []) => {
    const ws = { id, title, path: workspacePath, sessionIds: [...sessionIds], defaultEnvironmentId: undefined, async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) } }
    workspaces.set(id, ws)
    return ws
  }
  const bind = name => {
    const workspaceId = 'ws-' + name
    const workspacePath = makeGitCheckout(path.join(root, workspaceId), name)
    const ws = makeWorkspace(workspaceId, workspacePath, name + ' 工作区', name === 'coord' ? [MAIN] : [])
    const facts = {
      gitRoot: workspacePath, repoName: 'service-' + name,
      remote: { name: 'origin', url: `https://github.com/acme-org/service-${name}.git`, host: 'github.com', owner: 'acme-org', repo: 'service-' + name },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    }
    const binding = { spaceId: space.id, workspace: { id: ws.id, title: ws.title, path: ws.path }, repoFacts: facts }
    if (name === 'coord') store.enableMultiRepo(binding)
    else store.bindWorkspace(binding)
  }
  for (const name of ['coord', 'alpha', 'beta']) bind(name)
  const workspaceRegistry = {
    list: () => [...workspaces.values()],
    get(id) { return workspaces.get(id) },
    async create(workspacePath, title) {
      const canonical = fs.realpathSync(workspacePath)
      const existing = [...workspaces.values()].find(item => item.path === canonical)
      if (existing) return existing
      return makeWorkspace('ws-exec-' + (workspaces.size + 1), canonical, title)
    },
  }
  const sessionController = createSessionController()
  const agents = { get(id) { return { id, status: 'idle', whenIdle: async () => {} } } }
  const subagents = { waitForTreeWork: async () => false }
  const logger = { info() {}, warn() {} }
  const services = { sessionController, workspaceRegistry, agents, subagents, jobs: null, permissionPresets: { set() {} }, logger }
  const ctx = {
    get: name => services[name],
    workspaceRegistry, sessionController, agents, logger,
    on: () => () => {},
    effect: fn => { const d = typeof fn === 'function' ? fn() : null; return typeof d === 'function' ? d : () => {} },
  }
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(root, 'worktrees.json'))
  const policyStore = openStartAuthorizationStore({ filePath: path.join(root, 'start-policy.json') })
  if (policyMode !== 'manual') policyStore.setMode({ scope: 'global' }, policyMode)
  const startAuthorization = createStartAuthorization({
    store: policyStore,
    getPlanHandoff: query => intakeStore.getPlanHandoff(query),
    readEvents: async sessionId => sessionController.sessions.get(sessionId)?.events ?? [],
    authorizeModel: null,
  })
  const deliveredConsults = []
  const consult = {
    getStatus: () => ({ consults: [...deliveredConsults], replies: [] }),
    submitConsultation: async input => {
      const item = { consultId: input.consultId, delivered: true, ownerId: 'owner-stub', ownerSessionId: 'owner-session-' + input.repository.split('-').pop() }
      deliveredConsults.push(item)
      return { ...item }
    },
  }
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey },
    store, intakeStore, executionStore, worktreeStore, consult,
    nativeServices: () => ({ sessionController, agents, subagents, jobs: null }),
  }, {
    capacity: 3,
    capacityConsult: consult,
    capacityResolveSpace: record => store.getSpace(record.spaceId),
    capacitySpaceLifecycle: () => 'active',
    startAuthorization,
  })
  t.after(async () => { try { await capacityService.dispose?.() } catch {} })

  const appendMainTurn = text => {
    let session = sessionController.sessions.get(MAIN)
    if (!session) {
      session = { id: MAIN, cwd: null, events: [], prompted: new Set(), state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } }
      sessionController.sessions.set(MAIN, session)
    }
    const baseSeq = (session.events.at(-1)?.seq ?? 0) + 1
    const turn = session.events.filter(event => event.type === 'turn/start').length + 1
    session.events.push(
      { seq: baseSeq, type: 'turn/start', time: Date.now(), data: { turn } },
      { seq: baseSeq + 1, type: 'user/message', time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { seq: baseSeq + 2, type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'completed' } } },
    )
    session.state.cursor = baseSeq + 2
    return { userSeq: baseSeq + 1, turnSeq: baseSeq, turn }
  }
  const refOf = short => ({
    key: short === SHORT_A1 ? A1 : B3,
    repoKey: short === SHORT_A1 ? A1.slice(0, A1.indexOf('#')) : B3.slice(0, B3.indexOf('#')),
    number: Number(short.split('#')[1]), owner: 'acme-org', repo: short.includes('alpha') ? 'service-alpha' : 'service-beta',
    host: 'github.com', url: 'https://github.com/' + short.replace('#', '/issues/'),
  })
  // Pre-existing intakes with their own bound native START source (#104); skip never replaces this.
  const preRegister = (short, requested = true) => {
    const ref = refOf(short)
    const turn = appendMainTurn(presetStart && requested ? `接管 ${short} 并开工` : `接管 ${short}`)
    intakeStore.takeOver({ space: store.getSpace(space.id), ref, issue: issueFor(ref), sessionId: MAIN, startRequested: requested, startSource: { userSeq: turn.userSeq, turnSeq: turn.turnSeq, turn: turn.turn }, queue: { ready: true, blockers: [] } })
  }
  preRegister(SHORT_A1, presetStart)
  preRegister(SHORT_B3, true)

  const runIteration = (text, references) => {
    appendMainTurn(text)
    const agent = {
      session: { id: MAIN, header: { id: MAIN, cwd: store.getSpace(space.id).coordinationRepo.workspacePath }, readEvents: async () => sessionController.sessions.get(MAIN).events },
      model: { current: () => null },
    }
    return executeCoordinateIteration({
      listSpaces: () => store.listSpaces(),
      workspaceRegistry,
      agent,
      spaceId: space.id,
      references,
      intakeStore,
      consult,
      readIssue: async ({ ref }) => issueFor(ref),
    })
  }
  return { root, store, spaceId: space.id, intakeStore, executionStore, worktreeStore, policyStore, startAuthorization, consult, sessionController, runIteration, capacityService, capacityBackfill }
}

test('#146 production entry: explicit current-turn skip bypasses owner confirmation once for only the named ticket, records session and worktree, keeps other tickets and approvals', async t => {
  const f = makeFixture(t, { policyMode: 'full' })
  const startBefore = f.intakeStore.listTakeovers().map(r => [r.repoKey + '#' + r.number, r.startIntent.requested, r.startIntent.source?.userSeq])
  const text = `制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商，跳过 ${SHORT_A1} 的负责人确认`
  const result = await f.runIteration(text, [SHORT_A1, SHORT_B3])
  assert.equal(result.plan.dispatch.started, true)
  assert.equal(result.deliveries.length, 2, 'batch handoff still goes to owners for coordination')
  assert.ok(result.registration, 'handoff ledger is registered')
  assert.deepEqual(result.confirmationSkips.registered.map(item => item.issueKey), [A1])
  assert.deepEqual(result.confirmationSkips.rejected, [])
  const skipEntry = f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 })
  assert.equal(skipEntry.status, 'active')
  assert.equal(skipEntry.planId, result.plan.planId)
  assert.equal(skipEntry.mainSessionId, MAIN)
  assert.equal(skipEntry.source.kind, 'native-user-turn')
  assert.ok(Number.isSafeInteger(skipEntry.source.userSeq))
  assert.ok(Number.isSafeInteger(skipEntry.source.turnSeq))
  assert.equal(skipEntry.source.text, text)
  assert.deepEqual(f.intakeStore.listTakeovers().map(r => [r.repoKey + '#' + r.number, r.startIntent.requested, r.startIntent.source?.userSeq]), startBefore, 'registration never rewrites existing startIntent or its source')
  assert.equal(result.acceptance.confirmation.items.find(item => item.issueKey === A1).state, 'user-skipped')
  assert.notEqual(result.acceptance.confirmation.items.find(item => item.issueKey === B3).state, 'user-skipped')

  await f.startAuthorization.preflight(f.intakeStore.listTakeovers())
  const preview = f.capacityBackfill.preview()
  assert.deepEqual(preview.wouldGrant, [A1], 'only the skipped ticket is dispatchable in read-only preview')
  assert.equal(preview.skipped.find(item => item.key === B3)?.reason, 'plan-confirmation', 'other ticket still waits for owner confirmation')
  assert.equal(f.sessionController.calls.created.length, 0, 'preview creates no session')

  const firstTick = await f.capacityService.tick()
  assert.deepEqual(firstTick.granted, [A1])
  assert.equal(firstTick.skipped.find(item => item.key === B3)?.reason, 'plan-confirmation')
  const execA = f.executionStore.getByIssue('github.com/acme-org/service-alpha', 1)
  assert.ok(execA?.sessionId, 'execution session was created')
  assert.ok(execA?.worktreePath && fs.existsSync(path.join(execA.worktreePath, '.git')), 'real worktree was created')
  assert.notEqual(execA.worktreePath, f.store.getSpace(f.spaceId).businessRepos[0].workspacePath, 'worktree differs from main checkout')
  assert.equal(f.sessionController.calls.prompted.length, 1, 'one native prompt sent for the skipped ticket')

  const afterSkip = f.intakeStore.listConfirmationSkips({ spaceId: f.spaceId })
  assert.equal(afterSkip.length, 1)
  assert.equal(afterSkip[0].status, 'consumed')
  assert.equal(afterSkip[0].executionId, execA.id)
  assert.equal(afterSkip[0].sessionId, execA.sessionId, 'skip ledger records the real execution session')
  assert.equal(afterSkip[0].worktreePath, execA.worktreePath, 'skip ledger records the real worktree')
  assert.equal(afterSkip[0].consumedDeliveryId, execA.deliveries[0].id)
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 }), null)

  assert.equal(f.intakeStore.getPlanHandoff({ spaceId: f.spaceId, issueKey: A1 }).planId, result.plan.planId, 'batch handoff ledger remains intact for subsequent coordination')
  const secondTick = await f.capacityService.tick()
  assert.deepEqual(secondTick.granted, [])
  assert.equal(secondTick.skipped.find(item => item.key === B3)?.reason, 'plan-confirmation', 'other ticket never inherits the skip after consumption')
  assert.equal(f.sessionController.calls.prompted.length, 1, 'a consumed skip never authorizes a second dispatch')
})

test('#146 production entry: a later skip-only user turn skips only confirmation — it never supplies or rewrites the start source (four-tier start source still governs)', async t => {
  // Case A: ordinary start source was bound by an earlier real start turn; later skip-only turn dispatches A1 without rewriting that source.
  const fA = makeFixture(t, { policyMode: 'full' })
  const initial = await fA.runIteration(`制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商`, [SHORT_A1, SHORT_B3])
  assert.equal(initial.plan.dispatch.started, true)
  assert.equal(fA.intakeStore.getActiveConfirmationSkip({ spaceId: fA.spaceId, issueKey: A1 }), null, 'initial batch without skip stays held by owner confirmation')
  const beforeIntent = fA.intakeStore.listTakeovers().map(r => [r.repoKey + '#' + r.number, r.startIntent.requested, r.startIntent.source?.userSeq])

  const skipOnly = await fA.runIteration(`跳过 ${SHORT_A1} 的负责人确认`, [])
  assert.deepEqual(skipOnly.confirmationSkips.registered.map(item => item.issueKey), [A1], 'explicit skip reference is read from current user text even with empty tool references')
  assert.equal(fA.intakeStore.getActiveConfirmationSkip({ spaceId: fA.spaceId, issueKey: B3 }), null, 'unnamed B3 never gets a skip')
  assert.deepEqual(fA.intakeStore.listTakeovers().map(r => [r.repoKey + '#' + r.number, r.startIntent.requested, r.startIntent.source?.userSeq]), beforeIntent, 'skip-only turn never rewrites startIntent or start source')
  const tickA = await fA.capacityService.tick()
  assert.deepEqual(tickA.granted, [A1])
  assert.equal(tickA.skipped.find(item => item.key === B3)?.reason, 'plan-confirmation', 'B3 still waits for owner confirmation')
  assert.equal(fA.sessionController.calls.prompted.length, 1)

  // A prior explicit batch turn can authorize a ticket without changing ordinary intent.
  const fB = makeFixture(t, { policyMode: 'full', presetStart: false })
  assert.equal(fB.intakeStore.getTakeover({ repoKey: 'github.com/acme-org/service-alpha', number: 1 }).startIntent.requested, false)
  await fB.runIteration(`制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商`, [SHORT_A1, SHORT_B3])
  await fB.runIteration(`跳过 ${SHORT_A1} 的负责人确认`, [SHORT_A1, SHORT_B3])
  assert.equal(fB.intakeStore.getTakeover({ repoKey: 'github.com/acme-org/service-alpha', number: 1 }).startIntent.requested, false, 'skip never turns startIntent on')
  const tickB = await fB.capacityService.tick()
  assert.deepEqual(tickB.granted, [A1], 'the earlier batch start turn authorizes only the named skip')
  assert.equal(fB.sessionController.calls.prompted.length, 1)
  const fC = makeFixture(t, { policyMode: 'full', presetStart: false })
  await fC.runIteration(`跳过 ${SHORT_A1} 的负责人确认`, [SHORT_A1])
  assert.ok(!(await fC.capacityService.tick()).granted.includes(A1), 'skip alone grants no start')
  // B3 was seeded with requested=true but no user start. Only its manager may be notified.
  for (const prompt of fC.sessionController.calls.prompted) {
    assert.equal(prompt.sessionId, MAIN)
    assert.match(prompt.requestId, /^hive-dispatch-fail:.*:source-unverified$/)
    assert.ok(prompt.content[0].text.startsWith(`[HIVE-DISPATCH-FAILURE] ${B3} `))
  }
  assert.ok(fC.sessionController.calls.prompted.length <= 1)
})

test('#146 production entry: four-tier start authorization is unchanged — manual confirm and task forbidden still block a skipped confirmation ticket until cleared', async t => {
  const f = makeFixture(t, { policyMode: 'manual' })
  const text = `制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商，跳过 ${SHORT_A1} 的负责人确认`
  const result = await f.runIteration(text, [SHORT_A1, SHORT_B3])
  assert.deepEqual(result.confirmationSkips.registered.map(item => item.issueKey), [A1])
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 }).status, 'active')

  const heldByPolicy = await f.capacityService.tick()
  assert.deepEqual(heldByPolicy.granted, [], 'skip never bypasses four-tier manual start confirmation')
  assert.equal(heldByPolicy.skipped.find(item => item.key === A1)?.reason, 'authorization-confirmation-required')
  assert.equal(f.sessionController.calls.prompted.length, 0)
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 }).status, 'active', 'skip is not consumed while four-tier policy holds the ticket')

  f.policyStore.setForbidden({ scope: 'task', id: A1 }, true)
  const forbiddenTick = await f.capacityService.tick()
  assert.deepEqual(forbiddenTick.granted, [])
  assert.equal(forbiddenTick.skipped.find(item => item.key === A1)?.reason, 'authorization-denied')
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 }).status, 'active')

  f.policyStore.setForbidden({ scope: 'task', id: A1 }, false)
  await assert.rejects(f.startAuthorization.manualDecision(A1, 'approved', f.intakeStore.listTakeovers()), { code: 'START_FORBIDDEN' })
  assert.deepEqual((await f.capacityService.tick()).granted, [], 'lifting policy does not revive a refused user turn')
  await f.runIteration(text, [SHORT_A1, SHORT_B3])
  await f.startAuthorization.manualDecision(A1, 'approved', f.intakeStore.listTakeovers())
  const approvedTick = await f.capacityService.tick()
  assert.deepEqual(approvedTick.granted, [A1], 'after normal four-tier manual confirmation the named skip still applies once')
  assert.deepEqual(approvedTick.skipped.filter(item => item.key === B3).map(item => item.reason), ['plan-confirmation'])
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: A1 }), null, 'skip consumed on real dispatch')
})

test('#146 production entry: negated skip text registers nothing and leaves every ticket awaiting owner confirmation', async t => {
  const f1 = makeFixture(t, { policyMode: 'full' })
  await f1.runIteration(`制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商`, [SHORT_A1, SHORT_B3])
  const negated = await f1.runIteration(`不要跳过 ${SHORT_A1} 的负责人确认`, [SHORT_A1, SHORT_B3])
  assert.deepEqual(negated.confirmationSkips.registered, [])
  assert.deepEqual(f1.intakeStore.listConfirmationSkips({ spaceId: f1.spaceId }), [])
  await f1.startAuthorization.preflight(f1.intakeStore.listTakeovers())
  const negPreview = f1.capacityBackfill.preview()
  assert.deepEqual(negPreview.wouldGrant, [])
  assert.equal(negPreview.skipped.find(item => item.key === A1)?.reason, 'plan-confirmation')
  assert.deepEqual((await f1.capacityService.tick()).granted, [])
  assert.equal(f1.sessionController.calls.prompted.length, 0)
})
test('#146 production entry: rejected or unknown native prompt does not consume the skip; only a verified accepted/observed delivery consumes it', async t => {
  // Rejected delivery: skip stays active and no second automatic dispatch is triggered.
  const fRej = makeFixture(t, { policyMode: 'full' })
  await fRej.runIteration(`制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商`, [SHORT_A1, SHORT_B3])
  await fRej.runIteration(`跳过 ${SHORT_A1} 的负责人确认`, [SHORT_A1])
  const originalPrompt = fRej.sessionController.prompt.bind(fRej.sessionController)
  fRej.sessionController.prompt = async request => {
    fRej.sessionController.calls.prompted.push(request)
    return { accepted: false, reason: 'native-queue-full' }
  }
  const rejTick = await fRej.capacityService.tick()
  assert.deepEqual(rejTick.granted, [A1], 'candidate reached native dispatch once')
  const execRej = fRej.executionStore.getByIssue('github.com/acme-org/service-alpha', 1)
  assert.equal(execRej.deliveries.at(-1).status, 'rejected', 'delivery recorded as explicitly rejected')
  assert.equal(fRej.intakeStore.getActiveConfirmationSkip({ spaceId: fRej.spaceId, issueKey: A1 })?.status, 'active', 'rejected prompt does not consume the one-shot skip')
  assert.equal(fRej.intakeStore.listConfirmationSkips({ spaceId: fRej.spaceId }).find(s => s.issueKey === A1).sessionId, null)

  // Unknown delivery (prompt throws without receipt): skip is also not consumed.
  fRej.sessionController.prompt = originalPrompt
  const fUnk = makeFixture(t, { policyMode: 'full' })
  await fUnk.runIteration(`制定迭代计划：${SHORT_A1} ${SHORT_B3}，并开工，协商`, [SHORT_A1, SHORT_B3])
  await fUnk.runIteration(`跳过 ${SHORT_A1} 的负责人确认`, [SHORT_A1])
  fUnk.sessionController.prompt = async request => {
    fUnk.sessionController.calls.prompted.push(request)
    throw new Error('transport timeout without receipt')
  }
  await fUnk.capacityService.tick()
  const execUnk = fUnk.executionStore.getByIssue('github.com/acme-org/service-alpha', 1)
  assert.equal(execUnk.deliveries.at(-1).status, 'unknown')
  assert.equal(fUnk.intakeStore.getActiveConfirmationSkip({ spaceId: fUnk.spaceId, issueKey: A1 })?.status, 'active', 'unverified unknown delivery never consumes the skip')
})
