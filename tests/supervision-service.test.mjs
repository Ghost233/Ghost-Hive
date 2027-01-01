import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { readHead } from '../plugin/dsh-ghost-hive/lib/async-git.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createSupervisionService, resolveSupervisionConfig } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { registerExecutionWait, summarizeHandoffRecall } from '../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { observedHandoffRecall } from '../scripts/h217-verify-evidence.mjs'

const REPO = 'github.com/acme-org/service-alpha'
const BODY = ['## 验收标准', '', '- [x] 第一项已完成', '- [ ] 第二项待做', '- [ ] 第三项待做'].join('\n')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-supervision-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeIntake(number) {
  return {
    repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '遗漏交接集成验收 #' + number,
    issueState: 'OPEN', issueUpdatedAt: '2026-12-21T00:00:00.000Z', bodyExcerpt: BODY, bodyTruncated: false,
    startIntent: { requested: true }, queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', url: 'https://github.com/acme-org/service-alpha/issues/' + number,
  }
}

function makeHarness(t, { numbers = [7], capacity = 1, lifecycleGate = null, pendingFirstReview, reviewStore } = {}) {
  const dir = tempDir(t)
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(checkout)
  const git = args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'supervision@test.invalid'])
  git(['config', 'user.name', 'Supervision Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  git(['add', '-A'])
  git(['commit', '-m', 'base'])
  const baseCommit = git(['rev-parse', 'HEAD'])

  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const intakes = numbers.map(makeIntake)
  const space = {
    id: 'space-a', name: '工作', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-main', workspaceTitle: 'checkout', workspacePath: checkout, repoName: 'service-alpha', displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
    },
  }
  const sessions = new Map()
  const created = []
  const prompted = []
  const recallRequests = []
  const workspaces = []
  const eventsBySession = new Map()
  let seq = 0
  const eventsOf = sessionId => eventsBySession.get(sessionId) ?? []
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id, cwd: workspace?.path ?? null, running: false, pendingInput: [] })
      eventsBySession.set(id, [])
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      prompted.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      session.running = false
      // The native user/message and turn end are materialized by settleLatest below;
      // until then a background settle sync cannot mistake the queued prompt for a finished round.
      return { accepted: true, rpcId: request.requestId }
    },
    async state({ sessionId }) {
      const session = sessions.get(sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { running: session.running, active: true, queue: [], pendingInput: [...session.pendingInput] }
    },
    async list() {
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) }
    },
    async events({ address }) {
      if (!sessions.has(address.sessionId)) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { records: eventsOf(address.sessionId).map(event => ({ type: 'event', event })), hasMore: false }
    },
  }
  const listeners = new Map()
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return {
        list: () => [...workspaces],
        get: id => workspaces.find(item => item.id === id),
        async create(workspacePath, title) { const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => workspace.sessionIds.push(id) }; workspaces.push(workspace); return workspace },
      }
      if (name === 'agents') return { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
      if (name === 'subagents') return { waitForTreeWork: async () => false }
      return undefined
    },
    on(name, handler) { listeners.set(name, handler) },
    effect(register) { const dispose = register(); if (dispose) t.after(dispose) },
  }
  const recordOf = number => store.getByIssue(REPO, number)
  const headOf = worktree => {
    if (!worktree || !fs.existsSync(worktree)) return null
    try { return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
  }
  const { capacityService } = createCapacityService(ctx, {
    pendingFirstReview, reviewStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => space },
    intakeStore: { listTakeovers: () => structuredClone(intakes) },
    executionStore: store,
    worktreeStore, iterationStore: openIterationStore(path.join(dir, 'iterations.json')),
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: null }),
  }, {
    capacity,
    capacityResolveSpace: () => space,
    capacityExecutionStore: store,
    capacityResumeEvidence: async (_space, targetIntake, targetRecord) => {
      const session = sessions.get(targetRecord.sessionId)
      if (!session) throw new Error('session unavailable for evidence')
      return {
        headCommit: await readHead(targetRecord.worktreePath), issueState: 'OPEN', body: targetIntake.bodyExcerpt,
        events: structuredClone(eventsOf(targetRecord.sessionId)), eventsReadable: true,
        nativeRunning: session.running === true, queueLength: 0, pendingInput: [...session.pendingInput],
      }
    },
  })
  const supervision = createSupervisionService({
    stateDir: dir, intakeStore: { listTakeovers: () => structuredClone(intakes) }, executionStore: store, worktreeStore,
    reviewStore: null, offlineStore: null,
    nativeServices: () => ({ agents: ctx.get('agents'), sessionController, workspaceRegistry: ctx.get('workspaceRegistry') }),
    spaces: { getSpace: () => space.removed ? null : space }, reminders: null,
    lifecycleGate,
    config: resolveSupervisionConfig({ supervisorEnabled: false }),
    llm: null,
    readEvents: async sessionId => structuredClone(eventsOf(sessionId)),
    requestHandoffRecall: async (request) => { recallRequests.push(request); request.tick = await capacityService.tick() },
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
    logger: { warn: message => { throw new Error('unexpected supervision warning: ' + message) } },
  })
  t.after(() => supervision.dispose())
  const settleLatest = (number, endKind = 'completed', roundEvents = []) => {
    const current = recordOf(number)
    const delivery = current.deliveries.at(-1)
    // Materialize the native turn so background settle sync and real fresh evidence see the same round.
    const turn = delivery.turn ?? current.deliveries.length
    const promptText = prompted.find(item => item.requestId === delivery.id)?.content?.[0]?.text ?? ''
    addEvent(current.sessionId, { type: 'turn/start', data: { turn } })
    addEvent(current.sessionId, { type: 'user/message', data: { source: { rpcId: delivery.id }, text: promptText } })
    for (const event of roundEvents) addEvent(current.sessionId, event)
    addEvent(current.sessionId, { type: 'turn/end', data: { turn, reason: { kind: endKind } } })
    const list = eventsOf(current.sessionId)
    const userEvent = list.find(event => event.type === 'user/message' && event.data?.source?.rpcId === delivery.id)
    store.update(current.id, next => {
      const target = next.deliveries.at(-1)
      target.status = 'observed'
      target.endKind = endKind
      target.userSeq = userEvent?.seq ?? 0
      target.endSeq = list.at(-1)?.seq ?? 9999
      target.turn = turn
    })
    store.releaseSeat(current.id, { reason: 'test-settled' })
  }
  const commit = (number, message) => {
    const worktree = recordOf(number).worktreePath
    const file = path.join(worktree, 'progress-' + number + '.txt')
    fs.writeFileSync(file, message + '\n')
    execFileSync('git', ['-C', worktree, 'add', '-A'])
    execFileSync('git', ['-C', worktree, 'commit', '-m', message])
    return headOf(worktree)
  }
  const addEvent = (sessionId, event) => { const list = eventsOf(sessionId); list.push({ seq: ++seq, ...event }); eventsBySession.set(sessionId, list) }
  return { listeners, sessionController, dir, store, worktreeStore, intakes, space, sessions, created, prompted, recallRequests, eventsOf, eventsBySession, recordOf, headOf, capacityService, supervision, settleLatest, commit, addEvent, baseCommit }
}

