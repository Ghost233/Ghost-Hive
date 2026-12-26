// #139 timed inbox reminders: user-managed one-time and recurring rules.
// The tests use an injected clock and an isolated temp ledger; no real user
// schedules, DSH profiles, GitHub or model providers are touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'
import { createPeriodicReportService } from '../../plugin/dsh-ghost-hive/lib/periodic-report.js'

const T0 = Date.parse('2026-12-25T10:00:00.000Z')
const MIN = 60_000
const SESSION = 'session-manager-alpha'
const SPACE = { id: 'space-alpha', name: 'Alpha', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }

function makeEnv(t, { stateDir = null, nowMs = T0, agentStatus = 'idle', intakes = [{ spaceId: SPACE.id, mainSessionId: SESSION }], resolveAgent = null, space = null } = {}) {
  const root = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-rules-'))
  const activeSpace = space ?? SPACE
  let now = nowMs
  const injected = []
  const agent = { status: agentStatus, inject(message) { injected.push(message) } }
  const agents = { get: id => (id === SESSION ? agent : undefined) }
  const eventsLog = []
  const sessionController = {
    resolveAgent: resolveAgent ?? (async id => ({ agent: id === SESSION ? agent : undefined })),
    events: async () => ({ records: eventsLog }),
  }
  const registry = { list: () => [{ id: 'ws-alpha', sessionIds: [SESSION] }] }
  const store = {
    getSpace: id => (id === activeSpace.id ? activeSpace : undefined),
    listSpaces: () => [activeSpace],
  }
  const ctx = { get: name => ({ agents, sessionController, workspaceRegistry: registry, logger: { warn: () => {} } })[name] }
  const service = createReminderService({
    ctx, stateDir: root,
    intakeStore: { listTakeovers: () => structuredClone(intakes), clearAll() {} },
    executionStore: { list: () => [], clearAll() {} },
    store,
    now: () => now,
  })
  t.after(() => { service.dispose(); if (!stateDir) fs.rmSync(root, { recursive: true, force: true }) })
  return {
    root, service, agent, injected, eventsLog,
    setNow: value => { now = value }, now: () => now,
    readDisk: () => JSON.parse(fs.readFileSync(path.join(root, 'reminders.json'), 'utf8')),
  }
}

test('rules support add, edit, disable, resume and delete with observable state', async t => {
  const env = makeEnv(t)
  const once = env.service.saveRule({ title: '发周报', message: '记得发给团队', kind: 'once', startAt: new Date(T0 + 10 * MIN).toISOString(), spaceId: SPACE.id })
  assert.equal(once.enabled, true)
  assert.equal(once.kind, 'once')
  assert.equal(env.service.listRules().length, 1)

  const edited = env.service.saveRule({ id: once.id, title: '发周报（改）', message: '改到 11 点', startAt: new Date(T0 + 20 * MIN).toISOString() })
  assert.equal(edited.title, '发周报（改）')
  assert.equal(edited.startAt, new Date(T0 + 20 * MIN).toISOString())
  assert.equal(env.service.listRules().length, 1)

  const paused = env.service.setRuleEnabled(once.id, false)
  assert.equal(paused.enabled, false)
  env.setNow(T0 + 20 * MIN)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 0, 'disabled rule does not fire')
  assert.equal(env.injected.length, 0)

  const resumed = env.service.setRuleEnabled(once.id, true)
  assert.equal(resumed.enabled, true)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 1, 'resumed overdue one-shot fires when due')
  assert.equal(env.injected.length, 1)

  const recurring = env.service.saveRule({ title: '喝水', kind: 'recurring', startAt: new Date(T0 + 30 * MIN).toISOString(), intervalMinutes: 15, spaceId: null })
  assert.equal(recurring.intervalMinutes, 15)
  assert.equal(env.service.listRules().length, 2)
  assert.equal(env.service.deleteRule(recurring.id), true)
  assert.deepEqual(env.service.listRules().map(rule => rule.id), [once.id])
  assert.equal(env.service.deleteRule(recurring.id), false)
  assert.equal(env.service.deleteRule(once.id), true)
  assert.deepEqual(env.service.listRules(), [])
  assert.deepEqual(env.readDisk().rules, {})
})

test('invalid rule input is rejected without writing a rule', t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: '', kind: 'once', startAt: new Date(T0 + MIN).toISOString() }), /标题/)
  assert.throws(() => env.service.saveRule({ title: 'x', kind: 'recurring', startAt: new Date(T0 + MIN).toISOString(), intervalMinutes: 0 }), /间隔/)
  assert.throws(() => env.service.saveRule({ title: 'x', kind: 'once', startAt: 'not-a-date' }), /时间/)
  assert.throws(() => env.service.saveRule({ title: 'x', kind: 'weird', startAt: new Date(T0 + MIN).toISOString() }), /类型/)
  assert.throws(() => env.service.setRuleEnabled('missing', false), /不存在/)
  assert.equal(env.service.listRules().length, 0)
})

