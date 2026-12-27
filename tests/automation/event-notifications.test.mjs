// #158 event notification rules: direct service coverage with isolated ledgers and stubbed native agents.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventNotificationService, EVENT_RULE_PREFIX, EVENT_RULE_SOURCE_KIND, eventMatchesRule } from '../../plugin/dsh-ghost-hive/lib/automation/event-rules.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

const T0 = Date.parse('2026-12-25T10:00:00.000Z')
const SPACE_A = { id: 'space-a', name: 'Alpha', multiRepoMode: false, repo: { workspaceId: 'ws-a' } }
const SPACE_B = { id: 'space-b', name: 'Beta', multiRepoMode: false, repo: { workspaceId: 'ws-b' } }
const KEY = 'github.com/acme/example#1'

function makeEnv(t, { stateDir = null, live = true, nowMs = T0, agentsGet = null, resolveAgent = null, events = null, canDeliver = null } = {}) {
  const root = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive-event-rules-'))
  const injected = { a: [], b: [] }
  const turns = []
  const agentA = { status: 'idle', inject(message) { injected.a.push(message) } }
  const agentB = { status: 'idle', inject(message) { injected.b.push(message) } }
  const agents = { get: agentsGet ?? (id => live ? (id === 'manager-a' ? agentA : id === 'manager-b' ? agentB : undefined) : undefined) }
  const sessionController = {
    resolveAgent: resolveAgent ?? (async () => { if (!live) throw new Error('model provider unavailable: offline fixture'); return { agent: undefined } }),
    async prompt(...args) { turns.push(args); throw new Error('must never start a model turn') },
    async events(...args) { return events ? await events(...args) : { records: [] } },
  }
  const llm = { async generate() { throw new Error('model provider unavailable: offline fixture') } }
  const spaceA = { ...SPACE_A, repo: { ...SPACE_A.repo } }
  const spaceB = { ...SPACE_B, repo: { ...SPACE_B.repo } }
  const spaces = [spaceA, spaceB]
  const store = { getSpace: id => spaces.find(space => space.id === id), listSpaces: () => spaces }
  const intakes = [
    { spaceId: SPACE_A.id, mainSessionId: 'manager-a' },
    { spaceId: SPACE_B.id, mainSessionId: 'manager-b' },
  ]
  const registryEntries = [{ id: 'ws-a', sessionIds: ['manager-a'] }, { id: 'ws-b', sessionIds: ['manager-b'] }]
  const registry = { list: () => registryEntries }
  let now = nowMs
  const ctx = { get: name => ({ agents, sessionController, workspaceRegistry: registry, llm, logger: { warn: () => {} } })[name] }
  const service = createEventNotificationService({ ctx, stateDir: root, store, intakeStore: { listTakeovers: () => structuredClone(intakes) }, now: () => now, ...(canDeliver ? { canDeliver } : {}) })
  t.after(() => { service.dispose(); if (!stateDir) fs.rmSync(root, { recursive: true, force: true }) })
  return { root, service, spaceA, spaceB, registryEntries, agentA, agentB, injected, turns, setNow: value => { now = value }, readDisk: () => JSON.parse(fs.readFileSync(path.join(root, 'automation-events.json'), 'utf8')) }
}

function event(id, kind = 'comment', extra = {}) {
  return { id: KEY + '/comment/' + id, issueKey: KEY, spaceId: SPACE_A.id, kind, at: new Date(T0).toISOString(), summary: '评论 ' + id + '：外部补充。', ...extra }
}

