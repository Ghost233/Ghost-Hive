import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_CAPACITY, DEFAULT_REVIEW_CAPACITY } from '../../plugin/dsh-ghost-hive/lib/capacity.js'
import { planCapacity } from '../../plugin/dsh-ghost-hive/lib/capacity.js'
import { openReviewPool, planReviewAdmission } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const A = 'github.com/acme/service-alpha'
const B = 'github.com/acme/service-beta'

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-pool-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'review-pool.json')
}

test('defaults are four development and two combined review/adjudication slots globally', () => {
  assert.equal(DEFAULT_CAPACITY, 4)
  assert.equal(DEFAULT_REVIEW_CAPACITY, 2)
  const dev = Array.from({ length: 6 }, (_, i) => ({ key: A + '#' + (i + 1), repoKey: A, number: i + 1, spaceId: i % 2 ? 'space-a' : 'space-b', ready: true, startRequested: true, dispatchable: true }))
  const plan = planCapacity({ candidates: dev })
  assert.equal(plan.capacity, 4)
  assert.equal(plan.granted.length, 4)
  assert.deepEqual(plan.skipped.map(item => item.reason), ['capacity', 'capacity'])
  assert.equal(planReviewAdmission().capacity, 2)
})

test('development occupancy is independent of review occupancy and idle sessions hold no lease', () => {
  const heldDev = [{ leaseId: 'dev-1', issueKey: A + '#1', spaceId: 'space-a', resources: [] }]
  const devPlan = planCapacity({ capacity: 1, held: heldDev, candidates: [{ key: B + '#2', repoKey: B, number: 2, spaceId: 'space-b', ready: true, startRequested: true, dispatchable: true }] })
  assert.equal(devPlan.occupied, 1)
  assert.equal(devPlan.granted.length, 0)
  const reviewPlan = planReviewAdmission({ capacity: 2, held: [{ workKey: 'review:' + A + '#1', status: 'running' }], candidates: [{ workKey: 'adjudication:' + B + '#2', kind: 'adjudication', spaceId: 'space-b', ready: true, sequence: 1 }] })
  assert.equal(reviewPlan.active, 1)
  assert.equal(reviewPlan.granted.length, 1)
  assert.equal(reviewPlan.free, 0)
  // No held lease: an idle agent, an ordinary notification or coordination does not enter a pool.
  const idle = planCapacity({ capacity: 1, candidates: [{ key: B + '#9', repoKey: B, number: 9, spaceId: 'space-b', agentStatus: 'idle', running: false, ready: true, startRequested: true, dispatchable: true }] })
  assert.equal(idle.occupied, 0)
  assert.equal(idle.granted.length, 1)
})

test('one development task holds one slot across many internal subagent collaborations until the native seat settles', () => {
  const held = [{ leaseId: 'seat-issue-1', issueKey: A + '#1', spaceId: 'space-a', resources: [] }]
  const parent = { key: A + '#1', repoKey: A, number: 1, spaceId: 'space-a', ready: true, startRequested: true, dispatchable: true }
  const children = [1, 2, 3].map(n => ({ ...parent, collaborationOf: A + '#1', key: 'subagent-' + n }))
  const plan = planCapacity({ capacity: 1, held, candidates: [parent, ...children] })
  assert.equal(plan.occupied, 1)
  assert.equal(plan.granted.length, 0)
  assert.equal(plan.covered.length, 4)
  assert.equal(plan.covered.every(item => item.covers === A + '#1'), true)
})

