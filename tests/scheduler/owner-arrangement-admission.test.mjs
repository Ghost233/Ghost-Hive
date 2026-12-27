import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { openCapacityBackfill } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'

const REPO = 'github.com/acme-org/service-alpha'
const SPACE = 'space-owner-parallel'
const key = n => `${REPO}#${n}`
const refs = [51, 52, 53, 54, 55].map(n => key(n))
function planItem(n, extra = {}) { return { key: key(n), repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: n, title: `工单 ${n}`, included: true, cancelled: false, role: extra.summary ? 'summary' : 'child', summary: extra.summary === true, parentKey: key(50), iterationKey: key(50), dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [], readiness: { readyToStart: true, blockers: [] }, executableScope: extra.summary ? 'summary' : 'ready', queue: { manualPriority: 0, ready: !extra.summary, readyAt: '2026-12-25T00:00:00.000Z' } } }
function seedIntake(numbers = [51, 52, 53, 54, 55]) {
  const items = [planItem(50, { summary: true }), ...numbers.map(n => planItem(n))]
  const root = { repoKey: REPO, number: 50, spaceId: SPACE, spaceName: 'Alpha', role: 'root', title: '主管分配汇总原单', createdAt: '2026-12-25T00:00:00.000Z', startIntent: { requested: false }, queue: { ready: false, manualPriority: 0 }, plan: { version: 1, items } }
  const children = numbers.map(n => ({ repoKey: REPO, number: n, spaceId: SPACE, spaceName: 'Alpha', role: 'child', parentKey: key(50), directParentKey: key(50), title: `工单 ${n}`, createdAt: '2026-12-25T00:00:00.000Z', startIntent: { requested: true }, queue: { manualPriority: 0 } }))
  return { listTakeovers: () => structuredClone([root, ...children]) }
}
function fakeExecutions() {
  const map = new Map()
  return {
    map,
    getByIssue(repoKey, n) { const record = map.get(repoKey + '#' + n); return record ? structuredClone(record) : undefined },
    list() { return [...map.values()].map(record => structuredClone(record)) },
    getById(id) { return [...map.values()].find(record => record.id === id) },
    update(id, mutate) { const record = [...map.values()].find(item => item.id === id); mutate(record); return record },
  }
}
function build(t, { tickets, policy = { reworkBacklogThreshold: 2 }, reworks = [] }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-arrange-sched-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const store = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
  store.put(createOwnerArrangement({ spaceId: SPACE, repoKey: REPO, rootKey: key(50), rootTitle: '主管分配汇总原单', ownerId: 'owner-a', ownerSessionId: 'owner-1', managerSessionId: 'manager-1', tickets, policy }))
  const executionStore = fakeExecutions()
  const dispatched = []
  let openReworks = reworks.map(item => ({ ...item }))
  const reworkStore = { list: () => openReworks.map(item => ({ ...item })) }
  const connected = createCapacityService({ get: () => undefined }, { intakeStore: seedIntake(tickets.map(ticket => Number(ticket.key.split('#')[1]))), executionStore, store: { getSpace: () => null }, arrangementStore: store, reworkStore }, {
    capacity: 4,
    capacityResolveSpace: () => ({ id: SPACE, name: 'Alpha' }),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityReworkStore: reworkStore,
    capacityDispatchOverride: async ({ entry, slot, deliveryId }) => {
      dispatched.push(entry.key)
      const seat = { id: `seat-${entry.number}`, slotId: slot.slotId, issueKey: entry.key, spaceId: entry.spaceId, resources: [], status: 'held', deliveryId }
      const record = { id: `exec-${entry.number}`, issueKey: entry.key, repoKey: entry.repoKey, number: entry.number, spaceId: entry.spaceId, sessionId: `session-${entry.number}`, seats: [seat], deliveries: [{ id: deliveryId, status: 'accepted', endSeq: null, endKind: null, sessionId: `session-${entry.number}` }] }
      executionStore.map.set(entry.key, record)
      return { sessionId: record.sessionId, seats: [seat] }
    },
  })
  return { service: connected.capacityService, executionStore, dispatched, setReworks: next => { openReworks = next.map(item => ({ ...item })) }, store }
}

