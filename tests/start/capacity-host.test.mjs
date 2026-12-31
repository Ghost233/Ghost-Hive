import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createStartHost, REPO } from './host-fixture.mjs'

const START_12 = '接管 acme/repo#12 并开工。'
const START_13 = '接管 acme/repo#13 并开工。'
const START_14 = '接管 acme/repo#14 并开工。'
const START_15 = '接管 acme/repo#15 并开工。'
const START_16 = '接管 acme/repo#16 并开工。'
const START_17 = '接管 acme/repo#17 并开工。'
const START_18 = '接管 acme/repo#18 并开工。'

test('isolated Host manual: asks without dispatch, user confirms once, native prompt runs once', async (t) => {
  const h = createStartHost(t)
  const a = h.addIssue(12, { text: START_12 })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(first.skipped.find(s => s.key === a.key)?.reason, 'authorization-confirmation-required')
  assert.equal(first.skipped.find(s => s.key === a.key)?.detail, 'manual-confirmation-required')
  assert.equal(h.controller.calls.created.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)
  const preview = h.capacityBackfill.preview()
  assert.deepEqual(preview.wouldGrant, [])
  assert.equal(preview.skipped.find(s => s.key === a.key)?.reason, 'authorization-confirmation-required')
  assert.equal(h.controller.calls.prompted.length, 0)
  await h.authorization.manualDecision(a.key, 'approved', h.records)
  const second = await h.capacityService.tick()
  assert.deepEqual(second.granted, [a.key])
  assert.equal(h.controller.calls.created.length, 1)
  assert.equal(h.controller.calls.prompted.length, 1)
  const record = h.executionStore.getByIssue(REPO, 12)
  assert.equal(record.deliveries[0].status, 'observed')
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(h.policyStore.history().length, 1)
  assert.equal(h.policyStore.history()[0].decision.reason, 'user-confirmed')
  assert.equal(h.policyStore.history()[0].decision.policyRevision, h.policyStore.revision() - 1, 'audit records the policy revision used for the allow decision')
  const third = await h.capacityService.tick()
  assert.deepEqual(third.granted, [])
  assert.equal(h.controller.calls.prompted.length, 1, 'an authorized start is never confirmed or dispatched twice')
  assert.equal(h.policyStore.history().length, 1)
})

