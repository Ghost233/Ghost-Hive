// Unit tests for Ghost-Hive history retention: spaces.json history (T57b / #79)
// and T46b (#61) intake/execution/reminder/inbox history expiry. Isolated temp dirs
// and injected clocks only; no real Hive store, Host or GitHub is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { HISTORY_RETENTION_MS, filterHistoryEvents, isHistoryExpired, sweepHistory } from '../plugin/dsh-ghost-hive/lib/retention.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { buildTaskDetail } from '../plugin/dsh-ghost-hive/lib/task-detail.js'
import { deriveIssueEvents } from '../plugin/dsh-ghost-hive/lib/events.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
const STORE_NOW = new Date('2026-12-21T12:00:00.000Z')
const STORE_DAY_MS = 24 * 60 * 60 * 1000
const storeIsoDaysAgo = days => new Date(STORE_NOW.getTime() - days * STORE_DAY_MS).toISOString()

function tempStoreDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-retention-'))
}

function seedStore(file, history) {
  const initial = openHiveStore(file)
  const space = initial.createSpace({ name: 'Alpha 单仓空间' })
  initial.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-alpha', title: 'service-alpha', path: path.join(path.dirname(file), 'repo') },
    repoFacts: {
      gitRoot: path.join(path.dirname(file), 'repo'),
      repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...doc, history }, null, 2) + '\n')
  return space
}

test('reopen prunes history older than 30 days before first read while keeping bindings, owners and unexpired history', () => {
  const root = tempStoreDir()
  const file = path.join(root, 'spaces.json')
  const space = seedStore(file, [
    { id: 'evt-expired', kind: 'decision', createdAt: storeIsoDaysAgo(31) },
    { id: 'evt-boundary', kind: 'delivery', createdAt: storeIsoDaysAgo(30) },
    { id: 'evt-recent', kind: 'exception', createdAt: storeIsoDaysAgo(5) },
    { id: 'evt-unknown', kind: 'note' },
  ])

  const reopened = openHiveStore(file, { now: () => STORE_NOW })
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk.history.map(item => item.id), ['evt-boundary', 'evt-recent', 'evt-unknown'])
  assert.deepEqual(reopened.listHistory().map(item => item.id), ['evt-boundary', 'evt-recent', 'evt-unknown'])
  assert.equal(reopened.getSpace(space.id).repo.owner.role, 'repo-owner')
  assert.equal(reopened.getSpace(space.id).repo.workspaceId, 'ws-alpha')
  fs.rmSync(root, { recursive: true, force: true })
})
test('legacy spaces.json without history reopens byte-identical without a rewrite', () => {
  const root = tempStoreDir()
  const file = path.join(root, 'spaces.json')
  const legacy = JSON.stringify({ version: 1, spaces: [{ id: 'space-legacy', name: 'Legacy', multiRepoMode: false, createdAt: storeIsoDaysAgo(60), updatedAt: storeIsoDaysAgo(60), repo: null }] }) + '\n'
  fs.writeFileSync(file, legacy)
  const store = openHiveStore(file, { now: () => STORE_NOW })
  assert.deepEqual(store.listHistory(), [])
  assert.equal(fs.readFileSync(file, 'utf8'), legacy)
  fs.rmSync(root, { recursive: true, force: true })
})

test('listHistory filters newly expired entries while running and clearAll resets memory and disk only for Hive data', () => {
  const root = tempStoreDir()
  const file = path.join(root, 'spaces.json')
  const externalDir = path.join(root, 'sessions')
  fs.mkdirSync(externalDir)
  fs.writeFileSync(path.join(externalDir, 'native-session.json'), '{"keep":true}\n')
  let clock = STORE_NOW.getTime()
  const space = seedStore(file, [{ id: 'evt-live', kind: 'progress', createdAt: new Date(clock).toISOString() }])
  const store = openHiveStore(file, { now: () => new Date(clock) })
  assert.equal(store.listHistory().length, 1)
  clock += 31 * STORE_DAY_MS
  assert.deepEqual(store.listHistory(), [])
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).history.length, 0)

  store.clearAll()
  assert.deepEqual(store.listSpaces(), [])
  assert.equal(store.getSpace(space.id), undefined)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, spaces: [] })
  assert.equal(fs.readFileSync(path.join(externalDir, 'native-session.json'), 'utf8'), '{"keep":true}\n')
  fs.rmSync(root, { recursive: true, force: true })
})

