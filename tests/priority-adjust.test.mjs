import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'

const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-priority-test-'))
}

function ref(repoKey, repo, number) {
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
}

function issueOf(target, title) {
  return { url: target.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' }
}

function planItem(target, overrides = {}) {
  return {
    key: target.key, repoKey: target.repoKey, number: target.number, title: '工单 ' + target.number,
    included: true, executableScope: 'ready', dependencies: [], dependencyDetails: [],
    queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false },
    ...overrides,
  }
}

// Two spaces share one intake ledger: alpha holds a parent plan (one ready root, one
// ready child, two dependency-blocked children, one unauthorized ready single), beta
// holds the same issue numbers under a different repository key.
function seed(store) {
  const spaceA = { id: 'space-work', name: '工作' }
  const spaceB = { id: 'space-personal', name: '个人' }
  const a10 = ref(ALPHA, 'service-alpha', 10)
  const a11 = ref(ALPHA, 'service-alpha', 11)
  const a12 = ref(ALPHA, 'service-alpha', 12)
  const a9 = ref(ALPHA, 'service-alpha', 9)
  const a13 = ref(ALPHA, 'service-alpha', 13)
  const b10 = ref(BETA, 'service-beta', 10)
  const plan = { version: 1, items: [
    planItem(a10),
    planItem(a11, { dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'ready' }], queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 1, unlockCount: 0, resume: false } }),
    planItem(a12, { executableScope: 'takeover-blocked', dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
    planItem(a9, { executableScope: 'takeover-blocked', dependencies: [a10.key], dependencyDetails: [{ key: a10.key, status: 'waiting' }], queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } }),
  ] }
  store.takeOverPlan({
    space: spaceA, rootRef: a10, rootIssue: issueOf(a10, '根单'), plan, sessionId: 'session-work', startRequested: true,
    included: plan.items.map(item => {
      const target = [a10, a11, a12, a9].find(candidate => candidate.key === item.key)
      return { item, ref: target, issue: issueOf(target, item.title) }
    }),
  })
  store.takeOver({ space: spaceA, ref: a13, issue: issueOf(a13, '未授权新单'), sessionId: 'session-work', queue: { ready: true, blockers: [], manualPriority: 0 } })
  store.takeOver({ space: spaceB, ref: b10, issue: issueOf(b10, '同号个人单'), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0, resume: true } })
  return { a10, a11, a12, a9, a13, b10 }
}

function queueKeys(intakes) {
  return partitionReadyQueue(collectReadyQueue(intakes)).dispatchable.map(entry => entry.key)
}

test('adjusting manual priority reorders only via the existing criteria and keeps every other priority', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  seed(store)
  const before = store.listTakeovers()
  assert.deepEqual(queueKeys(before), [ALPHA + '#11', ALPHA + '#10', BETA + '#10'])

  const result = store.setManualPriority({ repoKey: ALPHA, number: 10, priority: 5, sessionId: 'session-ui' })
  assert.equal(result.previous, 0)
  assert.equal(result.manualPriority, 5)

  const after = store.listTakeovers()
  // New order verified against the same criteria chain: manual priority first.
  assert.deepEqual(queueKeys(after), [ALPHA + '#10', ALPHA + '#11', BETA + '#10'])
  const ordered = collectReadyQueue(after)
  assert.equal(ordered[0].reason.criterion, 'head')
  assert.equal(ordered[1].reason.criterion, 'manualPriority')
  assert.match(ordered[1].reason.text, /5 高于 1/)
  // Every other record is byte-identical.
  const changed = after.filter((record, index) => JSON.stringify(record) !== JSON.stringify(before[index]))
  assert.equal(changed.length, 1)
  assert.equal(changed[0].repoKey + '#' + changed[0].number, ALPHA + '#10')
  // Other manual priorities and queue eligibility are preserved.
  assert.equal(after.find(r => r.repoKey === ALPHA && r.number === 11).queue.manualPriority, 1)
  assert.equal(after.find(r => r.repoKey === BETA && r.number === 10).queue.manualPriority, 0)
  assert.equal(after.find(r => r.repoKey === ALPHA && r.number === 13).startIntent.requested, false)
  // The unauthorized ready issue stays in its own partition and never becomes dispatchable.
  assert.deepEqual(partitionReadyQueue(collectReadyQueue(after)).waitingAuthorization.map(entry => entry.key), [ALPHA + '#13'])
})

test('same-number issues in other repositories are isolated and stay untouched', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  seed(store)
  store.setManualPriority({ repoKey: ALPHA, number: 10, priority: 8, sessionId: 'session-ui' })
  const beta = store.getTakeover({ repoKey: BETA, number: 10 })
  assert.equal(beta.queue.manualPriority, 0)
  assert.equal(beta.queue.resume, true)
})

test('a dependency-blocked task never enters the queue no matter how high the priority', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  seed(store)
  const baseline = queueKeys(store.listTakeovers())
  const result = store.setManualPriority({ repoKey: ALPHA, number: 12, priority: 99, sessionId: 'session-ui' })
  assert.equal(result.manualPriority, 99)
  const after = store.listTakeovers()
  const blocked = after.find(r => r.repoKey === ALPHA && r.number === 12)
  assert.equal(blocked.queue.manualPriority, 99)
  assert.equal(blocked.queue.ready, false)
  assert.equal(blocked.startIntent.requested, true)
  // Boosting the blocked task changed nothing about queue membership or order.
  assert.deepEqual(queueKeys(after), baseline)
  assert.ok(!queueKeys(after).includes(ALPHA + '#12'))
})

test('the adjustment appends one audit activity and never fabricates start intent', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  seed(store)
  const before = store.getTakeover({ repoKey: ALPHA, number: 10 })
  const activityBefore = before.activity.length
  store.setManualPriority({ repoKey: ALPHA, number: 10, priority: 3, sessionId: 'session-ui', model: { model: 'mock-echo' } })
  const record = store.getTakeover({ repoKey: ALPHA, number: 10 })
  assert.equal(record.activity.length, activityBefore + 1)
  const last = record.activity.at(-1)
  assert.equal(last.type, 'priority-adjusted')
  assert.equal(last.from, 0)
  assert.equal(last.to, 3)
  assert.equal(last.sessionId, 'session-ui')
  assert.equal(record.startIntent.requested, true)
  assert.equal(record.startIntent.requestedAt, before.startIntent.requestedAt)
  // Repeating with the same value stays idempotent in effect.
  store.setManualPriority({ repoKey: ALPHA, number: 10, priority: 3, sessionId: 'session-ui' })
  assert.equal(store.getTakeover({ repoKey: ALPHA, number: 10 }).queue.manualPriority, 3)
})

test('invalid references and priorities are rejected without touching the ledger', () => {
  const dir = tempDir()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  seed(store)
  const snapshot = JSON.stringify(store.listTakeovers())
  assert.throws(() => store.setManualPriority({ repoKey: ALPHA, number: 10, priority: Number.NaN }), /有限数字/)
  assert.throws(() => store.setManualPriority({ repoKey: ALPHA, number: 10, priority: 'high' }), /有限数字/)
  assert.throws(() => store.setManualPriority({ repoKey: ALPHA, number: 999, priority: 1 }), /尚未被 Hive 接管/)
  assert.throws(() => store.setManualPriority({ repoKey: '', number: 10, priority: 1 }), /完整仓库键/)
  assert.equal(JSON.stringify(store.listTakeovers()), snapshot)
})