test('多条规则共享同一批轮询事件，不同目标各收一次；重启、重复事件不重复，也不启动模型', async t => {
  const env = makeEnv(t)
  const a = env.service.saveRule({ title: 'A 看评论', message: 'A: {issueKey} {summary}', eventTypes: ['comment'], spaceId: SPACE_A.id })
  const b = env.service.saveRule({ title: 'B 看全部', message: 'B: {eventKind}', eventTypes: ['all'], spaceId: SPACE_B.id })
  const ignored = env.service.saveRule({ title: 'B 只看工单事实', eventTypes: ['issue-facts'], spaceId: SPACE_B.id })
  assert.equal(env.service.listRules().length, 3)
  assert.equal(ignored.enabled, true)

  const batch = [event('101'), event('101'), event('102', 'comment', { at: new Date(T0 + 1000).toISOString() })]
  await env.service.consumeEvents({ events: batch })
  let rows = env.service.deliveries()
  assert.equal(rows.length, 4, '2 events x 2 matching rules; duplicate event id in one batch ignored')
  const aRows = rows.filter(row => row.ruleId === a.id)
  const bRows = rows.filter(row => row.ruleId === b.id)
  assert.equal(aRows.length, 2)
  assert.equal(bRows.length, 2)
  assert.ok(aRows.every(row => row.spaceId === SPACE_A.id && row.ruleType === 'event' && row.kind === 'event'))
  assert.ok(bRows.every(row => row.spaceId === SPACE_B.id))
  assert.match(aRows[0].message, /^A: github\.com\/acme\/example#1 评论 101/)
  assert.equal(bRows[0].message, 'B: comment')
  assert.equal(rows.some(row => row.ruleId === ignored.id), false, 'non-matching kind never notified')
  assert.equal(env.injected.a.length, 2)
  assert.equal(env.injected.b.length, 2)
  const noticeA = env.injected.a[0]
  assert.equal(noticeA.source.kind, EVENT_RULE_SOURCE_KIND)
  assert.ok(noticeA.content[0].text.startsWith(EVENT_RULE_PREFIX))
  assert.equal(noticeA.content[0].text.includes(aRows[0].id), true)
  assert.equal(env.turns.length, 0, 'agent inject only; session prompt never called')
  assert.equal(env.readDisk().deliveries[rows[0].id].noticeStatus, 'delivered')

  await env.service.consumeEvents({ events: batch })
  assert.equal(env.service.deliveries().length, 4, 'replayed events never duplicate')
  assert.equal(env.injected.a.length + env.injected.b.length, 4)

  env.service.dispose()
  const restarted = makeEnv(t, { stateDir: env.root, nowMs: T0 + 5000 })
  await restarted.service.consumeEvents({ events: batch })
  assert.equal(restarted.service.deliveries().length, 4, 'restart keeps delivery seals')
  assert.equal(restarted.injected.a.length + restarted.injected.b.length, 0)
  restarted.setNow(T0 + 6000)
  await restarted.service.consumeEvents({ events: [event('103')] })
  assert.equal(restarted.service.deliveries().length, 6, 'only genuinely new event produces new deliveries')
  assert.equal(restarted.service.listRules().length, 3)
})

test('模型不可用仍入收件箱通知，不启动任何模型回合；可选原生提醒如实标记不可用', async t => {
  const env = makeEnv(t, { live: false })
  const rule = env.service.saveRule({ title: '离线也提醒', message: '离线: {summary}', eventTypes: ['comment'], spaceId: SPACE_A.id })
  const inboxOnly = env.service.saveRule({ title: '仅收件箱', eventTypes: ['comment'], spaceId: null })
  await env.service.consumeEvents({ events: [event('201')] })
  const rows = env.service.deliveries()
  assert.equal(rows.length, 2)
  const targeted = rows.find(row => row.ruleId === rule.id)
  const plain = rows.find(row => row.ruleId === inboxOnly.id)
  assert.equal(targeted.status, 'delivered')
  assert.equal(targeted.deliveredAt, new Date(T0).toISOString())
  assert.equal(targeted.noticeStatus, 'unavailable')
  assert.match(targeted.noticeError, /model provider unavailable/)
  assert.equal(plain.noticeStatus, 'not-requested')
  assert.equal(plain.status, 'delivered')
  assert.equal(env.turns.length, 0)

  const snapshot = buildInboxSnapshot({ eventDeliveries: rows, nowMs: T0 + 1000 })
  assert.equal(snapshot.notifications.length, 2, 'ordinary event notices stay available in inbox while model is offline')
  assert.equal(snapshot.filters.system, 2)
  assert.ok(snapshot.notifications.every(row => row.ruleType === 'event' && row.issueKey === KEY && row.eventKind === 'comment' && row.deliveredAt))
  assert.ok(snapshot.notifications.some(row => row.title === '离线也提醒' && /离线: 评论 201/.test(row.message)))
})

test('停用、删除一条规则只影响自己，其他事件规则与历史记录不受影响', async t => {
  const env = makeEnv(t)
  const first = env.service.saveRule({ title: '规则一', eventTypes: ['comment', 'issue-facts'], spaceId: SPACE_A.id })
  const second = env.service.saveRule({ title: '规则二', eventTypes: ['comment'], spaceId: SPACE_B.id })
  await env.service.consumeEvents({ events: [event('301')] })
  assert.equal(env.service.deliveries().length, 2)
  assert.equal(env.injected.a.length, 1)
  assert.equal(env.injected.b.length, 1)

  env.setNow(T0 + 1000)
  const paused = env.service.setRuleEnabled(first.id, false)
  assert.equal(paused.enabled, false)
  await env.service.consumeEvents({ events: [event('302', 'issue-facts')] })
  assert.equal(env.service.deliveries().filter(row => row.ruleId === first.id).length, 1, 'disabled rule does not fire')
  assert.equal(env.service.deliveries().filter(row => row.ruleId === second.id).length, 1, 'second rule ignores non-matching kind')
  await env.service.consumeEvents({ events: [event('303')] })
  assert.equal(env.service.deliveries().filter(row => row.ruleId === first.id).length, 1)
  assert.equal(env.service.deliveries().filter(row => row.ruleId === second.id).length, 2, 'other rule keeps receiving')
  assert.equal(env.injected.a.length, 1)
  assert.equal(env.injected.b.length, 2)

  assert.equal(env.service.setRuleEnabled(first.id, true).enabled, true)
  env.setNow(T0 + 2000)
  assert.equal(env.service.deleteRule(first.id), true)
  assert.equal(env.service.deleteRule(first.id), false)
  assert.equal(env.service.listRules().map(rule => rule.id).join(','), second.id)
  await env.service.consumeEvents({ events: [event('304')] })
  assert.equal(env.service.deliveries().filter(row => row.ruleId === first.id).length, 1, 'deleted rule history retained, no new delivery')
  assert.equal(env.service.deliveries().filter(row => row.ruleId === second.id).length, 3, 'remaining rule unaffected by deletion')
  assert.equal(env.injected.b.length, 3)
})

test('规则校验、工单范围、启停取消待发提醒、清理与保留期限', async t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: '' }), /通知标题/)
  assert.throws(() => env.service.saveRule({ title: 'x', eventTypes: ['bogus'] }), /不支持的事件类型/)
  assert.throws(() => env.service.saveRule({ title: 'x', issueKey: 'no-number' }), /工单范围/)
  assert.throws(() => env.service.saveRule({ title: 'x', spaceId: 'missing' }), /通知空间不存在/)
  assert.throws(() => env.service.setRuleEnabled('missing', false), /不存在/)
  const rule = env.service.saveRule({ title: '限定工单', eventTypes: ['comment'], issueKey: 'acme/example#1', spaceId: null })
  assert.equal(eventMatchesRule(rule, event('1')), true)
  assert.equal(eventMatchesRule(rule, event('1', 'comment', { issueKey: 'github.com/acme/other#1' })), false)
  assert.equal(eventMatchesRule(rule, event('1', 'issue-facts')), false)
  await env.service.consumeEvents({ events: [event('401')] })
  const rows = env.service.deliveries()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].eventId, KEY + '/comment/401')
  env.setNow(T0 + 31 * 24 * 60 * 60 * 1000)
  assert.equal(env.service.pruneHistory({ nowMs: T0 + 31 * 24 * 60 * 60 * 1000 }).removed, 1)
  env.service.saveRule({ title: '待清理' })
  env.service.clearAll()
  assert.equal(env.service.listRules().length, 0)
  assert.equal(env.service.deliveries().length, 0)
  assert.deepEqual(env.readDisk(), { version: 1, rules: {}, deliveries: {} })
})

