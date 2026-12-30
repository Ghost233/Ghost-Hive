import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createSessionController, createWorkspaceRegistry, REPO } from './start/host-fixture.mjs'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openManagerHandoverStore } from '../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openCapacitySettings } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createManagerDispatchFollowup, DISPATCH_FAILURE_PREFIX } from '../plugin/dsh-ghost-hive/lib/manager-dispatch-followup.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedTurnOn(controller, sessionId, text, { open = false } = {}) {
  let session = controller.sessions.get(sessionId)
  if (!session) {
    session = { id: sessionId, cwd: null, events: [], prompted: new Set(), state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } }
    controller.sessions.set(sessionId, session)
  }
  const nextSeq = () => (session.events.length === 0 ? 1 : session.events.at(-1).seq + 1)
  const turn = session.events.filter(event => event.type === 'turn/start').length + 1
  const startSeq = nextSeq()
  session.events.push({ seq: startSeq, type: 'turn/start', time: Date.now(), data: { turn } })
  const userSeq = nextSeq()
  session.events.push({ seq: userSeq, type: 'user/message', time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  if (!open) {
    const endSeq = nextSeq()
    session.events.push({ seq: endSeq, type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'completed' } } })
  }
  session.state.cursor = session.events.at(-1).seq
  return { userSeq, turnSeq: startSeq, turn }
}