test('recall checks the parent plan in the same space for a released child', async t => {
  const h = makeHarness(t)
  h.intakes[0].parentKey = REPO + '#99'
  h.intakes.push({ ...makeIntake(99), startIntent: { requested: false }, queue: { ready: false, blockers: ['root'] }, plan: { items: [{ key: REPO + '#7', included: true, executableScope: 'ready', dependencies: [] }] } })
  await h.capacityService.tick()
  h.settleLatest(7)
  await h.supervision.scan('manual')
  assert.equal(h.recallRequests.length, 1)
  assert.equal(h.prompted.filter(item => item.requestId === 'hive-recall-7-1').length, 1, JSON.stringify([h.prompted.map(p => p.requestId), h.recordOf(7).handoffRecall, h.recallRequests[0].tick]))
})

for (const change of ['paused', 'removed']) {
  test(`no recall if the space is ${change} during native lookup`, async t => {
    const h = makeHarness(t)
    await h.capacityService.tick()
    h.settleLatest(7)
    const state = h.sessionController.state
    h.sessionController.state = async args => {
      if (change === 'removed') h.space.removed = true
      else h.space.lifecycle = { state: 'paused' }
      return state(args)
    }
    await h.supervision.scan('manual')
    assert.equal(h.recallRequests.length, 0)
    assert.equal(h.recordOf(7).handoffRecall, undefined)
  })
}

