import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readyQueueSources, compareQueueEntries, orderReadyQueue, countEffectiveUnlockables, collectReadyQueue, partitionReadyQueue, dispatchHoldReason, holdTextOf } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'

const BASE = {
  ready: true,
  manualPriority: 0,
  unlockCount: 0,
  resume: false,
  readyAt: '2026-12-21T00:00:00.000Z',
}

function entry(overrides = {}) {
  const repoKey = overrides.repoKey ?? 'github.com/acme-org/service-alpha'
  const number = overrides.number ?? 10
  return { key: `${repoKey}#${number}`, repoKey, number, title: `工单 ${number}`, ...BASE, ...overrides }
}

function keys(entries) {
  return entries.map(item => item.key)
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-queue-test-'))
}

test('only included and authorized items in a started handoff share a resource within their space', () => {
  const item = { included: true, authorization: { authorized: true }, declarations: { resources: ['bench'] } }
  const plan = { dispatch: { started: true }, authorization: { mode: 'registered-intake' } }
  const { resourcesOf } = readyQueueSources(null, { getPlanHandoff: ({ spaceId, issueKey }) => ({
    spaceId, issueKeys: [issueKey], plan: { ...plan, items: [{ ...item, key: issueKey }] },
  }) })
  const a = { spaceId: 'one', repoKey: 'github.com/org/a', number: 1 }
  assert.equal(resourcesOf(a).length, 1)
  assert.deepEqual(resourcesOf(a), resourcesOf({ ...a, repoKey: 'github.com/org/b' }))
  assert.notDeepEqual(resourcesOf(a), resourcesOf({ ...a, spaceId: 'two' }))
  for (const [row, key, value] of [[item, 'included', false], [item.authorization, 'authorized', false],
    [plan.dispatch, 'started', false], [plan.authorization, 'mode', 'none'], [item, 'declarations', undefined]]) {
    const prior = row[key]
    row[key] = value
    assert.deepEqual(resourcesOf(a), [])
    row[key] = prior
  }
})

test('manual priority outranks a later ready time, more unlockables and resume', () => {
  const high = entry({ number: 20, manualPriority: 5, readyAt: '2026-12-21T12:00:00.000Z' })
  const low = entry({ number: 10, manualPriority: 0, unlockCount: 9, resume: true, readyAt: '2026-12-21T00:00:00.000Z' })
  assert.deepEqual(keys(orderReadyQueue([low, high])), [high.key, low.key])
  assert.equal(orderReadyQueue([low, high])[0].reason.criterion, 'head')
  assert.equal(orderReadyQueue([low, high])[1].reason.criterion, 'manualPriority')
})

test('unlockable count breaks a manual-priority tie: more first', () => {
  const many = entry({ number: 2, unlockCount: 3 })
  const few = entry({ number: 1, unlockCount: 1 })
  assert.deepEqual(keys(orderReadyQueue([few, many])), [many.key, few.key])
  assert.equal(orderReadyQueue([few, many])[1].reason.criterion, 'unlockCount')
})

test('resume breaks a tie before ready time: resume first', () => {
  const resumed = entry({ number: 2, resume: true, readyAt: '2026-12-21T12:00:00.000Z' })
  const fresh = entry({ number: 1, resume: false, readyAt: '2026-12-21T00:00:00.000Z' })
  assert.deepEqual(keys(orderReadyQueue([fresh, resumed])), [resumed.key, fresh.key])
  assert.equal(orderReadyQueue([fresh, resumed])[1].reason.criterion, 'resume')
})

test('ready time breaks a tie: earlier first and unknown last', () => {
  const early = entry({ number: 2, readyAt: '2026-12-21T00:00:00.000Z' })
  const late = entry({ number: 1, readyAt: '2026-12-21T06:00:00.000Z' })
  const unknown = entry({ number: 3, readyAt: null })
  assert.deepEqual(keys(orderReadyQueue([late, unknown, early])), [early.key, late.key, unknown.key])
  assert.equal(orderReadyQueue([late, unknown, early])[1].reason.criterion, 'readyAt')
})

test('full repository then issue number break the final ties', () => {
  const repoA = entry({ repoKey: 'github.com/acme-org/alpha', number: 9 })
  const repoB = entry({ repoKey: 'github.com/acme-org/beta', number: 1 })
  assert.deepEqual(keys(orderReadyQueue([repoB, repoA])), [repoA.key, repoB.key])
  assert.equal(orderReadyQueue([repoB, repoA])[1].reason.criterion, 'repoKey')
  const nine = entry({ number: 9 })
  const ten = entry({ number: 10 })
  assert.deepEqual(keys(orderReadyQueue([ten, nine])), [nine.key, ten.key])
  assert.equal(orderReadyQueue([ten, nine])[1].reason.criterion, 'number')
})

