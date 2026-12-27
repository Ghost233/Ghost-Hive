// Formal dispatch through the built-in message channel in an isolated Host
// fixture (#184 M4 / #144). No custom automation rules are installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createStartHost, REPO } from '../start/host-fixture.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(label, fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch { /* retry */ }
    await sleep(20)
  }
  throw new Error('timed out waiting for ' + label)
}

test('built-in formal dispatch: empty queue first order starts with page closed, duplicate triggers do not resend, released seat backfills next order', async t => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  await h.capacityService.setDefaultCapacity(1)
  assert.equal(typeof h.capacityService.messageChannel?.sendFormalDispatch, 'function', 'capacity service exposes the built-in message channel')
  await h.capacityService.start()
  assert.equal(h.controller.calls.prompted.length, 0, 'empty queue dispatches nothing')

  // First order arrives while no browser/client is involved. The production
  // intake mutation hook wakes the same built-in capacity flow; no rule needed.
  const first = h.addIssue(12, { text: '接管 acme/repo#12 并开工。' })
  const second = h.addIssue(13, { text: '接管 acme/repo#13 并开工。' })
  h.capacityService.notifyIntakeMutation()
  await waitFor('first native prompt', () => h.controller.calls.prompted.length >= 1)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.controller.calls.prompted[0].sessionId, 'session-1')
  assert.match(h.controller.calls.prompted[0].content[0].text, /HIVE-DISPATCH .*acme\/repo#12/)
  const firstRecord = h.executionStore.getByIssue(REPO, 12)
  assert.equal(firstRecord.seats.at(-1).status, 'held')
  assert.equal(h.executionStore.getByIssue(REPO, 13), undefined, 'full single seat keeps second order queued')
  assert.match(firstRecord.deliveries[0].id, /^hive-backfill-12-/)
  assert.equal(firstRecord.deliveries[0].eventId, 'formal-dispatch:' + REPO + '#12:start:1')

  // Repeated events for the same queue state must never start another prompt.
  h.capacityService.notifyIntakeMutation()
  h.capacityService.notifyIntakeMutation()
  await h.capacityService.tick()
  await sleep(120)
  assert.equal(h.controller.calls.prompted.length, 1, 'duplicate events do not resend the active order')
  assert.equal(h.executionStore.getByIssue(REPO, 12).deliveries.length, 1)
  assert.equal(h.executionStore.getByIssue(REPO, 13), undefined)

  // The page stays closed: the native settle event is the only new input.
  // The next order is held open too so we can assert it really occupies the freed seat.
  const ended = h.controller.finishTurn(firstRecord.sessionId)
  assert.ok(ended)
  h.emit('session/event', { id: firstRecord.sessionId }, ended)
  await waitFor('automatic backfill of second order', () => h.controller.calls.prompted.length >= 2)
  const after = h.executionStore.getByIssue(REPO, 12)
  assert.equal(after.seats.at(-1).status, 'released')
  assert.equal(after.deliveries.length, 1, 'completed order is not sent again')
  const secondRecord = h.executionStore.getByIssue(REPO, 13)
  assert.ok(secondRecord)
  assert.equal(secondRecord.seats.at(-1).status, 'held')
  assert.match(h.controller.calls.prompted[1].content[0].text, /HIVE-DISPATCH .*acme\/repo#13/)
  assert.equal(secondRecord.deliveries[0].eventId, 'formal-dispatch:' + REPO + '#13:start:1')
  assert.equal(h.controller.calls.prompted.length, 2)
})

test('formal dispatch message channel does not mis-dispatch paused or not-ready orders and resumes only when cleared', async t => {
  const h = createStartHost(t, { mode: 'full', native: { holdCompletion: true } })
  await h.capacityService.setDefaultCapacity(1)
  await h.capacityService.start()

  // Paused: a ready, authorized order waits with zero transport/native side effects.
  const pausedOrder = h.addIssue(21, { text: '接管 acme/repo#21 并开工。' })
  h.capacityService.pause()
  h.capacityService.notifyIntakeMutation()
  await sleep(80)
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.executionStore.getByIssue(REPO, 21), undefined)
  assert.equal(pausedOrder.record.queue.ready, true)

  // Resume backfills the waiting order exactly once through the channel.
  await h.capacityService.resume()
  await waitFor('paused order dispatched after explicit resume', () => h.controller.calls.prompted.length >= 1)
  assert.equal(h.executionStore.getByIssue(REPO, 21).deliveries[0].eventId, 'formal-dispatch:' + REPO + '#21:start:1')
  const pausedHostPromptsBeforeNotReady = h.controller.calls.prompted.length
  await h.capacityService.setDefaultCapacity(2)

  // Not-ready: even with full authorization the ready-queue gate refuses it;
  // clearing the flag lets the same order proceed once.
  const notReady = h.addIssue(22, { text: '接管 acme/repo#22 并开工。' })
  notReady.record.queue.ready = false
  h.capacityService.notifyIntakeMutation()
  await sleep(80)
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, pausedHostPromptsBeforeNotReady)
  assert.equal(h.executionStore.getByIssue(REPO, 22), undefined)
  notReady.record.queue.ready = true
  h.capacityService.notifyIntakeMutation()
  await waitFor('not-ready order dispatched after ready', () => h.controller.calls.prompted.length >= pausedHostPromptsBeforeNotReady + 1)
  assert.equal(h.controller.calls.prompted.length, pausedHostPromptsBeforeNotReady + 1)
})

test('unauthorized first order in manual mode never reaches the channel transport before user confirmation', async t => {
  const h = createStartHost(t, { mode: 'manual', native: { holdCompletion: true } })
  await h.capacityService.start()
  const order = h.addIssue(31, { text: '接管 acme/repo#31 并开工。' })
  h.capacityService.notifyIntakeMutation()
  await sleep(120)
  await h.capacityService.tick()
  assert.equal(h.controller.calls.prompted.length, 0)
  assert.equal(h.executionStore.getByIssue(REPO, 31), undefined)
  assert.equal(order.record.startIntent.requested, true)

  // Real user confirmation makes it authorized; the production path then sends once.
  await h.authorization.manualDecision(order.key, 'approved', h.records)
  h.capacityService.notifyStartAuthorizationChanged()
  await waitFor('confirmed order dispatched once', () => h.controller.calls.prompted.length >= 1)
  await sleep(100)
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.executionStore.getByIssue(REPO, 31).deliveries[0].eventId, 'formal-dispatch:' + REPO + '#31:start:1')
})