test('a completed round that only announces a next step is recalled to the ORIGINAL session with the scene, then duplicate recall is suppressed', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 1)
  const firstSession = h.recordOf(7).sessionId
  assert.equal(h.prompted[0].sessionId, firstSession)
  const firstDeliveryId = h.recordOf(7).deliveries.at(-1).id
  assert.match(h.prompted[0].content[0].text, /\[HIVE-DISPATCH/)
  h.settleLatest(7)

  const scan1 = await h.supervision.scan('manual')
  assert.ok(scan1.recalls.some(item => item.action === 'requested' && item.deliveryId === 'hive-recall-7-1'), JSON.stringify(scan1.recalls))
  assert.equal(h.prompted.length, 2, 'the supervision request re-queued and dispatched once')
  assert.equal(h.prompted[1].sessionId, firstSession, 'recall targets the original effective session')
  assert.equal(h.prompted[1].requestId, 'hive-recall-7-1')
  const recallText = h.prompted[1].content[0].text
  assert.match(recallText, /\[HIVE-RECALL issue=github.com\/acme-org\/service-alpha#7 recall=hive-recall-7-1 /)
  assert.match(recallText, /issue\/7/)
  assert.match(recallText, /第二项待做/)
  assert.match(recallText, /继续实际工作/)
  assert.match(recallText, /登记真实等待/)
  assert.equal(h.created.length, 1, 'no replacement session is opened')
  const afterRecall = h.recordOf(7)
  assert.equal(afterRecall.sessionId, firstSession)
  assert.equal(afterRecall.handoffRecall.status, 'delivered')
  assert.equal(afterRecall.handoffRecall.attempts, 1)
  assert.equal(afterRecall.handoffRecall.deliveryId, 'hive-recall-7-1')
  assert.equal(afterRecall.resume, null, 'a recall never fabricates regular resume metadata')
  assert.equal(afterRecall.seats.length, 2, 'the released task re-queued for a fresh seat')
  assert.equal(afterRecall.seats.at(-1).status, 'held')
  assert.notEqual(afterRecall.deliveries.at(-1).id, firstDeliveryId)

  // The recalled round also ends completed with no progress: no second wake.
  h.settleLatest(7)
  const tick2 = await h.capacityService.tick()
  assert.equal(h.prompted.length, 2, 'capacity tick alone suppresses the duplicate recall')
  assert.ok(tick2.skipped.some(item => item.reason === 'recalled'), JSON.stringify(tick2.skipped))
  const scan2 = await h.supervision.scan('manual')
  assert.ok(scan2.recalls.some(item => item.action === 'suppressed' && item.state === 'recalled'), JSON.stringify(scan2.recalls))
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  assert.equal(h.recordOf(7).handoffRecall.attempts, 1)
  assert.equal(h.recordOf(7).handoffRecall.deliveryId, 'hive-recall-7-1')
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 2)
})

test('a passed candidate cannot wake its own executor as new progress; a later commit still can', async t => {
  let review = null
  const h = makeHarness(t, { reviewStore: { getLatestByIssue: () => review } })
  await h.capacityService.tick()
  h.settleLatest(7)
  const commit = h.commit(7, 'feat: first reviewed candidate')
  review = { executionId: h.recordOf(7).id, status: 'passed', currentCandidate: { commit } }
  const held = await h.capacityService.start()
  await Promise.all(held.pending)
  assert.equal(h.prompted.length, 1, 'already reviewed work is not another progress signal')
  h.commit(7, 'feat: later genuine progress')
  const next = await h.capacityService.start()
  await Promise.all(next.pending)
  assert.equal(h.prompted[1]?.requestId, 'hive-resume-7-1')
})

test('the ordinary resume queue waits for the exact candidate being checked for first review', async t => {
  let candidate
  const h = makeHarness(t, { pendingFirstReview: (record, head) => record.number === 7 && head === candidate })
  await h.capacityService.tick()
  h.settleLatest(7)
  candidate = h.commit(7, 'feat: candidate waiting for review')
  const waiting = await h.capacityService.start()
  assert.ok(waiting.skipped.some(item => item.reason === 'review-pending'), JSON.stringify(waiting.skipped))
  assert.equal(h.prompted.length, 1)
  assert.equal(h.recordOf(7).seats.length, 1)
  candidate = null
  const unlocked = await h.capacityService.start()
  await Promise.all(unlocked.pending)
  assert.equal(h.prompted[1]?.requestId, 'hive-resume-7-1')
})


