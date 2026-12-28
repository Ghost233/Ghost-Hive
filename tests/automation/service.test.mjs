import { resumeManagement, waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openManagedPollStore } from '../../plugin/dsh-ghost-hive/lib/poll/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openAutomationStore, AutomationStoreError } from '../../plugin/dsh-ghost-hive/lib/automation/store.js'
import { createAutomationService, AUTOMATION_NOTICE_PREFIX, AUTOMATION_SOURCE_KIND } from '../../plugin/dsh-ghost-hive/lib/automation/event-service.js'
import { setupFixture, createNativeHost, bootPlugin, applyFakeGhEnv, waitFor, REF } from './helpers.mjs'

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugin/dsh-ghost-hive')

function makeLocalService(fx, nativeHost, extra = {}) {
  const pollStore = openManagedPollStore(path.join(fx.stateDir, 'managed-poll.json'))
  const executionStore = openExecutionStore(path.join(fx.stateDir, 'executions.json'))
  const lifecycle = openLifecycleGate(path.join(fx.stateDir, 'lifecycle.json'))
  const store = openHiveStore(path.join(fx.stateDir, 'spaces.json'))
  const svc = createAutomationService({
    ctx: { sessionController: nativeHost.sessionController, agents: nativeHost.agentsRegistry },
    store, pollStore, executionStore, lifecycle, stateDir: fx.stateDir,
    config: { automationStartupDelayMs: 1_500_000, automationIntervalMs: 1_500_000 },
    ...extra,
  })
  return { svc, pollStore, executionStore, lifecycle, store }
}

function makeChange(fx, id, overrides = {}) {
  return { id, issueKey: REF.key, spaceId: fx.spaceId, kind: 'comment', at: '2026-12-26T04:00:00.000Z', summary: '事件 ' + id, ...overrides }
}

function deliveriesOnDisk(fx) {
  const doc = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'automation.json'), 'utf8'))
  return Object.values(doc.deliveries)
}

test('补查定时器无规则不刷新，周期只消费共享轮询结果', async t => {
  const fx = setupFixture()
  t.after(() => fx.cleanup())
  let refreshes = 0, startup, periodic
  const timers = { setTimeout(fn) { startup = fn }, setInterval(fn) { periodic = fn } }
  const { svc } = makeLocalService(fx, createNativeHost(), { timers, refreshSource: async () => { refreshes++ } })
  svc.start()
  startup()
  await svc.catchUp({ refreshSource: false })
  assert.equal(refreshes, 0)
  svc.upsertRule({ id: 'r', spaceId: fx.spaceId, target: { sessionId: 's' } })
  periodic()
  await svc.catchUp({ refreshSource: false })
  assert.equal(refreshes, 0)
})
test('规则改收件人后不向旧会话补投已登记的消息', async t => {
  const fx = setupFixture(), host = createNativeHost()
  t.after(() => fx.cleanup())
  const { svc, pollStore } = makeLocalService(fx, host)
  const target = sessionId => svc.upsertRule({ id: 'r', spaceId: fx.spaceId, target: { sessionId } })
  target('old')
  await svc.catchUp()
  pollStore.addChange(makeChange(fx, 'prior'))
  svc.collect()
  target('new')
  await svc.catchUp()
  assert.ok(!host.injected.some(entry => entry.sessionId === 'old'))
})

test('自动化台账：规则软删除、投递幂等、delivered 必须带可信回执且不可回退、clearAll 同时清空内存与磁盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auto-store-'))
  try {
    const file = path.join(dir, 'automation.json')
    const store = openAutomationStore(file)
    assert.deepEqual(store.snapshot(), { version: 1, rules: {}, deliveries: {}, activation: null })
    const a1 = store.ensureActivation({ now: '2026-12-26T01:00:00.000Z', baselineChangeIds: ['old-1'] })
    assert.equal(a1.firstActivation, true)
    const a2 = store.ensureActivation({ now: '2026-12-26T02:00:00.000Z', baselineChangeIds: ['other'] })
    assert.equal(a2.firstActivation, false)
    assert.deepEqual(a2.activation.baselineChangeIds, ['old-1'], '首次激活基线只写一次')

    store.upsertRule({ id: 'r1', spaceId: 'sp-1', target: { sessionId: 's-1' }, at: '2026-12-26T01:00:00.000Z' })
    store.upsertRule({ id: 'r2', spaceId: 'sp-1', target: { sessionId: 's-2' }, at: '2026-12-26T01:00:00.000Z' })
    store.setRuleEnabled('r1', false)
    store.removeRule('r2')
    assert.deepEqual(store.listRules().map(r => r.id), [], '默认只列出仍有效的规则')
    assert.equal(store.getRule('r1').enabled, false)
    assert.equal(store.getRule('r2').deleted, true)
    assert.equal(store.getRule('r2').enabled, false)

    const first = store.registerDelivery({ deliveryId: 'd-a', ruleId: 'r1', spaceId: 'sp-1', eventId: 'e-1', issueKey: 'github.com/acme/example#1', sessionId: 's-1', kind: 'comment', summary: 'x' })
    assert.equal(first.created, true)
    assert.equal(first.row.status, 'registered')
    const again = store.registerDelivery({ deliveryId: 'd-a', ruleId: 'r1', spaceId: 'sp-1', eventId: 'e-1', issueKey: 'github.com/acme/example#1', sessionId: 's-1', kind: 'comment', summary: 'x' })
    assert.equal(again.created, false, '同一 deliveryId 重复登记幂等')
    assert.throws(() => store.updateDelivery('d-a', { status: 'delivered' }), AutomationStoreError, 'delivered 必须携带可信回执')
    store.updateDelivery('d-a', { status: 'delivered', receipt: { kind: 'inject', sessionId: 's-1', at: '2026-12-26T01:05:00.000Z' } })
    assert.throws(() => store.updateDelivery('d-a', { status: 'pending' }), AutomationStoreError, '已成功投递绝不回退')
    assert.equal(store.getDelivery('d-a').status, 'delivered')

    store.clearAll()
    assert.deepEqual(store.snapshot(), { version: 1, rules: {}, deliveries: {}, activation: null })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, rules: {}, deliveries: {}, activation: null })

    fs.writeFileSync(file, '{broken json')
    assert.throws(() => openAutomationStore(file), AutomationStoreError)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// The plugin's separate startup scan may inject a manager reminder during slow polling.