test('the same input produces the same order twice without mutating the input', () => {
  const input = [
    entry({ number: 3, manualPriority: 1, unlockCount: 2 }),
    entry({ number: 1, manualPriority: 1, unlockCount: 2, resume: true }),
    entry({ number: 2, manualPriority: 1, unlockCount: 2 }),
    entry({ number: 4, ready: false, manualPriority: 99 }),
  ]
  const snapshot = JSON.stringify(input)
  const first = orderReadyQueue(input)
  const second = orderReadyQueue(input)
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(input), snapshot)
})

test('tasks that are not ready never participate in the queue', () => {
  const blocked = entry({ number: 1, ready: false, manualPriority: 99 })
  const ready = entry({ number: 2 })
  assert.deepEqual(keys(orderReadyQueue([blocked, ready])), [ready.key])
})

test('two spaces mix in one queue and swapping space ownership keeps the same order', () => {
  const shared = { manualPriority: 0, unlockCount: 1, resume: false, readyAt: '2026-12-21T00:00:00.000Z' }
  const alphaLater = entry({ repoKey: 'github.com/acme-org/alpha', number: 7, spaceId: 'space-a', spaceName: '工作', manualPriority: 3, readyAt: '2026-12-21T12:00:00.000Z' })
  const betaEarlier = entry({ repoKey: 'github.com/acme-org/beta', number: 2, spaceId: 'space-b', spaceName: '个人', ...shared })
  const baseline = keys(orderReadyQueue([betaEarlier, alphaLater]))
  assert.deepEqual(baseline, [alphaLater.key, betaEarlier.key])
  const swapped = [
    { ...alphaLater, spaceId: 'space-b', spaceName: '个人' },
    { ...betaEarlier, spaceId: 'space-a', spaceName: '工作' },
  ]
  assert.deepEqual(keys(orderReadyQueue(swapped)), baseline)
  assert.equal(compareQueueEntries({ ...alphaLater, spaceId: 'space-b' }, { ...betaEarlier, spaceId: 'space-a' }), -1)
})

test('unlockable counts only waiting items that completing this task would actually release', () => {
  const counts = countEffectiveUnlockables([
    { key: 'root', included: true, executableScope: 'ready', dependencies: [] },
    { key: 'only-root', included: true, executableScope: 'takeover-blocked', dependencies: ['root'], dependencyDetails: [{ key: 'root', status: 'waiting' }] },
    { key: 'also-other', included: true, executableScope: 'takeover-blocked', dependencies: ['root', 'other'], dependencyDetails: [{ key: 'root', status: 'waiting' }, { key: 'other', status: 'waiting' }] },
    { key: 'already-ready', included: true, executableScope: 'ready', dependencies: ['root'], dependencyDetails: [{ key: 'root', status: 'ready' }] },
    { key: 'cancelled', included: false, executableScope: 'takeover-blocked', dependencies: ['root'] },
    { key: 'no-detail', included: true, executableScope: 'takeover-blocked', dependencies: ['root'] },
    { key: 'missing-list', included: true, executableScope: 'takeover-blocked', dependencies: ['root'], dependenciesMissing: ['其它前置不可见'] },
  ])
  assert.equal(counts.get('root'), 2)
  assert.equal(counts.get('other'), undefined)
})

test('resume is a trusted marker and start intent stays independent', () => {
  const authorized = entry({ number: 1, startRequested: true })
  const unauthorized = entry({ number: 2, startRequested: false })
  const resumed = entry({ number: 3, resume: true, startRequested: true, holdReason: '人工停止' })
  assert.equal(dispatchHoldReason(authorized), null)
  assert.equal(dispatchHoldReason(unauthorized), '未记录开工意图（等待用户明确开工）')
  assert.equal(dispatchHoldReason(resumed), '人工停止')
  const { dispatchable, waitingAuthorization, held } = partitionReadyQueue([resumed, unauthorized, authorized])
  assert.deepEqual(dispatchable.map(item => item.key), [authorized.key])
  assert.deepEqual(waitingAuthorization.map(item => item.key), [unauthorized.key])
  assert.deepEqual(held.map(item => item.key), [resumed.key])
})

function planItem(overrides = {}) {
  return {
    key: 'github.com/acme-org/service-alpha#10',
    repoKey: 'github.com/acme-org/service-alpha',
    number: 10,
    title: '计划项',
    included: true,
    executableScope: 'ready',
    dependencies: [],
    queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false },
    ...overrides,
  }
}

