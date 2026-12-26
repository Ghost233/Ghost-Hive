// Unit + integration counterexamples for the combined #60 + #61 lifecycle
// (T46a × T46b, issue #86): expiry must not read as escalation.
//
// Read A (31 days old) + B (1 day old), then A is pruned: B stays read, no new
// reminder fires, A is physically cleared everywhere, and a later real material
// escalation C re-alerts exactly once. Same-id material changes (a changed
// conclusion/impact/pending/authorization fingerprint) still become unread.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deriveIssueEvents } from '../plugin/dsh-ghost-hive/lib/events.js'
import { buildTimelines, planTimelineAlert, readCoversMaterial, summarizeMaterial } from '../plugin/dsh-ghost-hive/lib/timeline.js'
import { isHistoryExpired } from '../plugin/dsh-ghost-hive/lib/retention.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import { createDecisionService } from '../plugin/dsh-ghost-hive/lib/decisions.js'
import { openInboxReadStore } from '../plugin/dsh-ghost-hive/lib/inbox-reads.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
// The worktree has no node_modules install; resolve DSH peer packages against
// the installed Host exactly as the profile-linked plugin does at runtime.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2027-01-31T00:00:00.000Z')
const at = days => new Date(NOW - days * DAY).toISOString()
const realAt = days => new Date(Date.now() - days * DAY).toISOString()
const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'
const ISSUE = ALPHA + '#18'

const tempRoots = []
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-lifecycle-'))
  tempRoots.push(dir)
  return dir
}
test.after(() => { for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true }) })

function eventOf(type, idSuffix, days, evidence = {}) {
  return { id: ISSUE + idSuffix, issueKey: ISSUE, repoKey: ALPHA, number: 18, lane: type.startsWith('delivery-') ? 'action' : 'major', type, at: at(days), evidence }
}

test('unit: pure expiry deletion keeps the surviving material read and never re-alerts', () => {
  const a = eventOf('start-requested', '/activity/0', 31)
  const b = eventOf('delivery-rejected', '/delivery/d-b', 1)
  const before = buildTimelines([a, b])[0]
  const materialAB = before.material
  const read = new Map([[ISSUE, { readAt: at(1), revision: materialAB.revision, eventIds: [a.id, b.id] }]])
  // The window now only contains B: A expired out of the derived event flow.
  const after = buildTimelines([b], read)[0]
  assert.equal(after.materialUnread, false, 'B was actually read and stays read after A expires')
  assert.equal(after.changeReason, null)
  const record = { issueKey: ISSUE, alertedRevision: materialAB.revision, material: materialAB, alertCount: 1, lastRowId: b.id }
  const plan = planTimelineAlert(after, record)
  assert.equal(plan.kind, 'advance', 'pure expiry deletion is not a material change; it never re-alerts')
  assert.notEqual(plan.kind, 'alert')
})

test('a new change after the reader saw the retained window still alerts before the ledger scan', () => {
  const expired = eventOf('start-requested', '/activity/0', 31)
  const surviving = eventOf('delivery-rejected', '/delivery/d-b', 1)
  const newest = eventOf('delivery-unknown', '/delivery/d-c', 0)
  const alerted = buildTimelines([expired, surviving])[0].material
  const saw = buildTimelines([surviving])[0].material
  const read = new Map([[ISSUE, { readAt: at(0), revision: saw.revision, eventIds: [surviving.id] }]])
  const current = buildTimelines([surviving, newest], read)[0]
  const record = { alertedRevision: alerted.revision, material: alerted, alertCount: 1 }
  assert.equal(current.materialUnread, true)
  assert.equal(planTimelineAlert(current, record, { nowMs: NOW }).kind, 'alert')
  const readBoth = new Map([[ISSUE, { readAt: at(0), revision: current.material.revision, eventIds: [surviving.id, newest.id] }]])
  assert.equal(planTimelineAlert(buildTimelines([surviving, newest], readBoth)[0], record, { nowMs: NOW }).kind, 'advance')
})