test('isolated Host allowlist: miss waits, exact repo hit dispatches with no repeated prompt', async (t) => {
  const h = createStartHost(t, { mode: 'allowlist' })
  const a = h.addIssue(13, { text: START_13 })
  const miss = await h.capacityService.tick()
  assert.deepEqual(miss.granted, [])
  assert.equal(miss.skipped.find(s => s.key === a.key)?.reason, 'authorization-confirmation-required')
  assert.equal(miss.skipped.find(s => s.key === a.key)?.detail, 'allowlist-miss')
  assert.equal(h.controller.calls.prompted.length, 0)
  h.policyStore.addAllow({ scope: 'global' }, REPO)
  const hit = await h.capacityService.tick()
  assert.deepEqual(hit.granted, [a.key])
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.policyStore.history()[0].decision.reason, 'allowlist-hit')
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('isolated Host model: preview never calls model; allow/deny/uncertain resolve once and human fallback reuses verdict', async (t) => {
  const h = createStartHost(t, {
    mode: 'model',
    model: async ({ record }) => {
      if (record.number === 14) return { decision: 'allow', reason: 'clear scope', provider: 'fake', model: 'fake-auth' }
      if (record.number === 16) return { decision: 'deny', reason: 'outside scope', provider: 'fake', model: 'fake-auth' }
      return { decision: 'uncertain', reason: 'ambiguous scope', provider: 'fake', model: 'fake-auth' }
    },
  })
  const allowed = h.addIssue(14, { text: START_14 })
  const uncertain = h.addIssue(15, { text: START_15 })
  const denied = h.addIssue(16, { text: START_16 })
  const revision = h.policyStore.revision()
  const preview = h.capacityService.settings()
  assert.deepEqual(preview.queue.wouldGrant, [])
  assert.equal(h.modelCalls(), 0, 'preview must not call the authorization model')
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.policyStore.revision(), revision, 'preview writes no policy or decision state')
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [allowed.key])
  assert.equal(first.skipped.find(s => s.key === uncertain.key)?.reason, 'authorization-confirmation-required')
  assert.equal(first.skipped.find(s => s.key === uncertain.key)?.detail, 'model-uncertain')
  assert.equal(first.skipped.find(s => s.key === denied.key)?.reason, 'authorization-denied')
  assert.equal(first.skipped.find(s => s.key === denied.key)?.detail, 'model-denied')
  assert.equal(h.modelCalls(), 3)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.policyStore.history()[0].decision.evidence.model.decision, 'allow')
  await assert.rejects(h.authorization.manualDecision(denied.key, 'approved', h.records), error => error.code === 'START_NOT_AWAITING_CONFIRMATION')
  await h.authorization.manualDecision(uncertain.key, 'approved', h.records)
  const second = await h.capacityService.tick()
  assert.deepEqual(second.granted, [uncertain.key])
  assert.equal(h.controller.calls.prompted.length, 2)
  assert.equal(h.modelCalls(), 3, 'human fallback after uncertainty does not call the model again')
  assert.equal(h.policyStore.history().at(-1).decision.reason, 'user-confirmed')
  const third = await h.capacityService.tick()
  assert.deepEqual(third.granted, [])
  assert.equal(h.modelCalls(), 3)
  assert.equal(h.controller.calls.prompted.length, 2)
})

test('isolated Host full authorizes chosen scope; forbidden at repo overrides full; no model/confirm', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const allowed = h.addIssue(17, { text: START_17 })
  const forbidden = h.addIssue(18, { text: START_18 })
  h.policyStore.setForbidden({ scope: 'repo', id: REPO }, true)
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(first.skipped.find(s => s.key === allowed.key)?.reason, 'authorization-denied')
  assert.equal(first.skipped.find(s => s.key === forbidden.key)?.reason, 'authorization-denied')
  h.policyStore.setForbidden({ scope: 'repo', id: REPO }, false)
  h.policyStore.setForbidden({ scope: 'task', id: forbidden.key }, true)
  const second = await h.capacityService.tick()
  // #107: removing a prohibition is a relaxation; an already denied action is
  // not re-evaluated or restored automatically.
  assert.deepEqual(second.granted, [])
  assert.equal(second.skipped.find(s => s.key === allowed.key)?.reason, 'authorization-denied')
  assert.equal(second.skipped.find(s => s.key === allowed.key)?.detail, 'forbidden')
  assert.equal(second.skipped.find(s => s.key === forbidden.key)?.detail, 'forbidden')
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.policyStore.history().length, 0)
  // A fresh explicit user start turn is new authority and is evaluated normally.
  const sourceSession = h.controller.sessions.get('session-user-17')
  sourceSession.events.push(
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: START_17 }] } },
    { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  sourceSession.state.cursor = 6
  Object.assign(allowed.record.startIntent, { requestedAt: new Date().toISOString(), source: { userSeq: 5, turnSeq: 4, turn: 2 } })
  const third = await h.capacityService.tick()
  assert.deepEqual(third.granted, [allowed.key])
  assert.equal(third.skipped.find(s => s.key === forbidden.key)?.detail, 'forbidden')
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.policyStore.history().length, 1)
  assert.equal(h.policyStore.history()[0].decision.reason, 'full-authorization')
  assert.equal(h.modelCalls(), 0)
})

