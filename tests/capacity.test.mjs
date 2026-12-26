import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_CAPACITY, normalizeCapacity, heldFromExecutions, planCapacity, openCapacityLedger, CapacityError } from '../plugin/dsh-ghost-hive/lib/capacity.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'

const REPO = 'github.com/acme-org/service-alpha'

function candidate(number, overrides = {}) {
  const repoKey = overrides.repoKey ?? REPO
  return { key: repoKey + '#' + number, repoKey, number, spaceId: 'space-a', ready: true, startRequested: true, dispatchable: true, ...overrides }
}

function lease(issueKey, overrides = {}) {
  return { leaseId: 'lease-' + issueKey, slotId: 'slot-' + issueKey, issueKey, spaceId: 'space-a', resources: [], ...overrides }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-capacity-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seatInputs(number, slotId = 'slot-' + number, resources = []) {
  return {
    space: { id: 'space-a', name: '工作' },
    intake: { repoKey: REPO, number, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    slot: { slotId, status: 'granted', spaceId: 'space-a', issueKey: REPO + '#' + number, resources },
  }
}

test('capacity defaults to four global development seats', () => {
  assert.equal(DEFAULT_CAPACITY, 4)
  const plan = planCapacity()
  assert.equal(plan.capacity, 4)
  assert.equal(plan.occupied, 0)
  assert.equal(plan.free, 4)
  assert.deepEqual([], [])
  assert.deepEqual(plan.granted, [])
})

test('four seats are global: no per-repository or per-space reservation', () => {
  const sameSpace = Array.from({ length: 6 }, (_, index) => candidate(index + 1, { spaceId: 'space-a' }))
  const plan = planCapacity({ candidates: sameSpace })
  assert.equal(plan.granted.length, 4)
  assert.equal(plan.remaining, 0)
  assert.deepEqual(plan.skipped.map(item => item.reason), ['capacity', 'capacity'])
  const mixed = planCapacity({ capacity: 2, candidates: [candidate(1, { spaceId: 'space-a' }), candidate(2, { spaceId: 'space-b' })] })
  assert.equal(mixed.granted.length, 2)
})

test('one issue holds one seat and internal collaboration is covered, not double-counted', () => {
  const plan = planCapacity({ candidates: [candidate(1), candidate(1), candidate(2, { collaborationOf: REPO + '#1' })] })
  assert.equal(plan.granted.length, 1)
  assert.equal(plan.granted[0].key, REPO + '#1')
  assert.equal(plan.covered.length, 2)
  assert.deepEqual(plan.covered.map(item => item.covers), [REPO + '#1', REPO + '#1'])
  const duplicateHeld = planCapacity({ capacity: 1, held: [lease(REPO + '#1', { spaceId: 'space-a' }), lease(REPO + '#1', { spaceId: 'space-b', leaseId: 'other' })] })
  assert.equal(duplicateHeld.occupied, 1)
  assert.equal(duplicateHeld.free, 0)
})

test('releasing one seat backfills exactly one item, not the whole batch', () => {
  const held = Array.from({ length: 3 }, (_, index) => lease(REPO + '#' + (index + 1)))
  const plan = planCapacity({ held, candidates: [candidate(20), candidate(21), candidate(22)] })
  assert.equal(plan.free, 1)
  assert.equal(plan.backfilled, 1)
  assert.equal(plan.granted[0].key, REPO + '#20')
  assert.equal(plan.remaining, 0)
  assert.equal(plan.skipped.filter(item => item.reason === 'capacity').length, 2)
})

test('an exclusive conflict skips that item while independent tasks still run', () => {
  const held = [lease(REPO + '#1', { resources: ['postgres:5433'] })]
  const plan = planCapacity({ capacity: 2, held, candidates: [candidate(2, { resources: ['postgres:5433'] }), candidate(3), candidate(4, { resources: ['postgres:5433'] })] })
  assert.deepEqual(plan.granted.map(item => item.key), [REPO + '#3'])
  assert.deepEqual(plan.skipped.map(item => item.reason), ['exclusive', 'exclusive'])
})

test('two granted items cannot share one exclusive resource', () => {
  const plan = planCapacity({ capacity: 2, candidates: [candidate(1, { resources: ['db'] }), candidate(2, { resources: ['db'] }), candidate(3)] })
  assert.deepEqual(plan.granted.map(item => item.key), [REPO + '#1', REPO + '#3'])
  assert.equal(plan.skipped[0].reason, 'exclusive')
})

test('two spaces competing for the last seat dispatch only the global-order winner, also after swapping spaces', () => {
  const first = candidate(1, { spaceId: 'space-a', spaceName: '工作' })
  const second = candidate(2, { spaceId: 'space-b', spaceName: '个人' })
  const baseline = planCapacity({ capacity: 1, candidates: [first, second] })
  assert.deepEqual(baseline.granted.map(item => item.key), [first.key])
  assert.equal(baseline.granted[0].spaceId, 'space-a')
  const swapped = planCapacity({ capacity: 1, candidates: [{ ...first, spaceId: 'space-b', spaceName: '个人' }, { ...second, spaceId: 'space-a', spaceName: '工作' }] })
  assert.deepEqual(swapped.granted.map(item => item.key), [first.key])
  assert.equal(swapped.granted[0].spaceId, 'space-b')
  const reversed = planCapacity({ capacity: 1, candidates: [second, first] })
  assert.deepEqual(reversed.granted.map(item => item.key), [second.key])
})

test('a lower limit keeps every held seat and backfills only when occupied is below it', () => {
  const ten = Array.from({ length: 10 }, (_, index) => lease(REPO + '#' + (index + 1)))
  const atTen = planCapacity({ capacity: 5, held: ten, candidates: [candidate(100), candidate(101)] })
  assert.equal(atTen.occupied, 10)
  assert.equal(atTen.free, 0)
  assert.equal(atTen.granted.length, 0)
  const atFive = planCapacity({ capacity: 5, held: ten.slice(0, 5), candidates: [candidate(100), candidate(101)] })
  assert.equal(atFive.granted.length, 0)
  const atFour = planCapacity({ capacity: 5, held: ten.slice(0, 4), candidates: [candidate(100), candidate(101)] })
  assert.equal(atFour.granted.length, 1)
  assert.equal(atFour.granted[0].key, REPO + '#100')
})

test('the ledger never preempts on a shrink and resumes backfill below the limit', (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  for (let number = 1; number <= 10; number += 1) store.acquireSeat(seatInputs(number))
  const ledger = openCapacityLedger({ executionStore: store, capacity: 10 })
  assert.equal(ledger.snapshot().occupied, 10)
  assert.equal(ledger.snapshot().free, 0)
  const shrunk = ledger.setCapacity(5)
  assert.equal(shrunk.occupied, 10)
  assert.equal(shrunk.free, 0)
  assert.equal(store.list().filter(record => record.seats.at(-1).status === 'held').length, 10)
  assert.equal(ledger.plan([candidate(100)]).granted.length, 0)
  for (const record of store.list().slice(0, 6)) store.releaseSeat(record.id, { reason: 'demo-release' })
  assert.equal(ledger.snapshot().occupied, 4)
  const plan = ledger.plan([candidate(100), candidate(101)])
  assert.equal(plan.granted.length, 1)
  assert.equal(plan.granted[0].key, REPO + '#100')
})

test('seat occupancy never comes from an idle guess', () => {
  const plan = planCapacity({ capacity: 1, held: [lease(REPO + '#1', { agentStatus: 'idle', running: false })], candidates: [candidate(2, { agentStatus: 'idle', running: false })] })
  assert.equal(plan.occupied, 1)
  assert.equal(plan.granted.length, 0)
  const noLease = planCapacity({ capacity: 1, candidates: [candidate(3, { agentStatus: 'idle', running: false })] })
  assert.equal(noLease.granted.length, 1)
})

test('only explicit authorization, satisfied dependencies and no hold enter the seats', () => {
  const plan = planCapacity({
    candidates: [
      candidate(1, { startRequested: false, title: '请立即接管并开工' }),
      candidate(2, { holdReason: '人工停止' }),
      candidate(3, { dependenciesMissing: ['github.com/acme-org/service-alpha#9'] }),
      candidate(4, { ready: false }),
      candidate(5),
      candidate(6, { dispatchable: false, startRequested: true }),
      candidate(7, { ready: undefined, dispatchable: true }),
      candidate(8, { dependenciesReady: false }),
    ],
  })
  assert.deepEqual(plan.granted.map(item => item.key), [REPO + '#5'])
  assert.deepEqual(plan.skipped.map(item => [item.key, item.reason]), [
    [REPO + '#1', 'unauthorized'],
    [REPO + '#2', 'held'],
    [REPO + '#3', 'dependencies'],
    [REPO + '#4', 'not-ready'],
    [REPO + '#6', 'unauthorized'],
    [REPO + '#7', 'not-ready'],
    [REPO + '#8', 'dependencies'],
  ])
})

test('capacity is a bounded non-negative integer', () => {
  assert.equal(normalizeCapacity(undefined), 4)
  assert.equal(normalizeCapacity(0), 0)
  assert.equal(normalizeCapacity(5), 5)
  for (const bad of [-1, 1.5, '5', Number.NaN, 10001]) {
    assert.throws(() => normalizeCapacity(bad), error => error instanceof CapacityError && error.code === 'CAPACITY_INVALID')
  }
  assert.throws(() => openCapacityLedger({}), error => error.code === 'EXECUTION_STORE_REQUIRED')
})

test('planning is deterministic and never mutates its input', () => {
  const input = [candidate(1, { resources: ['db'] }), candidate(2), candidate(1)]
  const snapshot = JSON.stringify(input)
  const first = planCapacity({ capacity: 2, candidates: input })
  const second = planCapacity({ capacity: 2, candidates: input })
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(input), snapshot)
})

test('held leases come from the latest seat only, with resources carried along', () => {
  const held = heldFromExecutions([
    { issueKey: REPO + '#1', spaceId: 'space-a', seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', resources: ['old'] }, { id: 'seat-2', slotId: 'slot-2', status: 'held', resources: ['db'] }] },
    { issueKey: REPO + '#2', spaceId: 'space-a', seats: [{ id: 'seat-3', slotId: 'slot-3', status: 'released' }] },
  ])
  assert.equal(held.length, 1)
  assert.equal(held[0].issueKey, REPO + '#1')
  assert.deepEqual(held[0].resources, ['db'])
})

test('the execution store keeps slot resources on the held seat', (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const { record } = store.acquireSeat(seatInputs(7, 'slot-7', ['postgres:5433', 'postgres:5433', 'cache']))
  assert.deepEqual(record.seats[0].resources, ['postgres:5433', 'cache'])
  assert.equal(heldFromExecutions(store.list())[0].resources.includes('postgres:5433'), true)
  assert.throws(() => store.acquireSeat(seatInputs(8, 'slot-8', [42])), error => error.code === 'SLOT_INVALID')
})
