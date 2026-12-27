import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createStartHost, REPO } from './host-fixture.mjs'
import { createStartAuthorizationCommandHandler } from '../../plugin/dsh-ghost-hive/lib/start/command.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/start/authorization.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (predicate, timeout = 3000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await predicate()) return true
    await sleep(10)
  }
  return false
}
const startText = n => `接管 acme/repo#${n} 并开工。`

function appendUserTurn(h, sessionId, text, { turn = 2, endKind = 'completed' } = {}) {
  const session = h.controller.sessions.get(sessionId)
  const base = session.events.at(-1)?.seq ?? 0
  session.events.push(
    { seq: base + 1, type: 'turn/start', data: { turn } },
    { seq: base + 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { seq: base + 3, type: 'turn/end', data: { turn, reason: { kind: endKind } } },
  )
  session.state.cursor = base + 3
  const last = session.events.at(-1)
  return { userSeq: base + 2, turnSeq: base + 1, turn, seq: last.seq }
}

function wireCommand(h) {
  return createStartAuthorizationCommandHandler({
    store: h.policyStore,
    authorization: h.authorization,
    intakeStore: h.intakeStore,
    onChanged: () => h.capacityService.notifyStartAuthorizationChanged(),
  })
}

test('#107 tighten: an unexecuted allowed candidate is re-judged on policy change and denial causes no external operation', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  h.capacityService.pause()
  const issue = h.addIssue(12, { text: startText(12) })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(h.authorization.peek(issue.record)?.effect, 'allow', 'preflight warms the allowed decision while paused')
  assert.equal(h.controller.calls.created.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)

  const handle = wireCommand(h)
  const result = await handle({ rawInput: `forbid task:${issue.key} start` })
  assert.equal(result.kind, 'success')
  assert.equal(await waitFor(() => h.authorization.peek(issue.record)?.effect === 'deny'
    && h.authorization.peek(issue.record)?.reason === 'forbidden'), true, 'policy command triggers immediate re-evaluation')
  assert.equal(h.controller.calls.created.length, 0, 'denial creates no native execution session')
  assert.equal(h.controller.calls.prompted.length, 0, 'denial writes no native prompt')

  const resumed = await h.capacityService.resume()
  assert.equal(resumed.paused, false)
  assert.deepEqual(resumed.granted, [], 'explicitly resuming the queue does not revive the denied start')
  assert.equal(h.controller.calls.created.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(fs.existsSync(`${h.repoPath}/.worktree`), false, 'denied action leaves no worktree behind')
  const again = await h.capacityService.tick()
  assert.deepEqual(again.granted, [])
  assert.equal(again.skipped.find(item => item.key === issue.key)?.reason, 'authorization-denied')
  assert.equal(again.skipped.find(item => item.key === issue.key)?.detail, 'forbidden')
  assert.equal(h.controller.calls.prompted.length, 0)
})

test('#107 relax: only permission-waiting resumes; rejected, forbidden, revoked and held items stay stopped, and repeated evaluation runs once', async (t) => {
  const h = createStartHost(t) // manual mode: valid starts wait for permission
  const waiting = h.addIssue(12, { text: startText(12) })
  const rejected = h.addIssue(13, { text: startText(13) })
  const forbidden = h.addIssue(14, { text: startText(14) })
  const held = h.addIssue(15, { text: startText(15) })
  const revoked = h.addIssue(16, { text: startText(16) })
  h.policyStore.setForbidden({ scope: 'task', id: forbidden.key }, true)
  held.record.queue = { ready: true, hold: 'user-stopped' }
  appendUserTurn(h, 'session-user-16', '停止 acme/repo#16 开工，不要执行。')

  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(h.authorization.peek(waiting.record)?.effect, 'confirm')
  assert.equal(h.authorization.peek(rejected.record)?.effect, 'confirm')
  assert.deepEqual([h.authorization.peek(forbidden.record)?.effect, h.authorization.peek(forbidden.record)?.reason], ['deny', 'forbidden'])
  assert.deepEqual([h.authorization.peek(held.record)?.effect, h.authorization.peek(held.record)?.reason], ['deny', 'start-held'])
  assert.deepEqual([h.authorization.peek(revoked.record)?.effect, h.authorization.peek(revoked.record)?.reason], ['deny', 'source-revoked'])
  await h.authorization.manualDecision(rejected.key, 'rejected', h.records)
  const denied = await h.capacityService.tick()
  assert.deepEqual(denied.granted, [])
  assert.deepEqual([h.authorization.peek(rejected.record)?.effect, h.authorization.peek(rejected.record)?.reason], ['deny', 'user-rejected'])
  assert.equal(h.controller.calls.prompted.length, 0)

  // Relaxing to full may only resume the permission-waiting action.
  const handle = wireCommand(h)
  assert.equal((await handle({ rawInput: 'set global full' })).kind, 'success')
  assert.equal(await waitFor(() => h.controller.calls.prompted.length === 1), true, 'the permission-waiting issue dispatches once after relaxation')
  await sleep(80)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.controller.calls.created.length, 1)
  assert.equal(h.executionStore.getByIssue(REPO, 12)?.deliveries.length, 1)
  for (const key of [rejected.key, forbidden.key, held.key, revoked.key]) {
    assert.equal(h.authorization.peek(h.records.find(record => `${record.repoKey}#${record.number}` === key))?.effect, 'deny', `${key} stays denied after relaxation`)
    const number = Number(key.slice(key.indexOf('#') + 1))
    assert.equal(h.executionStore.getByIssue(REPO, number), undefined, `${key} has no execution registration`)
  }
  assert.deepEqual(h.policyStore.history().map(entry => entry.issueKey), [waiting.key])

  // Repeated evaluation/nudges never repeat execution.
  await h.capacityService.tick()
  await h.capacityService.tick()
  h.capacityService.notifyStartAuthorizationChanged()
  await sleep(80)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.controller.calls.created.length, 1)
  assert.equal(h.policyStore.history().length, 1)

  // A paused item stays stopped by relaxation; only the explicit user unhold lets it run.
  assert.equal(h.executionStore.getByIssue(REPO, 15), undefined)
  held.record.queue = { ready: true }
  const afterUnhold = await h.capacityService.tick()
  assert.deepEqual(afterUnhold.granted, [held.key])
  assert.equal(h.controller.calls.prompted.length, 2)
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 2, 'ungating the paused item still executes it only once')
  for (const number of [13, 14, 16]) assert.equal(h.executionStore.getByIssue(REPO, number), undefined)
})