test('unit: a same-id material change (changed fingerprint) is still unread and re-alerts', () => {
  const heldRequested = { ...eventOf('seat-held', '/seat/s-1/held', 2), evidence: { slotId: 'slot-1', deliveryStatus: 'requested' } }
  const heldUnknown = { ...eventOf('seat-held', '/seat/s-1/held', 2), evidence: { slotId: 'slot-1', deliveryStatus: 'unknown' } }
  const before = buildTimelines([heldRequested])[0]
  const read = new Map([[ISSUE, { readAt: at(1), revision: before.material.revision, eventIds: [heldRequested.id] }]])
  const after = buildTimelines([heldUnknown], read)[0]
  assert.equal(after.materialUnread, true, 'same id, different trusted fingerprint: never covered by id alone')
  assert.equal(after.changeReason, 'pending-decision')
  const record = { issueKey: ISSUE, alertedRevision: before.material.revision, material: before.material, alertCount: 1, lastRowId: heldRequested.id }
  const plan = planTimelineAlert(after, record)
  assert.equal(plan.kind, 'alert')
  assert.equal(plan.alertNumber, 2)
  assert.notEqual(plan.reason, 'first-material')
})

function managerCtx(injected) {
  return {
    get: name => name === 'agents'
      ? { get: () => ({ status: 'idle', inject: message => injected.push(message) }) }
      : name === 'workspaceRegistry'
        ? { list: () => [{ id: 'ws-alpha', sessionIds: ['session-manager'] }] }
        : null,
  }
}
const spaceStore = { getSpace: () => ({ id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }) }

function writeFixtures(dir) {
  const intakeFile = path.join(dir, 'intakes.json')
  const executionFile = path.join(dir, 'executions.json')
  fs.writeFileSync(intakeFile, JSON.stringify({ version: 1, intakes: [{
    id: 'intake-18', spaceId: 'space-alpha', spaceName: 'Alpha 空间', mainSessionId: 'session-manager',
    repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18,
    url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单 18',
    issueState: 'OPEN', issueUpdatedAt: realAt(31), issueClosedAt: null, parentKey: null, bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: realAt(31), sessionId: 'session-manager', model: null },
    startIntent: { requested: true, requestedAt: realAt(31), sessionId: 'session-manager', model: null },
    plan: { version: 1, items: [{ key: ISSUE, included: true, executableScope: 'ready' }] },
    queue: { ready: true, readyAt: realAt(31), blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    activity: [
      { id: '0', type: 'takeover', at: realAt(31), sessionId: 'session-manager' },
      { id: '1', type: 'start-requested', at: realAt(31), sessionId: 'session-manager' },
    ],
    createdAt: realAt(31), updatedAt: realAt(1),
  }] }, null, 2) + '\n')
  fs.writeFileSync(executionFile, JSON.stringify({ version: 1, executions: [{
    id: 'execution-18', spaceId: 'space-alpha', repoKey: ALPHA, number: 18, issueKey: ISSUE,
    dispatchId: 'hive-dispatch-18', sessionId: 'session-exec', originalSessionId: 'session-exec',
    sessions: [{ sessionId: 'session-exec', openedAt: realAt(31), reason: 'initial', replaces: null, verifiedAt: realAt(31), workspaceId: 'ws-alpha' }],
    autoResendBlocked: false, status: 'settled', updatedAt: realAt(1),
    compaction: { count: 0 },
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', deliveryId: 'd-b', acquiredAt: realAt(31), releasedAt: realAt(1), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: null }],
    deliveries: [
      { id: 'd-b', sessionId: 'session-exec', requestedAt: realAt(1), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'rejected', error: 'fixture' },
    ],
  }] }, null, 2) + '\n')
  return { intakeFile, executionFile }
}