test('停用时仅取消该规则待发原生提醒，已投递历史和其他规则保留', async t => {
  const env = makeEnv(t, { live: false })
  const first = env.service.saveRule({ title: '待发一', eventTypes: ['comment'], spaceId: SPACE_A.id })
  const second = env.service.saveRule({ title: '待发二', eventTypes: ['comment'], spaceId: SPACE_B.id })
  await env.service.consumeEvents({ events: [event('501')] })
  assert.equal(env.service.deliveries().filter(row => row.noticeStatus === 'unavailable').length, 2)
  env.service.setRuleEnabled(first.id, false)
  const rows = env.service.deliveries()
  const firstRow = rows.find(row => row.ruleId === first.id)
  const secondRow = rows.find(row => row.ruleId === second.id)
  assert.equal(firstRow.noticeStatus, 'cancelled')
  assert.equal(firstRow.noticeError, 'rule disabled')
  assert.equal(firstRow.status, 'delivered', 'inbox delivery already happened and stays historical')
  assert.equal(secondRow.noticeStatus, 'unavailable', 'other rule retry state untouched')
  assert.equal(env.service.deleteRule(second.id), true)
  assert.equal(env.service.deliveries().find(row => row.ruleId === second.id).noticeStatus, 'cancelled')
})

test('工单范围严格校验并规范化大小写/URL/带 host 引用，按完整键精确匹配且兼容旧台账短键', async t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: '坏短引用', issueKey: '#12' }), /工单范围/)
  assert.throws(() => env.service.saveRule({ title: '坏无组织', issueKey: 'api-doc#12' }), /工单范围/)
  assert.throws(() => env.service.saveRule({ title: '坏斜杠', issueKey: 'acme/example/issues/12' }), /工单范围/)
  const fromUrl = env.service.saveRule({ title: 'URL', issueKey: 'https://github.com/Acme-Org/API-Doc/issues/12' })
  assert.equal(fromUrl.issueKey, 'github.com/acme-org/api-doc#12')
  const fromOwnerRepo = env.service.saveRule({ title: '大小写', issueKey: 'Acme-Org/API-Doc#12' })
  assert.equal(fromOwnerRepo.issueKey, 'github.com/acme-org/api-doc#12')
  const fromHost = env.service.saveRule({ title: '带host', issueKey: 'github.com/Acme-Org/API-Doc#12' })
  assert.equal(fromHost.issueKey, 'github.com/acme-org/api-doc#12')
  const canonicalEvent = { id: 'github.com/acme-org/api-doc#12/comment/1', issueKey: 'github.com/acme-org/api-doc#12', kind: 'comment' }
  assert.equal(eventMatchesRule(fromUrl, canonicalEvent), true)
  assert.equal(eventMatchesRule(fromOwnerRepo, canonicalEvent), true)
  assert.equal(eventMatchesRule(fromHost, canonicalEvent), true)
  assert.equal(eventMatchesRule({ enabled: true, eventTypes: ['comment'], issueKey: 'github.com/acme-org/api-doc#12' }, { ...canonicalEvent, issueKey: 'github.com/other-org/api-doc#12' }), false)
  assert.equal(eventMatchesRule({ enabled: true, eventTypes: ['comment'], issueKey: 'api-doc#12' }, { ...canonicalEvent, issueKey: 'github.com/other-org/api-doc#12' }), false, 'legacy malformed ownerless filter never cross-matches another org')
  assert.equal(eventMatchesRule({ enabled: true, eventTypes: ['comment'], issueKey: 'Acme-Org/API-Doc#12' }, canonicalEvent), true, 'legacy owner/repo key matches canonical persisted key case-insensitively')
})

