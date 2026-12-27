// #108: authorization tightening must stop in-flight managed executions safely,
// with native receipts, without rollback and without false 'stopped' reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createStartHost, REPO } from './host-fixture.mjs'
import { createInFlightAuthorizationStop } from '../../plugin/dsh-ghost-hive/lib/start/in-flight-stop.js'
import { syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (predicate, { timeoutMs = 4000, label = 'condition' } = {}) => {
  const end = Date.now() + timeoutMs
  let last = null
  while (Date.now() < end) {
    try { last = await predicate(); if (last) return last } catch (error) { last = error }
    await sleep(15)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + (last?.message ?? JSON.stringify(last)) : ''))
}
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

test('in-flight queued action is stopped immediately by tightening through the real command, with native withdrawal receipt', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { queuePrompts: true } })
  const issue = h.addIssue(30, { text: '接管 acme/repo#30 并开工。' })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [issue.key])
  let record = h.executionStore.getByIssue(REPO, 30)
  assert.equal(record.seats.at(-1).status, 'held')
  const delivery = record.deliveries[0]
  assert.equal(delivery.status, 'accepted')
  assert.equal(delivery.userSeq, null, 'queued call has not started natively')
  assert.equal(delivery.endSeq, null)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal((await h.controller.state({ sessionId: record.sessionId })).queue.length, 1)
  const artifact = path.join(record.worktreePath, 'completed-before-stop.txt')
  fs.writeFileSync(artifact, 'already completed work survives stop\n')
  const headBefore = git(record.worktreePath, ['rev-parse', 'HEAD'])

  const command = await h.runCommand('set global manual')
  assert.equal(command.kind, 'success')
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 30)
    return current?.authorizationStop?.stopped === true ? current : null
  }, { label: 'immediate stop receipt' })
  const stop = record.authorizationStop
  assert.equal(stop.active, true)
  assert.equal(stop.stopped, true)
  assert.equal(stop.phase, 'stopped-immediate')
  assert.equal(stop.safePoint, 'withdrawn-before-start')
  assert.equal(stop.policyRevision, h.policyStore.revision(), 'records the tightened policy revision that stopped the action')
  assert.equal(stop.authorization.effect, 'confirm')
  assert.equal(record.deliveries[0].status, 'rejected')
  assert.match(record.deliveries[0].error, /withdraw/)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.autoResendBlocked, true)
  assert.equal((await h.controller.state({ sessionId: record.sessionId })).queue.length, 0, 'queued Hive delivery is gone from native queue')
  assert.equal(h.controller.calls.queueUpdates.length, 1)
  assert.equal(h.controller.calls.cancelled.length, 0, 'immediate stop does not force-cancel a native session')
  assert.deepEqual(stop.nativeReceipt.withdrawn, [delivery.id])
  assert.equal(stop.nativeReceipt.running, false)
  assert.equal(stop.nativeReceipt.turnOpen, false)
  assert.equal(stop.nativeReceipt.seatStatus, 'released')
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'already completed work survives stop\n', 'completed output is preserved')
  assert.equal(git(record.worktreePath, ['rev-parse', 'HEAD']), headBefore)
  const after = await h.capacityService.tick()
  assert.deepEqual(after.granted, [], 'a stopped issue is not automatically started or resumed')
  assert.equal(after.skipped.find(item => item.key === issue.key)?.reason, 'blocked')
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('a running round is not reported stopped; tightening drains to the next safe point with real turn receipt and preserves work', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  const issue = h.addIssue(31, { text: '接管 acme/repo#31 并开工。' })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [issue.key])
  let record = h.executionStore.getByIssue(REPO, 31)
  const sessionId = record.sessionId
  const deliveryId = record.deliveries[0].id
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(record.deliveries[0].status, 'accepted')
  assert.notEqual(record.deliveries[0].userSeq, null, 'native turn has started')
  assert.equal(record.deliveries[0].endSeq, null)
  assert.equal((await h.controller.state({ sessionId })).running, true)

  const artifact = path.join(record.worktreePath, 'completed-action.txt')
  fs.writeFileSync(artifact, 'completed action\n')
  git(record.worktreePath, ['add', 'completed-action.txt'])
  git(record.worktreePath, ['commit', '-m', 'completed action before tightening'])
  const headBefore = git(record.worktreePath, ['rev-parse', 'HEAD'])
  const deliveriesBefore = structuredClone(record.deliveries)

  const tightened = await h.runCommand('set global manual')
  assert.equal(tightened.kind, 'success')
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 31)
    return current?.authorizationStop?.phase === 'draining' ? current : null
  }, { label: 'draining stop intent' })
  let stop = record.authorizationStop
  assert.equal(stop.active, true)
  assert.equal(stop.stopped, false, 'must not claim stopped while the native turn is running')
  assert.equal(stop.stoppedAt, null)
  assert.equal(stop.safePoint, null)
  assert.equal(stop.lastObservation.running, true)
  assert.equal(stop.lastObservation.turnOpen, true)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(h.controller.calls.cancelled.length, 0, 'a non-interruptible call is not force-cancelled')
  assert.equal(h.controller.calls.queueUpdates.length, 0)
  assert.equal((await h.controller.state({ sessionId })).running, true)
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'completed action\n')
  assert.equal(git(record.worktreePath, ['rev-parse', 'HEAD']), headBefore)
  assert.deepEqual(record.deliveries.map(item => item.id), deliveriesBefore.map(item => item.id))
  assert.equal(record.deliveries[0].userSeq, deliveriesBefore[0].userSeq)

  // Relaxing the policy while the call is still running neither clears the stop
  // nor starts another restricted action.
  assert.equal((await h.runCommand('set global full')).kind, 'success')
  await sleep(120)
  record = h.executionStore.getByIssue(REPO, 31)
  assert.equal(record.authorizationStop.stopped, false)
  assert.equal(record.authorizationStop.phase, 'draining')
  assert.equal(h.controller.calls.prompted.length, 1)

  // The real turn/end is the next safe point.
  const ended = h.controller.finishTurn(sessionId)
  h.emit('session/event', h.controller.sessions.get(sessionId), ended)
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 31)
    return current?.authorizationStop?.stopped === true ? current : null
  }, { label: 'safe-point stop receipt' })
  stop = record.authorizationStop
  assert.equal(stop.active, true)
  assert.equal(stop.stopped, true)
  assert.equal(stop.phase, 'stopped-safe-point')
  assert.equal(stop.safePoint, 'turn-end')
  assert.equal(stop.nativeReceipt.lastEnd.seq, ended.seq)
  assert.equal(stop.nativeReceipt.lastEnd.kind, 'completed')
  assert.equal(stop.nativeReceipt.running, false)
  assert.equal(stop.nativeReceipt.turnOpen, false)
  assert.equal(stop.nativeReceipt.seatStatus, 'released')
  assert.equal(stop.nativeReceipt.endedDeliveries.length, 1)
  assert.equal(stop.nativeReceipt.endedDeliveries[0].id, deliveryId)
  assert.equal(stop.nativeReceipt.endedDeliveries[0].endSeq, ended.seq)
  assert.equal(record.deliveries[0].endSeq, ended.seq)
  assert.equal(record.deliveries[0].status, 'observed')
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.autoResendBlocked, true)
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'completed action\n', 'worktree artifact is not rolled back')
  assert.equal(git(record.worktreePath, ['rev-parse', 'HEAD']), headBefore, 'completed commit is not reverted')
  assert.equal(h.controller.calls.cancelled.length, 0)
  assert.equal(h.controller.calls.prompted.length, 1, 'no follow-up restricted action is started')
  await sleep(250)
  const after = await h.capacityService.tick()
  assert.deepEqual(after.granted, [])
  assert.equal(after.skipped.find(item => item.key === issue.key)?.reason, 'blocked')
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('completed executions are never rolled back or marked stopped by a later policy tightening', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const issue = h.addIssue(32, { text: '接管 acme/repo#32 并开工。' })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [issue.key])
  let record = h.executionStore.getByIssue(REPO, 32)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.deliveries[0].status, 'observed')
  assert.notEqual(record.deliveries[0].endSeq, null)
  const artifact = path.join(record.worktreePath, 'completed-round.txt')
  fs.writeFileSync(artifact, 'done\n')
  const headBefore = git(record.worktreePath, ['rev-parse', 'HEAD'])
  const snapshot = { deliveries: structuredClone(record.deliveries), seats: structuredClone(record.seats), status: record.status, worktreePath: record.worktreePath, branch: record.branch }
  assert.equal((await h.runCommand('forbid repo:' + REPO)).kind, 'success')
  await sleep(120)
  await h.capacityService.tick()
  record = h.executionStore.getByIssue(REPO, 32)
  assert.equal(record.authorizationStop, undefined, 'no stop is recorded against a finished execution')
  assert.equal(record.autoResendBlocked, false, 'completed execution keeps its unchanged default block flag')
  assert.deepEqual(record.deliveries, snapshot.deliveries)
  assert.deepEqual(record.seats, snapshot.seats)
  assert.equal(record.status, snapshot.status)
  assert.equal(record.worktreePath, snapshot.worktreePath)
  assert.equal(record.branch, snapshot.branch)
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'done\n')
  assert.equal(git(record.worktreePath, ['rev-parse', 'HEAD']), headBefore)
})