test('#107 relax: model-denied is not re-evaluated or revived; uncertain permission wait resumes without another model call; removed prohibition does not revive denial', async (t) => {
  const h = createStartHost(t, {
    mode: 'model',
    model: async ({ record }) => record.number === 18
      ? { decision: 'deny', reason: 'outside scope', provider: 'fake', model: 'fake-auth' }
      : { decision: 'uncertain', reason: 'ambiguous scope', provider: 'fake', model: 'fake-auth' },
  })
  const denied = h.addIssue(18, { text: startText(18) })
  const uncertain = h.addIssue(19, { text: startText(19) })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(h.modelCalls(), 2)
  assert.deepEqual([h.authorization.peek(denied.record)?.effect, h.authorization.peek(denied.record)?.reason], ['deny', 'model-denied'])
  assert.equal(h.authorization.peek(uncertain.record)?.reason, 'model-uncertain')
  h.policyStore.setMode({ scope: 'global' }, 'full')
  const relaxed = await h.capacityService.tick()
  assert.deepEqual(relaxed.granted, [uncertain.key], 'only the permission-waiting question resumes')
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.modelCalls(), 2, 'the denied item is not re-evaluated on relaxation')
  assert.equal(h.executionStore.getByIssue(REPO, 18), undefined)
  const again = await h.capacityService.tick()
  assert.deepEqual(again.granted, [])
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.modelCalls(), 2)

  // Removing a prohibition is also a relaxation: denial stays latched until a fresh explicit user start turn rebinds the source.
  const h2 = createStartHost(t, { mode: 'full' })
  const issue = h2.addIssue(20, { text: startText(20) })
  h2.policyStore.setForbidden({ scope: 'task', id: issue.key }, true)
  const blocked = await h2.capacityService.tick()
  assert.deepEqual(blocked.granted, [])
  assert.equal(h2.authorization.peek(issue.record)?.reason, 'forbidden')
  h2.policyStore.setForbidden({ scope: 'task', id: issue.key }, false)
  const stillBlocked = await h2.capacityService.tick()
  assert.deepEqual(stillBlocked.granted, [], 'unforbid alone does not re-run a denied action')
  assert.equal(stillBlocked.skipped.find(item => item.key === issue.key)?.reason, 'authorization-denied')
  assert.equal(h2.controller.calls.prompted.length, 0)
  const rebound = appendUserTurn(h2, 'session-user-20', startText(20))
  Object.assign(issue.record.startIntent, { requestedAt: new Date().toISOString(), source: { userSeq: rebound.userSeq, turnSeq: rebound.turnSeq, turn: rebound.turn } })
  const recovered = await h2.capacityService.tick()
  assert.deepEqual(recovered.granted, [issue.key], 'a fresh explicit user start turn is new authority, not automatic revival')
  assert.equal(h2.controller.calls.prompted.length, 1)
  await h2.capacityService.tick()
  assert.equal(h2.controller.calls.prompted.length, 1)
})