test('并发删除/停用/编辑不会按旧规则快照落盘或注入', async t => {
  let env
  let releaseA
  let signalStarted
  const started = new Promise(resolve => { signalStarted = resolve })
  const gate = new Promise(resolve => { releaseA = () => resolve({ agent: env.agentA }) })
  env = makeEnv(t, {
    agentsGet: () => undefined,
    resolveAgent: async id => {
      if (id === 'manager-a') { signalStarted(); return await gate }
      if (id === 'manager-b') return { agent: env.agentB }
      return { agent: undefined }
    },
  })
  env.setNow(T0)
  const a = env.service.saveRule({ title: 'RuleA', eventTypes: ['comment'], spaceId: SPACE_A.id })
  env.setNow(T0 + 1)
  const b = env.service.saveRule({ title: 'RuleB-delete', eventTypes: ['comment'], spaceId: SPACE_B.id })
  env.setNow(T0 + 2)
  const c = env.service.saveRule({ title: 'RuleC-disable', eventTypes: ['comment'], spaceId: SPACE_B.id })
  env.setNow(T0 + 3)
  const d = env.service.saveRule({ title: 'RuleD-edit', eventTypes: ['comment'], spaceId: SPACE_B.id })
  env.setNow(T0 + 4)

  const consuming = env.service.consumeEvents({ events: [event('601')] })
  await started
  assert.equal(env.readDisk().deliveries['event:' + a.id + '@' + KEY + '/comment/601'].noticeStatus, 'sending')
  assert.equal(env.service.deleteRule(b.id), true)
  assert.equal(env.service.setRuleEnabled(c.id, false).enabled, false)
  const editedD = env.service.saveRule({ id: d.id, title: 'RuleD-RENAMED', eventTypes: ['issue-facts'] })
  assert.equal(editedD.title, 'RuleD-RENAMED')
  releaseA()
  await consuming

  const rows = env.service.deliveries()
  assert.deepEqual(rows.map(row => row.ruleId), [a.id], 'only still-valid A delivered; deleted B, disabled C and edited non-matching D never wrote rows')
  assert.equal(env.injected.a.length, 1, 'A received exactly once')
  assert.equal(env.injected.b.length, 0, 'deleted B / disabled C / edited D never injected into target B')
  assert.equal(rows.some(row => row.title === 'RuleD-edit' || row.title === 'RuleD-RENAMED'), false)
  assert.equal(rows.some(row => row.ruleId === b.id || row.ruleId === c.id || row.ruleId === d.id), false)
  assert.deepEqual(Object.keys(env.readDisk().deliveries), ['event:' + a.id + '@' + KEY + '/comment/601'])
})