test('a delivered and resolved recall stays provable after a second recall request overwrites the marker', async t => {
  const h = makeHarness(t)
  const settleNative = deliveryId => {
    const record = h.recordOf(7)
    const delivery = record.deliveries.find(item => item.id === deliveryId)
    const promptText = h.prompted.find(item => item.requestId === deliveryId)?.content?.[0]?.text ?? ''
    const turn = delivery.turn ?? record.deliveries.length
    const msg = { id: 'msg-' + deliveryId, role: 'user', source: { kind: 'user', rpcId: deliveryId }, content: [{ type: 'text', text: promptText }] }
    h.addEvent(record.sessionId, { sessionId: record.sessionId, type: 'turn/start', data: { turn } })
    h.addEvent(record.sessionId, { sessionId: record.sessionId, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(msg)] } })
    const userSeq = h.eventsOf(record.sessionId).at(-1).seq + 1
    h.addEvent(record.sessionId, { sessionId: record.sessionId, type: 'user/message', data: msg })
    const endSeq = h.eventsOf(record.sessionId).at(-1).seq + 1
    h.addEvent(record.sessionId, { sessionId: record.sessionId, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    h.store.update(record.id, next => {
      const target = next.deliveries.find(item => item.id === deliveryId)
      target.status = 'observed'
      target.endKind = 'completed'
      target.userSeq = userSeq
      target.endSeq = endSeq
      target.turn = turn
    })
    h.store.releaseSeat(record.id, { reason: 'test-settled' })
  }
  const reloadRow = () => openExecutionStore(path.join(h.dir, 'executions.json')).getByIssue(REPO, 7)

  await h.capacityService.tick()
  settleNative(h.recordOf(7).deliveries.at(-1).id)
  await h.supervision.scan('manual')
  const recalled1 = h.recordOf(7).handoffRecall
  assert.equal(recalled1.status, 'delivered')
  assert.equal(recalled1.deliveryId, 'hive-recall-7-1')
  settleNative(recalled1.deliveryId)

  const resolved1At = new Date(Date.parse(recalled1.deliveredAt) + 5000).toISOString()
  const waited = registerExecutionWait({
    executionStore: h.store, sessionId: recalled1.targetSessionId, issueKey: recalled1.issueKey ?? h.recordOf(7).issueKey,
    cwd: h.recordOf(7).worktreePath, condition: '外部 CI 结果返回', at: resolved1At,
  })
  assert.equal(waited.handoffRecall.status, 'resolved')
  assert.equal(waited.handoffRecall.resolvedReason, 'wait-registered')
  const events = h.eventsOf(recalled1.targetSessionId)
  const provenBefore = observedHandoffRecall(events, reloadRow())
  assert.equal(provenBefore?.recallId, 'hive-recall-7-1', 'the first settled recall is provable before the second request')

  registerExecutionWait({
    executionStore: h.store, sessionId: recalled1.targetSessionId, issueKey: h.recordOf(7).issueKey,
    cwd: h.recordOf(7).worktreePath, condition: '外部 CI 结果返回', resolveRegisteredAt: waited.wait.registeredAt,
    at: new Date(Date.parse(resolved1At) + 5000).toISOString(),
  })

  // Second omission: the supervision loop registers request #2 before capacity dispatches it.
  const realTick = h.capacityService.tick
  h.capacityService.tick = async () => ({ results: [], skipped: [] })
  let scan2
  try { scan2 = await h.supervision.scan('manual') } finally { h.capacityService.tick = realTick }
  const secondMarker = h.recordOf(7).handoffRecall
  assert.ok(scan2.recalls.some(item => item.action === 'requested'), JSON.stringify(scan2.recalls))
  assert.equal(secondMarker.status, 'requested', 'second recall has not been delivered yet')
  assert.notEqual(secondMarker.deliveryId, recalled1.deliveryId)

  const reloadedAfter = reloadRow()
  const persistedProof = reloadedAfter.deliveries.find(d => d.id === recalled1.deliveryId)?.handoffRecallProof
  assert.equal(persistedProof?.deliveryId, recalled1.deliveryId)
  assert.equal(persistedProof?.issueKey, reloadedAfter.issueKey)
  const provenAfter = observedHandoffRecall(events, reloadedAfter)
  assert.equal(provenAfter?.recallId, recalled1.deliveryId, 'overwriting the marker with an undelivered second request must not erase the settled first recall')
  assert.equal(provenAfter?.resolvedAt, resolved1At)

  // Superseded delivery retention must never count as a live recall receipt.
  h.store.update(h.recordOf(7).id, next => {
    const old = next.deliveries.find(item => item.id === recalled1.deliveryId)
    old.superseded = { at: resolved1At, byRevision: 2, reason: '需求更新替代' }
  })
  assert.equal(observedHandoffRecall(events, reloadRow()), undefined, 'a superseded recall delivery cannot prove recovery')
  h.store.update(h.recordOf(7).id, next => {
    delete next.deliveries.find(item => item.id === recalled1.deliveryId).superseded
  })

  // Once the second recall is delivered, settled and resolved itself, the current valid marker wins.
  for (let i = 0; i < 40 && h.recordOf(7).handoffRecall?.status !== 'delivered'; i++) {
    await h.capacityService.tick()
    if (h.recordOf(7).handoffRecall?.status !== 'delivered') await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  const recalled2 = h.recordOf(7).handoffRecall
  assert.ok(h.prompted.some(item => item.requestId === recalled2.deliveryId), 'the second recall was genuinely dispatched to the executor session')
  settleNative(recalled2.deliveryId)
  const resolved2At = new Date(Date.parse(recalled2.deliveredAt) + 5000).toISOString()
  registerExecutionWait({
    executionStore: h.store, sessionId: recalled2.targetSessionId, issueKey: h.recordOf(7).issueKey,
    cwd: h.recordOf(7).worktreePath, condition: '第二次外部 CI 返回', at: resolved2At,
  })
  const provenCurrent = observedHandoffRecall(events, reloadRow())
  assert.equal(provenCurrent?.recallId, recalled2.deliveryId, 'a fully proven current marker takes priority over retained history')
  assert.equal(provenCurrent?.resolvedAt, resolved2At)
})

test('a recalled executor that does real work becomes a normal resume round, not another omission recall', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  h.settleLatest(7)
  await h.supervision.scan('manual')
  assert.equal(h.prompted.length, 2)
  const sessionBefore = h.recordOf(7).sessionId
  h.settleLatest(7)
  const head = h.commit(7, 'feat: handoff work continued')
  const tick = await h.capacityService.tick()
  const resumed = tick.results.find(item => String(item.deliveryId ?? '').startsWith('hive-resume-'))
  assert.ok(resumed, JSON.stringify(tick.results))
  assert.equal(resumed.deliveryId, 'hive-resume-7-1')
  assert.equal(h.prompted.length, 3)
  assert.equal(h.prompted[2].sessionId, sessionBefore)
  assert.match(h.prompted[2].content[0].text, /\[HIVE-RESUME/)
  const record = h.recordOf(7)
  assert.equal(record.resume.deliveryId, 'hive-resume-7-1')
  assert.equal(record.resume.headCommit, head)
  h.settleLatest(7)
  const scanAfterResume = await h.supervision.scan('manual')
  assert.equal(h.recordOf(7).handoffRecall.status, 'resolved', JSON.stringify(scanAfterResume.recalls))
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 3, 'a resumed round remains governed by regular resume evidence and never falls back to a second omission recall')
})