test('one-time rule fires exactly once with no activity, delivers to inbox and injects non-waking notice', async t => {
  const env = makeEnv(t)
  const rule = env.service.saveRule({ title: '一次性提醒', message: '没有新活动也要提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + 30_000)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 0, 'not due yet')
  env.setNow(T0 + MIN)
  await env.service.scan()
  await env.service.scan()
  const deliveries = env.service.ruleDeliveries()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].ruleId, rule.id)
  assert.equal(deliveries[0].title, '一次性提醒')
  assert.equal(deliveries[0].message, '没有新活动也要提醒')
  assert.equal(deliveries[0].scheduledAt, new Date(T0 + MIN).toISOString())
  assert.equal(deliveries[0].status, 'delivered')
  assert.equal(deliveries[0].noticeStatus, 'delivered')
  assert.equal(env.injected.length, 1, 'same trigger is never sent twice')
  assert.equal(env.injected[0].source.form, 'notice')
  assert.equal(env.injected[0].role, 'user')
  assert.match(env.injected[0].content[0].text, /\[HIVE-REMINDER-RULE\] /)
  assert.equal(env.service.listRules()[0].enabled, false, 'a delivered one-shot rule stays visible as completed/inactive')
  assert.equal(env.service.listRules()[0].nextDueAt, null)
  assert.equal(env.service.listRules()[0].lastTriggerId, deliveries[0].id)
})

test('recurring rule fires each occurrence once and never duplicates on repeat tick or restart', async t => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-rules-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = makeEnv(t, { stateDir: dir })
  const start = T0 + MIN
  const rule = env.service.saveRule({ title: '周期提醒', message: '每 15 分钟', kind: 'recurring', startAt: new Date(start).toISOString(), intervalMinutes: 15, spaceId: null })
  env.setNow(start)
  await env.service.scan()
  const first = env.service.ruleDeliveries()
  assert.equal(first.length, 1)
  assert.equal(first[0].noticeStatus, 'not-requested')
  const id1 = first[0].id
  await env.service.scan()
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 1, 'repeated ticks for the same occurrence never duplicate')

  // Restart from disk at the same instant: no second notification for the same trigger.
  env.service.dispose()
  const restarted = makeEnv(t, { stateDir: dir, nowMs: start })
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 1)
  assert.equal(restarted.service.ruleDeliveries()[0].id, id1)

  // Skip a tick across three intervals: only the latest missed occurrence is delivered, once.
  restarted.setNow(start + 60 * MIN)
  await restarted.service.scan()
  const after = restarted.service.ruleDeliveries()
  assert.equal(after.length, 2)
  assert.equal(after.filter(row => row.ruleId === rule.id).length, 2)
  assert.equal(after[1].scheduledAt, new Date(start + 60 * MIN).toISOString())
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 2)

  // Disable prevents future triggers; resume skips missed occurrences and continues on cadence.
  restarted.service.setRuleEnabled(rule.id, false)
  restarted.setNow(start + 91 * MIN)
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 2)
  restarted.service.setRuleEnabled(rule.id, true)
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 2, 'resume never backfills reminders missed while paused')
  assert.equal(restarted.service.listRules()[0].nextDueAt, new Date(start + 105 * MIN).toISOString(), 'resume aligns to the next future occurrence on the original cadence')

  // Editing the text does not re-trigger an already delivered occurrence.
  restarted.service.saveRule({ id: rule.id, title: '周期提醒（新文案）' })
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 2)
  restarted.setNow(start + 105 * MIN)
  await restarted.service.scan()
  const updated = restarted.service.ruleDeliveries()
  assert.equal(updated.length, 3)
  assert.equal(updated[2].title, '周期提醒（新文案）')

  // Delete stops future triggers and keeps the already delivered history.
  restarted.service.deleteRule(rule.id)
  restarted.setNow(start + 300 * MIN)
  await restarted.service.scan()
  assert.equal(restarted.service.ruleDeliveries().length, 3)
})