test('发送中崩溃核对期间被并发取消的封条保持 cancelled，不被旧快照覆盖', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-event-rules-race-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const rowId = 'event:r-race@' + KEY + '/comment/701'
  const rule = { id: 'r-race', title: '发送中规则', message: '正文', eventTypes: ['comment'], issueKey: null, spaceId: SPACE_A.id, enabled: true, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() }
  const row = {
    id: rowId, ruleId: rule.id, ruleType: 'event', kind: 'event', intervalMinutes: null, title: rule.title, message: rule.message,
    eventId: KEY + '/comment/701', eventKind: 'comment', issueKey: KEY, eventSummary: '评论 701', sourceSpaceId: SPACE_A.id,
    spaceId: SPACE_A.id, scheduledAt: new Date(T0).toISOString(), eventAt: new Date(T0).toISOString(), triggeredAt: new Date(T0).toISOString(), deliveredAt: new Date(T0).toISOString(), matchedAt: new Date(T0).toISOString(),
    status: 'delivered', sessionId: 'manager-a', noticeStatus: 'sending', noticeAttempts: 1, noticeError: null, noticeDeliveredAt: null, noticeSealedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
  }
  fs.writeFileSync(path.join(stateDir, 'automation-events.json'), JSON.stringify({ version: 1, rules: { [rule.id]: rule }, deliveries: { [rowId]: row } }, null, 2))
  let releaseEvents
  let signalEvents
  const waiting = new Promise(resolve => { signalEvents = resolve })
  const gate = new Promise(resolve => { releaseEvents = () => resolve({ records: [] }) })
  const env = makeEnv(t, { stateDir, events: async () => { signalEvents(); return await gate } })
  const retrying = env.service.retry()
  await waiting
  env.service.setRuleEnabled(rule.id, false)
  releaseEvents()
  await retrying
  assert.equal(env.service.deliveries()[0].noticeStatus, 'cancelled', 'concurrent cancellation wins over crash-verification result')
  assert.equal(env.service.deliveries()[0].noticeError, 'rule disabled')
})