test('a task waiting for a seat is requeued, skipped as capacity (never nudged directly), then recalled after a seat is released', async (t) => {
  const h = makeHarness(t, { numbers: [7, 8], capacity: 1 })
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 1)
  const firstNumber = h.prompted[0].sessionId === h.recordOf(7)?.sessionId ? 7 : 8
  const otherNumber = firstNumber === 7 ? 8 : 7
  h.settleLatest(firstNumber)
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 2, 'the other ready task takes the free seat')
  assert.equal(h.prompted[1].sessionId, h.recordOf(otherNumber).sessionId)
  const originalSession = h.recordOf(firstNumber).sessionId
  const scan = await h.supervision.scan('manual')
  const recallRequest = scan.recalls.find(item => item.issueKey === REPO + '#' + firstNumber)
  assert.equal(recallRequest?.action, 'requested', JSON.stringify(scan.recalls))
  assert.equal(h.prompted.length, 2, 'no prompt is sent while capacity is full')
  const heldRecord = h.recordOf(firstNumber)
  assert.equal(heldRecord.handoffRecall.status, 'requested')
  assert.equal(heldRecord.seats.length, 1, 'not holding a seat while waiting for capacity')
  const before = h.recallRequests.length
  await h.supervision.scan('manual', { now: Date.parse(heldRecord.handoffRecall.requestedAt) - 20000 })
  assert.equal(h.recallRequests.length, before, 'a scan started before this request cannot act on it')
  const skipped = await h.capacityService.tick()
  assert.ok(skipped.skipped.some(item => item.key.endsWith('#' + firstNumber) && item.reason === 'capacity'), JSON.stringify(skipped.skipped))
  h.settleLatest(otherNumber)
  const released = await h.capacityService.tick()
  const recall = released.results.find(item => item.deliveryId === 'hive-recall-' + firstNumber + '-1')
  assert.ok(recall, JSON.stringify(released.results))
  assert.equal(h.prompted.length, 3)
  assert.equal(h.prompted[2].sessionId, originalSession)
  assert.equal(h.recordOf(firstNumber).seats.length, 2, 'requeued task acquires a fresh seat')
  assert.equal(h.recordOf(firstNumber).handoffRecall.status, 'delivered')
})