test('two spaces share one review pool; adjudication and re-review outrank a queued new initial review', async (t) => {
  const file = tempFile(t)
  const calls = []
  const pool = openReviewPool({ filePath: file, capacity: 2, start: async entry => { calls.push(entry.workKey); return { accepted: true, started: calls.length } } })
  const initialA = await pool.submit({ workKey: 'review:' + A + '#1', kind: 'initial-review', spaceId: 'space-a' })
  const initialB = await pool.submit({ workKey: 'review:' + B + '#2', kind: 'initial-review', spaceId: 'space-b' })
  assert.equal(initialA.entry.status, 'running')
  assert.equal(initialB.entry.status, 'running')
  const queuedInitial = await pool.submit({ workKey: 'review:' + B + '#3', kind: 'initial-review', spaceId: 'space-b' })
  assert.equal(queuedInitial.entry.status, 'queued')
  const queuedRe = await pool.submit({ workKey: 'review:' + A + '#4', kind: 're-review', spaceId: 'space-a' })
  assert.equal(queuedRe.entry.status, 'queued')
  const queuedAdj = await pool.submit({ workKey: 'adjudication:' + A + '#5', kind: 'adjudication', spaceId: 'space-a' })
  assert.equal(queuedAdj.entry.status, 'queued')
  assert.equal(pool.snapshot().occupancy, 2)
  const settled = await pool.settle('review:' + A + '#1', { outcome: 'pass' })
  assert.equal(settled.settled, true)
  assert.deepEqual(settled.started, ['adjudication:' + A + '#5'])
  assert.equal(pool.snapshot().occupancy, 2)
  const next = await pool.settle('adjudication:' + A + '#5', { outcome: 'adjudicated' })
  assert.deepEqual(next.started, ['review:' + A + '#4'])
  const last = await pool.settle('review:' + B + '#2', { outcome: 'pass' })
  assert.deepEqual(last.started, ['review:' + B + '#3'])
  assert.deepEqual(calls, ['review:' + A + '#1', 'review:' + B + '#2', 'adjudication:' + A + '#5', 'review:' + A + '#4', 'review:' + B + '#3'])
  assert.equal(pool.snapshot().occupancy, 2)
  assert.deepEqual(pool.snapshot().settlements.map(item => item.workKey), ['review:' + A + '#1', 'adjudication:' + A + '#5', 'review:' + B + '#2'])
})

test('lowering review capacity never interrupts running work and backfills only once occupancy is below the new cap', async (t) => {
  const file = tempFile(t)
  const calls = []
  const start = async entry => { calls.push(entry.workKey); return { accepted: true } }
  const first = openReviewPool({ filePath: file, capacity: 2, start })
  await first.submit({ workKey: 'review:' + A + '#1', kind: 'initial-review', spaceId: 'space-a' })
  await first.submit({ workKey: 'review:' + A + '#2', kind: 'initial-review', spaceId: 'space-a' })
  await first.submit({ workKey: 'review:' + B + '#3', kind: 're-review', spaceId: 'space-b' })
  await first.setCapacity(1)
  assert.equal(first.snapshot().occupancy, 2)
  assert.equal(first.snapshot().capacity, 1)
  assert.equal(calls.length, 2)
  const one = await first.settle('review:' + A + '#1', { outcome: 'pass' })
  assert.deepEqual(one.started, [])
  assert.equal(first.snapshot().occupancy, 1)
  const zero = await first.settle('review:' + A + '#2', { outcome: 'pass' })
  assert.deepEqual(zero.started, ['review:' + B + '#3'])
  assert.equal(first.snapshot().occupancy, 1)
  // Reopen: running occupancy survives and queued work is not started merely by opening.
  const reopened = openReviewPool({ filePath: file, capacity: 1, start })
  assert.equal(reopened.snapshot().occupancy, 1)
  assert.equal(reopened.snapshot().entries.find(entry => entry.workKey === 'review:' + A + '#1').status, 'settled')
  assert.equal(calls.length, 3)
})

test('review settings persist separately, accept temporary overrides, and reset temporary values on reopen', (t) => {
  const file = path.join(path.dirname(tempFile(t)), 'capacity.json')
  const first = openCapacitySettings({ filePath: file })
  assert.equal(first.defaultCapacity(), 4)
  assert.equal(first.defaultReviewCapacity(), 2)
  first.setDefaultCapacity(6)
  first.setDefaultReviewCapacity(3)
  first.setOverrideCapacity(1)
  first.setReviewOverrideCapacity(4)
  assert.equal(first.configuredCapacity(), 1)
  assert.equal(first.configuredReviewCapacity(), 4)
  const reopened = openCapacitySettings({ filePath: file })
  assert.equal(reopened.defaultCapacity(), 6)
  assert.equal(reopened.defaultReviewCapacity(), 3)
  assert.equal(reopened.overrideCapacity(), null)
  assert.equal(reopened.reviewOverrideCapacity(), null)
  assert.equal(reopened.configuredReviewCapacity(), 3)
})