test('空间暂停/归档后重试不注入；先前无目标的空间就绪后允许重新取得目标投递', async t => {
  const env = makeEnv(t, { live: false })
  env.registryEntries.find(entry => entry.id === 'ws-b').sessionIds = []
  const pausedRule = env.service.saveRule({ title: '将暂停空间', eventTypes: ['comment'], spaceId: SPACE_A.id })
  const laterRule = env.service.saveRule({ title: '稍后恢复的离线会话', eventTypes: ['comment'], spaceId: SPACE_B.id })
  await env.service.consumeEvents({ events: [event('801')] })
  let rows = env.service.deliveries()
  assert.equal(rows.find(row => row.ruleId === pausedRule.id).noticeStatus, 'unavailable')
  assert.equal(rows.find(row => row.ruleId === laterRule.id).sessionId, null, 'offline resolve yields no trusted session yet')

  env.spaceA.lifecycle = { state: 'paused', since: new Date(T0 + 1000).toISOString(), reason: null }
  env.spaceB.lifecycle = { state: 'archived', since: new Date(T0 + 1000).toISOString(), reason: null }
  await env.service.retry()
  rows = env.service.deliveries()
  assert.equal(rows.find(row => row.ruleId === pausedRule.id).noticeStatus, 'space-paused')
  assert.equal(rows.find(row => row.ruleId === laterRule.id).noticeStatus, 'space-archived')
  assert.equal(env.injected.a.length, 0)
  assert.equal(env.injected.b.length, 0)

  env.spaceB.lifecycle = { state: 'active', since: new Date(T0 + 2000).toISOString(), reason: null }
  // A newly available manager target for a row that previously had sessionId null may retry.
  const first = makeEnv(t, { live: false })
  first.registryEntries.find(entry => entry.id === 'ws-b').sessionIds = []
  const retryRule = first.service.saveRule({ title: '稍后可用', eventTypes: ['comment'], spaceId: SPACE_B.id })
  await first.service.consumeEvents({ events: [event('802')] })
  assert.equal(first.service.deliveries()[0].sessionId, null)
  first.agentB.status = 'idle'
  const agents = { get: id => id === 'manager-b' ? first.agentB : undefined }
  // Re-open the same ledger with a live target for manager-b.
  first.service.dispose()
  const ready = makeEnv(t, { stateDir: first.root, live: true, nowMs: T0 + 3000 })
  t.after(() => fs.rmSync(first.root, { recursive: true, force: true }))
  await ready.service.retry()
  const readyRow = ready.service.deliveries().find(row => row.ruleId === retryRule.id)
  assert.equal(readyRow.sessionId, 'manager-b', 'retry resolves the newly ready session instead of staying stuck on null')
  assert.equal(readyRow.noticeStatus, 'delivered')
  assert.equal(ready.injected.b.length, 1)
})

test('Hive 停用闸门期间 retry 不向原生会话注入，恢复后同一待发提醒只投递一次', async t => {
  let active = true
  const env = makeEnv(t, { live: false, canDeliver: () => active })
  const rule = env.service.saveRule({ title: '闸门测试', eventTypes: ['comment'], spaceId: SPACE_A.id })
  await env.service.consumeEvents({ events: [event('901')] })
  assert.equal(env.service.deliveries()[0].noticeStatus, 'unavailable')
  active = false
  // Live session becomes available, but Hive is disabled: retry must stay inert.
  env.service.dispose()
  const gated = makeEnv(t, { stateDir: env.root, live: true, canDeliver: () => active, nowMs: T0 + 1000 })
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  await gated.service.retry()
  assert.equal(gated.injected.a.length, 0, 'no native inject while Hive gate is inactive')
  assert.equal(gated.service.deliveries().find(row => row.ruleId === rule.id).noticeStatus, 'unavailable')
  active = true
  await gated.service.retry()
  assert.equal(gated.injected.a.length, 1, 'after gate resumes the same pending notice is delivered once')
  assert.equal(gated.service.deliveries().find(row => row.ruleId === rule.id).noticeStatus, 'delivered')
  await gated.service.retry()
  assert.equal(gated.injected.a.length, 1, 'subsequent retries never duplicate delivered notice')
})