test('real waits (registered wait, pending answer, manual pass, dependency wait) are never nudged; registering a wait resolves a delivered recall', async (t) => {
  const h1 = makeHarness(t)
  await h1.capacityService.tick()
  h1.settleLatest(7)
  const session = h1.recordOf(7).sessionId
  await h1.supervision.scan('manual')
  assert.equal(h1.prompted.length, 2)
  const waited = registerExecutionWait({ executionStore: h1.store, sessionId: session, condition: '等待外部 CI 结果' })
  assert.equal(waited.handoffRecall.status, 'resolved')
  assert.equal(waited.handoffRecall.resolvedReason, 'wait-registered')
  h1.settleLatest(7)
  await h1.capacityService.tick()
  assert.equal(h1.prompted.length, 2, 'registered wait is not recalled again')
  const scan = await h1.supervision.scan('manual')
  assert.ok(scan.recalls.some(item => item.state === 'waiting-external' && item.action === 'skip'), JSON.stringify(scan.recalls))
  assert.equal(h1.prompted.length, 2)

  const h2 = makeHarness(t)
  await h2.capacityService.tick()
  h2.settleLatest(7)
  const pendingSession = h2.recordOf(7).sessionId
  h2.sessions.get(pendingSession).pendingInput = ['需要用户确认是否继续']
  const pendingScan = await h2.supervision.scan('manual')
  assert.ok(pendingScan.recalls.some(item => item.state === 'waiting-answer' && item.action === 'skip'), JSON.stringify(pendingScan.recalls))
  await h2.capacityService.tick()
  assert.equal(h2.prompted.length, 1)

  const h3 = makeHarness(t)
  await h3.capacityService.tick()
  h3.settleLatest(7)
  const current = h3.recordOf(7)
  h3.store.update(current.id, next => { next.manualGate = { active: true, reason: 'stopped', untilSeq: 3 } })
  const pausedScan = await h3.supervision.scan('manual')
  assert.ok(pausedScan.recalls.some(item => item.state === 'stopped' && item.action === 'skip'), JSON.stringify(pausedScan.recalls))
  await h3.capacityService.tick()
  assert.equal(h3.prompted.length, 1)

  const h4 = makeHarness(t)
  await h4.capacityService.tick()
  h4.settleLatest(7)
  const dep = h4.recordOf(7)
  h4.store.update(dep.id, next => { next.safeWait = { active: true, kind: 'dependency', blockers: ['上游产物未发布'] } })
  const depScan = await h4.supervision.scan('manual')
  assert.ok(depScan.recalls.some(item => item.state === 'waiting-dependency' && item.action === 'skip'), JSON.stringify(depScan.recalls))
  await h4.capacityService.tick()
  assert.equal(h4.prompted.length, 1)
})

test('a completed round with an existing successful tool receipt requires no wait registration or recall', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const session = h.recordOf(7).sessionId
  h.settleLatest(7, 'completed', [
    { type: 'tool/call', data: { callId: 'c1', name: 'hive_exchange' } },
    { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
  ])
  const scan = await h.supervision.scan('manual')
  assert.ok(scan.recalls.some(item => item.state === 'receipt-recorded' && item.action === 'skip'), JSON.stringify(scan.recalls))
  assert.equal(h.recordOf(7).handoffRecall, undefined)
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 1)
})

test('an old executor whose round was transferred is never recalled; the current session owns the task', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const oldSession = h.recordOf(7).sessionId
  const worktree = h.recordOf(7).worktreePath
  // Simulate a transfer to a new current session while the latest round remains on the old one.
  const newSessionId = 'session-transferred'
  h.sessions.set(newSessionId, { id: newSessionId, cwd: worktree, running: false, pendingInput: [] })
  h.eventsBySession.set(newSessionId, [])
  const rec = h.recordOf(7)
  h.store.update(rec.id, next => {
    next.sessionId = newSessionId
    next.sessions.push({ sessionId: newSessionId, openedAt: '2026-12-21T11:00:00.000Z', reason: 'user-requested', replaces: oldSession, verifiedAt: null, workspaceId: 'ws-transfer' })
  })
  h.settleLatest(7)
  const scan = await h.supervision.scan('manual')
  assert.ok(scan.recalls.some(item => item.state === 'transferred' && item.action === 'skip'), JSON.stringify(scan.recalls))
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 1)
  assert.equal(h.prompted.some(request => request.sessionId === oldSession && String(request.requestId).startsWith('hive-recall-')), false)
  assert.equal(h.recordOf(7).handoffRecall, undefined)
})