test('unparseable or null history timestamps never expire at open or on live read', () => {
  const root = tempStoreDir()
  const file = path.join(root, 'spaces.json')
  seedStore(file, [
    { id: 'evt-bad-date', kind: 'note', createdAt: 'not-a-timestamp' },
    { id: 'evt-null-date', kind: 'note', occurredAt: null },
    { id: 'evt-old', kind: 'note', createdAt: storeIsoDaysAgo(31) },
  ])
  const reopened = openHiveStore(file, { now: () => STORE_NOW })
  assert.deepEqual(reopened.listHistory().map(item => item.id), ['evt-bad-date', 'evt-null-date'])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).history.map(item => item.id), ['evt-bad-date', 'evt-null-date'])
  fs.rmSync(root, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2027-01-31T00:00:00.000Z')
const at = days => new Date(NOW - days * DAY).toISOString()
const ALPHA = 'github.com/acme-org/service-alpha'
const tempRoots = []
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-retention-'))
  tempRoots.push(dir)
  return dir
}
test.after(() => { for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true }) })

function intakeRecord({ number = 18, activity = [] } = {}) {
  return {
    id: 'intake-' + number, spaceId: 'space-alpha', spaceName: 'Alpha 空间', mainSessionId: 'session-manager',
    repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number,
    url: 'https://github.com/acme-org/service-alpha/issues/' + number, title: '示例工单 ' + number,
    issueState: 'OPEN', issueUpdatedAt: at(60), issueClosedAt: null, parentKey: null, bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: at(45), sessionId: 'session-manager', model: null },
    startIntent: { requested: true, requestedAt: at(45), sessionId: 'session-manager', model: null },
    plan: { version: 1, items: [{ key: ALPHA + '#' + number, included: true, executableScope: 'ready' }] },
    queue: { ready: true, readyAt: at(45), blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    activity, createdAt: at(45), updatedAt: at(1),
  }
}
function executionRecord() {
  return {
    id: 'execution-18', spaceId: 'space-alpha', repoKey: ALPHA, number: 18, issueKey: ALPHA + '#18',
    dispatchId: 'hive-dispatch-18', sessionId: 'session-exec', originalSessionId: 'session-exec',
    sessions: [{ sessionId: 'session-exec', openedAt: at(45), reason: 'initial', replaces: null, verifiedAt: at(45), workspaceId: 'ws-alpha' }],
    autoResendBlocked: false, status: 'settled', updatedAt: at(1),
    seats: [
      { id: 'seat-old', slotId: 'slot-old', status: 'released', deliveryId: 'delivery-old', acquiredAt: at(50), releasedAt: at(45), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: null },
      { id: 'seat-latest', slotId: 'slot-latest', status: 'released', deliveryId: 'delivery-latest', acquiredAt: at(32), releasedAt: at(31), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: { proof: 'native-quiescence' } },
    ],
    deliveries: [
      { id: 'delivery-old', sessionId: 'session-exec', requestedAt: at(50), acceptedAt: at(50), userSeq: 1, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null },
      { id: 'delivery-latest', sessionId: 'session-exec', requestedAt: at(32), acceptedAt: at(32), userSeq: 10, turn: 2, endSeq: 20, endKind: 'completed', status: 'observed', error: null },
      { id: 'delivery-unknown', sessionId: 'session-exec', requestedAt: at(45), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' },
    ],
  }
}

test('horizon: day 1/29 kept, day 30 boundary kept, day 31/45 expired; unknown timestamps never expire', () => {
  assert.equal(HISTORY_RETENTION_MS, 30 * DAY)
  assert.equal(isHistoryExpired(at(1), NOW), false)
  assert.equal(isHistoryExpired(at(29), NOW), false)
  assert.equal(isHistoryExpired(at(30), NOW), false) // 「超过」30 天才过期
  assert.equal(isHistoryExpired(at(31), NOW), true)
  assert.equal(isHistoryExpired(at(45), NOW), true)
  assert.equal(isHistoryExpired(null, NOW), false)
  assert.equal(isHistoryExpired('not-a-time', NOW), false)
  const events = [{ id: 'old', at: at(31) }, { id: 'new', at: at(1) }, { id: 'unknown', at: null }]
  assert.deepEqual(filterHistoryEvents(events, NOW).map(event => event.id), ['new', 'unknown'])
})

test('inbox and task detail reads stop returning expired history while the task itself remains current', () => {
  const record = intakeRecord({ activity: [
    { type: 'takeover', at: at(45), sessionId: 'session-manager' },
    { type: 'start-requested', at: at(45), sessionId: 'session-manager' },
    { type: 'progress-query', at: at(31), sessionId: 'session-manager' },
    { type: 'progress-query', at: at(1), sessionId: 'session-manager' },
  ] })
  const execution = executionRecord()
  const snapshot = buildInboxSnapshot({ intakes: [record], executions: [execution], reminderLedger: null, nowMs: NOW })
  const types = snapshot.events.map(event => event.type)
  assert.ok(!types.includes('takeover'))
  assert.ok(!types.includes('start-requested'))
  assert.equal(types.filter(type => type === 'progress-query').length, 1)
  // 保留的当前席位/回执仍在存储中，但其 31+ 天前的事件同样不重新投影。
  assert.ok(!types.includes('delivery-observed'))
  assert.ok(!types.includes('seat-released'))
  assert.equal(snapshot.filters.all, snapshot.events.length)
  // 当前任务仍由记录本身展示：读取过滤不删除接管记录、计划或待办状态。
  const detail = buildTaskDetail({ record, intakes: [record], executions: [execution], nowMs: NOW })
  assert.equal(detail.key, ALPHA + '#18')
  assert.equal(detail.plan.items.length, 1)
  assert.ok(detail.flow.every(entry => !isHistoryExpired(entry.at, NOW)))
})

test('intake physical cleanup drops only expired activity and keeps pending task state', () => {
  const dir = tempDir()
  const file = path.join(dir, 'intakes.json')
  const space = { id: 'space-alpha', name: 'Alpha 空间' }
  const store = openIntakeStore(file)
  store.takeOver({
    space, ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
    issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '待办工单', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: at(45), closedAt: null },
    sessionId: 'session-manager', startRequested: true, queue: { ready: true },
  })
  store.takeOver({
    space, ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 19, key: ALPHA + '#19' },
    issue: { url: 'https://github.com/acme-org/service-alpha/issues/19', title: '未开工待办', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: at(45), closedAt: null },
    sessionId: 'session-manager', startRequested: false, claimMainSession: false,
  })
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.intakes[0].activity = [
    { type: 'takeover', at: at(45), sessionId: 'session-manager' },
    { type: 'start-requested', at: at(45), sessionId: 'session-manager' },
    { type: 'progress-query', at: at(31), sessionId: 'session-manager' },
    { type: 'progress-query', at: at(1), sessionId: 'session-manager' },
  ]
  raw.intakes[0].updatedAt = at(1) // 后续聚合/进度更新不延长旧条目的寿命
  raw.intakes[1].activity = [{ type: 'takeover', at: at(31), sessionId: 'session-manager' }]
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n')
  const reopened = openIntakeStore(file)
  const result = reopened.pruneHistory({ nowMs: NOW })
  assert.deepEqual(result, { removed: 4 })
  const records = reopened.listTakeovers()
  assert.equal(records.length, 2, '待办记录不被删除')
  assert.deepEqual(records[0].activity.map(entry => entry.at), [at(1)])
  assert.equal(records[0].startIntent.requested, true, '授权状态保留')
  assert.equal(records[0].mainSessionId, 'session-manager', '主会话登记保留')
  assert.equal(records[0].queue.ready, true, '队列状态保留')
  assert.equal(records[0].takeover.state, 'taken-over')
  assert.equal(records[1].startIntent.requested, false, '未开工待办不被自动授权')
  assert.deepEqual(reopened.pruneHistory({ nowMs: NOW }), { removed: 0 }, '幂等')
})