test('unrelated user confirmations do not misclassify an already confirmed in-flight manual task as tightened', async (t) => {
  const h = createStartHost(t, { mode: 'manual', native: { holdCompletion: true } })
  const a = h.addIssue(33, { text: '接管 acme/repo#33 并开工。' })
  const b = h.addIssue(34, { text: '接管 acme/repo#34 并开工。' })
  assert.equal((await h.runCommand('confirm ' + REPO + '#33')).kind, 'success')
  await waitFor(() => h.controller.calls.prompted.length === 1, { label: 'issue 33 dispatch' })
  const recA = h.executionStore.getByIssue(REPO, 33)
  assert.equal(recA.authorizationStop, undefined)
  assert.equal((await h.runCommand('confirm ' + REPO + '#34')).kind, 'success')
  await waitFor(() => h.controller.calls.prompted.length === 2, { label: 'issue 34 dispatch' })
  await sleep(120)
  assert.equal(h.executionStore.getByIssue(REPO, 33).authorizationStop, undefined)
  assert.equal(h.executionStore.getByIssue(REPO, 34).authorizationStop, undefined)
  assert.equal(h.executionStore.getByIssue(REPO, 33).seats.at(-1).status, 'held')
  assert.equal(h.executionStore.getByIssue(REPO, 34).seats.at(-1).status, 'held')
  assert.equal(h.controller.calls.cancelled.length, 0)
  assert.equal(a.key === b.key, false)
})