// Keep every other message visible to the assertions, including wrong targets and duplicates.
function automationNotices(host) {
  return host.injected.filter(({ sessionId, message }) => {
    if (message.source?.kind === 'hive-reminder') {
      assert.equal(sessionId, 'main-1')
      assert.ok(message.content[0].text.startsWith('[HIVE-REMINDER] '))
      return false
    }
    assert.equal(message.source?.kind, AUTOMATION_SOURCE_KIND)
    assert.ok(message.content[0].text.startsWith(AUTOMATION_NOTICE_PREFIX))
    return true
  })
}

test('中断时点1（事件登记前）：停机期间外部新评论未入 poll 台账，重启后经真实插件与 fake gh 补查投递且不重做', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  const restoreEnv = applyFakeGhEnv(fx)
  let b1, b2, b3
  try {
    b1 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b1.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    b1.app.automation.upsertRule({ id: 'r-keep', spaceId: fx.spaceId, target: { sessionId: 's-target' } })
    const baselinePoll = await b1.app.managedPoll.tick()
    assert.equal(baselinePoll.baseline, 1, '首次轮询建立工单基线')
    const first = await b1.app.automation.catchUp({ refreshSource: false })
    assert.equal(first.firstActivation, true)
    assert.equal(automationNotices(nativeHost).length, 0)
    b1.crashDispose()

    fx.addComment(101, '停机期间外部新评论：请接续处理', '2026-12-26T05:00:00Z')
    assert.deepEqual(fx.readJson('managed-poll.json').changes, [], '中断点精确落在事件登记前：评论已到 GitHub 但未写入 poll 变更台账')

    b2 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b2.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    const recovered = await b2.app.automation.catchUp({ refreshSource: true })
    assert.equal(recovered.firstActivation, false, '重启恢复不是首次启用')
    assert.equal(recovered.delivered, 1, '补查登记前遗漏事件并接续投递一次')
    assert.equal(automationNotices(nativeHost).length, 1)
    assert.equal(automationNotices(nativeHost)[0].sessionId, 's-target')
    assert.equal(nativeHost.prompts.length, 0, '普通通知使用非唤醒注入，绝不启动模型回合')
    assert.ok(b2.app.managedPoll.listChanges().some(c => c.issueKey === REF.key), '外部遗漏事件已由真实 #137 轮询登记入台账')
    const rows = deliveriesOnDisk(fx)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'delivered')
    assert.ok(rows[0].receipt, '投递回执已落盘')
    b2.crashDispose()

    b3 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b3.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    const again = await b3.app.automation.catchUp({ refreshSource: true })
    assert.equal(again.delivered, 0)
    assert.equal(automationNotices(nativeHost).length, 1, '已成功项绝不重做')
    assert.equal(nativeHost.prompts.length, 0)
    b3.crashDispose()
  } finally {
    try { b1?.crashDispose() } catch {}
    try { b2?.crashDispose() } catch {}
    try { b3?.crashDispose() } catch {}
    restoreEnv()
    fx.cleanup()
  }
})

test('中断时点2（登记后投递前）：poll 已登记但投递行未建或已 registered 未发出，重启后接续且成功项不重做', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-a' } })
    await s1.svc.catchUp({ refreshSource: false })
    // 中断 A：pollStore 已提交变更，但自动化尚未建 delivery 行
    s1.pollStore.addChange(makeChange(fx, 'chg-2a'))
    // 中断 B：另一变更已建 registered 行但尚未发出
    s1.pollStore.addChange(makeChange(fx, 'chg-2b'))
    s1.svc.collect()
    // 先让 chg-2b 中的一条成功？这里 chg-2a 无投递行、chg-2b 已 registered，两者都未发送
    assert.equal(deliveriesOnDisk(fx).filter(d => d.eventId === 'chg-2b').length, 1)
    s1.svc.dispose()

    const s2 = makeLocalService(fx, nativeHost)
    const r2 = await s2.svc.catchUp({ refreshSource: false })
    assert.equal(r2.delivered, 2, '未建投递行与已登记未发送项均接续完成')
    assert.equal(nativeHost.injected.length, 2)
    s2.svc.dispose()

    const s3 = makeLocalService(fx, nativeHost)
    const r3 = await s3.svc.catchUp({ refreshSource: false })
    assert.equal(r3.delivered, 0)
    assert.ok(r3.alreadyDelivered >= 2)
    assert.equal(nativeHost.injected.length, 2, '重复重启不重做已成功项')
    s3.svc.dispose()
  } finally { fx.cleanup() }
})