async function createHarness(t, {
  capacity = 2,
  managerSessionId = 'session-mgr',
  withManagerHandover = false,
  withStartAuth = true,
  authMode = 'manual',
  resolveSpace = null,
  dispatchOverride = null,
  recoverManagerOwnership = null,
  decorateAuthorization = auth => auth,
  gateOpen = () => true,
  reuse = null,
} = {}) {
  const ownRoot = reuse === null
  const root = ownRoot ? fs.mkdtempSync(path.join(os.tmpdir(), 'hive-mgr-dispatch-fail-')) : reuse.root
  if (ownRoot) t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repoPath = reuse?.repoPath ?? path.join(root, 'repo')
  if (!fs.existsSync(repoPath)) {
    fs.mkdirSync(repoPath, { recursive: true })
    git(repoPath, ['init', '-b', 'dev'])
    git(repoPath, ['config', 'user.email', 'fixture@example.invalid'])
    git(repoPath, ['config', 'user.name', 'Fixture'])
    fs.writeFileSync(path.join(repoPath, '.gitignore'), '.worktree/\n')
    fs.writeFileSync(path.join(repoPath, 'README.md'), 'fixture\n')
    git(repoPath, ['add', '.'])
    git(repoPath, ['commit', '-m', 'initial'])
  }
  const stateDir = reuse?.stateDir ?? path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const registry = reuse?.registry ?? createWorkspaceRegistry()
  const ws = await registry.create(repoPath, 'fixture')
  await ws.attachSession(managerSessionId)
  const space = reuse?.space ?? {
    id: 'space-1', name: '隔离调度反馈空间', multiRepoMode: false,
    lifecycle: { state: 'active' }, managerSessionId,
    repo: {
      workspaceId: ws.id, workspaceTitle: 'fixture', workspacePath: repoPath,
      remote: { name: 'origin', url: 'https://github.com/acme/repo.git', host: 'github.com', owner: 'acme', repo: 'repo' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'fixture owner', sessionId: null },
    },
  }
  space.repo.workspaceId = ws.id
  const store = { getSpace: id => (id === space.id ? space : null), listSpaces: () => [space], isRemovedSpace: () => false }
  const records = []
  const intakeStore = {
    listTakeovers: () => records,
    getTakeover: ({ repoKey, number }) => records.find(item => item.repoKey === repoKey && item.number === number) ?? null,
  }
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const managerHandoverStore = withManagerHandover ? openManagerHandoverStore(path.join(stateDir, 'manager-handover.json')) : null
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  if (authMode === 'full') policyStore.setMode({ scope: 'global' }, 'full')
  const capacitySettings = openCapacitySettings({ filePath: path.join(stateDir, 'capacity.json'), capacity })
  const controller = reuse?.controller ?? createSessionController()
  if (!controller.sessions.has(managerSessionId)) {
    controller.sessions.set(managerSessionId, { id: managerSessionId, cwd: repoPath, events: [], prompted: new Set(), state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } })
  }
  const agents = { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
  const subagents = { waitForTreeWork: async () => false }
  const rawAuth = withStartAuth ? createStartAuthorization({
    store: policyStore, executionStore,
    readEvents: async sessionId => controller.sessions.get(sessionId)?.events ?? [],
    authorizeModel: null,
  }) : null
  const startAuthorization = rawAuth ? decorateAuthorization(rawAuth) : null
  const svcMap = { sessionController: controller, agents, subagents, workspaceRegistry: registry, jobs: { list: () => [] }, logger: { info() {}, warn() {}, error() {} } }
  const ctx = { get: name => svcMap[name] ?? null, on: () => () => {}, effect: () => {} }
  const { capacityBackfill, capacityService } = createCapacityService(ctx, {
    store, intakeStore, executionStore, worktreeStore, stateDir, managerHandoverStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => `${r.remote.host}/${r.remote.owner}/${r.remote.repo}` },
    nativeServices: () => ({ sessionController: controller, agents, subagents, jobs: svcMap.jobs }),
  }, {
    capacity, capacitySettings, startAuthorization, lifecycleGate: { canAct: gateOpen, recordBlocked: () => {} },
    ...(resolveSpace ? { capacityResolveSpace: resolveSpace } : {}),
    ...(dispatchOverride ? { capacityDispatchOverride: dispatchOverride } : {}),
    ...(recoverManagerOwnership ? { recoverManagerOwnership } : {}),
  })

  function addIssue(number, {
    text = `接管 acme/repo#${number} 并开工。`, openTurn = false,
    sessionId = managerSessionId, mainSessionId = managerSessionId, standalone = null,
    queue = { ready: true }, hold = null, scope = { state: 'active' }, issueState = 'OPEN',
    parentKey = null, id = `intake-${number}`, startSource = null,
  } = {}) {
    const seeded = text !== null ? seedTurnOn(controller, sessionId, text, { open: openTurn }) : null
    const record = {
      id, spaceId: space.id, spaceName: space.name, repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'repo', number,
      title: `Issue #${number}`, issueState, mainSessionId, takeover: { state: 'taken-over', sessionId },
      queue, scope, ...(hold ? { hold } : {}), ...(parentKey ? { parentKey } : {}), ...(standalone ? { standalone } : {}),
      startIntent: { requested: true, sessionId, source: startSource ?? seeded ?? { userSeq: 99, turnSeq: 98, turn: 99 } },
    }
    records.push(record)
    return { key: `${REPO}#${number}`, record }
  }

  function seedExecution(intake, { deliveryId, sessionId = `exec-${intake.number}`, status = 'accepted', released = false, endKind = null, modelFailure = null } = {}) {
    const slot = { slotId: `slot-${intake.number}`, status: 'granted', issueKey: `${REPO}#${intake.number}`, spaceId: space.id, resources: [] }
    const acquired = executionStore.acquireSeat({ space, intake, slot })
    const updated = executionStore.update(acquired.record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, replaces: null, reason: 'initial', createdAt: new Date().toISOString() }]
      next.worktreePath = repoPath
      next.branch = `b-${intake.number}`
      next.deliveries.push({ id: deliveryId, sessionId, status, ...(endKind ? { endKind, endedAt: new Date().toISOString() } : {}), ...(modelFailure ? { modelFailure } : {}) })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return released ? executionStore.releaseSeat(updated.id, { reason: 'round-ended', evidence: { deliveryId } }) : updated
  }

  return { root, repoPath, stateDir, space, ws, registry, store, records, intakeStore, executionStore, managerHandoverStore, policyStore, capacitySettings, controller, agents, capacityBackfill, capacityService, addIssue, seedExecution }
}

const wakesTo = (controller, sessionId = 'session-mgr') => controller.calls.prompted.filter(req => req.sessionId === sessionId && req.content?.[0]?.text?.startsWith(DISPATCH_FAILURE_PREFIX))
async function settle(rounds = 8) { for (let i = 0; i < rounds; i++) await new Promise(r => setTimeout(r, 5)) }
async function tickAndSettle(h) { const res = await h.capacityService.tick(); await settle(); return res }