test('execution physical cleanup keeps replay facts (held/latest seat, blocking receipts, bound delivery) and drops settled flow', () => {
  const dir = tempDir()
  const file = path.join(dir, 'executions.json')
  const store = openExecutionStore(file)
  const space = { id: 'space-alpha', name: 'Alpha 空间' }
  const intake = { repoKey: ALPHA, number: 18 }
  const acquired = store.acquireSeat({ space, intake, slot: { status: 'granted', slotId: 'slot-1', issueKey: ALPHA + '#18', spaceId: space.id, resources: [] } })
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const record = raw.executions[0]
  Object.assign(record, executionRecord())
  record.id = acquired.record.id
  record.dispatchId = acquired.record.dispatchId
  record.sessions = acquired.record.sessions
  record.sessionId = acquired.record.sessionId
  record.originalSessionId = acquired.record.originalSessionId
  record.seats[1].releasedAt = at(29)
  record.seats.push({ id: 'seat-held', slotId: 'slot-held', status: 'held', deliveryId: 'delivery-held', acquiredAt: at(10), releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null })
  record.deliveries.push({ id: 'delivery-held', sessionId: 'session-exec', requestedAt: at(10), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'requested', error: null })
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n')
  const reopened = openExecutionStore(file)
  const blockedBefore = reopened.getById(record.id).deliveries.some(delivery => delivery.status === 'unknown')
  const result = reopened.pruneHistory({ nowMs: NOW })
  assert.equal(result.seats, 1)
  assert.equal(result.deliveries, 1)
  const after = reopened.getById(record.id)
  assert.equal(after.seats.length, 2)
  assert.equal(after.seats.at(-1).status, 'held', 'held 席位保留')
  assert.equal(after.seats[0].id, 'seat-latest', '最新停稳席位与证明保留')
  assert.deepEqual(after.deliveries.map(delivery => delivery.id).sort(), ['delivery-held', 'delivery-latest', 'delivery-unknown'])
  assert.equal(blockedBefore, true)
  assert.equal(after.deliveries.some(delivery => delivery.status === 'unknown'), true, '未知写防重身份不当作普通流水')
  assert.equal(after.sessionId, record.sessionId, '原生会话谱系保留')
  assert.equal(after.status, record.status, '不改变任务状态（不自动关闭/恢复）')
  assert.deepEqual(reopened.pruneHistory({ nowMs: NOW }), { seats: 0, deliveries: 0 })
})