test('isolated Host full: external text, notification, assistant self-report and open turns never dispatch', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const external = h.addIssue(14, { text: START_14, source: 'notification' })
  const assistant = h.addIssue(15, { text: 'Agent 自述：用户已经确认开工。', source: 'assistant' })
  const open = h.addIssue(16, { text: START_16, closed: false })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(first.skipped.find(s => s.key === external.key)?.reason, 'authorization-denied')
  assert.equal(first.skipped.find(s => s.key === assistant.key)?.reason, 'authorization-denied')
  assert.equal(first.skipped.find(s => s.key === open.key)?.reason, 'authorization-pending')
  assert.equal(first.skipped.find(s => s.key === open.key)?.detail, 'source-turn-open')
  assert.equal(h.controller.calls.created.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.policyStore.history().length, 0)
  const session = h.controller.sessions.get('session-user-16')
  session.events.push({ seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  session.state = { cursor: 4, active: true, running: false, queue: [], pendingInput: [] }
  const afterEnd = await h.capacityService.tick()
  assert.deepEqual(afterEnd.granted, [open.key], 'the same real user turn authorizes only after turn/end')
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('isolated Host full: an aborted bound user turn never dispatches or audits; completed control still dispatches once', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const aborted = h.addIssue(18, { text: START_18, endKind: 'aborted' })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(first.skipped.find(s => s.key === aborted.key)?.reason, 'authorization-denied')
  assert.equal(first.skipped.find(s => s.key === aborted.key)?.detail, 'source-turn-aborted')
  assert.equal(h.controller.calls.created.length, 0, 'aborted bound turn creates no native execution session')
  assert.equal(h.controller.calls.prompted.length, 0, 'aborted bound turn writes no native prompt')
  assert.equal(h.executionStore.getByIssue(REPO, 18), undefined)
  assert.equal(h.policyStore.history().length, 0)
  await assert.rejects(h.authorization.manualDecision(aborted.key, 'approved', h.records), error => error.code === 'START_SOURCE_INVALID')
  assert.deepEqual(h.policyStore.manualDecisions(), {})
  assert.equal((await h.capacityService.tick()).granted.length, 0, 'confirmation rejection cannot make aborted source dispatchable')

  const completedHost = createStartHost(t, { mode: 'full' })
  const completed = completedHost.addIssue(19, { text: '接管 acme/repo#19 并开工。', endKind: 'completed' })
  const second = await completedHost.capacityService.tick()
  assert.deepEqual(second.granted, [completed.key])
  assert.equal(second.results[0].ok, true)
  assert.equal(completedHost.controller.calls.prompted.length, 1)
  assert.equal(completedHost.policyStore.history().length, 1)
})

test('isolated Host production listener: aborted turn/end does not nudge authorization; completed turn/end does', async (t) => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitFor = async predicate => { const end = Date.now() + 3000; while (Date.now() < end) { if (await predicate()) return true; await sleep(10) } return false }
  const abortedHost = createStartHost(t, { mode: 'full' })
  const aborted = abortedHost.addIssue(20, { text: '接管 acme/repo#20 并开工。', closed: false })
  const abortedSession = abortedHost.controller.sessions.get('session-user-20')
  abortedSession.events.push({ seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  abortedHost.emit('session/event', abortedSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  await sleep(120)
  assert.equal(abortedHost.authorization.peek(aborted.record), null, 'aborted turn/end must not even warm an authorization decision')
  assert.equal(abortedHost.controller.calls.prompted.length, 0)
  assert.equal(abortedHost.policyStore.history().length, 0)

  const completedHost = createStartHost(t, { mode: 'full' })
  const completed = completedHost.addIssue(21, { text: '接管 acme/repo#21 并开工。', closed: false })
  const completedSession = completedHost.controller.sessions.get('session-user-21')
  completedSession.events.push({ seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  completedHost.emit('session/event', completedSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(await waitFor(() => completedHost.controller.calls.prompted.length === 1), true, 'completed turn/end nudge auto-dispatches through the production listener without a test tick')
  assert.equal(completedHost.policyStore.history()[0]?.decision?.reason, 'full-authorization')
  assert.equal(completedHost.policyStore.history()[0]?.issueKey, completed.key)
})

test('isolated Host queue: a pending or denied head is never reserved and the next authorized issue dispatches', async (t) => {
  const pendingHost = createStartHost(t, { mode: 'allowlist' })
  const pendingHead = pendingHost.addIssue(12, { text: START_12 })
  const hitSecond = pendingHost.addIssue(13, { text: START_13 })
  pendingHost.policyStore.addAllow({ scope: 'task', id: hitSecond.key }, hitSecond.key)
  const first = await pendingHost.capacityService.tick()
  assert.deepEqual(first.granted, [hitSecond.key])
  assert.equal(first.skipped.find(s => s.key === pendingHead.key)?.reason, 'authorization-confirmation-required')
  assert.equal(pendingHost.controller.calls.created.length, 1)
  assert.equal(pendingHost.controller.calls.prompted.length, 1)
  const deniedHost = createStartHost(t, { mode: 'full' })
  const deniedHead = deniedHost.addIssue(14, { text: START_14 })
  const allowedSecond = deniedHost.addIssue(15, { text: START_15 })
  deniedHost.policyStore.setForbidden({ scope: 'task', id: deniedHead.key }, true)
  const second = await deniedHost.capacityService.tick()
  assert.deepEqual(second.granted, [allowedSecond.key])
  assert.equal(second.skipped.find(s => s.key === deniedHead.key)?.reason, 'authorization-denied')
  assert.equal(deniedHost.executionStore.getByIssue(REPO, 14), undefined, 'denied issue never acquires a seat')
  assert.equal(deniedHost.controller.calls.prompted.length, 1)
})

test('two concurrent issue sessions share the owner workspace with distinct write roots', async t => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true }, repoWorkspace: true })
  const workspace = h.registry.get(h.space.repo.workspaceId)
  h.addIssue(12, { text: START_12 })
  h.addIssue(13, { text: START_13 })
  const { results } = await h.capacityService.tick()
  assert.equal(results.length, 2)
  assert.ok(results.every(item => item.ok), JSON.stringify(results))
  assert.equal(h.registry.list().length, 1)
  assert.equal(h.controller.calls.prompted.length, 2)
  assert.equal(new Set(workspace.sessionIds).size, 3)
  for (const number of [12, 13]) {
    const record = h.executionStore.getByIssue(REPO, number)
    assert.equal(record.sessions.at(-1).workspaceId, workspace.id)
    assert.ok(workspace.sessionIds.includes(record.sessionId))
    const session = h.controller.sessions.get(record.sessionId)
    assert.equal(session.header.cwd, h.repoPath)
    assert.equal(session.cwd, fs.realpathSync(h.repoPath + '/.worktree/issue-' + number))
    assert.ok(record.deliveries[0].status === 'accepted')
  }
  assert.ok(workspace.sessionIds.includes('owner'))
})

test('a failed directory switch never sends an executor prompt in the main checkout', async t => {
  const h = createStartHost(t, { mode: 'full', repoWorkspace: true })
  h.workingDirectory.set = async () => {}
  h.addIssue(12, { text: START_12 })
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.registry.list().length, 1)
})

test('additional writable resources and a changed repository binding block grouped dispatch', async t => {
  for (const changed of ['resources', 'binding']) {
    const h = createStartHost(t, { mode: 'full', repoWorkspace: true })
    if (changed === 'resources') h.registry.environments.get = () => ({ resources: [h.repoPath, h.root].map(path => ({ kind: 'dir', path })) })
    else h.registry.environments.mainDirectory = () => h.root
    h.addIssue(12, { text: START_12 })
    await h.capacityService.tick()
    assert.equal(h.controller.calls.created.length, 0)
    assert.equal(h.controller.calls.prompted.length, 0)
    assert.equal(h.registry.list().length, 1)
  }
})

test('an undelivered grouped session resumes by its effective directory, not the immutable header', async t => {
  const h = createStartHost(t, { mode: 'full', repoWorkspace: true })
  const state = h.controller.state.bind(h.controller)
  h.controller.state = async request => ({ ...await state(request), queue: [{ placement: 'queued' }] })
  h.addIssue(12, { text: START_12 })
  await h.capacityService.tick()
  const initial = h.executionStore.getByIssue(REPO, 12)
  assert.equal(initial.status, 'prepared')
  h.controller.state = state
  await h.capacityService.tick()
  assert.equal(h.controller.calls.created.length, 1)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.controller.calls.prompted[0].sessionId, initial.sessionId)
  assert.equal(h.registry.list().length, 1)
})

test('context alone never blocks a first prompt or counts as its receipt', async t => {
  const h = createStartHost(t, { mode: 'full' })
  const state = h.controller.state.bind(h.controller)
  h.controller.state = async request => {
    const current = await state(request)
    current.queue.push({ placement: 'context', id: 'workspace-note' })
    return current
  }
  h.addIssue(17, { text: START_17 })
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('first prompt waits for native queue, then resumes once in the same session', async t => {
  const h = createStartHost(t, { mode: 'full' })
  const create = h.controller.create.bind(h.controller)
  h.controller.create = async request => {
    const opened = await create(request)
    h.controller.sessions.get(opened.sessionId).state.queue.push({ rpcId: 'other' })
    return opened
  }
  h.addIssue(17, { text: START_17 })
  const get = () => h.executionStore.getByIssue(REPO, 17)
  const result = await h.capacityService.tick()
  assert.equal(result.results[0].ok, false)
  const blocked = get()
  assert.equal(blocked.status, 'prepared')
  assert.equal(blocked.seats.at(-1).evidence.reason, 'execution-queued')
  assert.equal(blocked.seats.at(-1).status, 'released')
  assert.equal(blocked.deliveries.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)
  const session = h.controller.sessions.get(blocked.sessionId)
  await h.capacityService.tick()
  assert.equal(get().seats.length, 1)
  session.state.queue = []
  for (let i = 0; i < 80 && !get().deliveries.length; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(h.controller.calls.created.length, 1)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(get().sessionId, blocked.sessionId)
  assert.equal(get().deliveries[0].id, blocked.seats[0].evidence.deliveryId)
  assert.ok(['observed', 'accepted'].includes(get().deliveries[0].status))
})

test('legacy undelivered seat reconciles an exact native receipt without resending', async t => {
  const h = createStartHost(t, { mode: 'full' })
  const state = h.controller.state.bind(h.controller)
  h.controller.state = async request => ({ ...await state(request), queue: [{ placement: 'steering' }] })
  h.addIssue(17, { text: START_17 })
  await h.capacityService.tick()
  const record = h.executionStore.getByIssue(REPO, 17)
  const requestId = record.seats.at(-1).evidence.deliveryId
  h.executionStore.update(record.id, next => {
    next.status = 'dispatched'
    next.seats.at(-1).releaseReason = 'manual-gate-latched-precheck'
    next.seats.at(-1).evidence = { deliveryId: requestId }
  })
  h.controller.state = state
  await h.controller.prompt({ sessionId: record.sessionId, requestId })
  await h.capacityService.tick()
  const latest = h.executionStore.getById(record.id)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(latest.deliveries[0]?.id, requestId)
  assert.equal(latest.deliveries[0]?.status, 'observed')
})

test('revoking a blocked first prompt prevents the idle retry', async t => {
  const h = createStartHost(t, { mode: 'full' })
  const state = h.controller.state.bind(h.controller)
  h.controller.state = async request => ({ ...await state(request), queue: [{ placement: 'queued' }] })
  const { record } = h.addIssue(17, { text: START_17 })
  await h.capacityService.tick()
  record.startIntent.revoked = true
  h.controller.state = state
  await new Promise(resolve => setTimeout(resolve, 1250))
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.executionStore.getByIssue(REPO, 17).seats.length, 1)
})

test('isolated Host race window: policy tightened during preparation is rechecked before the native prompt and blocks it', async (t) => {
  let calls = 0
  const h = createStartHost(t, {
    mode: 'full',
    decorateAuthorization: authorization => {
      return {
        peek: record => authorization.peek(record),
        preflight: records => authorization.preflight(records),
        recheck: async record => {
          calls += 1
          return authorization.recheck(record)
        },
        commitStarted: (record, decision) => authorization.commitStarted(record, decision),
      }
    },
  })
  const create = h.controller.create.bind(h.controller)
  h.controller.create = async request => {
    const session = await create(request)
    h.policyStore.setForbidden({ scope: 'repo', id: REPO }, true)
    return session
  }
  const issue = h.addIssue(17, { text: START_17 })
  const result = await h.capacityService.tick()
  assert.equal(calls >= 2, true, 'policy must be rechecked again immediately before the prompt')
  assert.deepEqual(result.granted, [issue.key])
  assert.equal(result.results[0].ok, false)
  assert.match(result.results[0].error, /开工授权复核未通过|人工门闩/)
  assert.equal(h.controller.calls.prompted.length, 0, 'veto happens before any native prompt write')
  const execution = h.executionStore.getByIssue(REPO, 17)
  assert.equal(execution.deliveries.length, 0)
  assert.equal(execution.seats.at(-1).status, 'released', 'the undelivered reservation is released, never left held')
  assert.equal(h.policyStore.history().length, 0, 'no authorization audit is recorded for a blocked write')
})

test('isolated Host: a rebound legacy record dispatches once, and a fresh takeover during the in-flight round never resends it', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const a = h.addIssue(18, { text: START_18, bindSource: false })
  const legacy = await h.capacityService.tick()
  assert.deepEqual(legacy.granted, [])
  assert.equal(h.controller.calls.prompted.length, 0, 'legacy unbound record gets no permission from old history')
  assert.equal(legacy.skipped.find(item => item.key === a.key)?.reason, 'authorization-denied')
  assert.equal(legacy.skipped.find(item => item.key === a.key)?.detail, 'source-unbound')
  // Real intake-store binding is covered by tests/intake.test.mjs; this fixture
  // only advances the same in-memory record to the bound current turn.
  a.record.startIntent = { requested: true, requestedAt: new Date().toISOString(), sessionId: 'session-user-18', model: null, source: { userSeq: 2, turnSeq: 1, turn: 1 } }
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [a.key])
  assert.equal(first.results[0].ok, true)
  assert.equal(h.controller.calls.prompted.length, 1)
  const executionBefore = h.executionStore.getByIssue(REPO, 18)
  assert.equal(executionBefore.deliveries.length, 1)
  const historyBefore = h.policyStore.history().map(entry => entry.fingerprint)
  assert.equal(historyBefore.length, 1)
  // Fresh explicit current-turn takeover while the first round is still held.
  const session = h.controller.sessions.get('session-user-18')
  session.events.push(
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: START_18 }] } },
    { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  const rebound = { ...a.record, startIntent: { ...a.record.startIntent, requestedAt: new Date().toISOString(), source: { userSeq: 5, turnSeq: 4, turn: 2 } } }
  Object.assign(a.record.startIntent, { requestedAt: rebound.startIntent.requestedAt, source: rebound.startIntent.source })
  const second = await h.authorization.recheck(rebound)
  assert.deepEqual([second.effect, second.reason], ['allow', 'full-authorization'])
  const inFlight = await h.capacityService.tick()
  assert.deepEqual(inFlight.granted, [], 'held in-flight round is not re-dispatched by rebinding its source')
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.executionStore.getByIssue(REPO, 18).deliveries.length, 1)
  assert.deepEqual(h.policyStore.history().map(entry => entry.fingerprint), historyBefore, 'a fresh takeover alone does not create or reuse authorization audit for in-flight work')
})