test('policy changes that leave the effective authorization allowing do not stop the running task', async (t) => {
  const h = createStartHost(t, { mode: 'allowlist', native: { holdCompletion: true } })
  h.policyStore.addAllow({ scope: 'global' }, REPO)
  const issue = h.addIssue(35, { text: '接管 acme/repo#35 并开工。' })
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [issue.key])
  const record = h.executionStore.getByIssue(REPO, 35)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal((await h.runCommand('set repo:github.com/acme/other manual')).kind, 'success')
  await sleep(150)
  assert.equal(h.executionStore.getByIssue(REPO, 35).authorizationStop, undefined)
  assert.equal(h.controller.calls.cancelled.length, 0)
  const ended = h.controller.finishTurn(record.sessionId)
  h.emit('session/event', h.controller.sessions.get(record.sessionId), ended)
  await waitFor(() => h.executionStore.getByIssue(REPO, 35).seats.at(-1).status === 'released')
})

test('native queue removal rejection keeps stopping unverified until a real withdrawal is confirmed', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { queuePrompts: true, failQueueRemoval: true } })
  const issue = h.addIssue(36, { text: '接管 acme/repo#36 并开工。' })
  await h.capacityService.tick()
  let record = h.executionStore.getByIssue(REPO, 36)
  const deliveryId = record.deliveries[0].id
  assert.equal((await h.runCommand('set global manual')).kind, 'success')
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 36)
    return current?.authorizationStop?.phase === 'stopping' ? current : null
  }, { label: 'unverified stop after rejection' })
  assert.equal(record.authorizationStop.stopped, false)
  assert.equal(record.authorizationStop.stoppedAt, null)
  assert.equal(record.authorizationStop.withdrawal.failures.length, 1)
  assert.equal(record.deliveries[0].status, 'accepted')
  assert.equal((await h.controller.state({ sessionId: record.sessionId })).queue.length, 1)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(record.autoResendBlocked, true)
  assert.equal(h.controller.calls.queueUpdates.length, 1)

  h.controller.behavior.failQueueRemoval = false
  await h.capacityService.tick()
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 36)
    return current?.authorizationStop?.stopped === true ? current : null
  }, { label: 'retry withdrawal receipt' })
  assert.equal(record.authorizationStop.phase, 'stopped-immediate')
  assert.equal(record.deliveries[0].status, 'rejected')
  assert.equal((await h.controller.state({ sessionId: record.sessionId })).queue.length, 0)
  assert.equal(h.controller.calls.queueUpdates.length, 2)
  assert.equal(h.controller.calls.cancelled.length, 0)
  assert.ok(record.authorizationStop.nativeReceipt.withdrawn.includes(deliveryId))
})

