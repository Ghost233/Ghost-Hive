// Unit tests for Ghost-Hive T46a: one timeline per issue, read receipts bound
// to the seen material revision, and re-alerts only after a real change (Q78).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { deriveIssueEvents } from '../plugin/dsh-ghost-hive/lib/events.js'
import { buildTimelines, planTimelineAlert, readCoversMaterial, summarizeMaterial, classifyMaterialChange } from '../plugin/dsh-ghost-hive/lib/timeline.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { openInboxReadStore } from '../plugin/dsh-ghost-hive/lib/inbox-reads.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
// The worktree has no node_modules install; resolve DSH peer packages against
// the installed Host exactly as the profile-linked plugin does at runtime.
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

const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

function intakeRecord({ repoKey = ALPHA, number = 18, spaceId = 'space-alpha', closed = false, activity = null } = {}) {
  return {
    id: 'intake-' + repoKey + '-' + number,
    spaceId,
    spaceName: 'Alpha 空间',
    mainSessionId: 'session-manager',
    repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(), number,
    url: 'https://github.com/acme-org/service-alpha/issues/' + number,
    title: '示例工单 ' + number,
    issueState: closed ? 'CLOSED' : 'OPEN',
    issueUpdatedAt: '2026-12-21T12:00:00.000Z',
    issueClosedAt: closed ? '2026-12-21T11:00:00.000Z' : null,
    activity: activity ?? [{ type: 'takeover', at: '2026-12-21T01:00:00.000Z', sessionId: 'session-manager' }],
  }
}