test('source-unverified wakes manager once via attemptWakeDelivery, dedupes in-process and across restart via native receipt, and creates no ledger file', async t => {
  const h = await createHarness(t, { authMode: 'full' })
  h.addIssue(101, { text: null })
  h.capacityBackfill.preview()
  assert.equal(wakesTo(h.controller).length, 0)

  await tickAndSettle(h)
  const first = wakesTo(h.controller)
  assert.equal(first.length, 1)
  assert.equal(first[0].requestId, 'hive-dispatch-fail:intake-101:99:source-unverified')
  assert.equal(fs.readdirSync(h.stateDir).some(f => f.includes('dispatch-followup')), false, 'no extra ledger file')
  assert.equal(h.executionStore.list().length, 0)
  assert.deepEqual(h.policyStore.manualDecisions(), {})

  await tickAndSettle(h)
  assert.equal(wakesTo(h.controller).length, 1)

  // Simulated restart: fresh capacityService against the same sessionController events.
  const h2 = await createHarness(t, { authMode: 'full', reuse: h })
  h2.addIssue(101, { text: null })
  await tickAndSettle(h2)
  assert.equal(wakesTo(h2.controller).length, 1, 'probeNativePromptReceipt prevents resend after restart')
})

test('recoverManagerOwnership runs after dedupe for manager-initiated standalone and legacy non-standalone intakes only', async t => {
  const recovered = []
  const h1 = await createHarness(t, { authMode: 'full', recoverManagerOwnership: async record => { recovered.push(record.number); return true } })
  h1.addIssue(201, { text: null, standalone: { repoKey: REPO, workspaceId: h1.ws.id, ownerId: 'owner-1', initiatedBy: { kind: 'space-manager', sessionId: 'session-mgr', workspaceId: 'ws-coord' }, ownerHandoff: { outcome: 'accepted', sessionId: 's-owner' } } })
  h1.capacityBackfill.preview()
  assert.deepEqual(recovered, [])
  await tickAndSettle(h1)
  assert.deepEqual(recovered, [201])
  assert.equal(wakesTo(h1.controller).length, 0)
  await tickAndSettle(h1)
  assert.deepEqual(recovered, [201])

  const legacyCalls = []
  const h2 = await createHarness(t, { authMode: 'full', recoverManagerOwnership: async record => { legacyCalls.push(record.number); return false } })
  h2.addIssue(202, { text: null, sessionId: 'session-mgr' })
  await tickAndSettle(h2)
  assert.deepEqual(legacyCalls, [202])
  assert.equal(wakesTo(h2.controller).length, 1)

  const throwCalls = []
  const h3 = await createHarness(t, { authMode: 'full', recoverManagerOwnership: async record => { throwCalls.push(record.number); throw new Error('boom') } })
  h3.addIssue(203, { text: null, sessionId: 'session-mgr' })
  await tickAndSettle(h3)
  assert.deepEqual(throwCalls, [203])
  assert.equal(wakesTo(h3.controller).length, 1)

  const nonMgr = []
  const h4 = await createHarness(t, { authMode: 'full', recoverManagerOwnership: async record => { nonMgr.push(record.number); return true } })
  h4.addIssue(204, { text: null, sessionId: 'session-other', standalone: { repoKey: REPO, workspaceId: h4.ws.id, ownerId: 'owner-1', initiatedBy: { kind: 'ordinary-main', sessionId: 'session-other', workspaceId: h4.ws.id } } })
  h4.addIssue(205, { text: null, sessionId: 'session-other', mainSessionId: 'session-mgr' })
  await tickAndSettle(h4)
  assert.deepEqual(nonMgr, [])
  assert.equal(wakesTo(h4.controller).length, 1)
  assert.ok(wakesTo(h4.controller)[0].content[0].text.includes('#205'), 'private standalone #204 stays with its repository')
})

test('preparation failure, dispatch throw and rejected/unknown delivery wake manager once', async t => {
  const h1 = await createHarness(t, { withStartAuth: false, resolveSpace: () => { throw new Error('repo binding missing') } })
  h1.addIssue(301)
  await tickAndSettle(h1)
  await tickAndSettle(h1)
  assert.equal(wakesTo(h1.controller).length, 1)
  assert.match(wakesTo(h1.controller)[0].content[0].text, /preparation-failed/)

  const h2 = await createHarness(t, { withStartAuth: false, dispatchOverride: async () => { throw new Error('worktree failed') } })
  h2.addIssue(302)
  await tickAndSettle(h2)
  await tickAndSettle(h2)
  assert.equal(wakesTo(h2.controller).length, 1)
  assert.match(wakesTo(h2.controller)[0].content[0].text, /worktree failed/)

  const h3 = await createHarness(t, { withStartAuth: false, dispatchOverride: async ({ deliveryId }) => ({ sessionId: 'exec-303', seats: [{ id: 's1', status: 'released' }], deliveries: [{ id: deliveryId, status: 'rejected' }] }) })
  h3.addIssue(303)
  await tickAndSettle(h3)
  assert.equal(wakesTo(h3.controller).length, 1)
  assert.match(wakesTo(h3.controller)[0].content[0].text, /delivery-rejected/)
})