test('accepted queue removal that did not actually remove the item is not reported stopped', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { queuePrompts: true, noopQueueRemoval: true } })
  h.addIssue(37, { text: '接管 acme/repo#37 并开工。' })
  await h.capacityService.tick()
  assert.equal((await h.runCommand('set global manual')).kind, 'success')
  const record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 37)
    return current?.authorizationStop?.phase === 'stopping' ? current : null
  }, { label: 'probe rejects fake queue removal' })
  assert.equal(record.authorizationStop.stopped, false)
  assert.equal(record.deliveries[0].status, 'accepted', 'delivery is not marked rejected without proof')
  assert.equal((await h.controller.state({ sessionId: record.sessionId })).queue.length, 1)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.match(record.deliveries[0].error ?? '', /withdraw-pending/)
})

test('unreadable native execution receipts never report stopped and recover when receipts return', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  h.addIssue(38, { text: '接管 acme/repo#38 并开工。' })
  await h.capacityService.tick()
  let record = h.executionStore.getByIssue(REPO, 38)
  const artifact = path.join(record.worktreePath, 'evidence.txt')
  fs.writeFileSync(artifact, 'kept\n')
  const originalState = h.controller.state.bind(h.controller)
  h.controller.state = async () => { throw new Error('native state unavailable') }
  assert.equal((await h.runCommand('set global manual')).kind, 'success')
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 38)
    return current?.authorizationStop?.phase === 'unverifiable' ? current : null
  }, { label: 'unverifiable stop state' })
  assert.equal(record.authorizationStop.stopped, false)
  assert.equal(record.authorizationStop.stoppedAt, null)
  assert.equal(record.authorizationStop.lastObservation.readable, false)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(record.autoResendBlocked, true)
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'kept\n')
  assert.equal(h.controller.calls.cancelled.length, 0)

  h.controller.state = originalState
  const ended = h.controller.finishTurn(record.sessionId)
  h.emit('session/event', h.controller.sessions.get(record.sessionId), ended)
  record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 38)
    return current?.authorizationStop?.stopped === true ? current : null
  }, { label: 'recovered safe-point stop' })
  assert.equal(record.authorizationStop.phase, 'stopped-safe-point')
  assert.equal(record.authorizationStop.nativeReceipt.lastEnd.seq, ended.seq)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'kept\n')
})

test('repeated tightening and sync keep a verified stop stable and never roll back deliveries', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { queuePrompts: true } })
  h.addIssue(39, { text: '接管 acme/repo#39 并开工。' })
  await h.capacityService.tick()
  assert.equal((await h.runCommand('set global manual')).kind, 'success')
  let record = await waitFor(() => {
    const current = h.executionStore.getByIssue(REPO, 39)
    return current?.authorizationStop?.stopped === true ? current : null
  }, { label: 'first immediate stop' })
  const stoppedAt = record.authorizationStop.stoppedAt
  const receipt = structuredClone(record.authorizationStop.nativeReceipt)
  assert.equal((await h.runCommand('forbid repo:' + REPO)).kind, 'success')
  await sleep(120)
  await h.capacityService.tick()
  record = h.executionStore.getByIssue(REPO, 39)
  assert.equal(record.authorizationStop.stopped, true)
  assert.equal(record.authorizationStop.stoppedAt, stoppedAt, 'a verified stop is not rewritten')
  assert.deepEqual(record.authorizationStop.nativeReceipt, receipt)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.deliveries.length, 1)
  assert.equal(h.controller.calls.cancelled.length, 0)
})