test('中断时点2补充：目标会话回合中时 pending 安静延后，不启动模型，空闲后续投一次', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  nativeHost.agentStatus['s-busy'] = 'running'
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-busy' } })
    await s1.svc.catchUp()
    s1.pollStore.addChange(makeChange(fx, 'e-busy'))
    const r1 = await s1.svc.catchUp()
    assert.equal(r1.delivered, 0)
    assert.equal(r1.pending, 1)
    assert.equal(nativeHost.injected.length, 0)
    assert.equal(deliveriesOnDisk(fx)[0].status, 'pending')
    nativeHost.agentStatus['s-busy'] = 'idle'
    const r2 = await s1.svc.catchUp()
    assert.equal(r2.delivered, 1)
    assert.equal(nativeHost.injected.length, 1)
    assert.equal(nativeHost.prompts.length, 0)
    s1.svc.dispose()
  } finally { fx.cleanup() }
})

test('中断时点3（投递后回执未落盘）：磁盘停留 sending 但原生日志已有信封，重启按可信回执补认绝不重发', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-a' } })
    await s1.svc.catchUp()
    s1.pollStore.addChange(makeChange(fx, 'e-receipt'))
    const realUpdate = s1.svc.store.updateDelivery.bind(s1.svc.store)
    s1.svc.store.updateDelivery = (id, patch) => {
      if (patch?.status === 'delivered') throw new Error('simulated crash before receipt persisted')
      return realUpdate(id, patch)
    }
    await assert.rejects(() => s1.svc.catchUp(), /simulated crash before receipt persisted/)
    s1.svc.store.updateDelivery = realUpdate
    assert.equal(nativeHost.injected.length, 1, '外部注入已经发生了一次')
    const stuck = deliveriesOnDisk(fx).filter(d => d.status === 'sending')
    assert.equal(stuck.length, 1, '磁盘回执未落盘，停留 sending')
    s1.svc.dispose()

    const s2 = makeLocalService(fx, nativeHost)
    const verified = await s2.svc.catchUp({ refreshSource: false })
    assert.equal(verified.verified, 1, '重启后按原生日志可信回执补认投递')
    assert.equal(verified.delivered, 0, '核实已有投递时不重新发送')
    assert.equal(nativeHost.injected.length, 1, '回执未落盘恢复不得产生第二次外部投递')
    const done = deliveriesOnDisk(fx).find(d => d.status === 'delivered')
    assert.ok(done && done.receipt, '补认后落盘 delivered 回执')
    assert.equal(s2.svc.store.listDeliveries().some(d => d.status === 'sending' || d.status === 'needs-verification'), false)
    s2.svc.dispose()
  } finally { fx.cleanup() }
})

test('结果不明先核实不盲重发：sending/needs-verification 在日志无据或不可读时绝不重发，日志迟到后补认', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-a' } })
    await s1.svc.catchUp()
    s1.pollStore.addChange(makeChange(fx, 'e-u1'))
    s1.pollStore.addChange(makeChange(fx, 'e-u2'))
    s1.svc.collect()
    const rows = s1.svc.store.listDeliveries()
    assert.equal(rows.length, 2)
    for (const row of rows) s1.svc.store.updateDelivery(row.deliveryId, { status: 'sending' })
    nativeHost.failEventsRead = true // 日志暂不可读 -> nativeNoticeExists 返回 null（结果不明）
    const r1 = await s1.svc.catchUp()
    assert.equal(nativeHost.injected.length, 0, '日志不可读绝不盲重发')
    assert.equal(r1.delivered, 0)
    assert.ok(s1.svc.store.listDeliveries().every(d => d.status === 'needs-verification' || d.status === 'sending'))

    // 日志恢复可读但确实没有记录 -> false（无据也不盲重发）
    nativeHost.failEventsRead = false
    await s1.svc.catchUp()
    assert.equal(nativeHost.injected.length, 0)
    assert.ok(s1.svc.store.listDeliveries().every(d => d.status === 'needs-verification'))

    // 模拟第一条的原生日志迟到落盘（与信封格式完全一致的记录）
    const firstRow = rows[0]
    const envelopeText = AUTOMATION_NOTICE_PREFIX + JSON.stringify({ deliveryId: firstRow.deliveryId, ruleId: firstRow.ruleId, eventId: firstRow.eventId })
    nativeHost.recordsBySession[firstRow.sessionId] = [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'late-msg', role: 'user', source: { kind: AUTOMATION_SOURCE_KIND, form: 'notice', summary: 'late' }, content: [{ type: 'text', text: envelopeText }] }] } } }]
    const r3 = await s1.svc.catchUp()
    assert.equal(r3.verified, 1, '迟到日志出现后凭可信证据补认')
    assert.equal(nativeHost.injected.length, 0, '补认过程从不重新投递')
    const finalRows = s1.svc.store.listDeliveries()
    assert.equal(finalRows.filter(d => d.status === 'delivered').length, 1)
    assert.equal(finalRows.filter(d => d.status === 'needs-verification').length, 1)
    s1.svc.dispose()
  } finally { fx.cleanup() }
})