test('#107 pause: pausing during candidate preparation intercepts the real write; policy relaxation never lifts user stop-work', async (t) => {
  let h
  let rechecks = 0
  h = createStartHost(t, {
    mode: 'full',
    decorateAuthorization: authorization => ({
      ...authorization,
      recheck: async record => {
        rechecks += 1
        const decision = await authorization.recheck(record)
        if (rechecks === 2) h.capacityService.pause()
        return decision
      },
    }),
  })
  h.addIssue(21, { text: startText(21) })
  const result = await h.capacityService.tick()
  assert.equal(rechecks >= 2, true, 'authorization is rechecked again immediately before the native prompt')
  assert.equal(result.results[0].ok, false, 'a candidate paused during preparation is not delivered at write time')
  assert.match(result.results[0].error, /paused|暂停|停工/i)
  assert.equal(h.controller.calls.prompted.length, 0, 'no native prompt is written once paused')
  const execution = h.executionStore.getByIssue(REPO, 21)
  assert.equal(execution.deliveries.length, 0)
  assert.equal(execution.seats.at(-1).status, 'released', 'the undelivered reservation is released')
  assert.equal(h.capacityService.settings().paused, true)

  // A permission-waiting candidate made allowed by a policy change still waits while the user stop-work is active.
  const pausedHost = createStartHost(t)
  const waiting = pausedHost.addIssue(22, { text: startText(22) })
  pausedHost.capacityService.pause()
  await pausedHost.capacityService.tick()
  assert.equal(pausedHost.authorization.peek(waiting.record)?.reason, 'manual-confirmation-required')
  const handle = wireCommand(pausedHost)
  assert.equal((await handle({ rawInput: 'set global full' })).kind, 'success')
  assert.equal(await waitFor(() => pausedHost.authorization.peek(waiting.record)?.effect === 'allow'), true)
  await sleep(80)
  assert.equal(pausedHost.controller.calls.created.length, 0, 'relaxation does not clear the user pause')
  assert.equal(pausedHost.controller.calls.prompted.length, 0)
  assert.equal(pausedHost.capacityService.settings().paused, true)
  await pausedHost.capacityService.tick()
  assert.equal(pausedHost.controller.calls.prompted.length, 0, 'manual ticks also respect the active user pause')
  const resumed = await pausedHost.capacityService.resume()
  assert.equal(resumed.paused, false)
  assert.deepEqual(resumed.granted, [waiting.key], 'only the explicit user resume proceeds')
  assert.equal(pausedHost.controller.calls.prompted.length, 1)
  await pausedHost.capacityService.tick()
  assert.equal(pausedHost.controller.calls.prompted.length, 1)
})

test('#107 space pause: suspending the space during preparation is intercepted before the prompt write', async (t) => {
  let h
  let rechecks = 0
  h = createStartHost(t, {
    mode: 'full',
    decorateAuthorization: authorization => ({
      ...authorization,
      recheck: async record => {
        rechecks += 1
        const decision = await authorization.recheck(record)
        if (rechecks === 2) h.space.lifecycle = { state: 'paused', since: new Date().toISOString(), reason: 'user paused' }
        return decision
      },
    }),
  })
  h.addIssue(23, { text: startText(23) })
  const result = await h.capacityService.tick()
  assert.equal(rechecks >= 2, true)
  assert.equal(h.controller.calls.prompted.length, 0, 'space pause during preparation blocks the native prompt')
  assert.equal(result.results[0].ok, false)
  assert.match(result.results[0].error, /暂停|paused|空间/i)
  const execution = h.executionStore.getByIssue(REPO, 23)
  assert.equal(execution.deliveries.length, 0)
  assert.equal(execution.seats.at(-1).status, 'released')
})

