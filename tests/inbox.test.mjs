// Unit tests for Ghost-Hive T45: shared event derivation, inbox projection and
// proactive reminder service (Q41,73-76).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deriveIssueEvents, majorFactsOf, REMINDER_LANES } from '../plugin/dsh-ghost-hive/lib/events.js'
import { buildInboxSnapshot, buildDeliveryInbox } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { parseRepoDeliveryFields } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import { buildTaskDetail } from '../plugin/dsh-ghost-hive/lib/task-detail.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'

const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

// 可信总管主会话夹具：#55 规则 = 同一空间唯一已登记主会话，且仍在该空间所属工作区内。
function managerFixtures({ spaceId = 'space-alpha', mainSessionId = 'session-manager', workspaceId = 'ws-alpha', extraIntakes = [] } = {}) {
  const space = { id: spaceId, name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId } }
  return {
    store: { getSpace: id => (id === spaceId ? space : undefined) },
    workspaceRegistry: { list: () => [{ id: workspaceId, sessionIds: [mainSessionId] }] },
    extraIntakes,
  }
}

function intakeRecord({ repoKey = ALPHA, number = 18, spaceId = 'space-alpha', closed = false } = {}) {
  return {
    id: 'intake-' + number,
    spaceId,
    spaceName: 'Alpha 空间',
    mainSessionId: 'session-manager',
    repoKey,
    host: 'github.com',
    owner: 'acme-org',
    repo: repoKey.split('/').pop(),
    number,
    url: 'https://github.com/acme-org/service-alpha/issues/' + number,
    title: '示例工单 ' + number,
    issueState: closed ? 'CLOSED' : 'OPEN',
    issueUpdatedAt: '2026-12-21T12:00:00.000Z',
    issueClosedAt: closed ? '2026-12-21T11:00:00.000Z' : null,
    parentKey: null,
    bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T01:00:00.000Z', sessionId: 'session-manager', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T02:00:00.000Z', sessionId: 'session-manager', model: null },
    activity: [
      { type: 'takeover', at: '2026-12-21T01:00:00.000Z', sessionId: 'session-manager' },
      { type: 'start-requested', at: '2026-12-21T02:00:00.000Z', sessionId: 'session-manager' },
      { type: 'progress-query', at: '2026-12-21T03:00:00.000Z', sessionId: 'session-manager', recheck: { checked: 1, ready: 1, waiting: 0, unknown: 0 } },
    ],
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T03:00:00.000Z',
  }
}