function intakeRecord(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-a',
    spaceName: '工作',
    repoKey: 'github.com/acme-org/service-alpha',
    number: 10,
    title: '根单',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    startIntent: { requested: false },
    plan: { version: 1, items: [] },
    ...overrides,
  }
}

test('the shared queue reads saved plan state, excludes blocked items and explains every position', () => {
  const root = planItem({ key: 'github.com/acme-org/service-alpha#10', number: 10, dependencies: [] })
  const first = planItem({ key: 'github.com/acme-org/service-alpha#11', number: 11, dependencies: ['github.com/acme-org/service-alpha#10'], queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 1, unlockCount: 0, resume: false } })
  const blocked = planItem({ key: 'github.com/acme-org/service-alpha#12', number: 12, executableScope: 'takeover-blocked', dependencies: ['github.com/acme-org/service-alpha#10'], queue: { ready: false, readyAt: null, manualPriority: 9, unlockCount: 0, resume: false } })
  const intakes = [
    intakeRecord({ plan: { version: 1, items: [root, first, blocked] } }),
    intakeRecord({ id: 'intake-11', number: 11, title: '首个就绪子单', plan: undefined, queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 1, unlockCount: 0, resume: false } }),
    intakeRecord({ id: 'intake-12', number: 12, title: '被阻塞子单', plan: undefined, queue: { ready: false, readyAt: null, manualPriority: 9, unlockCount: 0, resume: false } }),
    intakeRecord({ id: 'intake-2', spaceId: 'space-b', spaceName: '个人', repoKey: 'github.com/acme-org/beta', number: 3, title: '独立单', plan: undefined, queue: { ready: true, readyAt: '2026-12-20T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: true } }),
  ]
  const ordered = collectReadyQueue(intakes)
  assert.deepEqual(ordered.map(item => item.key), ['github.com/acme-org/service-alpha#11', 'github.com/acme-org/service-alpha#10', 'github.com/acme-org/beta#3'])
  assert.equal(ordered[0].unlockCount, 0)
  assert.equal(ordered[1].unlockCount, 1)
  assert.equal(ordered[2].spaceName, '个人')
  assert.equal(ordered[2].resume, true)
  assert.deepEqual(collectReadyQueue(intakes), ordered)
})

test('hold codes from an upstream source are consumed and unknown codes stay visible', () => {
  assert.equal(holdTextOf('stopped'), '人工停止')
  assert.equal(holdTextOf('scope-revoked'), '范围已撤销')
  assert.equal(holdTextOf('external-blocked'), '外部核实阻塞')
  assert.equal(holdTextOf('future-code'), 'future-code')
  const entries = collectReadyQueue([intakeRecord({ plan: undefined, startIntent: { requested: true }, queue: { ready: true, hold: 'scope-revoked' } })])
  assert.equal(entries.length, 1)
  assert.equal(entries[0].holdReason, '范围已撤销')
  assert.equal(entries[0].startRequested, true)
  assert.deepEqual(partitionReadyQueue(entries).held.map(item => item.dispatchReason), ['范围已撤销'])
})

test('the intake store keeps a ready timestamp and manual priority across repeated takeovers', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = { id: 'space-a', name: '工作' }
  const ref = { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 10, repoKey: 'github.com/acme-org/service-alpha', key: 'github.com/acme-org/service-alpha#10', url: 'https://github.com/acme-org/service-alpha/issues/10' }
  const issue = { url: ref.url, title: '工单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' }
  const first = store.takeOver({ space, ref, issue, sessionId: 'session-1', queue: { ready: true, blockers: [], manualPriority: 4 } })
  const readyAt = first.record.queue.readyAt
  assert.equal(first.record.queue.manualPriority, 4)
  const second = store.takeOver({ space, ref, issue, sessionId: 'session-1', queue: { ready: true, blockers: [], manualPriority: 0 } })
  assert.equal(second.record.queue.readyAt, readyAt)
  assert.equal(second.record.queue.manualPriority, 4)
  const started = store.takeOver({ space, ref, issue, sessionId: 'session-1', startRequested: true, queue: { ready: true, blockers: [] } })
  assert.equal(started.record.startIntent.requested, true)
  assert.equal(started.record.queue.resume, false)
  const resumed = store.takeOver({ space, ref, issue, sessionId: 'session-1', queue: { ready: true, blockers: [], resume: true } })
  assert.equal(resumed.record.queue.resume, true)
})