test('首次启用与重启恢复有别：首次启用不倒灌既有来源变更，重启接续停机期间新增变更', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-keep' } })
    s1.pollStore.addChange(makeChange(fx, 'pre-existing'))
    const first = await s1.svc.catchUp()
    assert.equal(first.firstActivation, true, '首次启用记录起点')
    assert.equal(first.delivered, 0, '首次启用不倒灌已存在的来源变更')
    assert.equal(nativeHost.injected.length, 0)

    s1.pollStore.addChange(makeChange(fx, 'live-1'))
    const live = await s1.svc.catchUp()
    assert.equal(live.delivered, 1)
    assert.equal(nativeHost.injected.length, 1)
    s1.svc.dispose()

    // 停机期间来源台账新增事件（含离线期间新增投递行）
    const offline = makeLocalService(fx, nativeHost)
    offline.pollStore.addChange(makeChange(fx, 'downtime-1'))
    offline.svc.dispose()

    const s2 = makeLocalService(fx, nativeHost)
    const restarted = await s2.svc.catchUp()
    assert.equal(restarted.firstActivation, false)
    assert.equal(restarted.delivered, 1, '重启补查停机期间的未处理项')
    assert.equal(nativeHost.injected.length, 2)
    const texts = nativeHost.noticeTexts('s-keep').join('\n')
    assert.ok(texts.includes('downtime-1') || texts.includes('事件 downtime-1'))
    assert.ok(!texts.includes('pre-existing'), '首次启用前的历史基线永不被补发')
    s2.svc.dispose()
  } finally { fx.cleanup() }
})

test('只恢复仍有效规则：停用/删除规则不恢复也不投递，其他规则不受影响', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'keep', spaceId: fx.spaceId, target: { sessionId: 's-keep' } })
    s1.svc.upsertRule({ id: 'off', spaceId: fx.spaceId, target: { sessionId: 's-off' } })
    s1.svc.upsertRule({ id: 'gone', spaceId: fx.spaceId, target: { sessionId: 's-gone' } })
    await s1.svc.catchUp()
    s1.pollStore.addChange(makeChange(fx, 'e-before'))
    s1.svc.collect()
    // 停机前/停机期间用户停用 off、删除 gone，并在停用后发生新事件 e-after
    s1.svc.setRuleEnabled('off', false)
    s1.svc.removeRule('gone')
    s1.pollStore.addChange(makeChange(fx, 'e-after'))
    s1.svc.dispose()

    const s2 = makeLocalService(fx, nativeHost)
    const r = await s2.svc.catchUp()
    assert.equal(r.delivered, 2, '仍启用规则 keep 的 e-before 与 e-after 两个未处理事件都恢复')
    assert.deepEqual(nativeHost.injected.map(x => x.sessionId), ['s-keep', 's-keep'])
    assert.ok(s2.svc.listDeliveries({ ruleId: 'off' }).every(d => d.status !== 'delivered'))
    assert.ok(s2.svc.listDeliveries({ ruleId: 'gone' }).every(d => d.status !== 'delivered'))
    assert.equal(s2.svc.listDeliveries().filter(d => d.eventId === 'e-after').length, 1, '停用/删除规则不为新事件登记投递')
    assert.equal(s2.svc.store.getRule('off').enabled, false, '恢复流程绝不自行启用已停用规则')
    assert.equal(s2.svc.store.getRule('gone').deleted, true, '恢复流程绝不复活已删除规则')
    assert.deepEqual(s2.svc.listRules().map(rule => rule.id), ['keep'])
    s2.svc.dispose()
  } finally { fx.cleanup() }
})

test('用户人工停止边界不被解除：manualGate 生效的执行不被自动化通知推动，恢复不修改 manualGate', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const execStore = openExecutionStore(path.join(fx.stateDir, 'executions.json'))
    const space = openHiveStore(path.join(fx.stateDir, 'spaces.json')).getSpace(fx.spaceId)
    const { record } = execStore.acquireSeat({ space, intake: { repoKey: 'github.com/acme/example', number: 1 }, slot: { slotId: 'slot-gate-1', issueKey: REF.key, spaceId: fx.spaceId, status: 'granted' } })
    execStore.update(record.id, next => { next.sessionId = 's-stopped-exec'; next.originalSessionId = 's-stopped-exec'; next.sessions = [{ sessionId: 's-stopped-exec', replaces: null, reason: 'initial' }]; next.manualGate = { active: true, reason: 'stopped', updatedAt: '2026-12-26T04:00:00.000Z' } })

    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r-stopped', spaceId: fx.spaceId, target: { sessionId: 's-stopped-exec' } })
    s1.svc.upsertRule({ id: 'r-other', spaceId: fx.spaceId, target: { sessionId: 's-other' }, kinds: ['issue-facts'] })
    await s1.svc.catchUp()
    s1.pollStore.addChange(makeChange(fx, 'ev-stopped', { kind: 'comment' }))
    s1.pollStore.addChange(makeChange(fx, 'ev-other', { kind: 'issue-facts', issueKey: 'github.com/acme/example#2' }))
    const r = await s1.svc.catchUp()
    assert.equal(r.delivered, 1)
    assert.deepEqual(nativeHost.injected.map(x => x.sessionId), ['s-other'], '人工停止的执行不被通知推动，其他规则不受影响')
    assert.equal(openExecutionStore(path.join(fx.stateDir, 'executions.json')).getById(record.id).manualGate.active, true, 'manualGate 保持人工停止状态不被清除')
    s1.svc.dispose()
  } finally { fx.cleanup() }
})