test('#107 hold: a stop-work hold set during authorization recheck intercepts the prompt write', async (t) => {
  let h
  let rechecks = 0
  h = createStartHost(t, {
    mode: 'full',
    decorateAuthorization: authorization => ({
      ...authorization,
      recheck: async record => {
        rechecks += 1
        const decision = await authorization.recheck(record)
        if (rechecks === 2) h.records[0].queue = { ready: true, hold: 'user-stopped' }
        return decision
      },
    }),
  })
  h.addIssue(24, { text: startText(24) })
  const result = await h.capacityService.tick()
  assert.equal(rechecks >= 2, true)
  assert.equal(result.results[0].ok, false)
  assert.equal(h.controller.calls.prompted.length, 0, 'a hold added during recheck blocks the native prompt')
  assert.match(result.results[0].error, /停止|hold|暂缓|held/i)
  const execution = h.executionStore.getByIssue(REPO, 24)
  assert.equal(execution.deliveries.length, 0)
  assert.equal(execution.seats.at(-1).status, 'released')
})

test('#107 rejection survives policy relaxation and a fresh authorization instance (restart safety)', async (t) => {
  const h = createStartHost(t)
  const issue = h.addIssue(25, { text: startText(25) })
  await h.capacityService.tick()
  await h.authorization.manualDecision(issue.key, 'rejected', h.records)
  assert.equal((await h.capacityService.tick()).granted.length, 0)
  h.policyStore.setMode({ scope: 'global' }, 'full')
  // A new authorization instance has no in-memory latch: the persisted user
  // rejection must still win over the relaxed full mode for the same binding.
  const { createStartAuthorization } = await import('../../plugin/dsh-ghost-hive/lib/start/authorization.js')
  const restarted = createStartAuthorization({
    store: h.policyStore,
    readEvents: async sessionId => h.controller.sessions.get(sessionId)?.events ?? [],
  })
  const decision = await restarted.recheck(issue.record)
  assert.deepEqual([decision.effect, decision.reason], ['deny', 'user-rejected'])
  const preflight = await restarted.preflight(h.records)
  assert.equal(preflight.decisions[issue.key].reason, 'user-rejected')
  const after = await restarted.preflight(h.records)
  assert.equal(after.decisions[issue.key].reason, 'user-rejected')
  assert.equal(h.controller.calls.prompted.length, 0)
})