function executionRecord({ repoKey = ALPHA, number = 18, spaceId = 'space-alpha', blocked = false } = {}) {
  return {
    id: 'execution-' + number,
    spaceId,
    repoKey,
    number,
    issueKey: repoKey + '#' + number,
    sessionId: 'session-exec',
    autoResendBlocked: blocked,
    updatedAt: '2026-12-21T08:00:00.000Z',
    seats: [
      { id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'hive-backfill-18-1-0', acquiredAt: '2026-12-21T04:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null },
      { id: 'seat-2', slotId: 'slot-2', status: 'released', deliveryId: 'hive-backfill-18-2-1', acquiredAt: '2026-12-21T05:00:00.000Z', releasedAt: '2026-12-21T09:00:00.000Z', releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 2, evidence: { attempt: 1 } },
    ],
    deliveries: [
      { id: 'hive-backfill-18-2-1', sessionId: 'session-exec', requestedAt: '2026-12-21T05:00:00.000Z', acceptedAt: '2026-12-21T05:01:00.000Z', userSeq: 12, turn: 1, endSeq: 40, endKind: 'completed', status: 'observed', error: null },
      { id: 'hive-dispatch-18-retry', sessionId: 'session-exec', requestedAt: '2026-12-21T06:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' },
    ],
  }
}

test('deriveIssueEvents maps intake activity, issue state and native receipts with stable ids and lanes', () => {
  const events = deriveIssueEvents(intakeRecord(), executionRecord())
  const byType = type => events.filter(event => event.type === type)
  assert.equal(byType('takeover').length, 1)
  assert.equal(byType('takeover')[0].lane, 'activity')
  assert.equal(byType('progress-query')[0].recheck.ready, 1)
  assert.equal(byType('start-requested')[0].lane, 'major')
  assert.equal(byType('seat-held').length, 2)
  assert.equal(byType('seat-released').length, 1)
  assert.equal(byType('seat-released')[0].lane, 'delivery')
  assert.equal(byType('delivery-observed')[0].lane, 'delivery')
  assert.equal(byType('delivery-unknown')[0].lane, 'action')
  assert.equal(byType('release-duplicate')[0].lane, 'system')
  assert.equal(byType('release-duplicate')[0].count, 2)
  // 稳定 id：同一记录重复推导得到同一组 id
  const again = deriveIssueEvents(intakeRecord(), executionRecord())
  assert.deepEqual(again.map(event => event.id).sort(), events.map(event => event.id).sort())
})

test('issue-closed events persist for resolved issues and stay out of routine lanes', () => {
  const events = deriveIssueEvents(intakeRecord({ closed: true }))
  const closed = events.find(event => event.type === 'issue-closed')
  assert.equal(closed.lane, 'major')
  assert.equal(closed.at, '2026-12-21T11:00:00.000Z')
  assert.equal(closed.evidence.closedAt, '2026-12-21T11:00:00.000Z')
})

test('majorFactsOf returns 原预期/变化/行动/证据 for major and action lanes only', () => {
  const events = deriveIssueEvents(intakeRecord(), executionRecord())
  for (const event of events) {
    const facts = majorFactsOf(event)
    if (event.lane === 'major' || event.lane === 'action') {
      assert.ok(facts, event.type + ' should carry major facts')
      assert.ok(facts.expectation && facts.change && facts.action, event.type)
      assert.ok(Array.isArray(facts.evidence) && facts.evidence.length > 0, event.type + ' evidence')
    } else {
      assert.equal(facts, null, event.type)
    }
  }
  const start = events.find(event => event.type === 'start-requested')
  assert.ok(start.major ?? majorFactsOf(start))
})

test('inbox snapshot: five filters read the same events, default order is reverse chronological', () => {
  const intakes = [intakeRecord(), intakeRecord({ repoKey: BETA, number: 18, spaceId: 'space-beta' })]
  const executions = [executionRecord()]
  const snapshot = buildInboxSnapshot({ intakes, executions, reminderLedger: null })
  assert.equal(snapshot.filters.all, snapshot.events.length)
  const laneSum = snapshot.filters.action + snapshot.filters.major + snapshot.filters.delivery + snapshot.filters.system + snapshot.events.filter(e => e.lane === 'activity').length
  assert.equal(laneSum, snapshot.filters.all)
  const ats = snapshot.events.map(event => event.at ?? '')
  const sorted = [...ats].sort((a, b) => String(b).localeCompare(String(a)))
  assert.deepEqual(ats, sorted)
  // 跨空间同号不串：beta 记录产生自己的事件，不带 alpha 的执行事件
  const betaEvents = snapshot.events.filter(event => event.repoKey === BETA)
  assert.ok(betaEvents.length > 0)
  assert.ok(betaEvents.every(event => event.issueKey === BETA + '#18' && event.spaceId === 'space-beta'))
  assert.ok(betaEvents.every(event => event.type !== 'seat-held'))
})

test('reminder lanes exclude routine dynamics (普通进展不打扰)', () => {
  assert.equal(REMINDER_LANES.has('activity'), false)
  const events = deriveIssueEvents(intakeRecord())
  const routine = events.filter(event => event.lane === 'activity').map(event => event.type)
  assert.deepEqual(routine.sort(), ['progress-query', 'takeover'])
})

test('reminder service delivers major/action reminders via non-waking agent.inject and never duplicates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    intakeStore.takeOver({
      space: { id: 'space-alpha', name: 'Alpha 空间' },
      ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单 18', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
      sessionId: 'session-manager', startRequested: true,
    })
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const injected = []
    const fakeAgent = { inject: message => injected.push(message) }
    const fixtures = managerFixtures()
    const ctx = { get: name => (name === 'agents' ? { get: () => fakeAgent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : null) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store })
    await service.scan()
    assert.equal(injected.length, 1, 'only start-requested reminds for a plain takeover+start')
    const text = injected[0].content.map(block => block.text).join('')
    assert.ok(text.startsWith('[HIVE-REMINDER] '))
    assert.ok(text.includes('start-requested'))
    const ledger = service.ledger()
    assert.equal(ledger.size, 1)
    assert.equal([...ledger.values()][0].status, 'delivered')
    assert.ok([...ledger.values()][0].firstAlertAt)
    await service.scan()
    assert.equal(injected.length, 1, 'second scan must not re-deliver')
    // 持久化：新服务实例读到同一台账
    const reloaded = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store })
    await reloaded.scan()
    assert.equal(injected.length, 1)
    assert.equal(reloaded.summary().delivered, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('reminder service records unavailable when the manager session has no live agent, unsupported without native services', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    intakeStore.takeOver({
      space: { id: 'space-alpha', name: 'Alpha 空间' },
      ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单 18', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
      sessionId: 'session-manager', startRequested: true,
    })
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const noAgentFixtures = managerFixtures()
    const noAgent = createReminderService({ ctx: { get: name => (name === 'agents' ? { get: () => undefined } : name === 'workspaceRegistry' ? noAgentFixtures.workspaceRegistry : { resolveAgent: async () => null }) }, stateDir: root, intakeStore, executionStore, store: noAgentFixtures.store })
    await noAgent.scan()
    assert.equal([...noAgent.ledger().values()][0].status, 'unavailable')
    // 无原生服务（也无可信工作区）→ unavailable，绝不猜测目标会话。
    const noNative = createReminderService({ ctx: { get: () => undefined }, stateDir: path.join(root, 'none'), intakeStore, executionStore, store: noAgentFixtures.store })
    await noNative.scan()
    assert.equal([...noNative.ledger().values()][0].status, 'unavailable')
    // 可信总管可解析但宿主没有通知通道 → unsupported。
    const noChannelFixtures = managerFixtures()
    const noChannel = createReminderService({ ctx: { get: name => (name === 'workspaceRegistry' ? noChannelFixtures.workspaceRegistry : undefined) }, stateDir: path.join(root, 'no-channel'), intakeStore, executionStore, store: noChannelFixtures.store })
    await noChannel.scan()
    assert.equal([...noChannel.ledger().values()][0].status, 'unsupported')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('reminders never interrupt a running turn: mid-turn delivery defers to a quiet moment', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    intakeStore.takeOver({
      space: { id: 'space-alpha', name: 'Alpha 空间' },
      ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单 18', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
      sessionId: 'session-manager', startRequested: true,
    })
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const injected = []
    const agentState = { status: 'running' }
    const fixtures = managerFixtures()
    const fakeAgent = { get status() { return agentState.status }, inject: message => injected.push(message) }
    const ctx = { get: name => (name === 'agents' ? { get: () => fakeAgent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : null) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store })
    await service.scan()
    assert.equal(injected.length, 0, 'mid-turn injection must be deferred')
    assert.equal([...service.ledger().values()][0].status, 'pending')
    agentState.status = 'idle'
    await service.scan()
    assert.equal(injected.length, 1, 'quiet retry delivers once the turn ends')
    assert.equal([...service.ledger().values()][0].status, 'delivered')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('task detail flow reuses the same event ids as the inbox (详情反查同一事件)', () => {
  const record = intakeRecord()
  const execution = executionRecord()
  const inbox = buildInboxSnapshot({ intakes: [record], executions: [execution], reminderLedger: null })
  const detail = buildTaskDetail({ spaces: [], record, intakes: [record], executions: [execution], sessionStates: null, nativeChildren: [] })
  const inboxIds = new Set(inbox.events.map(event => event.id))
  assert.equal(detail.flow.length, inbox.events.length)
  for (const entry of detail.flow) assert.ok(inboxIds.has(entry.id), entry.id)
})
function seedIntake(intakeStore, { sessionId = 'session-manager', number = 18, startRequested = true, claimMainSession = true } = {}) {
  return intakeStore.takeOver({
    space: { id: 'space-alpha', name: 'Alpha 空间' },
    ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, key: ALPHA + '#' + number },
    issue: { url: 'https://github.com/acme-org/service-alpha/issues/' + number, title: '示例工单 ' + number, state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
    sessionId, startRequested, claimMainSession,
  })
}

function collector() {
  const injected = []
  const agent = { status: 'idle', inject: message => injected.push(message) }
  return { injected, agent }
}

test('a reminder never falls back to takeover.sessionId when no main session is registered', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    seedIntake(intakeStore, { claimMainSession: false })
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const { injected, agent } = collector()
    const fixtures = managerFixtures()
    const ctx = { get: name => (name === 'agents' ? { get: () => agent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : null) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store })
    await service.scan()
    assert.equal(injected.length, 0, 'takeover session must never be used as the reminder target')
    const row = [...service.ledger().values()][0]
    assert.equal(row.status, 'unavailable')
    assert.match(row.error, /never used as a fallback/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a reminder target is intercepted when the main session is not unique or left its workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    seedIntake(intakeStore, { number: 18 })
    // 同一空间的第二条记录登记了另一个主会话：不再唯一。
    const other = intakeStore.listTakeovers()[0]
    intakeStore.takeOver({
      space: { id: 'space-alpha', name: 'Alpha 空间' },
      ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 19, key: ALPHA + '#19' },
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/19', title: '示例工单 19', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
      sessionId: 'session-impostor', startRequested: true, claimMainSession: false,
    })
    // 直接写入伪造的 second main session is rejected by the store invariant, so simulate the workspace loss instead.
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const { injected, agent } = collector()
    const fixtures = managerFixtures({ workspaceId: 'ws-other-space' })
    const foreignStore = { getSpace: () => ({ id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: true, coordinationRepo: { workspaceId: 'ws-alpha' }, businessRepos: [{ workspaceId: 'ws-other-space' }] }) }
    const ctx = { get: name => (name === 'agents' ? { get: () => agent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : null) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: foreignStore })
    await service.scan()
    assert.equal(injected.length, 0)
    const rows = [...service.ledger().values()]
    assert.ok(rows.length >= 1)
    assert.ok(rows.every(row => row.status === 'unavailable'))
    assert.ok(rows.every(row => /not unique|outside the coordinating workspace/.test(row.error)), rows.map(row => row.error).join(' | '))
    assert.ok(other.mainSessionId)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a sealed reminder whose native outcome cannot be proven stays unverified and is never re-sent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reminders-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    seedIntake(intakeStore)
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const startEntry = intakeStore.listTakeovers()[0].activity.find(entry => entry.type === 'start-requested')
    const eventId = ALPHA + '#18/activity/' + startEntry.id
    fs.writeFileSync(path.join(root, 'reminders.json'), JSON.stringify({ version: 1, reminders: { [eventId]: { id: eventId, eventId, issueKey: ALPHA + '#18', spaceId: 'space-alpha', lane: 'major', type: 'start-requested', sessionId: 'session-manager', status: 'sending', firstAlertAt: '2026-12-21T02:00:00.000Z', deliveredAt: null, attempts: 1, error: null, sealedAt: '2026-12-21T02:00:00.000Z', updatedAt: '2026-12-21T02:00:00.000Z' } } }, null, 2) + '\n')
    const { injected, agent } = collector()
    const fixtures = managerFixtures()
    // 普通用户发言引用通知内容不能作为原生提醒送达凭据。
    const content = [{ type: 'text', text: '[HIVE-REMINDER] ' + JSON.stringify({ reminderId: eventId }) }]
    const controller = { events: async () => ({ records: [{ type: 'user/message', data: { content, source: { kind: 'user' } } }] }) }
    const ctx = { get: name => (name === 'agents' ? { get: () => agent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : controller) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store })
    await service.scan()
    assert.equal(injected.length, 0, 'an unproven seal must never be re-injected')
    assert.equal([...service.ledger().values()][0].status, 'unverified')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a reserved seat without a native receipt is never reported as dispatched', () => {
  const record = intakeRecord()
  const reservedOnly = executionRecord()
  reservedOnly.deliveries = []
  const heldOnly = { ...reservedOnly, seats: [reservedOnly.seats[0]] }
  const events = deriveIssueEvents(record, heldOnly)
  const seat = events.find(event => event.type === 'seat-held')
  const facts = majorFactsOf(seat)
  assert.equal(seat.evidence.deliveryStatus, null)
  assert.match(facts.change, /名额已预留/)
  assert.doesNotMatch(facts.change, /已派发执行/)
  const accepted = executionRecord()
  accepted.seats = [{ ...accepted.seats[0], deliveryId: accepted.deliveries[0].id }]
  const confirmedFacts = majorFactsOf(deriveIssueEvents(record, accepted).find(event => event.type === 'seat-held'))
  assert.match(confirmedFacts.change, /已派发执行/)
})

const MAIN = 'github.com/acme-org/service'
const OTHER = 'github.com/acme-org/other'
const SHA_A1 = 'a'.repeat(40)
const SHA_A2 = 'b'.repeat(40)
const SHA_B1 = 'c'.repeat(40)

function deliverySpace() {
  const binding = (repo, branch) => ({ workspaceId: 'ws-' + repo, devBranch: { name: branch }, remote: { host: 'github.com', owner: 'acme-org', repo } })
  return {
    id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: true,
    coordinationRepo: binding('service', 'main'), businessRepos: [binding('other', 'dev')],
  }
}

function deliveryIntake({ plan = true } = {}) {
  return {
    spaceId: 'space-alpha', spaceName: 'Alpha 空间', mainSessionId: 'session-manager',
    repoKey: MAIN, number: 90, title: '主单', url: 'https://github.com/acme-org/service/issues/90',
    issueState: 'OPEN', parentKey: null,
    plan: plan ? {
      truncated: false, ignored: [], items: [
        { key: MAIN + '#90', role: 'root', included: true },
        { key: MAIN + '#91', role: 'child', included: true, repoKey: MAIN },
        { key: OTHER + '#92', role: 'child', included: true, repoKey: OTHER },
      ],
    } : null,
  }
}

function deliveryCandidate({ repoKey, sha, number, sourceKey }) {
  return {
    id: 'candidate-' + number, spaceId: 'space-alpha', mainKey: MAIN, mainNumber: 90,
    repoKey, headCommit: sha, targetBranch: repoKey === MAIN ? 'main' : 'dev',
    headBranch: 'hive/' + number, status: 'prepared', complete: true, gaps: [],
    stale: false, bodySync: 'synced', pendingPush: null,
    sources: [{ issueKey: sourceKey }],
    pr: { number, url: 'https://github.com/acme-org/' + repoKey.split('/').pop() + '/pull/' + number },
    createdAt: '2026-12-22T01:00:00.000Z',
  }
}

function deliveryRecord({ repoKey, sha, prNumber, status = 'approved' }) {
  return {
    id: 'delivery-' + repoKey.split('/').pop(), spaceId: 'space-alpha', mainKey: MAIN, mainNumber: 90, repoKey,
    candidateId: 'candidate-' + prNumber, pr: { number: prNumber, url: 'https://github.com/acme-org/x/pull/' + prNumber },
    approval: { candidateCommit: sha, targetBranch: repoKey === MAIN ? 'main' : 'dev', approvedBy: 'alice', approvedAt: '2026-12-22T02:00:00.000Z', instruction: '批准交付', source: { kind: 'native-user-turn', sessionId: 'session-manager', seq: 9, at: '2026-12-22T02:00:00.000Z' } },
    target: { branch: repoKey === MAIN ? 'main' : 'dev', head: 'd'.repeat(40), verifiedAt: '2026-12-22T02:00:00.000Z' },
    status, delivery: status === 'delivered' ? { prNumber, prUrl: 'u', headBefore: 'd'.repeat(40), headAfter: 'e'.repeat(40), deliveredAt: '2026-12-22T03:00:00.000Z' } : null,
    receipts: [], holdReason: null, pendingWrite: null, mergeAuthorized: false,
    createdAt: '2026-12-22T02:00:00.000Z', updatedAt: '2026-12-22T02:00:00.000Z', supersededBy: null,
  }
}

test('delivery inbox shows exact repo, target branch, same-number PR and full reviewed SHA per repository', () => {
  const spaces = [deliverySpace()]
  const intakes = [deliveryIntake()]
  const candidates = [deliveryCandidate({ repoKey: MAIN, sha: SHA_A1, number: 501, sourceKey: MAIN + '#91' }), deliveryCandidate({ repoKey: OTHER, sha: SHA_B1, number: 502, sourceKey: OTHER + '#92' })]
  const snapshot = buildDeliveryInbox({ spaces, intakes, candidates, deliveries: [] })
  assert.equal(snapshot.items.length, 2)
  const a = snapshot.items.find(item => item.repoKey === MAIN)
  const b = snapshot.items.find(item => item.repoKey === OTHER)
  assert.equal(a.targetBranch, 'main')
  assert.equal(a.pr.number, 501)
  assert.equal(a.reviewedVersion, SHA_A1)
  assert.equal(a.approvalCommand, '批准交付 main=' + MAIN + '#90 repo=' + MAIN + ' candidate=' + SHA_A1)
  assert.equal(a.canApprove, true)
  assert.equal(a.canDeliver, false)
  assert.equal(a.sessionId, 'session-manager')
  assert.equal(b.targetBranch, 'dev')
  assert.equal(b.reviewedVersion, SHA_B1)
  assert.equal(b.approvalCommand.includes(OTHER), true)
  assert.equal(b.approvalCommand.includes(SHA_A1), false)
})

test('a moved candidate keeps the old approval visible but offers only the new exact SHA, never the old one', () => {
  const delivery = deliveryRecord({ repoKey: MAIN, sha: SHA_A1, prNumber: 501 })
  const moved = deliveryCandidate({ repoKey: MAIN, sha: SHA_A2, number: 501, sourceKey: MAIN + '#91' })
  const snapshot = buildDeliveryInbox({ spaces: [deliverySpace()], intakes: [deliveryIntake()], candidates: [moved], deliveries: [delivery] })
  const a = snapshot.items.find(item => item.repoKey === MAIN)
  assert.equal(a.status, 'candidate-mismatch')
  assert.equal(a.approvedVersion, SHA_A1)
  assert.equal(a.reviewedVersion, SHA_A2)
  assert.equal(a.canDeliver, false)
  assert.equal(a.approvalCommand.endsWith(SHA_A2), true)
  assert.equal(a.approvalCommand.includes(SHA_A1), false)
  assert.match(a.detail, /旧批准不得用于新候选/)
})

test('a main issue without any delivery candidate produces no inbox noise', () => {
  const snapshot = buildDeliveryInbox({ spaces: [deliverySpace()], intakes: [deliveryIntake()], candidates: [], deliveries: [] })
  assert.equal(snapshot.items.length, 0)
})

test('delivery inbox is read-only and separates same-number repositories and spaces', () => {
  const spaces = [deliverySpace(), { ...deliverySpace(), id: 'space-beta', name: 'Beta 空间' }]
  const intakes = [deliveryIntake(), { ...deliveryIntake(), spaceId: 'space-beta', repoKey: OTHER, number: 90, plan: { truncated: false, ignored: [], items: [{ key: OTHER + '#90', role: 'root', included: true }, { key: OTHER + '#93', role: 'child', included: true, repoKey: OTHER }] } }]
  const candidates = [
    deliveryCandidate({ repoKey: MAIN, sha: SHA_A1, number: 501, sourceKey: MAIN + '#91' }),
    { ...deliveryCandidate({ repoKey: OTHER, sha: SHA_B1, number: 502, sourceKey: OTHER + '#93' }), id: 'candidate-beta', spaceId: 'space-beta', mainKey: OTHER, mainNumber: 90 },
  ]
  const deliveries = [deliveryRecord({ repoKey: MAIN, sha: SHA_A1, prNumber: 501, status: 'delivered' })]
  const before = JSON.stringify({ spaces, intakes, candidates, deliveries })
  const snapshot = buildDeliveryInbox({ spaces, intakes, candidates, deliveries })
  assert.equal(JSON.stringify({ spaces, intakes, candidates, deliveries }), before)
  const alpha = snapshot.items.filter(item => item.spaceId === 'space-alpha')
  const beta = snapshot.items.filter(item => item.spaceId === 'space-beta')
  assert.equal(alpha.length, 2)
  assert.equal(beta.length, 1)
  assert.equal(beta[0].repoKey, OTHER)
  assert.equal(beta[0].reviewedVersion, SHA_B1)
  assert.equal(beta[0].status, 'awaiting-approval')
  assert.equal(alpha.find(item => item.repoKey === MAIN).status, 'delivered')
  assert.equal(alpha.find(item => item.repoKey === MAIN).deliveredVersion, 'e'.repeat(40))
})

test('a main issue without a trusted plan exposes no approval command', () => {
  const snapshot = buildDeliveryInbox({ spaces: [deliverySpace()], intakes: [deliveryIntake({ plan: false })], candidates: [deliveryCandidate({ repoKey: MAIN, sha: SHA_A1, number: 501, sourceKey: MAIN + '#91' })], deliveries: [] })
  assert.equal(snapshot.items.length, 1)
  assert.equal(snapshot.items[0].status, 'plan-unverified')
  assert.equal(snapshot.items[0].approvalCommand, null)
  assert.equal(snapshot.items[0].canApprove, false)
})

test('approvalCommand and deliverHint match the production parser grammars', () => {
  const spaces = [deliverySpace()]
  const intakes = [deliveryIntake()]
  const candidate = deliveryCandidate({ repoKey: MAIN, sha: SHA_A1, number: 501, sourceKey: MAIN + '#91' })
  const pending = buildDeliveryInbox({ spaces, intakes, candidates: [candidate], deliveries: [] })
  const itemA = pending.items.find(item => item.repoKey === MAIN)
  const parsedApproval = parseRepoDeliveryFields(itemA.approvalCommand)
  assert.equal(parsedApproval.mainKey, MAIN)
  assert.equal(parsedApproval.mainNumber, 90)
  assert.equal(parsedApproval.repo, MAIN)
  assert.equal(parsedApproval.candidateCommit, SHA_A1)
  const approved = buildDeliveryInbox({ spaces, intakes, candidates: [candidate], deliveries: [deliveryRecord({ repoKey: MAIN, sha: SHA_A1, prNumber: 501 })] })
  const itemApproved = approved.items.find(item => item.repoKey === MAIN)
  assert.equal(itemApproved.canDeliver, true)
  assert.equal(itemApproved.deliverHint, 'hive_deliver_main_delivery main=acme-org/service#90 repo=' + MAIN)
  const match = /^hive_deliver_main_delivery\s+main=(\S+)\s+repo=(\S+)$/.exec(itemApproved.deliverHint)
  assert.ok(match)
  const parsedRef = parseIssueReference(match[1])
  assert.equal(parsedRef.key, MAIN + '#90')
  assert.equal(match[2], MAIN)
})