const idleNative = {
  agents: { get(id) { return { id, status: 'idle', whenIdle: async () => {} } } },
  subagents: { waitForTreeWork: async () => false },
  jobs: null,
}

function makeStopController(h, now = null) {
  return createInFlightAuthorizationStop({
    executionStore: h.executionStore,
    intakeStore: h.intakeStore,
    authorization: h.authorization,
    nativeServices: () => ({ sessionController: h.controller, ...idleNative }),
    ...(now ? { now } : {}),
  })
}

async function queueSuccessorNativePrompt(h, sessionId, deliveryId) {
  const previous = h.controller.behavior.queuePrompts
  h.controller.behavior.queuePrompts = true
  try {
    await h.controller.prompt({ sessionId, requestId: deliveryId, content: [{ type: 'text', text: 'successor instruction' }] })
  } finally {
    h.controller.behavior.queuePrompts = previous
  }
}

let successorSeq = 0
async function installSuccessorRound(h, record, mode) {
  const n = ++successorSeq
  const nextDeliveryId = `hive-successor-${record.number}-${n}`
  if (mode === 'delivery-only') {
    await queueSuccessorNativePrompt(h, record.sessionId, nextDeliveryId)
    h.executionStore.update(record.id, next => {
      next.deliveries.push({ id: nextDeliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'accepted', error: null, iteration: null })
      next.seats.at(-1).deliveryId = nextDeliveryId
    })
    return { deliveryId: nextDeliveryId, sessionId: record.sessionId, seatId: record.seats.at(-1).id }
  }
  h.executionStore.releaseSeat(record.id, { reason: 'settled:predecessor-round-complete-before-successor' })
  const intake = h.intakeStore.listTakeovers().find(item => item.repoKey === record.repoKey && item.number === record.number)
  const { record: seated } = h.executionStore.acquireSeat({
    space: h.space,
    intake,
    slot: { status: 'granted', slotId: `slot-${record.issueKey}-successor-${n}`, issueKey: record.issueKey, spaceId: record.spaceId, resources: [] },
  })
  let sessionId = seated.sessionId
  if (mode === 'session') {
    const opened = await h.controller.create({ cwd: record.worktreePath, workspaceId: record.worktreeId })
    sessionId = opened.sessionId
    h.executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.sessions.push({ sessionId, openedAt: new Date().toISOString(), reason: 'user-requested', replaces: record.sessionId, verifiedAt: null, workspaceId: record.worktreeId })
    })
  }
  await queueSuccessorNativePrompt(h, sessionId, nextDeliveryId)
  h.executionStore.update(record.id, next => {
    next.status = 'active'
    next.deliveries.push({ id: nextDeliveryId, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'accepted', error: null, iteration: null })
    next.seats.at(-1).deliveryId = nextDeliveryId
  })
  return { deliveryId: nextDeliveryId, sessionId, seatId: h.executionStore.getById(record.id).seats.at(-1).id }
}

test('tightening after handover withdraws only the current queued delivery', async t => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  h.addIssue(41, { text: '接管 acme/repo#41 并开工。' })
  await h.capacityService.tick()
  const original = h.executionStore.getByIssue(REPO, 41)
  h.controller.finishTurn(original.sessionId)
  const successor = await installSuccessorRound(h, original, 'session')
  h.policyStore.setMode({ scope: 'global' }, 'manual')
  await makeStopController(h).requestStops()
  const current = h.executionStore.getById(original.id)
  assert.deepEqual(current.authorizationStop?.targetDeliveryIds, [successor.deliveryId])
  assert.equal(current.authorizationStop.stopped, true)
  assert.equal(current.authorizationStop.nativeReceipt.sessionId, successor.sessionId)
  assert.equal((await h.controller.state({ sessionId: successor.sessionId })).queue.length, 0)
  assert.equal(current.deliveries[0].sessionId, original.sessionId)
})