test('#107 persistence: a policy prohibition survives relaxation and restart without impersonating a human rejection; preflight and recheck agree; a fresh explicit start turn remains allowed', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const issue = h.addIssue(30, { text: startText(30) })
  h.policyStore.setForbidden({ scope: 'task', id: issue.key }, true)
  const denied = await h.capacityService.tick()
  assert.deepEqual(denied.granted, [])
  assert.equal(denied.skipped.find(item => item.key === issue.key)?.detail, 'forbidden')
  assert.deepEqual([h.authorization.peek(issue.record)?.effect, h.authorization.peek(issue.record)?.reason], ['deny', 'forbidden'])
  assert.deepEqual(h.policyStore.manualDecisions(), {}, 'a policy refusal must not be written as a human rejection')
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.controller.calls.created.length, 0)

  // Relax every rule that produced the refusal, then simulate a restart with a new store instance.
  h.policyStore.setForbidden({ scope: 'task', id: issue.key }, false)
  h.policyStore.setMode({ scope: 'global' }, 'full')
  const liveRecheck = await h.authorization.recheck(issue.record)
  const livePreflight = await h.authorization.preflight(h.records)
  assert.deepEqual([liveRecheck.effect, liveRecheck.reason], ['deny', 'forbidden'])
  assert.deepEqual([livePreflight.decisions[issue.key].effect, livePreflight.decisions[issue.key].reason], ['deny', 'forbidden'])
  const reopened = openStartAuthorizationStore({ filePath: h.policyStore.filePath })
  const restarted = createStartAuthorization({
    store: reopened,
    readEvents: async sessionId => h.controller.sessions.get(sessionId)?.events ?? [],
  })
  const recheck = await restarted.recheck(issue.record)
  const preflight = await restarted.preflight(h.records)
  assert.deepEqual([recheck.effect, recheck.reason], ['deny', 'forbidden'])
  assert.deepEqual([preflight.decisions[issue.key].effect, preflight.decisions[issue.key].reason], ['deny', 'forbidden'])
  assert.equal(preflight.decisions[issue.key].reason, recheck.reason, 'recheck and preflight use the same refusal')
  assert.deepEqual(reopened.manualDecisions(), {}, 'restart still keeps the refusal as policy provenance, not manual rejection')
  const relaxed = await h.capacityService.tick()
  assert.deepEqual(relaxed.granted, [], 'relaxation and restart together do not revive the denied action')
  assert.equal(h.controller.calls.created.length, 0)
  assert.equal(h.controller.calls.prompted.length, 0)

  // A fresh explicit native user start turn is new authority, not automatic revival.
  const rebound = appendUserTurn(h, 'session-user-30', startText(30))
  Object.assign(issue.record.startIntent, { requestedAt: new Date().toISOString(), source: { userSeq: rebound.userSeq, turnSeq: rebound.turnSeq, turn: rebound.turn } })
  const freshRecheck = await restarted.recheck(issue.record)
  const freshPreflight = await restarted.preflight(h.records)
  assert.deepEqual([freshRecheck.effect, freshRecheck.reason], ['allow', 'full-authorization'])
  assert.deepEqual([freshPreflight.decisions[issue.key].effect, freshPreflight.decisions[issue.key].reason], ['allow', 'full-authorization'])
  const after = await h.capacityService.tick()
  assert.deepEqual(after.granted, [issue.key])
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('discovery status reads source without starting an authorization model or storing a refusal', async t => {
  const h = createStartHost(t, { mode: 'model', model: async () => ({ decision: 'deny' }) })
  const issue = h.addIssue(31, { text: startText(31) })
  const { createDiscoveryService } = await import('../../plugin/dsh-ghost-hive/lib/discover/index.js')
  const discovery = createDiscoveryService({ stateDir: h.stateDir, intakeStore: h.intakeStore, startAuthorization: h.authorization,
    store: { listSpaces: () => [h.space], getSpace: () => h.space } })
  t.after(() => discovery.dispose())
  const status = await discovery.startStatus({ spaceId: h.space.id, repoKey: REPO, number: 31 })
  assert.equal(h.modelCalls(), 0)
  assert.equal(status.effect, 'pending')
  assert.equal(h.policyStore.readDenial(issue.key) ?? null, null)
})

test('#107 persistence: a model refusal survives relaxation and restart with no extra model call, and only a fresh explicit start turn is evaluated again', async (t) => {
  const h = createStartHost(t, {
    mode: 'model',
    model: async () => ({ decision: 'deny', reason: 'outside scope', provider: 'fake', model: 'fake-auth' }),
  })
  const issue = h.addIssue(31, { text: startText(31) })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.equal(first.skipped.find(item => item.key === issue.key)?.detail, 'model-denied')
  assert.equal(h.modelCalls(), 1)
  assert.deepEqual(h.policyStore.manualDecisions(), {}, 'a model refusal must not be written as a human rejection')
  h.policyStore.setMode({ scope: 'global' }, 'full')
  const reopened = openStartAuthorizationStore({ filePath: h.policyStore.filePath })
  let restartedModelCalls = 0
  const restarted = createStartAuthorization({
    store: reopened,
    readEvents: async sessionId => h.controller.sessions.get(sessionId)?.events ?? [],
    authorizeModel: async () => { restartedModelCalls += 1; return { decision: 'allow', reason: 'should-not-run' } },
  })
  const recheck = await restarted.recheck(issue.record)
  const preflight = await restarted.preflight(h.records)
  assert.deepEqual([recheck.effect, recheck.reason], ['deny', 'model-denied'])
  assert.deepEqual([preflight.decisions[issue.key].effect, preflight.decisions[issue.key].reason], ['deny', 'model-denied'])
  assert.equal(preflight.decisions[issue.key].reason, recheck.reason)
  assert.equal(restartedModelCalls, 0, 'a persisted refusal short-circuits the authorization model')
  assert.deepEqual(reopened.manualDecisions(), {})
  const live = await h.capacityService.tick()
  assert.deepEqual(live.granted, [])
  assert.equal(live.skipped.find(item => item.key === issue.key)?.detail, 'model-denied')
  assert.equal(h.modelCalls(), 1, 'relaxation and restart do not re-call or revive the denied model verdict')
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.controller.calls.created.length, 0)

  const rebound = appendUserTurn(h, 'session-user-31', startText(31))
  Object.assign(issue.record.startIntent, { requestedAt: new Date().toISOString(), source: { userSeq: rebound.userSeq, turnSeq: rebound.turnSeq, turn: rebound.turn } })
  const freshRecheck = await restarted.recheck(issue.record)
  const freshPreflight = await restarted.preflight(h.records)
  assert.deepEqual([freshRecheck.effect, freshRecheck.reason], ['allow', 'full-authorization'])
  assert.deepEqual([freshPreflight.decisions[issue.key].effect, freshPreflight.decisions[issue.key].reason], ['allow', 'full-authorization'])
  assert.equal(restartedModelCalls, 0, 'full policy after an explicit new start turn needs no model call')
  const after = await h.capacityService.tick()
  assert.deepEqual(after.granted, [issue.key])
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.modelCalls(), 1)
})