test('ignores queueing, temp waits, paused, disabled, cancelled, held, closed, stale and model backoff; reports model-limit-user', async t => {
  let open = true
  const rec = []
  const h = await createHarness(t, { capacity: 1, authMode: 'full', gateOpen: () => open, recoverManagerOwnership: async r => { rec.push(r.number); return true }, dispatchOverride: async ({ intake, deliveryId }) => h.seedExecution(intake, { deliveryId }) })
  h.addIssue(401)
  h.addIssue(402)
  h.addIssue(403, { text: null, hold: { active: true } })
  h.addIssue(404, { text: null, scope: { state: 'cancelled' } })
  h.addIssue(405, { text: null, issueState: 'CLOSED' })
  h.addIssue(406, { openTurn: true })
  h.addIssue(407, { text: null, parentKey: `${REPO}#404` })
  await tickAndSettle(h)
  assert.equal(wakesTo(h.controller).length, 0)
  assert.deepEqual(rec, [])

  h.addIssue(408, { text: null })
  h.capacityService.pause()
  await tickAndSettle(h)
  open = false; h.capacitySettings.setPaused(false); h.capacityBackfill.setPaused(false)
  await tickAndSettle(h)
  open = true; h.space.lifecycle = { state: 'paused' }
  await tickAndSettle(h)
  assert.equal(wakesTo(h.controller).length, 0)
  assert.deepEqual(rec, [])

  const hm = await createHarness(t, { withStartAuth: false })
  const b = hm.addIssue(410)
  const u = hm.addIssue(411)
  hm.seedExecution(b.record, { deliveryId: 'd-410', status: 'observed', released: true, endKind: 'error', modelFailure: { class: 'rate-limited', retryAfterMs: 60_000, at: new Date().toISOString() } })
  hm.seedExecution(u.record, { deliveryId: 'd-411', status: 'observed', released: true, endKind: 'error', modelFailure: { class: 'auth-config', at: new Date().toISOString() } })
  await tickAndSettle(hm)
  assert.equal(wakesTo(hm.controller).length, 1)
  assert.match(wakesTo(hm.controller)[0].content[0].text, /model-limit-user/)
})

test('committed manager handover wakes only current manager; unblock resumes once without duplicate start', async t => {
  const h = await createHarness(t, { authMode: 'full', managerSessionId: 'session-mgr-1', withManagerHandover: true })
  await h.ws.attachSession('session-mgr-2')
  h.controller.sessions.set('session-mgr-2', { id: 'session-mgr-2', cwd: h.repoPath, events: [], prompted: new Set(), state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } })
  h.managerHandoverStore.ensureBaseline({ spaceId: h.space.id, sessionId: 'session-mgr-1' })
  const pending = h.managerHandoverStore.begin({ spaceId: h.space.id, kind: 'handover', fromSessionId: 'session-mgr-1', targetSessionId: 'session-mgr-2' })
  h.managerHandoverStore.commit({ spaceId: h.space.id, id: pending.id })
  h.space.managerSessionId = 'session-mgr-2'
  h.addIssue(601, { text: null, sessionId: 'session-mgr-1', mainSessionId: 'session-mgr-1' })
  await tickAndSettle(h)
  assert.equal(wakesTo(h.controller, 'session-mgr-1').length, 0)
  assert.equal(wakesTo(h.controller, 'session-mgr-2').length, 1)

  let fail = true; let dispatches = 0
  const hb = await createHarness(t, {
    withStartAuth: false,
    dispatchOverride: async ({ intake, deliveryId }) => {
      if (fail) throw new Error('temp outage')
      dispatches += 1
      return hb.seedExecution(intake, { deliveryId })
    },
  })
  hb.addIssue(701)
  await tickAndSettle(hb)
  assert.equal(wakesTo(hb.controller).length, 1)
  fail = false
  assert.deepEqual((await tickAndSettle(hb)).granted, [`${REPO}#701`])
  assert.equal(dispatches, 1)
  assert.deepEqual((await tickAndSettle(hb)).granted, [])
  assert.equal(dispatches, 1)
  assert.equal(wakesTo(hb.controller).length, 1)
})