test('recheck race: original round completes during decision and is never marked authorization-stopped', async (t) => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  h.addIssue(41, { text: '接管 acme/repo#41 并开工。' })
  await h.capacityService.tick()
  const before = h.executionStore.getByIssue(REPO, 41)
  assert.equal(before.seats.at(-1).status, 'held')
  h.policyStore.setMode({ scope: 'global' }, 'manual')
  const originalRecheck = h.authorization.recheck.bind(h.authorization)
  let completedDuringRecheck = false
  h.authorization.recheck = async (...args) => {
    if (!completedDuringRecheck) {
      completedDuringRecheck = true
      h.controller.finishTurn(before.sessionId)
      await syncExecution({ executionStore: h.executionStore, executionId: before.id, sessionController: h.controller, ...idleNative })
    }
    return originalRecheck(...args)
  }
  const controller = makeStopController(h)
  const result = await controller.requestStops()
  assert.equal(completedDuringRecheck, true)
  const after = h.executionStore.getById(before.id)
  assert.notEqual(after.deliveries[0].endSeq, null, 'original round has a native end receipt')
  assert.equal(after.seats.at(-1).status, 'released', 'original round already settled')
  assert.notEqual(after.authorizationStop?.active, true, 'completed round must not gain an active authorization stop')
  assert.notEqual(after.authorizationStop?.stopped, true, 'completed round must not be marked stopped by the old decision')
  assert.notEqual(after.autoResendBlocked, true, 'completed round is not newly resend-blocked')
  assert.equal(h.controller.calls.queueUpdates.length, 0)
  assert.equal(result.results.some(item => item.issueKey === before.issueKey && item.tightened === true), false)
})

for (const [suffix, mode] of [['new seat and delivery on same session', 'seat-only'], ['new session and new seat', 'session'], ['rebound delivery on same seat and session', 'delivery-only']]) {
  test('recheck race: successor round (' + suffix + ') is never stopped or withdrawn by old verdict', async (t) => {
    const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
    h.addIssue(42, { text: '接管 acme/repo#42 并开工。' })
    await h.capacityService.tick()
    const before = h.executionStore.getByIssue(REPO, 42)
    h.policyStore.setMode({ scope: 'global' }, 'manual')
    const originalRecheck = h.authorization.recheck.bind(h.authorization)
    let successor = null
    h.authorization.recheck = async (...args) => {
      if (!successor) successor = await installSuccessorRound(h, before, mode === 'seat-only' ? 'seat-only' : mode)
      return originalRecheck(...args)
    }
    const controller = makeStopController(h)
    const result = await controller.requestStops()
    assert.ok(successor, 'successor transition ran inside recheck')
    const after = h.executionStore.getById(before.id)
    assert.equal(after.sessionId, successor.sessionId)
    assert.equal(after.seats.at(-1).id, successor.seatId, 'successor seat is still the latest seat')
    assert.equal(after.seats.at(-1).status, 'held', 'successor seat must not be released by old stop')
    assert.equal(after.seats.at(-1).deliveryId, successor.deliveryId)
    const nextDelivery = after.deliveries.find(delivery => delivery.id === successor.deliveryId)
    assert.equal(nextDelivery.status, 'accepted', 'successor delivery is not marked rejected')
    assert.equal(nextDelivery.error ?? null, null, 'successor delivery gets no withdrawal error')
    const successorQueue = await h.controller.state({ sessionId: successor.sessionId })
    assert.ok(successorQueue.queue.some(item => item.rpcId === successor.deliveryId), 'successor native queue item is untouched')
    assert.equal(h.controller.calls.queueUpdates.length, 0, 'no native queue removal attempted for successor')
    assert.notEqual(after.authorizationStop?.active, true, 'old verdict must not attach a stop to successor round')
    assert.notEqual(after.autoResendBlocked, true, 'old verdict must not block successor resume')
    assert.ok(result.results.some(item => item.issueKey === before.issueKey && item.reason === 'target-changed-during-recheck'))
  })
}