test('reminder ledger expires from event time (old rows fall back to firstAlertAt; delivery updates do not extend) and keeps a sealed send', () => {
  const dir = tempDir()
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify({ version: 1, reminders: {
    old_delivered: { id: 'old_delivered', status: 'delivered', firstAlertAt: at(45), deliveredAt: at(1), updatedAt: at(1) },
    old_pending: { id: 'old_pending', status: 'pending', firstAlertAt: at(31), updatedAt: at(1) },
    old_sending: { id: 'old_sending', status: 'sending', firstAlertAt: at(45), updatedAt: at(45) },
    recent: { id: 'recent', status: 'delivered', firstAlertAt: at(1), deliveredAt: at(1), updatedAt: at(1) },
    null_event: { id: 'null_event', status: 'delivered', firstAlertAt: at(45), eventAt: null, updatedAt: at(1) },
    recent_event_old_alert: { id: 'recent_event_old_alert', status: 'delivered', firstAlertAt: at(45), eventAt: at(1), updatedAt: at(45) },
  } }, null, 2) + '\n')
  const service = createReminderService({ ctx: {}, stateDir: dir, intakeStore: { listTakeovers: () => [] }, executionStore: { list: () => [] } })
  assert.deepEqual(service.pruneHistory({ nowMs: NOW }), { removed: 2 })
  assert.deepEqual([...service.ledger().keys()].sort(), ['null_event', 'old_sending', 'recent', 'recent_event_old_alert'])
  service.dispose()
})

test('sweepHistory is one idempotent pass over the open stores', () => {
  const dir = tempDir()
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const reminders = { pruneHistory: ({ nowMs }) => ({ removed: nowMs === NOW ? 0 : 0 }) }
  assert.deepEqual(sweepHistory({ intakeStore, executionStore, reminders }, { nowMs: NOW }), { intakeActivity: 0, seats: 0, deliveries: 0, reminders: 0 })
})

test('pruning an older activity keeps the remaining event id, its reminder seal and later appends never reuse deleted ids', async () => {
  const dir = tempDir()
  const file = path.join(dir, 'intakes.json')
  const space = { id: 'space-alpha', name: 'Alpha 空间' }
  const store = openIntakeStore(file)
  store.takeOver({
    space, ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
    issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: at(45), closedAt: null },
    sessionId: 'session-manager', startRequested: true,
  })
  // 旧版本数据：活动条目没有 id，身份就是当时的下标。
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.intakes[0].activity = [
    { type: 'takeover', at: at(45), sessionId: 'session-manager' },
    { type: 'start-requested', at: at(1), sessionId: 'session-manager' },
  ]
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n')
  let reopened = openIntakeStore(file)
  const recentBefore = deriveIssueEvents(reopened.listTakeovers()[0]).find(event => event.type === 'start-requested')
  assert.equal(recentBefore.id, ALPHA + '#18/activity/1')
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify({ version: 1, reminders: {
    [recentBefore.id]: { id: recentBefore.id, eventId: recentBefore.id, status: 'delivered', firstAlertAt: at(1), deliveredAt: at(1), updatedAt: at(1) },
  } }, null, 2) + '\n')
  assert.deepEqual(reopened.pruneHistory({ nowMs: NOW }), { removed: 1 })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).intakes[0].activity[0].id, '1', '裁剪前的身份与删除同一次保存')
  const recentAfter = deriveIssueEvents(reopened.listTakeovers()[0]).find(event => event.type === 'start-requested')
  assert.equal(recentAfter.id, recentBefore.id, '前置事件被裁掉后 id 不变')
  reopened.recordProgressQuery({ ref: { repoKey: ALPHA, number: 18 }, sessionId: 'session-manager' })
  const appended = reopened.listTakeovers()[0].activity.at(-1)
  assert.match(appended.id, /^e-/)
  assert.notEqual(appended.id, '0')
  assert.notEqual(appended.id, '1')
  reopened = openIntakeStore(file)
  const injected = []
  const ctx = { get: name => name === 'agents'
    ? { get: () => ({ inject: message => injected.push(message) }) }
    : name === 'workspaceRegistry'
      ? { list: () => [{ id: 'ws-alpha', sessionIds: ['session-manager'] }] }
      : null }
  const spaceStore = { getSpace: () => ({ id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }) }
  const service = createReminderService({ ctx, stateDir: dir, intakeStore: reopened, executionStore: openExecutionStore(path.join(dir, 'executions.json')), store: spaceStore })
  await service.scan()
  assert.equal(injected.length, 0, '重启后同一提醒封条不重复发送')
  assert.ok(service.ledger().has(recentBefore.id))
  service.dispose()
})