test('#107 transient states: hold, ordinary not-ready, an open turn or missing native events never become permanent denials', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const missing = h.addIssue(32, { text: null })
  const open = h.addIssue(33, { text: startText(33), closed: false })
  const held = h.addIssue(34, { text: startText(34) })
  held.record.queue = { ready: true, hold: 'user-stopped' }
  const notReady = h.addIssue(35, { text: startText(35) })
  notReady.record.queue = { ready: false }
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [])
  assert.deepEqual([h.authorization.peek(missing.record)?.effect, h.authorization.peek(missing.record)?.reason], ['deny', 'source-unverified'])
  assert.deepEqual([h.authorization.peek(open.record)?.effect, h.authorization.peek(open.record)?.reason], ['pending', 'source-turn-open'])
  assert.deepEqual([h.authorization.peek(held.record)?.effect, h.authorization.peek(held.record)?.reason], ['deny', 'start-held'])
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal((await h.authorization.recheck(missing.record)).reason, 'source-unverified')
  assert.equal((await h.authorization.recheck(held.record)).reason, 'start-held')

  // Remove only the transient condition; neither policy nor the bound user turn changes.
  h.controller.seedUserTurn('session-user-32', startText(32))
  const openSession = h.controller.sessions.get('session-user-33')
  const nextSeq = openSession.events.at(-1).seq + 1
  openSession.events.push({ seq: nextSeq, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  openSession.state.cursor = nextSeq
  held.record.queue = { ready: true }
  notReady.record.queue = { ready: true }
  const second = await h.capacityService.tick()
  assert.deepEqual([...second.granted].sort(), [missing.key, open.key, held.key, notReady.key].sort())
  assert.equal(h.controller.calls.prompted.length, 4)
  assert.deepEqual(h.policyStore.manualDecisions(), {})

  // Even an explicit prohibition evaluated while held/not-ready/missing events
  // is not persisted as a permanent refusal; once those conditions clear and
  // the prohibition is removed, the action can still start.
  const g = createStartHost(t, { mode: 'full' })
  const heldBlocked = g.addIssue(40, { text: startText(40) })
  heldBlocked.record.queue = { ready: true, hold: 'user-stopped' }
  const notReadyBlocked = g.addIssue(41, { text: startText(41) })
  notReadyBlocked.record.queue = { ready: false }
  const missingBlocked = g.addIssue(42, { text: null })
  g.policyStore.setForbidden({ scope: 'repo', id: REPO }, true)
  const blocked = await g.capacityService.tick()
  assert.deepEqual(blocked.granted, [])
  assert.equal(g.authorization.peek(heldBlocked.record)?.reason, 'forbidden')
  assert.equal(g.authorization.peek(notReadyBlocked.record)?.reason, 'forbidden')
  assert.equal(g.authorization.peek(missingBlocked.record)?.reason, 'forbidden')
  g.policyStore.setForbidden({ scope: 'repo', id: REPO }, false)
  heldBlocked.record.queue = { ready: true }
  notReadyBlocked.record.queue = { ready: true }
  g.controller.seedUserTurn('session-user-42', startText(42))
  const allowed = await g.capacityService.tick()
  assert.deepEqual([...allowed.granted].sort(), [heldBlocked.key, notReadyBlocked.key, missingBlocked.key].sort())
  assert.equal(g.controller.calls.prompted.length, 3)
})