test('receipt read race: successor on same session is never withdrawn or mutated while converging', async (t) => {
  let clock = 1_700_000_000_000
  const now = () => { clock += 1_000; return clock }
  const h = createStartHost(t, { mode: 'full', native: { queuePrompts: true, failQueueRemoval: true } })
  h.addIssue(43, { text: '接管 acme/repo#43 并开工。' })
  await h.capacityService.tick()
  h.policyStore.setMode({ scope: 'global' }, 'manual')
  const controller = makeStopController(h, now)
  const first = await controller.requestStops()
  assert.equal(first.results[0].stopped, false, 'queued withdrawal rejection keeps old stop unsettled')
  const stoppingBefore = h.executionStore.getByIssue(REPO, 43)
  assert.equal(stoppingBefore.authorizationStop.active, true)
  assert.equal(stoppingBefore.authorizationStop.stopped, false)

  h.controller.behavior.failQueueRemoval = false
  const queueUpdatesBefore = h.controller.calls.queueUpdates.length
  const originalEvents = h.controller.events.bind(h.controller)
  let swapped = false
  let successor = null
  h.controller.events = async (request, ...rest) => {
    const page = await originalEvents(request, ...rest)
    if (!swapped && request?.address?.sessionId === stoppingBefore.sessionId) {
      swapped = true
      successor = await installSuccessorRound(h, stoppingBefore, 'seat-only')
    }
    return page
  }
  try {
    await controller.reconcileAfterSync(stoppingBefore.id)
  } finally {
    h.controller.events = originalEvents
  }
  assert.equal(swapped, true)
  const after = h.executionStore.getById(stoppingBefore.id)
  assert.deepEqual(after.authorizationStop, stoppingBefore.authorizationStop, 'stale stop must not write observation/phase onto changed target')
  assert.equal(h.controller.calls.queueUpdates.length, queueUpdatesBefore, 'no queue withdrawal starts after target changed')
  assert.equal(after.seats.at(-1).id, successor.seatId)
  assert.equal(after.seats.at(-1).status, 'held')
  const oldDelivery = after.deliveries.find(delivery => delivery.id === stoppingBefore.deliveries[0].id)
  assert.equal(oldDelivery.status, 'accepted', 'old delivery not rewritten by late withdrawal update')
  assert.equal(oldDelivery.withdrawnAt ?? null, null)
  const nextDelivery = after.deliveries.find(delivery => delivery.id === successor.deliveryId)
  assert.equal(nextDelivery.status, 'accepted')
  const nativeState = await h.controller.state({ sessionId: successor.sessionId })
  assert.ok(nativeState.queue.some(item => item.rpcId === successor.deliveryId))
})

test('receipt read race: switching session during after-read never applies old session receipt to new session', async (t) => {
  let clock = 1_700_000_100_000
  const now = () => { clock += 1_000; return clock }
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  h.addIssue(44, { text: '接管 acme/repo#44 并开工。' })
  await h.capacityService.tick()
  h.policyStore.setMode({ scope: 'global' }, 'manual')
  const controller = makeStopController(h, now)
  await controller.requestStops()
  const stoppingBefore = h.executionStore.getByIssue(REPO, 44)
  assert.equal(stoppingBefore.authorizationStop.active, true)
  assert.equal(stoppingBefore.authorizationStop.stopped, false)

  const originalEvents = h.controller.events.bind(h.controller)
  let eventCallsForOldSession = 0
  let successor = null
  h.controller.events = async (request, ...rest) => {
    const isOldSession = request?.address?.sessionId === stoppingBefore.sessionId
    if (isOldSession) eventCallsForOldSession += 1
    if (isOldSession && eventCallsForOldSession === 2 && !successor) {
      // Switch after this reconcile started but before its second observation finishes.
      successor = await installSuccessorRound(h, stoppingBefore, 'session')
    }
    return originalEvents(request, ...rest)
  }
  try {
    await controller.reconcileAfterSync(stoppingBefore.id)
  } finally {
    h.controller.events = originalEvents
  }
  assert.ok(successor, 'session switched during after-read observation')
  const after = h.executionStore.getById(stoppingBefore.id)
  assert.equal(after.sessionId, successor.sessionId)
  assert.deepEqual(after.authorizationStop, stoppingBefore.authorizationStop, 'old session observation never lands on new session stop record')
  assert.equal(after.seats.at(-1).id, successor.seatId)
  assert.equal(after.seats.at(-1).status, 'held')
  assert.equal(after.authorizationStop.nativeReceipt, null)
  const nextDelivery = after.deliveries.find(delivery => delivery.id === successor.deliveryId)
  assert.equal(nextDelivery.status, 'accepted')
  assert.equal(h.controller.calls.queueUpdates.length, 0)
})