test('inbox projection surfaces rule notifications once without changing issue event lanes', t => {
  const delivery = {
    id: 'rule:r1@2026-12-25T10:01:00.000Z', ruleId: 'r1', title: '提醒标题', message: '提醒正文',
    kind: 'once', scheduledAt: new Date(T0 + MIN).toISOString(), triggeredAt: new Date(T0 + MIN).toISOString(),
    deliveredAt: new Date(T0 + MIN).toISOString(), status: 'delivered', spaceId: null,
    noticeStatus: 'not-requested',
  }
  const snapshot = buildInboxSnapshot({ ruleDeliveries: [delivery], nowMs: T0 + 2 * MIN })
  assert.equal(snapshot.notifications.length, 1)
  assert.equal(snapshot.notifications[0].id, delivery.id)
  assert.equal(snapshot.notifications[0].title, '提醒标题')
  assert.equal(snapshot.notifications[0].message, '提醒正文')
  assert.equal(snapshot.notifications[0].deliveredAt, delivery.deliveredAt)
  assert.equal(snapshot.notifications[0].notice.status, 'not-requested')
  assert.equal(snapshot.events.length, 0)
  assert.equal(snapshot.timelines.length, 0)
  // Delivered reminder history obeys the shared 30-day horizon.
  const expired = buildInboxSnapshot({ ruleDeliveries: [delivery], nowMs: T0 + 31 * 24 * 60 * MIN })
  assert.equal(expired.notifications.length, 0)
  // Two distinct occurrences remain two inbox notifications.
  const two = buildInboxSnapshot({ ruleDeliveries: [delivery, { ...delivery, id: delivery.id + '/2', scheduledAt: new Date(T0 + 2 * MIN).toISOString(), triggeredAt: new Date(T0 + 2 * MIN).toISOString(), deliveredAt: new Date(T0 + 2 * MIN).toISOString() }], nowMs: T0 + 2 * MIN })
  assert.equal(two.notifications.length, 2)
})