test('action lane keeps currently unresolved work after its history expires', () => {
  const record = intakeRecord({ activity: [{ type: 'takeover', at: at(45), sessionId: 'session-manager' }] })
  const execution = {
    ...executionRecord(),
    status: 'waiting-input',
    updatedAt: at(45),
    seats: [{ id: 'seat-waiting', slotId: 'slot-w', status: 'held', deliveryId: 'delivery-unknown', acquiredAt: at(45), releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }],
    deliveries: [{ id: 'delivery-unknown', sessionId: 'session-exec', requestedAt: at(45), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' }],
  }
  const snapshot = buildInboxSnapshot({ intakes: [record], executions: [execution], nowMs: NOW })
  assert.equal(snapshot.events.length, 0, '过期历史仍不出现在全部动态')
  assert.deepEqual(snapshot.pending.map(item => item.id).sort(), [ALPHA + '#18/delivery/delivery-unknown', ALPHA + '#18/seat/seat-waiting/held'].sort())
  assert.ok(snapshot.pending.every(item => item.current === true))
  assert.ok(snapshot.pending.every(item => item.at === at(45)), '保留原始证据时间，不伪造今天')
  assert.equal(snapshot.filters.all, 0)
  assert.equal(snapshot.filters.action, snapshot.pending.length)
  assert.ok(snapshot.pending.every(item => item.reminder === undefined), '待办投影不携带旧提醒，不触发重发')
  // 只在待处理筛选里去重；仍显示为重大变化的席位不能掩盖一个待答事项。
  const recent = { ...execution, updatedAt: at(1), seats: [{ ...execution.seats[0], acquiredAt: at(1) }], deliveries: [{ ...execution.deliveries[0], requestedAt: at(1) }] }
  const recentSnapshot = buildInboxSnapshot({ intakes: [record], executions: [recent], nowMs: NOW })
  assert.equal(recentSnapshot.filters.action, 2)
  assert.deepEqual(recentSnapshot.pending.map(item => item.id), [ALPHA + '#18/seat/seat-waiting/held'])
})

test('reminder scan creates no new alert for expired history', async () => {
  const dir = tempDir()
  const file = path.join(dir, 'intakes.json')
  const space = { id: 'space-alpha', name: 'Alpha 空间' }
  const realAt = days => new Date(Date.now() - days * DAY).toISOString()
  const store = openIntakeStore(file)
  store.takeOver({
    space, ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
    issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '旧工单', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: realAt(45), closedAt: null },
    sessionId: 'session-manager', startRequested: true,
  })
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.intakes[0].activity = [
    { type: 'takeover', at: realAt(45), sessionId: 'session-manager' },
    { type: 'start-requested', at: realAt(45), sessionId: 'session-manager' },
  ]
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n')
  const reopened = openIntakeStore(file)
  const injected = []
  const ctx = { get: name => name === 'agents'
    ? { get: () => ({ inject: message => injected.push(message) }) }
    : name === 'workspaceRegistry'
      ? { list: () => [{ id: 'ws-alpha', sessionIds: ['session-manager'] }] }
      : null }
  const spaceStore = { getSpace: () => ({ id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }) }
  const service = createReminderService({ ctx, stateDir: dir, intakeStore: reopened, executionStore: openExecutionStore(path.join(dir, 'executions.json')), store: spaceStore })
  await service.scan()
  assert.equal(injected.length, 0)
  assert.equal(service.ledger().size, 0)
  service.dispose()
})