test('review capacity service controls drive the durable ledger without preemption and backfill below the cap', async (t) => {
  const dir = path.dirname(tempFile(t))
  const file = path.join(dir, 'review-pool.json')
  const calls = []
  const reviewPool = openReviewPool({ filePath: file, capacity: 2, start: async entry => { calls.push(entry.workKey); return { accepted: true } } })
  const fakeIntake = { listTakeovers: () => [] }
  const { capacityService } = createCapacityService({}, { intakeStore: fakeIntake, executionStore: openExecutionStore(path.join(dir, 'executions.json')) }, { reviewPool, capacitySettingsPath: path.join(dir, 'capacity.json'), capacityDispatchOverride: async () => ({}) })
  await reviewPool.submit({ workKey: 'review:' + A + '#1', kind: 'initial-review', spaceId: 'space-a' })
  await reviewPool.submit({ workKey: 'review:' + A + '#2', kind: 'initial-review', spaceId: 'space-b' })
  await reviewPool.submit({ workKey: 'adjudication:' + A + '#3', kind: 'adjudication', spaceId: 'space-a' })
  const lowered = await capacityService.setReviewOverrideCapacity(1)
  assert.equal(lowered.review.capacity, 1)
  assert.equal(lowered.review.defaultCapacity, 2)
  assert.equal(lowered.review.overrideCapacity, 1)
  assert.equal(lowered.review.occupied, 2)
  assert.equal(calls.length, 2)
  assert.equal(lowered.reviewStarted.length, 0)
  await reviewPool.settle('review:' + A + '#1', { outcome: 'pass' })
  assert.equal(reviewPool.snapshot().occupancy, 1)
  assert.equal(calls.length, 2)
  const raised = await capacityService.setReviewOverrideCapacity(2)
  assert.deepEqual(raised.reviewStarted, ['adjudication:' + A + '#3'])
  assert.equal(raised.review.occupied, 2)
  assert.deepEqual(capacityService.settings().review.waiting, [])
})

test('submit returns the newly enqueued entry for same-key re-review and failed-start retry', async (t) => {
  const file = tempFile(t)
  let fail = true
  const calls = []
  const pool = openReviewPool({ filePath: file, capacity: 1, start: async entry => {
    calls.push(entry.workKey)
    if (fail && entry.kind === 're-review') throw new Error('transient-start-failure')
    return { accepted: true, round: 2 }
  } })
  const key = 'review:' + A + '#1'
  const initial = await pool.submit({ workKey: key, kind: 'initial-review', spaceId: 'space-a' })
  assert.equal(initial.entry.status, 'running')
  await pool.settle(key, { outcome: 'fix-requested' })

  // Same workKey: the first round is settled history. The return must be the
  // new running/failed attempt, never the older array entry with that key.
  const failed = await pool.submit({ workKey: key, kind: 're-review', spaceId: 'space-a' })
  assert.equal(failed.duplicate, false)
  assert.equal(failed.entry.kind, 're-review')
  assert.equal(failed.entry.status, 'start-failed')
  assert.match(failed.entry.error, /transient-start-failure/)
  fail = false
  const retried = await pool.submit({ workKey: key, kind: 're-review', spaceId: 'space-a' })
  assert.equal(retried.duplicate, false)
  assert.equal(retried.entry.status, 'running')
  assert.equal(retried.entry.kind, 're-review')
  assert.equal(retried.entry.startReceipt.round, 2)
  assert.equal(retried.entry.error, undefined)
  const duplicate = await pool.submit({ workKey: key, kind: 're-review', spaceId: 'space-a' })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.entry.status, 'running')
  assert.deepEqual(calls, [key, key, key])
})