test('空间暂停与归档不被解除：暂停/归档期间不投递也不改空间状态，用户恢复 active 后补未处理项', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    s1.svc.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-space' } })
    await s1.svc.catchUp()
    fx.setSpaceState('paused', fx.spaceId, s1.store)
    s1.pollStore.addChange(makeChange(fx, 'ev-pause-1'))
    const p1 = await s1.svc.catchUp()
    assert.equal(p1.delivered, 0)
    assert.equal(nativeHost.injected.length, 0, '空间暂停时不投递')
    assert.equal(s1.store.getSpace(fx.spaceId).lifecycle.state, 'paused', '自动化绝不解除空间暂停')
    s1.svc.dispose()

    const s2 = makeLocalService(fx, nativeHost)
    s2.pollStore.addChange(makeChange(fx, 'ev-pause-2'))
    await s2.svc.catchUp()
    assert.equal(nativeHost.injected.length, 0, '重启后空间仍暂停则不补发')
    assert.equal(s2.store.getSpace(fx.spaceId).lifecycle.state, 'paused')

    fx.setSpaceState('active', fx.spaceId, s2.store) // 用户显式恢复空间
    const resumed = await s2.svc.catchUp()
    assert.equal(resumed.delivered, 2, '空间由用户恢复后补投暂停期间未处理项各一次')
    assert.equal(nativeHost.injected.length, 2)

    fx.setSpaceState('archived', fx.spaceId, s2.store)
    s2.pollStore.addChange(makeChange(fx, 'ev-arch'))
    const arch = await s2.svc.catchUp()
    assert.equal(arch.delivered, 0)
    assert.equal(nativeHost.injected.length, 2, '归档空间不恢复投递')
    assert.equal(s2.store.getSpace(fx.spaceId).lifecycle.state, 'archived')
    s2.svc.dispose()
  } finally { fx.cleanup() }
})

test('Hive 全局停用闸门与既有人工恢复边界不被解除：主动暂停并卸载后重启/核对均不自动恢复，人工继续后才补查', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  let b1, b2, b3
  const restoreEnv = applyFakeGhEnv(fx)
  const lifecycleFile = path.join(fx.stateDir, 'lifecycle.json')
  try {
    b1 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b1.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    b1.app.automation.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-life' } })
    await b1.app.automation.catchUp()
    const remote = b1.app.hiveRemote
    await remote.changeScheduling('pause', await remote.schedulingStatus(), true)
    b1.gracefulDispose()
    assert.equal(openLifecycleGate(lifecycleFile).phase(), 'disabled')

    // 直接往来源台账写入停机/停用期间发现的事件（在插件未打开前落盘）
    openManagedPollStore(path.join(fx.stateDir, 'managed-poll.json')).addChange(makeChange(fx, 'ev-disabled'))
    b2 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    const disabledRun = await b2.app.automation.catchUp({ refreshSource: true })
    assert.equal(disabledRun.skippedReason, 'hive-inactive')
    assert.equal(nativeHost.injected.length, 0, 'Hive 停用期间重启不执行自动化补查')
    await waitForReconciliation(b2.tool('hive_lifecycle'))
    assert.equal(openLifecycleGate(lifecycleFile).phase(), 'awaiting-manual-resume', 'Hive 停用闸门不被重启解除')
    b2.crashDispose()

    b3 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await waitForReconciliation(b3.tool('hive_lifecycle'))
    const awaitingRun = await b3.app.automation.catchUp()
    assert.equal(awaitingRun.skippedReason, 'hive-inactive')
    assert.equal(nativeHost.injected.length, 0, '待人工继续阶段仍不自动恢复投递')
    assert.equal(openLifecycleGate(lifecycleFile).phase(), 'awaiting-manual-resume', '既有人工恢复边界不被绕过')

    // 仅显式人工授权后才打开闸门
    await resumeManagement(b3.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    assert.equal(openLifecycleGate(lifecycleFile).phase(), 'active')
    const afterHuman = await b3.app.automation.catchUp({ refreshSource: false })
    assert.equal(afterHuman.delivered, 1)
    assert.equal(automationNotices(nativeHost).length, 1, '人工继续后只补未处理项一次')
    b3.crashDispose()
  } finally {
    try { b1?.crashDispose() } catch {}
    try { b2?.crashDispose() } catch {}
    try { b3?.crashDispose() } catch {}
    restoreEnv()
    fx.cleanup()
  }
})