test('a persisted recall marker targeted at a transferred old session never becomes a prompt', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const oldSession = h.recordOf(7).sessionId
  h.settleLatest(7)
  const scan = await h.supervision.scan('manual')
  assert.equal(h.prompted.length, 2)
  assert.ok(scan.recalls.some(item => item.action === 'requested'))
  const rec = h.recordOf(7)
  const newSessionId = 'session-transferred-2'
  h.sessions.set(newSessionId, { id: newSessionId, cwd: rec.worktreePath, running: false, pendingInput: [] })
  h.eventsBySession.set(newSessionId, [])
  // A new current session replaces the old one after a recall was delivered to the old one.
  h.store.update(rec.id, next => {
    next.sessionId = newSessionId
    next.sessions.push({ sessionId: newSessionId, openedAt: '2026-12-21T11:30:00.000Z', reason: 'user-requested', replaces: oldSession, verifiedAt: null, workspaceId: 'ws-transfer' })
  })
  assert.equal(summarizeHandoffRecall(h.recordOf(7)).status, 'delivered')
  const after = await h.supervision.scan('manual')
  assert.ok(after.recalls.some(item => item.state === 'transferred'), JSON.stringify(after.recalls))
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 2, 'no prompt to the old or new session')
})

test('ordinary read/bash tool results without a real commit do not exempt an omitted handoff from recall', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const session = h.recordOf(7).sessionId
  h.settleLatest(7, 'completed', [
    { type: 'tool/result', data: { message: { isError: false, name: 'read' } } },
    { type: 'tool/result', data: { message: { isError: false, name: 'bash' } } },
  ])
  const scan = await h.supervision.scan('manual')
  assert.ok(scan.recalls.some(item => item.action === 'requested' && item.deliveryId === 'hive-recall-7-1'), JSON.stringify(scan.recalls))
  assert.equal(h.prompted.length, 2)
  assert.equal(h.prompted[1].sessionId, session)
  assert.equal(h.prompted[1].requestId, 'hive-recall-7-1')
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
})

test('a commit followed by a registered external wait is not resumed until the wait is released', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const session = h.recordOf(7).sessionId
  h.commit(7, 'feat: real work before waiting for CI')
  const wait = registerExecutionWait({ executionStore: h.store, sessionId: session, condition: '等待外部 CI 结果' })
  assert.equal(wait.wait.active, true)
  h.settleLatest(7)
  const heldTick = await h.capacityService.tick()
  assert.equal(h.prompted.length, 1, 'active registered wait blocks the regular resume despite advanced commit')
  assert.ok(heldTick.skipped.some(item => item.key?.endsWith('#7') && item.reason === 'waiting-external'), JSON.stringify(heldTick))
  const scan = await h.supervision.scan('manual')
  assert.ok(scan.recalls.some(item => item.state === 'waiting-external' && item.action === 'skip'), JSON.stringify(scan.recalls))
  assert.equal(h.recordOf(7).resume, null)
  assert.equal(h.recordOf(7).handoffRecall, undefined)
  const rec = h.recordOf(7)
  h.store.update(rec.id, next => { next.registeredWait = { ...next.registeredWait, active: false, resolvedAt: '2026-12-21T12:05:00.000Z' } })
  const releasedTick = await h.capacityService.tick()
  const resumed = releasedTick.results.find(item => item.deliveryId === 'hive-resume-7-1')
  assert.ok(resumed, JSON.stringify(releasedTick))
  assert.equal(h.prompted.length, 2)
  assert.equal(h.prompted[1].sessionId, session)
  assert.match(h.prompted[1].content[0].text, /\[HIVE-RESUME/)
  assert.equal(h.recordOf(7).resume.deliveryId, 'hive-resume-7-1')
})

test('supervision recall writes nothing and fires no callback when Hive is disabled or the space is paused or archived', async (t) => {
  const disabled = makeHarness(t, { lifecycleGate: { canAct: () => false } })
  await disabled.capacityService.tick()
  disabled.settleLatest(7)
  const disabledFile = path.join(disabled.dir, 'executions.json')
  const disabledScan = await disabled.supervision.scan('manual')
  assert.ok(disabledScan.recalls.some(item => item.action === 'skip' && item.state === 'hive-disabled'), JSON.stringify(disabledScan.recalls))
  assert.equal(disabled.recallRequests.length, 0)
  assert.equal(disabled.prompted.length, 1)
  assert.equal(disabled.recordOf(7).handoffRecall, undefined)
  const disabledDoc = JSON.parse(fs.readFileSync(disabledFile, 'utf8'))
  assert.equal(disabledDoc.executions.find(item => item.id === disabled.recordOf(7).id).handoffRecall, undefined)
  for (const state of ['paused', 'archived']) {
    const h = makeHarness(t)
    await h.capacityService.tick()
    h.settleLatest(7)
    h.space.lifecycle = { state, since: '2026-12-21T11:55:00.000Z', reason: null }
    const file = path.join(h.dir, 'executions.json')
    const scan = await h.supervision.scan('manual')
    assert.ok(scan.recalls.some(item => item.action === 'skip' && item.state === 'space-' + state), JSON.stringify(scan.recalls))
    assert.equal(h.recallRequests.length, 0, 'space ' + state + ' never triggers the recall callback')
    assert.equal(h.prompted.length, 1)
    assert.equal(h.recordOf(7).handoffRecall, undefined)
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(doc.executions.find(item => item.id === h.recordOf(7).id).handoffRecall, undefined, 'space ' + state + ' gets no recall marker')
  }
})