test('dynamic start gate and settings waiting keep blocked work queued in priority order', async (t) => {
  const file = tempFile(t)
  let allowed = true
  const calls = []
  const pool = openReviewPool({ filePath: file, capacity: 1, canStart: entry => allowed && entry.spaceId !== 'space-paused', start: async entry => { calls.push(entry.workKey); return { accepted: true } } })
  const running = await pool.submit({ workKey: 'review:' + A + '#1', kind: 'initial-review', spaceId: 'space-a' })
  assert.equal(running.entry.status, 'running')
  await pool.submit({ workKey: 'review:' + B + '#2', kind: 'initial-review', spaceId: 'space-b' })
  await pool.submit({ workKey: 'review:' + B + '#3', kind: 're-review', spaceId: 'space-b' })
  await pool.submit({ workKey: 'adjudication:' + B + '#4', kind: 'adjudication', spaceId: 'space-b' })
  const blocked = await pool.submit({ workKey: 'review:' + A + '#5', kind: 'initial-review', spaceId: 'space-paused' })
  assert.equal(blocked.entry.status, 'queued')
  assert.equal(calls.length, 1)
  const fakeIntake = { listTakeovers: () => [] }
  const settingsFile = path.join(path.dirname(file), 'capacity.json')
  openCapacitySettings({ filePath: settingsFile }).setDefaultReviewCapacity(1)
  const { capacityService } = createCapacityService({}, { reviewPool: pool, intakeStore: fakeIntake, executionStore: openExecutionStore(path.join(path.dirname(file), 'executions.json')) }, { capacityDispatchOverride: async () => ({}), capacitySettingsPath: settingsFile })
  assert.deepEqual(pool.snapshot().waiting, ['adjudication:' + B + '#4', 'review:' + B + '#3', 'review:' + B + '#2', 'review:' + A + '#5'])
  assert.deepEqual(capacityService.settings().review.waiting, pool.snapshot().waiting)
  // A dynamically denied entry stays queued without invoking start or turning
  // into start-failed; once allowed and capacity exists it starts normally.
  await pool.settle('review:' + A + '#1', { outcome: 'pass' })
  assert.deepEqual(calls, ['review:' + A + '#1', 'adjudication:' + B + '#4'])
  assert.equal(pool.snapshot().entries.find(entry => entry.workKey === 'review:' + A + '#5').status, 'queued')
  allowed = false
  await pool.settle('adjudication:' + B + '#4', { outcome: 'adjudicated' })
  assert.deepEqual(calls, ['review:' + A + '#1', 'adjudication:' + B + '#4'])
  const blockedEntries = pool.snapshot().entries.filter(entry => entry.status === 'queued')
  assert.ok(blockedEntries.length >= 2)
  assert.equal(pool.snapshot().entries.some(entry => entry.status === 'start-failed'), false)
  allowed = true
  await pool.tick()
  assert.deepEqual(calls.slice(-1), ['review:' + B + '#3'])
})

test('clearAll clears live occupancy, queue and durable pool history while preserving limits', async (t) => {
  const file = tempFile(t)
  const pool = openReviewPool({ filePath: file, capacity: 2, start: async () => ({ accepted: true }) })
  await pool.submit({ workKey: 'review:' + A + '#1', kind: 'initial-review', spaceId: 'space-a' })
  await pool.submit({ workKey: 'review:' + A + '#2', kind: 'initial-review', spaceId: 'space-a' })
  await pool.submit({ workKey: 'review:' + A + '#3', kind: 'initial-review', spaceId: 'space-a' })
  await pool.settle('review:' + A + '#1', { outcome: 'pass' })
  assert.equal(pool.snapshot().occupancy, 2)
  const cleared = pool.clearAll()
  assert.equal(cleared.occupancy, 0)
  assert.deepEqual(cleared.entries, [])
  assert.deepEqual(cleared.settlements, [])
  assert.equal(cleared.capacity, 2)
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(disk.entries, [])
  assert.deepEqual(disk.settlements, [])
  assert.equal(disk.sequence, 0)
  assert.equal(openReviewPool({ filePath: file, capacity: 2 }).snapshot().occupancy, 0)
})