test('integration: read A+B, A expires -> 0 new reminders, A physically cleared, real escalation C alerts exactly once', async () => {
  const dir = tempDir()
  const { intakeFile, executionFile } = writeFixtures(dir)
  const intakeStore = openIntakeStore(intakeFile)
  const executionStore = openExecutionStore(executionFile)
  const events = deriveIssueEvents(intakeStore.listTakeovers()[0], executionStore.list()[0])
  const eventA = events.find(event => event.type === 'start-requested')
  const eventB = events.find(event => event.type === 'delivery-rejected')
  const materialAll = buildTimelines(events)[0].material
  const remaining = events.filter(event => !isHistoryExpired(event.at, Date.now()))
  const materialKept = buildTimelines(remaining)[0].material

  // The reader saw A + B before A expired: the receipt binds that revision.
  const inboxReads = openInboxReadStore(path.join(dir, 'inbox-reads.json'))
  inboxReads.markRead({ issueKey: ISSUE, revision: materialAll.revision, eventIds: events.map(event => event.id), at: realAt(1) })

  // The alert ledger already covered A + B; A's row is old, B's row is recent.
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify({ version: 1,
    reminders: {
      [eventA.id]: { id: eventA.id, eventId: eventA.id, issueKey: ISSUE, status: 'delivered', firstAlertAt: realAt(31), eventAt: realAt(31), attempts: 1, updatedAt: realAt(31) },
      [eventB.id]: { id: eventB.id, eventId: eventB.id, issueKey: ISSUE, status: 'delivered', firstAlertAt: realAt(1), eventAt: realAt(1), attempts: 1, updatedAt: realAt(1) },
    },
    timelines: { [ISSUE]: { issueKey: ISSUE, alertedRevision: materialAll.revision, material: materialAll, alertCount: 1, lastRowId: eventB.id, lastStatus: 'delivered', updatedAt: realAt(1) } },
  }, null, 2) + '\n')

  const injected = []
  const service = createReminderService({ ctx: managerCtx(injected), stateDir: dir, intakeStore, executionStore, store: spaceStore, inboxReads })
  await service.scan()
  assert.equal(injected.length, 0, 'pure expiry deletion never re-alerts')
  const alerts = service.timelineAlerts().get(ISSUE)
  assert.equal(alerts.alertedRevision, materialKept.revision, 'the alert record silently advances to what is still in the window')

  // Physical cleanup of A everywhere it was persisted.
  assert.deepEqual(service.pruneHistory(), { removed: 1 }, 'A reminder row expires from its own event time')
  intakeStore.pruneHistory({})
  const rawIntakes = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
  assert.ok(!rawIntakes.intakes[0].activity.some(entry => entry.type === 'start-requested'), 'A is physically gone from intake activity')
  assert.equal(rawIntakes.intakes[0].startIntent.requested, true, 'current authorization state survives its expired history')
  const rawLedger = JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8'))
  assert.equal(Object.keys(rawLedger.reminders).length, 1, 'only the recent row remains')
  const keptEntryIds = rawLedger.timelines[ISSUE].material.entries.map(entry => entry.eventId)
  assert.ok(keptEntryIds.includes(eventB.id), 'the timeline ledger keeps only in-window event summaries while active')
  assert.ok(!keptEntryIds.includes(eventA.id), 'expired A is trimmed from the active timeline ledger')
  assert.equal(rawLedger.timelines[ISSUE].material.revision, materialKept.revision, 'the ledger never renews expired entries just because the timeline stays active')

  // Neighbouring real escalation C: one re-alert, then silence.
  executionStore.update(executionStore.list()[0].id, next => {
    next.deliveries.push({ id: 'd-c', sessionId: 'session-exec', requestedAt: realAt(0), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: 'fixture' })
    next.updatedAt = realAt(0)
  })
  await service.scan()
  assert.equal(injected.length, 1, 'real new material after the read alerts exactly once')
  const notice = JSON.parse(injected[0].content.map(block => block.text).join('').slice('[HIVE-REMINDER] '.length))
  assert.equal(notice.alertNumber, 2)
  assert.equal(notice.timelineId, ISSUE)
  assert.notEqual(notice.reason, 'first-material')
  await service.scan()
  assert.equal(injected.length, 1, 'no duplicate re-alert on the next scan')
  service.dispose()
})