test('START_AUTHORIZATION_BLOCKED triggers recovery/wake; RESUME_SKIP distinguishes wait vs failure and skips stale rounds', async t => {
  let rec = 0
  const ha = await createHarness(t, {
    authMode: 'full',
    recoverManagerOwnership: async r => { rec += 1; assert.equal(r.number, 801); return false },
    decorateAuthorization: auth => ({
      ...auth,
      peek: () => ({ effect: 'allow', reason: 'full-authorization', policyRevision: 1, sourceFingerprint: 'fp' }),
      recheck: async () => ({ effect: 'deny', reason: 'source-unverified', policyRevision: 1, sourceFingerprint: null }),
    }),
  })
  ha.addIssue(801)
  await tickAndSettle(ha)
  assert.equal(rec, 1)
  assert.equal(wakesTo(ha.controller).length, 1)

  const hd = await createHarness(t, { withStartAuth: false })
  const issue = hd.addIssue(802)
  const f = createManagerDispatchFollowup({
    store: hd.store, intakeStore: hd.intakeStore, executionStore: hd.executionStore,
    getSvc: name => (name === 'workspaceRegistry' ? hd.registry : null),
    nativeServices: () => ({ sessionController: hd.controller }),
  })
  f.processResult({ issueKey: issue.key, ok: false, error: 'resume-screen-changed:evidence-unreadable：x', prepared: true }, { code: 'RESUME_SKIP', reason: 'evidence-unreadable', spaceId: hd.space.id })
  await f.flush()
  assert.equal(wakesTo(hd.controller).length, 0)
  hd.seedExecution(issue.record, { deliveryId: 'd-802' })
  f.processResult({ issueKey: issue.key, ok: false, error: 'resume-screen-changed:session-unrecoverable：x', prepared: true }, { code: 'RESUME_SKIP', reason: 'session-unrecoverable', spaceId: hd.space.id })
  await f.flush()
  assert.equal(wakesTo(hd.controller).length, 0, 'stale held seat ignored')
  hd.executionStore.releaseSeat(hd.executionStore.getByIssue(REPO, 802).id, { reason: 'round-ended', evidence: {} })
  f.processResult({ issueKey: issue.key, ok: false, error: 'resume-screen-changed:session-unrecoverable：x', prepared: true }, { code: 'RESUME_SKIP', reason: 'session-unrecoverable', spaceId: hd.space.id })
  await f.flush()
  assert.equal(wakesTo(hd.controller).length, 1)
  f.dispose()
  const i2 = hd.addIssue(803)
  f.processResult({ issueKey: i2.key, ok: false, error: 'prep boom', prepared: false }, { spaceId: hd.space.id })
  await f.flush()
  assert.equal(wakesTo(hd.controller).length, 1)
})

test('tick does not wait for slow manager wake, and async probe changes drop stale notifications', async t => {
  const hs = await createHarness(t, { authMode: 'full' })
  let releasePrompt
  const origPrompt = hs.controller.prompt.bind(hs.controller)
  hs.controller.prompt = req => new Promise(resolve => { releasePrompt = () => resolve(origPrompt(req)) })
  hs.addIssue(901, { text: null })
  const t0 = Date.now()
  await hs.capacityService.tick()
  assert.ok(Date.now() - t0 < 1000, 'tick must return immediately without awaiting manager wake')
  await settle()
  assert.equal(typeof releasePrompt, 'function')
  await releasePrompt()

  for (const mutate of [
    h => { h.records[0].id = 'intake-902-new' },
    h => { h.records[0].startIntent.source.userSeq = 123 },
    h => { h.space.managerSessionId = 'session-mgr-new' },
  ]) {
    const hm = await createHarness(t, { authMode: 'full' })
    hm.addIssue(902, { text: null })
    const origEvents = hm.controller.events.bind(hm.controller)
    let mutated = false
    hm.controller.events = async args => {
      const page = await origEvents(args)
      if (!mutated && args.address?.sessionId === 'session-mgr') { mutated = true; mutate(hm) }
      return page
    }
    await tickAndSettle(hm)
    assert.equal(wakesTo(hm.controller).length, 0)
    assert.equal(wakesTo(hm.controller, 'session-mgr-new').length, 0)
  }
})