test('existing periodic work report stays silent with no activity even while a timed reminder fires; zero model calls', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-silence-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = makeEnv(t, { stateDir: dir, intakes: [] })
  const llmCalls = []
  const llm = { async *stream(request) { llmCalls.push(request); yield { type: 'text-delta', text: 'should not happen' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  let reportNow = T0
  const reportSpace = { ...SPACE, repo: { workspaceId: 'ws-alpha', workspacePath: '/repo/alpha' } }
  const reports = createPeriodicReportService({
    stateDir: dir, store: { listSpaces: () => [reportSpace], getSpace: id => (id === reportSpace.id ? reportSpace : null) },
    intakeStore: { listTakeovers: () => [] }, executionStore: { list: () => [] },
    workspaceRegistry: { get: id => (id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/alpha', sessionIds: [SESSION] } : undefined), list: () => [{ id: 'ws-alpha', path: '/repo/alpha', sessionIds: [SESSION] }] },
    llm, selection: () => ({ provider: 'mock', model: 'mock' }), timeoutMs: 2000, now: () => reportNow,
    nativeServices: () => ({ agents: { get: () => undefined }, sessionController: { resolveAgent: async () => ({ agent: undefined }), events: async () => ({ records: [] }) } }),
  })
  reports.configure({ spaceId: SPACE.id, agent: { session: { id: SESSION, header: { cwd: '/repo/alpha' } } }, enabled: true, intervalMinutes: 1 })
  reportNow = T0 + 2 * MIN
  reports.tick(reportNow)
  env.service.saveRule({ title: '无活动提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: null })
  env.setNow(T0 + MIN)
  await env.service.scan()
  await reports.tick(reportNow)
  assert.equal(llmCalls.length, 0, 'no model call from timed reminders or silent periodic reports')
  assert.equal(reports.status().runs.length, 1, 'periodic report with no activity records only a skipped due check')
  assert.equal(reports.status().runs[0].status, 'skipped-no-activity')
  assert.equal(reports.status().runs[0].sessionId, null)
  assert.equal(env.injected.length, 0, 'no native notice is sent for an empty periodic report or inbox-only reminder')
  assert.equal(env.service.ruleDeliveries().length, 1, 'timed reminder still fires with no activity')
  assert.equal(env.injected.length, 0, 'inbox-only rule never invokes any agent')
})

test('clearAll wipes rules and rule deliveries together with the reminder ledger', async t => {
  const env = makeEnv(t)
  env.service.saveRule({ title: '待清除', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: null })
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 1)
  env.service.clearAll()
  assert.deepEqual(env.service.listRules(), [])
  assert.deepEqual(env.service.ruleDeliveries(), [])
  const disk = env.readDisk()
  assert.deepEqual(disk.reminders, {})
  assert.deepEqual(disk.rules, {})
  assert.deepEqual(disk.ruleDeliveries, {})
})
+test('a busy manager session defers only the optional native notice; the inbox row stays single and the notice retries on the same occurrence', async t => {
  const env = makeEnv(t, { agentStatus: 'running' })
  const rule = env.service.saveRule({ title: '忙碌时提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  let rows = env.service.ruleDeliveries()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'delivered', 'inbox delivery is immediate and independent of the optional session notice')
  assert.equal(rows[0].noticeStatus, 'pending')
  assert.equal(env.injected.length, 0)
  env.agent.status = 'idle'
  env.setNow(T0 + MIN + 2000)
  await env.service.scan()
  rows = env.service.ruleDeliveries()
  assert.equal(rows.length, 1, 'retry never creates a second inbox occurrence')
  assert.equal(rows[0].id, 'rule:' + rule.id + '@' + new Date(T0 + MIN).toISOString())
  assert.equal(rows[0].noticeStatus, 'delivered')
  assert.equal(env.injected.length, 1)
})
test('retention prunes delivered rule occurrences by their scheduled time while keeping the rule configuration', async t => {
  const env = makeEnv(t)
  env.service.saveRule({ title: '旧提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: null })
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().length, 1)
  const result = env.service.pruneHistory({ nowMs: T0 + 31 * 24 * 60 * MIN })
  assert.equal(result.removed, 1)
  assert.deepEqual(env.service.ruleDeliveries(), [])
  assert.equal(env.service.listRules().length, 1, 'user configuration never expires with delivery history')
})
+test('a zero-activity space with only space.managerSessionId can receive the optional native notice', async t => {
  const env = makeEnv(t, { intakes: [], space: { ...SPACE, managerSessionId: SESSION } })
  const rule = env.service.saveRule({ title: '无活动空间提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries().find(item => item.ruleId === rule.id)
  assert.equal(row.status, 'delivered')
  assert.equal(row.sessionId, SESSION)
  assert.equal(row.noticeStatus, 'delivered')
  assert.equal(env.injected.length, 1)
})
test('space.managerSessionId and intake declarations merge only when unique; conflicts fail closed but inbox still delivers', async t => {
  const env = makeEnv(t, { space: { ...SPACE, managerSessionId: 'another-manager' } })
  env.service.saveRule({ title: '冲突声明', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries()[0]
  assert.equal(row.status, 'delivered', 'inbox delivery never depends on the optional session notice')
  assert.equal(row.noticeStatus, 'unavailable')
  assert.equal(row.sessionId, null)
  assert.match(row.noticeError, /not unique/i)
  assert.equal(env.injected.length, 0)
  // Same id declared by both sources is one unique claim and remains deliverable.
  const agreed = makeEnv(t, { space: { ...SPACE, managerSessionId: SESSION } })
  agreed.service.saveRule({ title: '一致声明', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  agreed.setNow(T0 + MIN)
  await agreed.service.scan()
  assert.equal(agreed.service.ruleDeliveries()[0].noticeStatus, 'delivered')
  assert.equal(agreed.injected.length, 1)
})
for (const state of ['paused', 'archived']) {
  test('a ' + state + ' space never receives the optional native notice, records the explicit lifecycle status, and the inbox still delivers', async t => {
    const env = makeEnv(t, { space: { ...SPACE, managerSessionId: SESSION, lifecycle: { state, since: new Date(T0).toISOString(), reason: null } } })
    env.service.saveRule({ title: '生命周期提醒', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
    env.setNow(T0 + MIN)
    await env.service.scan()
    const row = env.service.ruleDeliveries()[0]
    assert.equal(row.status, 'delivered')
    assert.equal(row.noticeStatus, 'space-' + state)
    assert.match(row.noticeError, new RegExp(state, 'i'))
    assert.equal(row.sessionId, null)
    assert.equal(env.injected.length, 0)
  })
}
test('a claimed manager whose session left the coordinating workspace fails closed', async t => {
  const env = makeEnv(t, { intakes: [], space: { ...SPACE, managerSessionId: SESSION, repo: { workspaceId: 'ws-other' } } })
  env.service.saveRule({ title: '离开工作区的声明', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries()[0]
  assert.equal(row.status, 'delivered')
  assert.equal(row.noticeStatus, 'unavailable')
  assert.equal(row.sessionId, null)
  assert.match(row.noticeError, /coordinating workspace/i)
  assert.equal(env.injected.length, 0)
})
test('re-enabling a delivered one-shot with a past startAt is rejected and leaves the rule state untouched', async t => {
  const env = makeEnv(t)
  const rule = env.service.saveRule({ title: '已完成一次性', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: null })
  env.setNow(T0 + MIN)
  await env.service.scan()
  const before = env.service.listRules()[0]
  assert.equal(before.enabled, false)
  assert.equal(before.nextDueAt, null)
  assert.ok(before.completedAt)
  assert.throws(() => env.service.setRuleEnabled(rule.id, true), /修改.*未来|未来.*时间|已完成/)
  assert.deepEqual(env.service.listRules()[0], before)
  assert.deepEqual(env.readDisk().rules[rule.id], before)
})