test('多规则共享同一来源变更时匹配目标各自收到一次且不启动模型；真实插件启动定时器自动补查与 /hive-clear-data 清理自动化台账', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  const restoreEnv = applyFakeGhEnv(fx)
  let b1, b2
  try {
    b1 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b1.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    b1.app.automation.upsertRule({ id: 'r1', spaceId: fx.spaceId, target: { sessionId: 's-one' } })
    b1.app.automation.upsertRule({ id: 'r2', spaceId: fx.spaceId, target: { sessionId: 's-two' } })
    b1.app.automation.upsertRule({ id: 'r3-disabled', spaceId: fx.spaceId, target: { sessionId: 's-three' }, enabled: false })
    await b1.app.automation.catchUp()
    // Exercise the independent startup reminder even on fast machines.
    await b1.app.reminders.scan()
    fx.addComment(201, '多规则共享来源事件', '2026-12-26T05:10:00Z')
    await b1.app.managedPoll.tick()
    const r1 = await b1.app.automation.catchUp({ refreshSource: false })
    assert.equal(r1.delivered, 2, '匹配的两条启用规则各自投递一次，停用规则不投递')
    assert.ok(nativeHost.injected.some(row => row.message.source?.kind === 'hive-reminder'))
    const targets = () => automationNotices(nativeHost).map(row => row.sessionId).sort()
    assert.deepEqual(targets(), ['s-one', 's-two'])
    assert.equal(nativeHost.prompts.length, 0)
    b1.crashDispose()

    // 停机期间再来一条未登记投递的事件，重启靠插件自身 startup 定时器自动补查
    const sMid = makeLocalService(fx, nativeHost)
    sMid.pollStore.addChange(makeChange(fx, 'ev-timer'))
    sMid.svc.dispose()
    b2 = bootPlugin(fx.stateDir, { automationStartupDelayMs: 20, automationIntervalMs: 60_000 }, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    await resumeManagement(b2.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    await waitFor(() => targets().length >= 4)
    const expected = ['s-one', 's-one', 's-two', 's-two']
    assert.deepEqual(targets(), expected)
    assert.equal(nativeHost.prompts.length, 0)
    await b2.app.automation.catchUp()
    assert.deepEqual(targets(), expected, '定时器自动补查后再次手动核对不重复投递')
    const receipts = automationNotices(nativeHost).map(({ message }) => JSON.parse(message.content[0].text.slice(AUTOMATION_NOTICE_PREFIX.length)))
    assert.equal(new Set(receipts.map(item => item.deliveryId)).size, 4)
    assert.deepEqual(receipts.filter(item => item.eventId === 'ev-timer').map(item => item.ruleId).sort(), ['r1', 'r2'])
    assert.equal(nativeHost.prompts.length, 0)

    // 走真实注册的 /hive-clear-data 命令清除全部台账
    let answer = '确认清除 Hive 数据'
    const b3 = bootPlugin(fx.stateDir, {}, {
      workspaceRegistry: fx.workspaceRegistry,
      userQuestions: { ask: async req => ({ answers: [{ id: req.questions[0].id, selected: [answer] }] }) },
    }, nativeHost)
    const cmd = b3.command('hive-clear-data')
    assert.ok(cmd, '真实插件注册了 /hive-clear-data 命令')
    const res = await cmd.handler({ rawInput: '', agent: { id: 's-admin' }, signal: new AbortController().signal })
    assert.equal(res.kind, 'success')
    assert.deepEqual(fx.readJson('automation.json'), { version: 1, rules: {}, deliveries: {}, activation: null })
    b3.crashDispose()
    b2.crashDispose()

    const b4 = bootPlugin(fx.stateDir, {}, { workspaceRegistry: fx.workspaceRegistry }, nativeHost)
    assert.equal(b4.app.automation.listRules().length, 0)
    assert.equal(b4.app.automation.listDeliveries().length, 0)
    assert.equal(b4.app.automation.status().activation, null)
    b4.crashDispose()
  } finally {
    try { b1?.crashDispose() } catch {}
    try { b2?.crashDispose() } catch {}
    restoreEnv()
    fx.cleanup()
  }
})

test('离线 npm pack 打包含嵌套 lib/automation 模块', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auto-pack-'))
  try {
    const cache = path.join(tmp, 'cache')
    const dest = path.join(tmp, 'dest')
    fs.mkdirSync(cache, { recursive: true })
    fs.mkdirSync(dest, { recursive: true })
    execFileSync('npm', ['pack', '--offline', '--cache', cache, '--pack-destination', dest], {
      cwd: PLUGIN_DIR, stdio: 'pipe', env: { ...process.env, npm_config_cache: cache, HOME: tmp },
    })
    const tgz = fs.readdirSync(dest).find(name => name.endsWith('.tgz'))
    assert.ok(tgz, 'npm pack 生成 tgz')
    const entries = execFileSync('tar', ['-tzf', path.join(dest, tgz)], { encoding: 'utf8' })
    assert.ok(entries.includes('package/lib/automation/store.js'), '包内包含 store.js')
    assert.ok(entries.includes('package/lib/automation/event-service.js'), '包内包含 event-service.js')
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('跨空间隔离与规则台账护栏：无 spaceId 的变更按 poll 目标归属空间匹配，upsert 不复活软删规则也不把 undefined 转成字符串 id', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  const s = makeLocalService(fx, nativeHost)
  try {
    assert.throws(() => s.svc.upsertRule({ id: undefined, spaceId: fx.spaceId, target: { sessionId: 'x' } }), AutomationStoreError)
    assert.throws(() => s.svc.upsertRule({ id: 'x', target: { sessionId: 'x' } }), AutomationStoreError)
    s.svc.upsertRule({ id: 'del', spaceId: fx.spaceId, target: { sessionId: 's-del' } })
    s.svc.removeRule('del')
    s.svc.upsertRule({ id: 'del', spaceId: fx.spaceId, target: { sessionId: 's-del' } })
    assert.equal(s.svc.store.getRule('del').deleted, true, 'upsert 不复活软删除规则')
    s.svc.upsertRule({ id: 'local', spaceId: fx.spaceId, target: { sessionId: 's-local' } })
    s.svc.upsertRule({ id: 'other-space', spaceId: 'space-other', target: { sessionId: 's-other-space' } })
    await s.svc.catchUp({ refreshSource: false }) // 建立首次启用基线
    // 模拟 #137 评论事件：事件本身无 spaceId，仅通过 pollStore target 绑定空间
    s.pollStore.save({ issueKey: REF.key, spaceId: fx.spaceId, initializedAt: '2026-12-26T00:00:00Z', lastCheckedAt: '2026-12-26T00:01:00Z', lastSuccessAt: '2026-12-26T00:01:00Z', lastError: null, seenComments: {}, lastCommentId: '1', lastFactFingerprint: 'a', lastReviewFingerprint: 'b', lastDecision: 'continue' })
    s.pollStore.addChange({ id: 'chg-nospace', issueKey: REF.key, kind: 'comment', at: '2026-12-26T04:00:00.000Z', summary: '无 spaceId 评论' })
    const r = await s.svc.catchUp({ refreshSource: false })
    assert.equal(r.delivered, 1)
    assert.deepEqual(nativeHost.injected.map(x => x.sessionId), ['s-local'], '其他空间规则不接收本空间变更')
  } finally {
    s.svc.dispose()
    fx.cleanup()
  }
})

test('返修1 跨空间 fail-closed：无 change.spaceId 且 pollStore 无目标的孤儿事件绝不投递给任何空间规则', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  const s = makeLocalService(fx, nativeHost)
  try {
    const hive = openHiveStore(path.join(fx.stateDir, 'spaces.json'))
    const space2 = hive.createSpace({ name: 'Space2' })
    s.svc.upsertRule({ id: 'r-sp2', spaceId: space2.id, target: { sessionId: 'sess-sp2' } })
    s.svc.upsertRule({ id: 'r-own', spaceId: fx.spaceId, target: { sessionId: 'sess-own' } })
    await s.svc.catchUp({ refreshSource: false })
    s.pollStore.addChange({ id: 'ev-orphan', issueKey: 'github.com/acme/unknown#99', kind: 'comment', at: '2026-12-26T05:00:00.000Z', summary: '无归属孤儿事件' })
    s.pollStore.addChange(makeChange(fx, 'ev-valid-own'))
    const r = await s.svc.catchUp({ refreshSource: false })
    assert.deepEqual(nativeHost.injected.map(x => x.sessionId), ['sess-own'], '孤儿事件绝不跨空间泄漏，同空间事件正常投递')
    assert.equal(s.svc.store.listDeliveries({ sessionId: 'sess-sp2' }).length, 0, '无空间归属事件不得为 Space2 规则登记投递')
    assert.equal(r.delivered, 1)
  } finally { s.svc.dispose(); fx.cleanup() }
})

test('返修2a 首次启用先 refreshSource 再记录基线：首刷拉入的现状事件不倒灌，激活后新事件正常投递', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  let s = null
  const refreshSource = async () => {
    s.pollStore.addChange(makeChange(fx, 'pre-refresh-1'))
    s.pollStore.addChange(makeChange(fx, 'pre-refresh-2'))
  }
  s = makeLocalService(fx, nativeHost, { refreshSource })
  try {
    s.svc.upsertRule({ id: 'r-first', spaceId: fx.spaceId, target: { sessionId: 's-first' } })
    const first = await s.svc.catchUp({ refreshSource: true })
    assert.equal(first.firstActivation, true)
    assert.equal(s.pollStore.listChanges().length, 2, '首次启用首刷确实拉入并登记了来源现状')
    assert.equal(first.delivered, 0, '首次启用首刷拉入的现状事件不得投递')
    assert.equal(nativeHost.injected.length, 0)
    s.pollStore.addChange(makeChange(fx, 'post-activation-1'))
    const second = await s.svc.catchUp({ refreshSource: true })
    assert.equal(second.delivered, 1, '激活之后的新事件仍正常投递')
    assert.equal(nativeHost.injected.length, 1)
  } finally { s.svc.dispose(); fx.cleanup() }
})

