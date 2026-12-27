import test from 'node:test'
import assert from 'node:assert/strict'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'

const REPO = 'github.com/acme-org/service-alpha'
const ALPHA = 'github.com/acme-org/service-beta'

function key(repoKey, number) {
  return repoKey + '#' + number
}

function planItem(repoKey, number, overrides = {}) {
  const ticketKey = key(repoKey, number)
  return {
    key: ticketKey,
    repoKey,
    number,
    title: '工单 ' + number,
    included: true,
    executableScope: 'ready',
    dependencies: [],
    dependencyDetails: [],
    queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false },
    iterationKey: ticketKey,
    ...overrides,
  }
}

function record(repoKey, number, overrides = {}) {
  return {
    id: 'intake-' + number + '-' + repoKey,
    spaceId: 'space-a',
    spaceName: '工作',
    repoKey,
    number,
    host: 'github.com',
    owner: repoKey.split('/')[1],
    repo: repoKey.split('/')[2],
    title: '工单 ' + number,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
    activity: [],
    ...overrides,
  }
}

function ownedFixture() {
  const rootA = key(REPO, 100)
  const rootB = key(REPO, 110)
  const childC = key(REPO, 101)
  const childD = key(REPO, 111)
  const childE = key(REPO, 112)
  const records = [
    record(REPO, 100, {
      title: '主单 A',
      parentKey: null,
      plan: { version: 1, items: [
        planItem(REPO, 100, { role: 'root', summary: true, executableScope: 'summary', queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
        planItem(REPO, 101, { iterationKey: rootA, dependencies: [], queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } }),
      ] },
    }),
    record(REPO, 101, { title: '子单 C', parentKey: rootA, directParentKey: rootA, startIntent: { requested: true, requestedAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null } }),
    record(REPO, 110, {
      title: '主单 B',
      parentKey: null,
      plan: { version: 1, items: [
        planItem(REPO, 110, { role: 'root', summary: true, executableScope: 'summary', queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
        // Legacy shared-plan shape: B still mentions C as ready. Q77 says the persisted owner decides.
        planItem(REPO, 101, { iterationKey: rootB, queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } }),
        planItem(REPO, 111, { iterationKey: rootB, queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } }),
        planItem(REPO, 112, { iterationKey: rootB, executableScope: 'takeover-blocked', dependencies: [childC], dependencyDetails: [{ key: childC, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
      ] },
    }),
    record(REPO, 111, { title: '子单 D', parentKey: rootB, directParentKey: rootB }),
    record(REPO, 112, { title: '依赖单 E', parentKey: rootB, directParentKey: rootB }),
  ]
  return { records, rootA, rootB, childC, childD, childE }
}

test('ready queue resolves the persisted owner regardless of record read order and counts dependency reuse once', () => {
  const { records, rootA, rootB, childC, childD } = ownedFixture()
  for (const order of [records, records.slice().reverse(), [records[2], records[0], records[4], records[1], records[3]]]) {
    const queue = collectReadyQueue(order)
    const cEntries = queue.filter(entry => entry.key === childC)
    assert.equal(cEntries.length, 1)
    assert.equal(cEntries[0].iterationKey, rootA)
    assert.equal(cEntries[0].unlockCount, 1, 'E waiting on C counts once for C owner')
    const d = queue.find(entry => entry.key === childD)
    assert.equal(d.iterationKey, rootB)
    const { dispatchable } = partitionReadyQueue(queue)
    assert.equal(dispatchable.filter(entry => entry.key === childC).length, 1)
    assert.equal(dispatchable.some(entry => entry.key === childC && entry.iterationKey === rootB), false)
    assert.equal(dispatchable.some(entry => entry.key === childD), true)
    assert.equal(dispatchable.some(entry => entry.key === 'github.com/acme-org/service-alpha#112'), false)
  }
  assert.deepEqual(collectReadyQueue(records).map(entry => [entry.key, entry.iterationKey, entry.unlockCount]), collectReadyQueue(records.slice().reverse()).map(entry => [entry.key, entry.iterationKey, entry.unlockCount]))
})

test('a conflict gap in a losing plan never becomes ready even if its saved queue said ready', () => {
  const { records, rootA, rootB, childC } = ownedFixture()
  const gapRecord = records.map(item => item.number === 110
    ? { ...item, plan: { version: 1, items: item.plan.items.map(entry => entry.key === childC ? { ...entry, included: false, role: 'gap', executableScope: 'unresolved', queue: { ...entry.queue, ready: false, readyAt: null } } : entry) } }
    : item)
  const queue = collectReadyQueue([gapRecord[2], ...gapRecord.filter((_, index) => index !== 2)])
  assert.deepEqual(queue.filter(entry => entry.key === childC).map(entry => entry.iterationKey), [rootA])
  assert.equal(queue.some(entry => entry.iterationKey === rootB && entry.key === childC), false)
})

test('same issue number under different repositories in different spaces stays separate in the shared queue', () => {
  const alpha = record(REPO, 10, { spaceId: 'space-a', spaceName: '工作', startIntent: { requested: true }, plan: { version: 1, items: [planItem(REPO, 10)] } })
  const beta = record(ALPHA, 10, { spaceId: 'space-b', spaceName: '个人', startIntent: { requested: true }, plan: { version: 1, items: [planItem(ALPHA, 10)] } })
  const queue = collectReadyQueue([alpha, beta])
  assert.deepEqual(queue.map(entry => entry.key).sort(), [key(REPO, 10), key(ALPHA, 10)].sort())
  assert.equal(new Set(queue.map(entry => entry.key)).size, 2)
  assert.deepEqual(queue.map(entry => entry.spaceId).sort(), ['space-a', 'space-b'])
})