function executionRecord({ number = 18, rejected = false } = {}) {
  return {
    id: 'execution-' + number,
    issueKey: ALPHA + '#' + number,
    sessionId: 'session-exec',
    updatedAt: '2026-12-21T08:00:00.000Z',
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'hive-dispatch-1', acquiredAt: '2026-12-21T04:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }],
    deliveries: rejected
      ? [{ id: 'hive-dispatch-1', sessionId: 'session-exec', requestedAt: '2026-12-21T04:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'rejected', error: 'fixture rejection' }]
      : [{ id: 'hive-dispatch-1', sessionId: 'session-exec', requestedAt: '2026-12-21T04:00:00.000Z', acceptedAt: '2026-12-21T04:01:00.000Z', userSeq: 3, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null }],
  }
}

function eventsFor(record, execution = null) { return deriveIssueEvents(record, execution) }

function receipt(timeline) {
  return { readAt: '2026-12-21T12:30:00.000Z', revision: timeline.material.revision, eventIds: timeline.entries.map(entry => entry.id), material: timeline.material }
}

test('one managed issue is one timeline; cross-repository same numbers stay apart', () => {
  const events = [...eventsFor(intakeRecord()), ...eventsFor(intakeRecord({ repoKey: BETA, number: 18, spaceId: 'space-beta' }))]
  const timelines = buildTimelines(events)
  assert.equal(timelines.length, 2)
  assert.deepEqual(timelines.map(t => t.issueKey).sort(), [ALPHA + '#18', BETA + '#18'])
  assert.ok(timelines.every(t => t.entries.length > 0))
})

test('duplicate reports and ordinary progress keep the same material revision', () => {
  const base = summarizeMaterial([{ id: 'a', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-rejected', at: '2026-12-21T05:00:00.000Z' }])
  const duplicate = summarizeMaterial([
    { id: 'a', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-rejected', at: '2026-12-21T05:00:00.000Z' },
    { id: 'b', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-rejected', at: '2026-12-21T06:00:00.000Z' },
    { id: 'c', issueKey: ALPHA + '#18', lane: 'activity', type: 'progress-query', at: '2026-12-21T07:00:00.000Z' },
  ])
  assert.equal(duplicate.revision, base.revision)
  assert.equal(duplicate.count, 2, 'both material reports stay in the timeline history')
})

test('a read receipt covers exactly the revision seen; a later material change is unread with a reason', () => {
  const first = buildTimelines(eventsFor(intakeRecord({ activity: [{ type: 'start-requested', at: '2026-12-21T02:00:00.000Z', sessionId: 'session-manager' }] })))[0]
  assert.equal(first.materialUnread, true)
  const read = new Map([[first.issueKey, receipt(first)]])
  const readBack = buildTimelines(first.entries, read)[0]
  assert.equal(readBack.materialUnread, false)
  assert.equal(readBack.read.approvalGranted, false, 'a read receipt never grants approval')
  const later = [...first.entries, { id: ALPHA + '#18/delivery/x', issueKey: ALPHA + '#18', repoKey: ALPHA, number: 18, lane: 'action', type: 'delivery-rejected', at: '2026-12-21T09:00:00.000Z', evidence: { deliveryId: 'x' } }]
  const changed = buildTimelines(later, read)[0]
  assert.equal(changed.materialUnread, true)
  assert.equal(changed.changeReason, 'pending-decision')
})

test('an older receipt without a revision only covers the event ids it lists', () => {
  const first = buildTimelines(eventsFor(intakeRecord({ activity: [{ type: 'start-requested', at: '2026-12-21T02:00:00.000Z' }] })))[0]
  const legacy = { readAt: '2026-12-21T02:30:00.000Z', eventIds: first.entries.map(entry => entry.id) }
  assert.equal(readCoversMaterial(legacy, first.material), true)
  const withReject = buildTimelines([...first.entries, { id: ALPHA + '#18/delivery/x', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-rejected', at: '2026-12-21T09:00:00.000Z', evidence: {} }])[0]
  assert.equal(readCoversMaterial(legacy, withReject.material), false, 'an old receipt cannot mark a later material event read')
})

test('planTimelineAlert: first alert, no duplicate, silent advance while unread, re-alert after read', () => {
  const timeline = buildTimelines(eventsFor(intakeRecord({ activity: [{ type: 'start-requested', at: '2026-12-21T02:00:00.000Z' }] })))[0]
  assert.equal(planTimelineAlert(timeline, null).kind, 'alert')
  assert.equal(planTimelineAlert(timeline, null).reason, 'first-material')
  const record = { alertedRevision: timeline.material.revision, material: timeline.material, alertCount: 1 }
  assert.equal(planTimelineAlert(timeline, record), null, 'nothing new, nothing to send')
  const changedEvents = [...timeline.entries, { id: ALPHA + '#18/delivery/x', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-rejected', at: '2026-12-21T09:00:00.000Z', evidence: {} }]
  const unread = buildTimelines(changedEvents)[0]
  assert.equal(planTimelineAlert(unread, record).kind, 'advance', 'unread changes do not stack notices')
  const read = buildTimelines(changedEvents, new Map([[timeline.issueKey, { revision: record.alertedRevision, eventIds: timeline.entries.map(e => e.id) }]]))[0]
  const plan = planTimelineAlert(read, record)
  assert.equal(plan.kind, 'alert')
  assert.equal(plan.alertNumber, 2)
  assert.equal(plan.reason, 'pending-decision')
})

test('the same revision with a different event id is a duplicate, never a new alert', () => {
  const one = summarizeMaterial([{ id: 'a', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-unknown', at: '2026-12-21T05:00:00.000Z', evidence: {} }])
  const two = summarizeMaterial([{ id: 'b', issueKey: ALPHA + '#18', lane: 'action', type: 'delivery-unknown', at: '2026-12-21T06:00:00.000Z', evidence: {} }])
  assert.equal(one.revision, two.revision)
  assert.equal(classifyMaterialChange(one, two), 'material-changed')
})

test('resolution keeps its handling result after read and is never an approval', () => {
  const record = intakeRecord({ closed: true })
  const events = eventsFor(record, executionRecord())
  const timeline = buildTimelines(events)[0]
  const read = new Map([[timeline.issueKey, receipt(timeline)]])
  const after = buildTimelines(events, read)[0]
  assert.ok(after.resolution, 'the result survives reading')
  assert.equal(after.resolution.state, 'closed')
  assert.match(after.resolution.outcome, /交付回执已受理/)
  assert.equal(after.read.approvalGranted, false)
})

test('the read store persists only reading facts and reloads them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-reads-'))
  try {
    const file = path.join(root, 'inbox-reads.json')
    const store = openInboxReadStore(file)
    store.markRead({ issueKey: ALPHA + '#18', revision: 'r1', eventIds: ['e1', 'e2'], material: { revision: 'r1', severity: 2, pending: false, categories: ['authorization'], codes: ['start-authorized'] }, at: '2026-12-21T12:00:00.000Z' })
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(raw.reads[ALPHA + '#18']).sort(), ['eventIds', 'issueKey', 'material', 'readAt', 'revision'])
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /approval/i)
    const reloaded = openInboxReadStore(file)
    assert.equal(reloaded.get(ALPHA + '#18').revision, 'r1')
    assert.deepEqual(reloaded.list().get(ALPHA + '#18').eventIds, ['e1', 'e2'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

function managerFixtures() {
  const space = { id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }
  return { space, store: { getSpace: id => (id === 'space-alpha' ? space : undefined) }, workspaceRegistry: { list: () => [{ id: 'ws-alpha', sessionIds: ['session-manager'] }] } }
}

test('reminder service re-alerts after a read material change, not on duplicates or ordinary progress', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-aggregation-'))
  try {
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    const inboxReads = openInboxReadStore(path.join(root, 'inbox-reads.json'))
    const taken = intakeStore.takeOver({
      space: { id: 'space-alpha', name: 'Alpha 空间' },
      ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, key: ALPHA + '#18' },
      issue: { url: 'https://github.com/acme-org/service-alpha/issues/18', title: '示例工单 18', state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: '2026-12-21T01:00:00.000Z', closedAt: null },
      sessionId: 'session-manager', startRequested: true,
    })
    const injected = []
    const agent = { status: 'idle', inject: message => injected.push(message) }
    const fixtures = managerFixtures()
    const ctx = { get: name => (name === 'agents' ? { get: () => agent } : name === 'workspaceRegistry' ? fixtures.workspaceRegistry : null) }
    const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store: fixtures.store, inboxReads })
    await service.scan()
    assert.equal(injected.length, 1, 'the first material event alerts once')
    const issueKey = ALPHA + '#18'
    const record = service.timelineAlerts().get(issueKey)
    const events = deriveIssueEvents(taken.record, null)
    inboxReads.markRead({ issueKey, revision: record.alertedRevision, eventIds: events.map(event => event.id) })

    const acquired = executionStore.acquireSeat({ space: fixtures.space, intake: taken.record, slot: { status: 'granted', slotId: 'slot-1', issueKey, spaceId: 'space-alpha', resources: [] } })
    const reject = () => executionStore.update(acquired.record.id, next => {
      next.deliveries.push({ id: 'hive-fixture-rejected-' + next.deliveries.length, sessionId: null, requestedAt: '2026-12-21T10:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'rejected', error: 'fixture' })
      next.seats.at(-1).deliveryId = next.deliveries.at(-1).id
      next.autoResendBlocked = true
      next.updatedAt = '2026-12-21T10:00:00.000Z'
    })
    reject()
    await service.scan()
    assert.equal(injected.length, 2, 'a material change after read alerts again')
    const second = JSON.parse(injected[1].content.map(block => block.text).join('').slice('[HIVE-REMINDER] '.length))
    assert.equal(second.alertNumber, 2)
    assert.notEqual(second.reason, 'first-material')
    assert.equal(second.timelineId, issueKey)

    reject()
    await service.scan()
    assert.equal(injected.length, 2, 'a duplicate report is not re-sent')

    intakeStore.recordProgressQuery({ ref: { repoKey: ALPHA, number: 18 }, sessionId: 'session-manager' })
    await service.scan()
    assert.equal(injected.length, 2, 'ordinary progress is not re-sent')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('inbox snapshot exposes timelines, unread material and keeps the flat event filters', () => {
  const intakes = [intakeRecord({ activity: [{ type: 'start-requested', at: '2026-12-21T02:00:00.000Z' }] }), intakeRecord({ repoKey: BETA, number: 18, spaceId: 'space-beta' })]
  const snapshot = buildInboxSnapshot({ intakes, executions: [executionRecord()] })
  assert.equal(snapshot.timelines.length, 2)
  assert.equal(snapshot.filters.all, snapshot.events.length)
  assert.equal(snapshot.unread.material, snapshot.timelines.filter(t => t.materialUnread).length)
  assert.ok(snapshot.timelines.filter(t => t.material.revision !== '').every(t => t.read === null && t.materialUnread))
  assert.equal(snapshot.timelines.find(t => t.issueKey === BETA + '#18').materialUnread, false)
})

test('markInboxRead binds the displayed revision and leaves material arriving between read and mark unread', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-mark-read-'))
  try {
    const readStore = openInboxReadStore(path.join(root, 'inbox-reads.json'))
    const issueKey = ALPHA + '#18'
    const startEvent = { id: issueKey + '/activity/1', issueKey, repoKey: ALPHA, number: 18, lane: 'major', type: 'start-requested', at: '2026-12-21T02:00:00.000Z' }
    const rejectEvent = { id: issueKey + '/delivery/x', issueKey, repoKey: ALPHA, number: 18, lane: 'action', type: 'delivery-rejected', at: '2026-12-21T09:00:00.000Z', evidence: { deliveryId: 'x' } }
    let events = [startEvent]
    const fake = { inbox: () => ({ timelines: buildTimelines(events, readStore.list()) }), inboxReads: readStore }
    const displayed = fake.inbox().timelines[0]
    const displayedIds = displayed.entries.map(entry => entry.id)
    const result = HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, displayed.material.revision, displayedIds)
    assert.equal(result.stale, false)
    assert.equal(result.receipt.revision, displayed.material.revision)
    assert.deepEqual(result.receipt.eventIds, displayedIds)
    assert.equal(result.approvalGranted, false)
    assert.equal(readStore.get(issueKey).revision, displayed.material.revision)

    // 竞态反例：用户打开旧页面后新材料到达，再点击已读。
    events = [startEvent, rejectEvent]
    const stale = HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, displayed.material.revision, displayedIds)
    assert.equal(stale.stale, true)
    assert.equal(buildTimelines(events, readStore.list())[0].materialUnread, true, 'the new material must stay unread')

    // 不在当前时间线的事件 id 被拒绝，且不覆盖已有回执。
    const receiptBefore = readStore.get(issueKey).revision
    assert.throws(() => HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, displayed.material.revision, ['ghost']), /不存在/)
    assert.equal(readStore.get(issueKey).revision, receiptBefore)

    // 版本与提交的事件不自洽同样被拒绝。
    const current = fake.inbox().timelines[0]
    assert.throws(() => HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, 'rev-claimed', current.entries.map(entry => entry.id)), /不一致/)
    HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, current.material.revision, current.entries.map(entry => entry.id))
    const lateOldRead = HiveRemoteService.prototype.markInboxRead.call(fake, ALPHA, 18, displayed.material.revision, displayedIds)
    assert.equal(lateOldRead.stale, true)
    assert.equal(lateOldRead.timeline.materialUnread, false, 'an older client cannot undo an already saved newer read')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