test('返修2b 晚建规则不倒灌创建前历史：新规则按创建时 pollStore 基线，重启有效且已有规则更新保留原基线', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    const s1 = makeLocalService(fx, nativeHost)
    await s1.svc.catchUp({ refreshSource: false }) // 模拟启动 3 秒无规则时完成全局 activation
    s1.pollStore.addChange(makeChange(fx, 'ev-before-late'))
    s1.svc.upsertRule({ id: 'rule-late', spaceId: fx.spaceId, target: { sessionId: 's-late' } })
    s1.svc.dispose()
    // 重启后恢复：晚建规则不补它创建前的 ev-before-late
    const s2 = makeLocalService(fx, nativeHost)
    const restarted = await s2.svc.catchUp({ refreshSource: false })
    assert.equal(restarted.delivered, 0, '新建规则绝不倒灌其创建前已存在的变更')
    assert.equal(nativeHost.injected.length, 0)
    // 已有规则更新（改 kinds）保留原基线，不把基线推进到当前
    s2.pollStore.addChange(makeChange(fx, 'ev-pending-before-update'))
    s2.svc.upsertRule({ id: 'rule-late', spaceId: fx.spaceId, target: { sessionId: 's-late' }, kinds: ['comment'] })
    s2.pollStore.addChange(makeChange(fx, 'ev-after-late'))
    const afterUpdate = await s2.svc.catchUp({ refreshSource: false })
    assert.equal(afterUpdate.delivered, 2, '创建后新增事件与规则更新前已产生但未投递的新事件均正常投递')
    assert.deepEqual(nativeHost.injected.map(x => x.sessionId), ['s-late', 's-late'])
    s2.svc.dispose()
  } finally { fx.cleanup() }
})