test('supervision recall detects a fresh native manual stop or read-only questioning gate from events before writing anything', async (t) => {
  const stopped = makeHarness(t)
  await stopped.capacityService.tick()
  stopped.settleLatest(7)
  const stoppedSession = stopped.recordOf(7).sessionId
  stopped.addEvent(stoppedSession, { type: 'turn/start', data: { turn: 2 } })
  stopped.addEvent(stoppedSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先暂停一下，别继续' }] } })
  stopped.addEvent(stoppedSession, { type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } })
  const stopFile = path.join(stopped.dir, 'executions.json')
  const stopScan = await stopped.supervision.scan('manual')
  assert.ok(stopScan.recalls.some(item => item.action === 'skip' && item.state === 'stopped'), JSON.stringify(stopScan.recalls))
  assert.equal(stopped.recallRequests.length, 0)
  assert.equal(stopped.prompted.length, 1)
  assert.equal(stopped.recordOf(7).handoffRecall, undefined)
  assert.equal(stopped.recordOf(7).manualGate, undefined)
  const stopDoc = JSON.parse(fs.readFileSync(stopFile, 'utf8'))
  assert.equal(stopDoc.executions.find(item => item.id === stopped.recordOf(7).id).handoffRecall, undefined)

  const questioning = makeHarness(t)
  await questioning.capacityService.tick()
  questioning.settleLatest(7)
  const qSession = questioning.recordOf(7).sessionId
  for (const [turn, text] of [[2, '这里为什么这样实现？'], [3, '再解释一下影响范围？']]) {
    questioning.addEvent(qSession, { type: 'turn/start', data: { turn } })
    questioning.addEvent(qSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    questioning.addEvent(qSession, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  const qFile = path.join(questioning.dir, 'executions.json')
  const qScan = await questioning.supervision.scan('manual')
  assert.ok(qScan.recalls.some(item => item.action === 'skip' && item.state === 'stopped'), JSON.stringify(qScan.recalls))
  assert.equal(questioning.recallRequests.length, 0)
  assert.equal(questioning.prompted.length, 1)
  assert.equal(questioning.recordOf(7).handoffRecall, undefined)
  assert.equal(questioning.recordOf(7).manualGate, undefined)
  const qDoc = JSON.parse(fs.readFileSync(qFile, 'utf8'))
  assert.equal(qDoc.executions.find(item => item.id === questioning.recordOf(7).id).handoffRecall, undefined)
})

test('supervision checks changed commits without blocking the Host', async t => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  h.commit(7, 'advance before handoff')
  h.settleLatest(7)
  const sync = childProcess.execFileSync
  const calls = []
  try {
    childProcess.execFileSync = (cmd, args, options) => {
      if (cmd === 'git') calls.push(args.slice(2))
      return sync(cmd, args, options)
    }
    syncBuiltinESMExports()
    await h.supervision.scan('manual')
  } finally {
    childProcess.execFileSync = sync
    syncBuiltinESMExports()
  }
  assert.deepEqual(calls, [])
  assert.equal(h.recallRequests.length, 0)
})

test('a burst of native events rechecks only the affected session and one trailing barrier', async t => {
  const h = makeHarness(t, { numbers: [7, 8], capacity: 2 })
  await h.capacityService.tick()
  const target = h.recordOf(7).sessionId
  assert.ok(target && h.recordOf(8).sessionId !== target)
  await new Promise(resolve => setTimeout(resolve, 550))
  const reads = []
  const events = h.sessionController.events
  h.sessionController.events = async request => { reads.push(request.address.sessionId); return events(request) }
  const emit = h.listeners.get('session/event')
  emit({ id: target }, { type: 'turn/end' })
  await new Promise(resolve => setTimeout(resolve, 550))
  const single = reads.splice(0)
  assert.ok(single.length > 0 && single.every(id => id === target))
  for (let i = 0; i < 25; i++) emit({ id: target }, { type: 'turn/end' })
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.deepEqual(reads, single)
})