test('capacity scheduler holds owner-sequenced fresh child only, dispatches independent children in parallel, and auto-continues after real completed result', async t => {
  const tickets = [51, 52, 53].map(n => ({ key: key(n), title: `工单 ${n}`, role: 'child', after: n === 52 ? [key(51)] : [] }))
  const f = build(t, { tickets, policy: { reworkBacklogThreshold: 2, throttleNewOnBacklog: true } })
  const first = await f.service.tick()
  assert.deepEqual(first.granted.sort(), [key(51), key(53)].sort(), 'independent children run together')
  assert.deepEqual(f.dispatched.sort(), [key(51), key(53)].sort())
  assert.ok(!f.dispatched.includes(key(50)), 'summary ticket never dispatches')
  assert.equal(f.executionStore.map.has(key(50)), false)
  assert.ok(first.skipped.some(item => item.key === key(52) && item.reason === 'arrangement-prerequisite'), 'only the sequenced child waits')
  // A accepted/running is not completion: tick again must not release B or repeat ready A/C.
  const running = await f.service.tick()
  assert.deepEqual(running.granted, [])
  assert.equal(f.dispatched.length, 2)
  // Native completion of A releases its seat and the next scheduler tick auto-dispatches B without another owner call.
  const a = f.executionStore.map.get(key(51))
  a.seats[0].status = 'released'
  a.deliveries[0] = { id: 'delivery-a', status: 'observed', endKind: 'completed', endSeq: 31, sessionId: a.sessionId }
  const next = await f.service.tick()
  assert.deepEqual(next.granted, [key(52)], 'conditional auto-continuation picks up the owner-sequenced child')
  assert.deepEqual(f.dispatched, [key(51), key(53), key(52)])
  assert.equal(f.executionStore.map.has(key(50)), false, 'summary still has no execution after continuations')
  assert.equal(f.executionStore.map.get(key(51)).deliveries.length, 1, 'completed A is not dispatched again')
})

test('accumulated repo rework throttles only fresh new work, lets explicit rework run, and refills once backlog clears', async t => {
  const tickets = [{ key: key(51), role: 'child' }, { key: key(52), role: 'child' }, { key: key(53), role: 'child', kind: 'rework' }]
  const f = build(t, { tickets, policy: { reworkBacklogThreshold: 2 }, reworks: [
    { status: 'pending-reopen', spaceId: SPACE, repoKey: REPO },
    { status: 'repairing', spaceId: SPACE, repoKey: REPO },
    { status: 'delivered', spaceId: SPACE, repoKey: REPO },
    { status: 'pending-reopen', spaceId: SPACE, repoKey: 'github.com/acme-org/other' },
  ] })
  const throttled = await f.service.tick()
  assert.deepEqual(throttled.granted, [key(53)], 'explicit rework proceeds while fresh new work is slowed')
  assert.ok(throttled.skipped.some(item => item.key === key(51) && item.reason === 'rework-backlog'))
  assert.ok(throttled.skipped.some(item => item.key === key(52) && item.reason === 'rework-backlog'))
  // Finishing one repair leaves one open item (< threshold): fresh work refills automatically; running rework is untouched.
  f.setReworks([{ status: 'repairing', spaceId: SPACE, repoKey: REPO }])
  const cleared = await f.service.tick()
  assert.deepEqual(cleared.granted.sort(), [key(51), key(52)].sort())
  assert.deepEqual(f.dispatched.sort(), [key(51), key(52), key(53)].sort())
  assert.equal(f.executionStore.map.has(key(50)), false)
})

test('capacity arrangement admission fails closed when evaluation throws instead of releasing the arranged child', async t => {
  const f = build(t, { tickets: [{ key: key(51), role: 'child' }] })
  f.store.findByTicket = () => ({ spaceId: SPACE, tickets: null })
  const serviceSnapshot = f.service
  assert.ok(serviceSnapshot)
  const result = await serviceSnapshot.tick()
  assert.deepEqual(result.granted, [])
  assert.ok(result.skipped.some(item => item.key === key(51) && item.reason === 'arrangement-unverified'))
  assert.deepEqual(f.dispatched, [])
  assert.equal(f.executionStore.map.has(key(51)), false)
})

test('scheduler admission callback exceptions fail closed and never fall through to native dispatch', async () => {
  const intakeStore = seedIntake([51])
  const executionStore = fakeExecutions()
  const dispatched = []
  const backfill = openCapacityBackfill({
    intakeStore, executionStore, capacity: 4,
    spaceLifecycle: () => 'active',
    admissionOf: () => { throw new Error('corrupt arrangement evaluation') },
    dispatch: async ({ entry }) => { dispatched.push(entry.key); return { sessionId: 'must-not-run' } },
  })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [])
  assert.deepEqual(dispatched, [])
  assert.ok(result.skipped.some(item => item.key === key(51) && item.reason === 'arrangement-unverified' && item.code === 'ARRANGEMENT_ADMISSION_FAILED'))
})