test('unit: readCoversMaterial still covers a receipt written before expiry and never covers later material', () => {
  const a = eventOf('start-requested', '/activity/0', 31)
  const b = eventOf('delivery-rejected', '/delivery/d-b', 1)
  const c = eventOf('delivery-unknown', '/delivery/d-c', 0)
  const materialAB = summarizeMaterial([a, b])
  const materialBC = summarizeMaterial([b, c])
  const receipt = { readAt: at(1), revision: materialAB.revision, eventIds: [a.id, b.id] }
  assert.equal(readCoversMaterial(receipt, summarizeMaterial([b])), true, 'B survives A: still read')
  assert.equal(readCoversMaterial(receipt, materialBC), false, 'C arrived after the read: unread')
  assert.equal(readCoversMaterial(receipt, materialAB), true)
})

function pendingFixtureRecord(repoKey, repo, number, deliveryId) {
  return {
    id: 'intake-' + repo + '-' + number, spaceId: 'space-alpha', spaceName: 'Alpha 空间', mainSessionId: 'session-manager',
    repoKey, host: 'github.com', owner: 'acme-org', repo, number,
    url: 'https://github.com/acme-org/' + repo + '/issues/' + number, title: '示例工单 ' + number,
    issueState: 'OPEN', issueUpdatedAt: realAt(45), issueClosedAt: null, parentKey: null, bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: realAt(45), sessionId: 'session-manager', model: null },
    startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    plan: { version: 1, items: [{ key: repoKey + '#' + number, included: true, executableScope: 'ready' }] },
    queue: { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    activity: [{ id: '0', type: 'takeover', at: realAt(45), sessionId: 'session-manager' }],
    createdAt: realAt(45), updatedAt: realAt(45),
  }
}
function pendingFixtureExecution(repoKey, repo, number, deliveryId) {
  return {
    id: 'execution-' + repo + '-' + number, spaceId: 'space-alpha', repoKey, number, issueKey: repoKey + '#' + number,
    dispatchId: 'hive-dispatch-' + repo + '-' + number, sessionId: 'session-exec-' + repo, originalSessionId: 'session-exec-' + repo,
    sessions: [{ sessionId: 'session-exec-' + repo, openedAt: realAt(45), reason: 'initial', replaces: null, verifiedAt: realAt(45), workspaceId: 'ws-alpha' }],
    autoResendBlocked: false, status: 'waiting-verification', updatedAt: realAt(45),
    compaction: { count: 0 },
    seats: [{ id: 'seat-' + repo, slotId: 'slot-1', status: 'held', deliveryId, acquiredAt: realAt(45), releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }],
    deliveries: [{ id: deliveryId, sessionId: 'session-exec-' + repo, requestedAt: realAt(45), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' }],
  }
}

test('service: a decision on an expired-but-current pending row never resurrects history, alerts nothing and stays cross-repo isolated', async () => {
  const dir = tempDir()
  const intakeFile = path.join(dir, 'intakes.json')
  const executionFile = path.join(dir, 'executions.json')
  fs.writeFileSync(intakeFile, JSON.stringify({ version: 1, intakes: [
    pendingFixtureRecord(ALPHA, 'service-alpha', 18, 'd-alpha'),
    pendingFixtureRecord(BETA, 'service-beta', 18, 'd-beta'),
  ] }, null, 2) + '\n')
  fs.writeFileSync(executionFile, JSON.stringify({ version: 1, executions: [
    pendingFixtureExecution(ALPHA, 'service-alpha', 18, 'd-alpha'),
    pendingFixtureExecution(BETA, 'service-beta', 18, 'd-beta'),
  ] }, null, 2) + '\n')
  const intakeStore = openIntakeStore(intakeFile)
  const executionStore = openExecutionStore(executionFile)
  const decisions = createDecisionService({ stateDir: dir })
  const inboxReads = openInboxReadStore(path.join(dir, 'inbox-reads.json'))
  const injected = []
  const reminders = createReminderService({ ctx: managerCtx(injected), stateDir: dir, intakeStore, executionStore, store: spaceStore, inboxReads })
  // 与生产相同的 Remote 入口：统一 buildInboxView 投影，决定/已读只查同一可信事件 id。
  const fake = {
    intakeStore, executionStore, reminders, inboxReads, decisions, capacityService: null,
    registry: { list: () => [] }, store: { listSpaces: () => [{ id: 'space-alpha' }] },
  }
  const callInbox = () => HiveRemoteService.prototype.inbox.call(fake)

  const snap0 = callInbox()
  assert.equal(snap0.events.length, 0, '45 天前历史全部到期，不回流')
  const alphaRow = snap0.pending.find(item => item.issueKey === ALPHA + '#18')
  const betaRow = snap0.pending.find(item => item.issueKey === BETA + '#18')
  assert.ok(alphaRow && betaRow, '同号不同仓各有一条当前待办行')
  assert.equal(alphaRow.decisionEligible, true, '待办行复用同一决定装饰')
  assert.ok(alphaRow.options.length > 0)
  assert.equal(alphaRow.reminder, undefined, '待办投影仍不携带提醒')
  assert.equal(snap0.decisionSummary.total, 2)

  const decided = HiveRemoteService.prototype.inboxDecide.call(fake, alphaRow.id, { kind: 'choose', option: 'retry' })
  assert.equal(decided.ok, true)
  assert.equal(decided.decision.issueKey, ALPHA + '#18')
  assert.equal(decided.decision.repoKey, ALPHA, '决定身份落完整仓库键')

  const snap1 = callInbox()
  const alphaAfter = snap1.pending.find(item => item.id === alphaRow.id)
  assert.equal(alphaAfter.decision?.kind, 'choose', '两处呈现共享同一决定')
  assert.ok(snap1.pending.some(item => item.id === alphaRow.id), '决定不关闭待办：真实未解决行仍可见')
  assert.equal(snap1.filters.action, snap1.pending.length, '待办数字保持可见行真实口径')
  assert.equal(snap1.decisionSummary.decided, 1)
  assert.equal(snap1.decisionSummary.pending, 1)
  assert.equal(snap1.events.length, 0, '决定没有把过期历史写回事件流')
  const betaAfter = snap1.pending.find(item => item.id === betaRow.id)
  assert.equal(betaAfter.decision, null, '同号不同仓不受 ALPHA 决定影响')
  assert.equal(decisions.decisionFor(betaRow.id), null)

  await reminders.scan()
  assert.equal(injected.length, 0, '过期未决事项的决定与投影都不产生新提醒')
  assert.equal(reminders.ledger().size, 0)

  const read = HiveRemoteService.prototype.inboxMarkRead.call(fake, alphaRow.id)
  assert.equal(read.ok, true)
  assert.equal(read.approved, false, '已读不批准')
  const snap2 = callInbox()
  assert.ok(snap2.pending.find(item => item.id === alphaRow.id).read, '已读同样呈现在待办行上')
  assert.equal(snap2.pending.find(item => item.id === alphaRow.id).decision?.kind, 'choose', '已读不改写已记录的决定')

  // 纯过期且已处理的事项 id 已不在任何可达集合：同一入口拒绝，且不落账。
  assert.throws(() => HiveRemoteService.prototype.inboxDecide.call(fake, ALPHA + '#18/activity/0', { kind: 'agree' }), /没有该事项/)
  assert.throws(() => HiveRemoteService.prototype.inboxMarkRead.call(fake, ALPHA + '#18/activity/0'), /没有该事项/)
  assert.equal(decisions.decisionFor(ALPHA + '#18/activity/0'), null, '被拒事项不留决定痕迹')
  reminders.dispose()
})