test('返修3 重启后会话未加载或回合中不写 sending 封条而记 pending，上线后补投一次；canInject 复核规则停用回滚', async () => {
  const fx = setupFixture()
  const nativeHost = createNativeHost()
  try {
    let online = false
    const live = { id: 's-offline', status: 'idle', inject(msg) {
      ;(nativeHost.recordsBySession['s-offline'] ??= []).push({ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [msg] } } })
      nativeHost.injected.push({ sessionId: 's-offline', message: msg })
    } }
    const agents = { get: () => (online ? live : undefined) }
    const sessionController = { ...nativeHost.sessionController, resolveAgent: async () => (online ? { agent: live } : null) }
    const s1 = makeLocalService(fx, nativeHost, { ctx: { sessionController, agents } })
    s1.svc.upsertRule({ id: 'r-temp', spaceId: fx.spaceId, target: { sessionId: 's-offline' } })
    await s1.svc.catchUp({ refreshSource: false })
    s1.pollStore.addChange(makeChange(fx, 'e-offline-1'))
    const r1 = await s1.svc.catchUp({ refreshSource: false })
    assert.equal(r1.needsVerification, 0, '会话暂未加载不是投递结果不明，绝不进 needs-verification')
    assert.equal(r1.pending, 1)
    assert.equal(nativeHost.injected.length, 0)
    assert.equal(deliveriesOnDisk(fx)[0].status, 'pending', '离线预检失败绝不写 sending 封条')
    // 会话恢复上线后补投一次
    online = true
    const r2 = await s1.svc.catchUp({ refreshSource: false })
    assert.equal(r2.delivered, 1, '会话上线后补投一次')
    assert.equal(nativeHost.injected.length, 1)
    // 繁忙会话同样保持 pending，不写 sending
    live.status = 'running'
    s1.pollStore.addChange(makeChange(fx, 'e-busy-1'))
    const r3 = await s1.svc.catchUp({ refreshSource: false })
    assert.equal(r3.delivered, 0)
    assert.equal(r3.pending, 1)
    assert.equal(nativeHost.injected.length, 1)
    assert.ok(deliveriesOnDisk(fx).every(d => d.status !== 'sending'), '繁忙预检失败绝不残留 sending')
    live.status = 'idle'
    const r4 = await s1.svc.catchUp({ refreshSource: false })
    assert.equal(r4.delivered, 1)
    assert.equal(nativeHost.injected.length, 2)
    s1.svc.dispose()

    // canInject 额外复核规则仍启用：inject 前规则被停用 -> cancelled-disabled 回滚 registered/pending 且不查 nativeNoticeExists
    const fx2 = setupFixture()
    const nh2 = createNativeHost()
    let svcRef = null
    let flips = 0
    const flippingAgents = { get: id => { flips += 1; if (flips === 2) svcRef.setRuleEnabled('r-flip', false); return nh2.agentsRegistry.get(id) } }
    const s2 = makeLocalService(fx2, nh2, { ctx: { sessionController: nh2.sessionController, agents: flippingAgents } })
    svcRef = s2.svc
    try {
      s2.svc.upsertRule({ id: 'r-flip', spaceId: fx2.spaceId, target: { sessionId: 's-flip' } })
      await s2.svc.catchUp({ refreshSource: false })
      s2.pollStore.addChange(makeChange(fx2, 'e-flip'))
      await s2.svc.catchUp({ refreshSource: false })
      const rows = deliveriesOnDisk(fx2)
      assert.equal(rows.length, 1)
      assert.ok(rows[0].status === 'registered' || rows[0].status === 'pending', 'cancelled-disabled 必须回滚 registered/pending，实得 ' + rows[0].status)
      assert.equal(nh2.injected.length, 0)
    } finally { s2.svc.dispose(); fx2.cleanup() }
  } finally { fx.cleanup() }
})
