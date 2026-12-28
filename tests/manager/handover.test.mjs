import { waitForReconciliation } from '../resume-management.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { createManagerHandover } from '../../plugin/dsh-ghost-hive/lib/manager/handover.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

const P1 = { provider: 'mock', model: 'm1', reasoningEffort: 'low' }
const P2 = { provider: 'mock', model: 'm2', reasoningEffort: 'high' }
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-handover-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }

function fixture(t, { effective = P1 } = {}) {
  const dir = tmp(t)
  const store = openHiveStore(path.join(dir, 'spaces.json'))
  let space = store.createSpace({ name: 'Handover' })
  const wsPath = path.join(dir, 'main-workspace')
  const otherPath = path.join(dir, 'other-workspace')
  fs.mkdirSync(wsPath, { recursive: true })
  fs.mkdirSync(otherPath, { recursive: true })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: wsPath }, repoFacts: { devBranch: { name: 'main' }, account: { status: 'verified', login: 'tester', host: 'github.com' }, repoName: 'app', gitRoot: wsPath, remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' } } })
  space = store.getSpace(space.id)
  store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-main', sessionId: 's-owner' })
  space = store.getSpace(space.id)
  const ledgerPath = path.join(dir, 'manager-handover.json')
  const storeLedger = openManagerHandoverStore(ledgerPath)
  const agents = {
    s1: fakeAgent('s1'), s2: fakeAgent('s2'), s3: fakeAgent('s3'),
    's-owner': fakeAgent('s-owner'), 's-exec': fakeAgent('s-exec'), 's-exec-old': fakeAgent('s-exec-old'),
    's-sub': fakeAgent('s-sub', { header: { origin: 'subagent', parentSession: 's1' } }),
    's-other-space': fakeAgent('s-other-space'),
  }
  const workspaces = [
    { id: 'ws-main', title: 'main', path: wsPath, sessionIds: ['s1', 's2', 's3', 's-owner', 's-exec', 's-exec-old', 's-sub'] },
    { id: 'ws-other', title: 'other', path: otherPath, sessionIds: ['s-other-space'] },
  ]
  const workspaceRegistry = { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null }
  const sessionItems = [
    { sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }, { sessionId: 's-owner' },
    { sessionId: 's-exec' }, { sessionId: 's-exec-old' },
    { sessionId: 's-sub', parentSessionId: 's1', origin: 'subagent' },
    { sessionId: 's-other-space' },
  ]
  const injected = []
  let failInject = false
  const intake = { records: [{ spaceId: space.id, repoKey: 'acme/app', number: 3, title: '在办工单', mainSessionId: 's1', startIntent: { requested: true, sessionId: 's1' }, activity: [{ type: 'delivery-failed', message: 'boom', at: '2026-01-01T00:00:00.000Z' }] }], listTakeovers() { return structuredClone(this.records) }, reassignMainSession({ fromSessionId, toSessionId }) { let changed = 0; for (const r of this.records) { if (r.mainSessionId === fromSessionId) { r.mainSessionId = toSessionId; changed++ } } return { changed } } }
  const executionRecords = [
    { spaceId: space.id, repoKey: 'acme/app', number: 3, manualGate: { active: true, reason: '等人工确认' }, deliveries: [] },
    { spaceId: space.id, repoKey: 'acme/app', number: 9, sessionId: 's-exec', originalSessionId: 's-exec-old', sessions: [{ sessionId: 's-exec-old' }], seats: [{ status: 'held' }], deliveries: [] },
  ]
  const execution = { list: () => structuredClone(executionRecords), records: executionRecords }
  const hooks = { beforeInject: null }
  const hostState = { down: false }
  const coordinator = createManagerHandover({
    store, intakeStore: intake, executionStore: execution, handoverStore: storeLedger,
    workspaceRegistry, listSessions: async () => { if (hostState.down) throw new Error('host rpc unavailable'); return { items: structuredClone(sessionItems) } },
    hosts: {
      resolveAgent: async id => { if (hostState.down) throw new Error('host rpc unavailable'); return agents[id] ?? null },
      inject: async (agent, message) => { hooks.beforeInject?.(agent, message); if (failInject) return { accepted: false }; injected.push({ to: agent.id, message }); return agent.inject(message) },
      setModel: (agent, selection) => agent.model.select(selection),
      setPermission: (id, preset) => { if (hooks.onPermission) hooks.onPermission(id, preset); agents[id].permission = preset },
    },
    resolveModel: async () => ({ source: 'global', selection: effective }),
    readEvents: async id => [{ seq: 1, type: 'message', sessionId: id, text: 'old transcript' }],
    briefSources: { pendingDecisions: () => [{ id: 'd1', issueKey: 'acme/app#3', title: '选择发布窗口' }] },
  })
  return { dir, store, space, ledgerPath, storeLedger, agents, sessionItems, injected, intake, executionRecords, hooks, hostState, coordinator, setFailInject: v => { failInject = v } }
}
function fakeAgent(id, { header = {} } = {}) { return { id, session: { id, header: { id, ...header } }, inbox: [], permission: 'read-write', model: { current: null, select(selection) { this.current = structuredClone(selection) }, clear() { this.current = null } }, inject(message) { this.inbox.push(message) } } }

test('store: validation failure and restart recovery preserve original manager identity', t => {
  const fx = fixture(t)
  const s = fx.storeLedger
  s.ensureBaseline({ spaceId: fx.space.id, sessionId: 's1', permissionPreset: 'read-write' })
  const p = s.begin({ spaceId: fx.space.id, kind: 'handover', fromSessionId: 's1', targetSessionId: 's2', config: { model: P2, permissionPreset: 'read-only', supplement: 'new' } })
  assert.equal(s.getSpace(fx.space.id).current.sessionId, 's1')
  assert.equal(s.getSpace(fx.space.id).pending.id, p.id)
  assert.throws(() => s.begin({ spaceId: fx.space.id, kind: 'handover', fromSessionId: 's1', targetSessionId: 's2', config: {} }), /正在进行的交接/)
  const reopened = openManagerHandoverStore(fx.ledgerPath)
  const recovered = reopened.recoverInterrupted()
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].status, 'failed')
  assert.equal(recovered[0].preservedSessionId, 's1')
  assert.equal(reopened.getSpace(fx.space.id).current.sessionId, 's1')
  assert.equal(reopened.getSpace(fx.space.id).pending, null)
  assert.equal(reopened.history(fx.space.id).history[0].status, 'failed')
})

test('handover adopts latest effective model and new permission, transfers the single manager identity, and briefs without copying history', async t => {
  const fx = fixture(t, { effective: P2 })
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '优先盯 CI' }, reason: '轮班' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(fx.agents.s2.model.current, P2)
  assert.equal(fx.agents.s2.permission, 'read-only')
  assert.equal(fx.agents.s1.permission, 'read-write', '原主管身份和配置不被改写')
  assert.equal(fx.agents.s1.model.current, null)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
  assert.equal(fx.intake.records[0].mainSessionId, 's2')
  const brief = fx.coordinator.buildBrief(fx.space.id)
  assert.deepEqual(brief.oldSessions, ['s1'])
  assert.equal(brief.manager.model.model, 'm2')
  assert.equal(brief.manager.permissionPreset, 'read-only')
  assert.equal(brief.manager.supplement, '优先盯 CI')
  assert.equal(brief.inFlight.length, 1)
  assert.equal(brief.exceptions.some(e => e.kind === 'delivery-failed'), true)
  assert.equal(brief.exceptions.some(e => e.kind === 'manual-gate'), true)
  assert.equal(brief.pendingDecisions.length, 1)
  assert.equal(brief.oldSessionContentCopied, false)
  assert.equal(JSON.stringify(brief).includes('old transcript'), false, '交接摘要不复制旧会话正文')
  const notice = fx.injected.find(item => item.message.kind === 'hive-handover')
  assert.equal(notice.to, 's2')
  assert.equal(notice.message.text.includes('old transcript'), false)
  assert.equal(notice.message.text.includes('s1'), true)
  // old session stays readable only to related managers; unrelated ids are refused
  const old = await fx.coordinator.readOldSession(fx.space.id, 's1')
  assert.equal(old.readOnly, true)
  assert.equal(old.events.length, 1)
  await assert.rejects(() => fx.coordinator.readOldSession(fx.space.id, 'intruder'), /不是本空间的主管会话/)
  assert.equal(fx.storeLedger.history(fx.space.id).history[0].sync, 'complete')
})

test('failed handover keeps original identity and logs failure; retry can succeed', async t => {
  const fx = fixture(t)
  fx.agents.s2.model.select = () => { throw new Error('model unavailable') }
  await assert.rejects(() => fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2' }), /交接未生效，保留原主管 s1/)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's1')
  assert.equal(fx.intake.records[0].mainSessionId, 's1')
  const brief = fx.coordinator.buildBrief(fx.space.id)
  assert.equal(brief.manager.sessionId, 's1')
  assert.equal(brief.history[0].status, 'failed')
  assert.match(brief.history[0].error, /model unavailable/)
  fx.agents.s2.model.select = function (selection) { this.current = structuredClone(selection) }
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
})

test('result arriving during handover waits for commit and is delivered once to the new manager only', async t => {
  const fx = fixture(t)
  await fx.coordinator.arriveResult(fx.space.id, { resultId: 'before', kind: 'result', summary: '交接前到达' })
  let arrivedDuring = null
  fx.hooks.onPermission = (id) => {
    if (id === 's2' && !arrivedDuring) arrivedDuring = fx.coordinator.arriveResult(fx.space.id, { resultId: 'during', kind: 'failure', summary: '交接途中失败' })
  }
  await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  assert.equal(arrivedDuring.result.status, 'pending')
  assert.equal(arrivedDuring.result.recipientSessionId, null, '交接进行中不预占接收者')
  assert.equal(fx.coordinator.results(fx.space.id).filter(r => r.status === 'pending').length, 2)
  const delivered = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(delivered.blocked, false)
  assert.equal(delivered.delivered.length, 2)
  assert.ok(delivered.delivered.every(item => item.recipientSessionId === 's2'))
  assert.equal(fx.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0, '旧主管不接收结果')
  assert.equal(fx.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 2, '新主管是唯一有效接收者')
  const again = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(again.delivered.length, 0, '重复触发不重复投递')
  assert.equal(fx.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 2)
  assert.equal(fx.coordinator.results(fx.space.id).find(r => r.id === 'during').status, 'delivered')
  // a fresh arrival during an unfinished handover is not delivered to the old manager
  const pending = fx.storeLedger.begin({ spaceId: fx.space.id, kind: 'handover', fromSessionId: 's2', targetSessionId: 's1', config: {} })
  assert.ok(pending.id)
  const late = fx.coordinator.arriveResult(fx.space.id, { resultId: 'late', summary: '另一个交接途中到达' })
  assert.equal(late.result.status, 'pending')
  const blocked = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.delivered.length, 0)
  assert.equal(fx.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 2)
  assert.equal(fx.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
})

test('configure during pending results updates the current manager model and permission without restarting identity; delivery uses the latest config', async t => {
  const fx = fixture(t)
  await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  await fx.coordinator.arriveResult(fx.space.id, { resultId: 'inflight', summary: '在途请求' })
  const originalInject = fx.agents.s2.inject
  let configAtDelivery = null
  fx.agents.s2.inject = function (message) { if (message.kind === 'hive-result') configAtDelivery = { permission: this.permission, model: structuredClone(this.model.current) }; return originalInject.call(this, message) }
  let arrived = null
  fx.agents.s2.model.select = function (selection) { this.current = structuredClone(selection); arrived = fx.coordinator.arriveResult(fx.space.id, { resultId: 'during-config', summary: '改配置途中到达' }) }
  const out = await fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: P2, permissionPreset: 'full', supplement: '新提示' }, reason: '换模型' })
  assert.equal(out.current.sessionId, 's2', '配置变更不换身份')
  assert.equal(out.current.generation, 2, '配置变更不增加代次')
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
  assert.deepEqual(fx.agents.s2.model.current, P2)
  assert.equal(fx.agents.s2.permission, 'full')
  assert.equal(fx.agents.s1.permission, 'read-write', '其他会话不重启不改配置')
  assert.equal(fx.agents.s1.model.current, null)
  assert.equal(arrived.result.status, 'pending')
  const delivered = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(delivered.delivered.length, 2)
  assert.deepEqual(configAtDelivery, { permission: 'full', model: P2 })
  assert.equal(fx.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
  const brief = fx.coordinator.buildBrief(fx.space.id)
  assert.equal(brief.manager.permissionPreset, 'full')
  assert.equal(brief.manager.model.model, 'm2')
  assert.equal(brief.manager.supplement, '新提示')
})

test('failed configure rolls back live config and keeps the same manager identity', async t => {
  const fx = fixture(t)
  await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  fx.agents.s2.model.select = function (selection) { this.current = structuredClone(selection) }
  fx.coordinator && await fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: P1 }, reason: 'ok' })
  const originalSet = fx.agents.s2.permission
  fx.hooks.onPermission = () => { throw new Error('preset denied') }
  await assert.rejects(() => fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: P2, permissionPreset: 'full' } }), /配置修改失败，保留原主管身份/)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
  assert.deepEqual(fx.agents.s2.model.current, P1, '失败后模型回到原配置')
  assert.equal(fx.agents.s2.permission, originalSet)
  const brief = fx.coordinator.buildBrief(fx.space.id)
  assert.equal(brief.manager.sessionId, 's2')
  assert.equal(brief.history.at(-1).status, 'failed')
})

test('failed delivery stays pending without claiming a recipient, and crash during delivery becomes uncertain instead of resending', async t => {
  const fx = fixture(t)
  await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2' })
  fx.setFailInject(true)
  await fx.coordinator.arriveResult(fx.space.id, { resultId: 'r1', summary: '会先失败' })
  const first = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(first.delivered.length, 0)
  assert.equal(first.errors.length, 1)
  const failed = fx.coordinator.results(fx.space.id).find(r => r.id === 'r1')
  assert.equal(failed.status, 'pending')
  assert.equal(failed.recipientSessionId, null)
  fx.setFailInject(false)
  const second = await fx.coordinator.deliverPendingResults(fx.space.id)
  assert.equal(second.delivered.length, 1)
  assert.equal(second.delivered[0].recipientSessionId, 's2')
  // simulate host crash while a result was claimed as delivering
  fx.storeLedger.arriveResult({ spaceId: fx.space.id, resultId: 'r2', summary: '崩溃时投递中' })
  fx.storeLedger.beginDelivery({ spaceId: fx.space.id, resultId: 'r2', recipientSessionId: 's2', generation: 2, deliveryKey: 'k-r2' })
  const reopened = openManagerHandoverStore(fx.ledgerPath)
  assert.equal(reopened.recoverInterrupted().length, 0)
  const uncertain = reopened.getResult(fx.space.id, 'r2')
  assert.equal(uncertain.status, 'uncertain')
  assert.equal(uncertain.recipientSessionId, 's2')
  assert.match(uncertain.lastError, /未自动重发/)
  assert.equal(reopened.listResults(fx.space.id).find(r => r.id === 'r2').status, 'uncertain')
})

async function bootPlugin(t, stateDir, { resume = true, beforeApply = null } = {}) {
  const captured = []
  const noop = () => {}
  const agents = { s1: fakeAgent('s1'), s2: fakeAgent('s2') }
  const live = { s1: { id: 's1' }, s2: { id: 's2' } }
  const wsPath = path.join(stateDir, 'ws-main')
  fs.mkdirSync(wsPath, { recursive: true })
  const workspaces = []
  const persistedSessions = { s1: [{ seq: 1, type: 'message', data: { text: 's1 old history' } }], s2: [{ seq: 1, type: 'message', data: { text: 's2 history' } }] }
  const hooks = { onSelect: null, onPermission: null }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: agents[sessionId] ?? null }),
      list: async () => ({ items: Object.keys(agents).map(sessionId => ({ sessionId })) }),
      events: async ({ address }) => {
        await hooks.onRead?.()
        return { records: (persistedSessions[address.sessionId] ?? []).map(event => ({ type: 'event', event })), hasMore: false }
      },
    },
    sessions: { get: id => live[id] },
    agents: { get: id => agents[id], list: () => Object.values(agents) },
    permissionPresets: { set: (session, preset) => { agents[session.id].permission = preset; hooks.onPermission?.(session.id, preset) }, current: session => agents[session.id]?.permission ?? null },
    llm: { listProviders: () => [{ id: 'mock' }], listModels: async () => [{ provider: 'mock', id: 'm1', name: 'M One' }, { provider: 'mock', id: 'm2', name: 'M Two' }] },
    jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
  beforeApply?.({ stateDir })
  apply(ctx, { stateDir })
  const host = getHostEntry('dsh-ghost-hive')
  const remote = host.hiveRemote
  const existing = host.store.listSpaces()[0] ?? null
  let space
  if (existing) {
    space = existing
    workspaces.push({ id: existing.repo.workspaceId, title: 'main', path: existing.repo.workspacePath, sessionIds: ['s1', 's2'] })
  } else {
    space = host.store.createSpace({ name: 'Integration' })
    host.store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: wsPath }, repoFacts: { devBranch: { name: 'main' }, account: { status: 'verified', login: 'tester', host: 'github.com' }, repoName: 'app', gitRoot: wsPath, remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' } } })
    space = host.store.getSpace(space.id)
    workspaces.push({ id: 'ws-main', title: 'main', path: wsPath, sessionIds: ['s1', 's2'] })
    host.store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  }
  agents.s1.model.select = function (selection) { this.current = structuredClone(selection); hooks.onSelect?.('s1', selection) }
  agents.s2.model.select = function (selection) { this.current = structuredClone(selection); hooks.onSelect?.('s2', selection) }
  await waitForReconciliation(captured.find(d => d.name === 'hive_lifecycle'))
  assert.equal((await host.managerHandoverStartup).skipped, 'lifecycle-closed')
  assert.equal((await host.ownerHandoverStartup).skipped, 'lifecycle-closed')
  assert.deepEqual([...agents.s1.inbox, ...agents.s2.inbox], [])
  if (resume) assert.equal((await remote.changeScheduling('resume', await remote.schedulingStatus(), true)).phase, 'active')
  return { host, remote, space, agents, hooks, captured, workspaces, persistedSessions }
}

test('real plugin entry: handover, arrived result, config change and old-session read work through the registered Remote facade', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, hooks } = await bootPlugin(t, stateDir)
  host.modelSettings.setGlobal({ role: 'space-manager', selection: P1 })
  let arrivedDuringHandover = null
  hooks.onPermission = sessionId => {
    if (sessionId === 's2' && !arrivedDuringHandover) {
      arrivedDuringHandover = remote.managerResultArrive(space.id, { resultId: 'arrive-during', kind: 'failure', summary: '交接时任务失败' })
    }
  }
  const out = await remote.managerHandover(space.id, { targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '按最新模型处理' }, reason: '交接' })
  assert.equal(out.current.sessionId, 's2')
  assert.deepEqual(agents.s2.model.current, P1)
  assert.equal(agents.s2.permission, 'read-only')
  assert.equal(host.store.getSpace(space.id).managerSessionId, 's2')
  assert.equal(arrivedDuringHandover.result.status, 'pending')
  let firstDeliver = await remote.managerResultDeliver(space.id)
  assert.equal(firstDeliver.delivered.length, 1)
  assert.equal(firstDeliver.delivered[0].recipientSessionId, 's2')
  assert.equal(agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 1)
  // Update the latest effective model and permission while another request is in flight.
  host.modelSettings.setGlobal({ role: 'space-manager', selection: P2 })
  remote.managerResultArrive(space.id, { resultId: 'inflight-config', summary: '改配置时在途请求' })
  let arrivedDuringConfigure = null
  hooks.onPermission = sessionId => { if (sessionId === 's2') arrivedDuringConfigure = remote.managerResultArrive(space.id, { resultId: 'arrive-config', summary: '改配置途中到达' }) }
  const configured = await remote.managerConfigure(space.id, { model: P2, permissionPreset: 'full', supplement: '采用最新配置' })
  assert.equal(configured.current.sessionId, 's2')
  assert.equal(configured.current.generation, 2)
  assert.deepEqual(agents.s2.model.current, P2)
  assert.equal(agents.s2.permission, 'full')
  assert.equal(agents.s1.permission, 'read-write')
  assert.equal(arrivedDuringConfigure.result.status, 'pending')
  const secondDeliver = await remote.managerResultDeliver(space.id)
  assert.equal(secondDeliver.delivered.length, 2)
  assert.ok(secondDeliver.delivered.every(item => item.recipientSessionId === 's2'))
  assert.equal(agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 3)
  const brief = remote.managerBrief(space.id)
  assert.deepEqual(brief.oldSessions, ['s1'])
  assert.equal(brief.manager.model.model, 'm2')
  assert.equal(brief.manager.permissionPreset, 'full')
  assert.equal(brief.manager.supplement, '采用最新配置')
  assert.equal(brief.pendingResults.length, 0)
  assert.equal(brief.oldSessionContentCopied, false)
  assert.equal(JSON.stringify(brief).includes('s1 old history'), false)
  const old = await remote.managerOldSession(space.id, 's1')
  assert.equal(old.readOnly, true)
  assert.equal(old.events[0].data.text, 's1 old history')
  await assert.rejects(() => remote.managerOldSession(space.id, 's3'), /不是本空间的主管会话/)
  const status = remote.managerHandoverStatus(space.id)
  assert.equal(status.current.sessionId, 's2')
  assert.equal(status.history.filter(r => r.status === 'committed').length, 2)
  assert.equal(status.history[0].brief.status, 'delivered')
})

test('real plugin entry: restart mid-handover preserves original identity and then delivers pending results to it once', async t => {
  const stateDir = tmp(t)
  const first = await bootPlugin(t, stateDir)
  await first.host.managerHandoverStartup
  first.host.modelSettings.setGlobal({ role: 'space-manager', selection: P1 })
  const spaceId = first.space.id
  // Simulate a crash after intent was persisted but before the atomic commit.
  first.host.managerHandover.ensureBaseline(spaceId)
  first.host.managerHandoverStore.begin({ spaceId, kind: 'handover', fromSessionId: 's1', targetSessionId: 's2', config: { model: P2, permissionPreset: 'read-only', supplement: '未提交' } })
  first.remote.managerResultArrive(spaceId, { resultId: 'restart-pending', summary: '重启后仍待反馈' })
  await assert.rejects(() => first.remote.managerHandover(spaceId, { targetSessionId: 's2' }), /正在进行的交接/)
  // Re-open the real entry over the same state directory (fresh process/host goal).
  const second = await bootPlugin(t, stateDir)
  const before = second.host.store.getSpace(spaceId).managerSessionId
  assert.equal(before, 's1')
  const recovered = await second.host.managerHandoverStartup
  assert.equal(recovered.recovered.length, 1)
  assert.equal(recovered.recovered[0].status, 'failed')
  assert.equal(recovered.recovered[0].preservedSessionId, 's1')
  assert.equal(second.host.store.getSpace(spaceId).managerSessionId, 's1')
  assert.equal(second.agents.s1.permission, 'read-write')
  const delivered = recovered.deliveries.find(item => item.spaceId === spaceId)
  assert.equal(delivered.delivered.length, 1)
  assert.equal(delivered.delivered[0].recipientSessionId, 's1')
  assert.equal(second.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 1)
  assert.equal(second.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 0)
  const status = second.remote.managerHandoverStatus(spaceId)
  assert.equal(status.current.sessionId, 's1')
  assert.equal(status.history[0].status, 'failed')
  assert.match(status.history[0].error, /宿主重启/)
  assert.equal(status.results[0].status, 'delivered')
  const paused = await second.remote.changeScheduling('pause', await second.remote.schedulingStatus(), true)
  const checked = await second.remote.changeScheduling('reconcile', paused, true)
  await second.remote.changeScheduling('resume', checked, true)
  assert.equal((await second.host.managerHandoverStartup).deliveries.length, 0)
  const again = await second.remote.managerRecover()
  assert.equal(again.deliveries.length, 0, '已交付结果不会因再次恢复而重发')
  assert.equal(second.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 1)
})


test('invalid target sessions are rejected before any ledger or identity write and keep the original manager', async t => {
  const fx = fixture(t)
  const beforeUpdate = fx.store.getSpace(fx.space.id).updatedAt
  for (const target of ['s-sub', 's-other-space', 's-owner', 's-exec', 's-exec-old', 's-missing']) {
    await assert.rejects(
      () => fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: target }),
      error => error?.code === 'HANDOVER_FAILED' || /拒绝交接|原生根会话|负责人会话|在途执行会话|不属于空间/.test(String(error?.message)),
      target,
    )
    assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's1', target + ' 不得替换原主管')
    assert.equal(fx.store.getSpace(fx.space.id).updatedAt, beforeUpdate, target + ' 不得改动空间')
    assert.equal(fx.storeLedger.getSpace(fx.space.id), null, target + ' 不合格目标不得写入交接台账')
  }
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's3' })
  assert.equal(out.current.sessionId, 's3', '同空间有效原生根会话仍可接任')
})

test('async model select and clear failures are awaited, fail the transaction, and preserve the original manager', async t => {
  const fx = fixture(t, { effective: P2 })
  fx.agents.s2.model.select = async () => { await Promise.resolve(); throw new Error('async model denied') }
  await assert.rejects(() => fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2' }), /交接未生效，保留原主管 s1/)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's1')
  assert.equal(fx.storeLedger.getSpace(fx.space.id).current.sessionId, 's1')
  assert.equal(fx.storeLedger.getSpace(fx.space.id).pending, null)
  assert.equal(fx.storeLedger.history(fx.space.id).history[0].status, 'failed')
  assert.match(fx.storeLedger.history(fx.space.id).history[0].error, /async model denied/)
  fx.agents.s2.model.select = async function (selection) { await Promise.resolve(); this.current = structuredClone(selection) }
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(fx.agents.s2.permission, 'read-only')
  // Async select rejection during configure rolls back to the previous model and keeps identity.
  fx.agents.s2.model.select = async function (selection) {
    await Promise.resolve()
    if (selection?.model === 'm2') throw new Error('async configure denied')
    this.current = structuredClone(selection)
  }
  await assert.rejects(() => fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: P2 } }), /配置修改失败，保留原主管身份/)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
  assert.deepEqual(fx.agents.s2.model.current, P2, 'configure 失败保留旧模型')
  // Async clear rejection also fails and rolls back.
  fx.agents.s2.model.clear = async () => { await Promise.resolve(); throw new Error('async clear denied') }
  await assert.rejects(() => fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: null } }), /配置修改失败，保留原主管身份/)
  assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's2')
  assert.deepEqual(fx.agents.s2.model.current, P2)
  assert.equal(fx.storeLedger.history(fx.space.id).history.at(-1).status, 'failed')
})

test('intake reassign only transfers records owned by the outgoing main session and leaves null/other-main/other-space orders intact', t => {
  const dir = tmp(t)
  const file = path.join(dir, 'intakes.json')
  const now = '2026-01-01T00:00:00.000Z'
  const record = (id, number, spaceId, mainSessionId, extra = {}) => ({
    id, spaceId, spaceName: spaceId, mainSessionId, repoKey: 'acme/app', host: 'github.com', owner: 'acme', repo: 'app', number,
    url: 'https://github.com/acme/app/issues/' + number, title: id, issueState: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false,
    issueUpdatedAt: now, issueClosedAt: null,
    baseline: { version: 1, capturedAt: now, title: id, body: '', bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
    takeover: { state: 'taken-over', takenOverAt: now, sessionId: mainSessionId ?? 's1', model: null },
    startIntent: mainSessionId === 's1' && id === 'root'
      ? { requested: true, requestedAt: now, sessionId: 's1', model: null }
      : { requested: false, requestedAt: null, sessionId: null, model: null },
    activity: [{ type: 'takeover', at: now, sessionId: mainSessionId ?? 's1', model: null, id: 'activity-' + id }],
    createdAt: now, updatedAt: now, ...extra,
  })
  fs.writeFileSync(file, JSON.stringify({ version: 1, intakes: [
    record('root', 1, 'sp', 's1'),
    record('child', 2, 'sp', null, { parentKey: 'acme/app#1', role: 'child' }),
    record('other', 3, 'sp', 's-other'),
    record('foreign', 4, 'other-space', 's1'),
  ] }, null, 2))
  const intake = openIntakeStore(file)
  const out = intake.reassignMainSession({ spaceId: 'sp', fromSessionId: 's1', toSessionId: 's2' })
  assert.equal(out.changed, 1)
  const byId = Object.fromEntries(intake.listTakeovers().map(item => [item.id, item]))
  assert.equal(byId.root.mainSessionId, 's2')
  assert.equal(byId.root.startIntent.sessionId, 's2')
  assert.equal(byId.root.activity.filter(item => item.type === 'main-handover').length, 1)
  assert.equal(byId.child.mainSessionId, null, '原本没有主会话的子单不得被凭空写入主会话')
  assert.equal(byId.child.activity.length, 1)
  assert.equal(byId.child.activity.some(item => item.type === 'main-handover'), false)
  assert.equal(byId.other.mainSessionId, 's-other', '异主独立单不被破坏')
  assert.equal(byId.other.activity.length, 1)
  assert.equal(byId.foreign.mainSessionId, 's1', '其他空间不迁移')
  const reopened = openIntakeStore(file)
  const again = Object.fromEntries(reopened.listTakeovers().map(item => [item.id, item]))
  assert.equal(again.root.mainSessionId, 's2')
  assert.equal(again.child.mainSessionId, null)
  assert.equal(again.other.mainSessionId, 's-other')
})

test('real plugin entry: handover with a null-main child order in the same space commits both ledgers without split', async t => {
  const stateDir = tmp(t)
  const first = await bootPlugin(t, stateDir)
  await first.host.managerHandoverStartup
  const space = first.space
  const now = nowIsoForTest()
  const issue = number => ({ number, title: 'order ' + number, bodyExcerpt: 'body', bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme/app/issues/' + number, author: 'tester', updatedAt: now })
  const ref = number => ({ repoKey: 'acme/app', host: 'github.com', owner: 'acme', repo: 'app', number, key: 'acme/app#' + number })
  // Child/independent order with no recorded main session must stay untouched by manager handover.
  first.host.intakeStore.takeOver({ space, ref: ref(2), issue: issue(2), sessionId: 's1', claimMainSession: false })
  first.host.intakeStore.takeOver({ space, ref: ref(1), issue: issue(1), sessionId: 's1', startRequested: true })
  const out = await first.remote.managerHandover(space.id, { targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(first.host.store.getSpace(space.id).managerSessionId, 's2')
  const records = Object.fromEntries(first.host.intakeStore.listTakeovers().filter(item => item.spaceId === space.id).map(item => [item.number, item]))
  assert.equal(records[1].mainSessionId, 's2')
  assert.equal(records[1].startIntent.sessionId, 's2')
  assert.equal(records[1].activity.some(item => item.type === 'main-handover'), true)
  assert.equal(records[2].mainSessionId, null)
  assert.equal(records[2].activity.some(item => item.type === 'main-handover'), false)
  assert.equal(first.remote.managerHandoverStatus(space.id).current.sessionId, 's2')
  assert.equal(first.remote.managerHandoverStatus(space.id).pending, null)
  assert.equal(first.remote.managerHandoverStatus(space.id).history.at(-1).status, 'committed')
});
function nowIsoForTest() { return new Date().toISOString() }


test('real plugin entry: manual resume after startup retries a failed handover brief once and delivers pending results once across restarts', async t => {
  const stateDir = tmp(t)
  const first = await bootPlugin(t, stateDir)
  await first.host.managerHandoverStartup
  const spaceId = first.space.id
  first.host.modelSettings.setGlobal({ role: 'space-manager', selection: P1 })
  const originalInject = first.agents.s2.inject
  first.agents.s2.inject = () => ({ accepted: false })
  const out = await first.remote.managerHandover(spaceId, { targetSessionId: 's2', patch: { permissionPreset: 'read-only' } })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(first.remote.managerHandoverStatus(spaceId).history[0].brief.status, 'failed')
  assert.equal(first.agents.s2.inbox.filter(m => m.kind === 'hive-handover').length, 0)
  first.remote.managerResultArrive(spaceId, { resultId: 'auto-pending', summary: '重启后自动投递' })
  first.agents.s2.inject = originalInject

  const second = await bootPlugin(t, stateDir)
  const auto = await second.host.managerHandoverStartup
  assert.equal(auto.skipped, undefined)
  assert.equal(second.host.store.getSpace(spaceId).managerSessionId, 's2')
  const briefs = auto.briefs.filter(item => item.spaceId === spaceId)
  assert.equal(briefs.length, 1)
  assert.equal(briefs[0].status, 'delivered')
  assert.equal(second.agents.s2.inbox.filter(m => m.kind === 'hive-handover').length, 1, '失败摘要自动重试一次')
  const delivered = auto.deliveries.find(item => item.spaceId === spaceId)
  assert.equal(delivered.delivered.length, 1)
  assert.equal(delivered.delivered[0].recipientSessionId, 's2')
  assert.equal(second.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 1)
  assert.equal(second.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
  assert.equal(second.remote.managerHandoverStatus(spaceId).history[0].brief.status, 'delivered')
  assert.equal(second.remote.managerHandoverStatus(spaceId).results[0].status, 'delivered')

  // Another restart/recovery must not resend either the brief or the result.
  const third = await bootPlugin(t, stateDir)
  const again = await third.host.managerHandoverStartup
  assert.equal(again.briefs.length, 0)
  assert.equal(again.deliveries.length, 0)
  assert.equal(third.agents.s2.inbox.filter(m => m.kind === 'hive-handover').length, 0)
  assert.equal(third.agents.s2.inbox.filter(m => m.kind === 'hive-result').length, 0)
})

test('recovery after manual resume respects the lifecycle gate and paused spaces, then recovers after gates open', async t => {
  // Lifecycle gate closed: neither pending handover nor pending result is touched automatically.
  const stateDir = tmp(t)
  const first = await bootPlugin(t, stateDir)
  await first.host.managerHandoverStartup
  const spaceId = first.space.id
  first.host.managerHandover.ensureBaseline(spaceId)
  first.host.managerHandoverStore.begin({ spaceId, kind: 'handover', fromSessionId: 's1', targetSessionId: 's2', config: { model: P2, permissionPreset: 'read-only', supplement: '未提交' } })
  first.remote.managerResultArrive(spaceId, { resultId: 'gated', summary: '门禁关闭时不得投递' })
  first.host.lifecycle.beginDisable({ reason: 'fixture-disable', inFlight: [], settings: null })
  const closed = await bootPlugin(t, stateDir, { resume: false })
  const closedOut = await closed.host.managerHandoverStartup
  assert.equal(closedOut.skipped, 'lifecycle-closed')
  assert.equal(closed.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 0)
  assert.equal(closed.agents.s2.inbox.length, 0)
  assert.ok(closed.host.managerHandoverStore.getSpace(spaceId).pending, '关闭门禁时不得擅自提交/失败未完成交接')
  assert.equal(closed.remote.managerHandoverStatus(spaceId).results[0].status, 'pending')
  const resumed = closed
  await resumed.remote.changeScheduling('resume', await resumed.remote.schedulingStatus(), true)
  const resumedOut = await resumed.host.managerHandoverStartup
  assert.equal(resumedOut.recovered.length, 1)
  assert.equal(resumed.host.store.getSpace(spaceId).managerSessionId, 's1')
  assert.equal(resumed.agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 1)
  assert.equal(resumed.agents.s2.inbox.length, 0)

  // Paused space gate: an active sibling space still acts, while the paused space is skipped.
  const stateDir2 = tmp(t)
  const open = await bootPlugin(t, stateDir2)
  await open.host.managerHandoverStartup
  const pausedId = open.space.id
  open.host.managerHandover.ensureBaseline(pausedId)
  open.host.managerHandoverStore.begin({ spaceId: pausedId, kind: 'handover', fromSessionId: 's1', targetSessionId: 's2', config: { model: P2 } })
  open.remote.managerResultArrive(pausedId, { resultId: 'paused-result', summary: '暂停空间不得投递' })
  open.host.store.setSpaceLifecycle({ spaceId: pausedId, state: 'paused', reason: 'fixture-paused' })
  const afterPause = await bootPlugin(t, stateDir2)
  const pausedOut = await afterPause.host.managerHandoverStartup
  assert.equal(pausedOut.deliveries.length, 0)
  assert.equal(pausedOut.recovered.length, 0)
  assert.ok(afterPause.host.managerHandoverStore.getSpace(pausedId).pending)
  assert.equal(afterPause.agents.s1.inbox.length, 0)
  assert.equal(afterPause.agents.s2.inbox.length, 0)
})


test('real plugin entry: deleted manager recovery is exposed as Registered Remote methods with latest config and unknown old history', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents } = await bootPlugin(t, stateDir)
  host.modelSettings.setGlobal({ role: 'space-manager', selection: P1 })
  await remote.managerConfigure(space.id, { permissionPreset: 'read-only', supplement: '恢复时沿用最新角色配置' })
  remote.managerResultArrive(space.id, { resultId: 'remote-recover-result', summary: '下级执行结果继续保留' })
  const oldInbox = agents.s1.inbox
  delete agents.s1
  const before = await remote.managerRecoveryStatus(space.id)
  assert.equal(before.session.usable, false)
  assert.equal(before.session.state, 'deleted')
  assert.equal(before.recoverable, true)
  host.modelSettings.setGlobal({ role: 'space-manager', selection: P2 })
  const out = await remote.managerRecoverSession(space.id, { targetSessionId: 's2' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(out.current.model, P2)
  assert.equal(out.current.permissionPreset, 'read-only')
  assert.equal(out.current.supplement, '恢复时沿用最新角色配置')
  assert.equal(out.recovery.oldSession.state, 'deleted')
  assert.equal(out.recovery.oldSessionHistory, 'unknown')
  assert.match(out.brief.unknownTranscript, /聊天历史未知/)
  assert.equal(out.brief.oldSessionContentCopied, false)
  assert.equal(host.store.getSpace(space.id).managerSessionId, 's2')
  const delivery = await remote.managerResultDeliver(space.id)
  assert.equal(delivery.delivered.length, 1)
  assert.equal(delivery.delivered[0].recipientSessionId, 's2')
  const result = host.managerHandoverStore.getResult(space.id, 'remote-recover-result')
  assert.equal(result.recipientSessionId, 's2')
  assert.equal(result.status, 'delivered')
  assert.equal(agents.s2.inbox.some(message => message.kind === 'hive-result'), true)
  assert.equal(oldInbox.length, 0)
  const old = await remote.managerOldSession(space.id, 's1')
  assert.equal(old.available, false)
  assert.equal(old.status, 'unknown')
  assert.equal(old.events, null)
  const after = await remote.managerRecoveryStatus(space.id)
  assert.equal(after.session.usable, true)
  assert.equal(after.recoverable, false)
})



test('manager recovery: deleted old session hands over from real ledger, preserves in-flight work and marks old history unknown', async t => {
  const fx = fixture(t, { effective: P2 })
  const sid = fx.space.id
  await fx.coordinator.configureManager({ spaceId: sid, patch: { model: P2, permissionPreset: 'read-only', supplement: '仅处理关键决定' } })
  fx.coordinator.arriveResult(sid, { resultId: 'r-recover', summary: '执行会话完成验证，等待主管确认' })
  const execBefore = structuredClone(fx.executionRecords)
  const oldBefore = structuredClone({ inbox: fx.agents.s1.inbox, permission: fx.agents.s1.permission, model: fx.agents.s1.model.current })
  const oldAgent = fx.agents.s1
  delete fx.agents.s1
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's1'), 1)
  const out = await fx.coordinator.recoverSession(sid, { targetSessionId: 's2' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(out.current.model, P2)
  assert.equal(out.current.permissionPreset, 'read-only')
  assert.equal(out.current.supplement, '仅处理关键决定')
  assert.equal(out.recovery.mode, 'recovery')
  assert.equal(out.recovery.oldSession.sessionId, 's1')
  assert.equal(out.recovery.oldSession.state, 'deleted')
  assert.equal(out.recovery.oldSession.usable, false)
  assert.equal(out.recovery.oldSessionHistory, 'unknown')
  assert.equal(out.recovery.oldSessionContent, 'unknown')
  assert.ok(out.unknown.includes('old-session-history'))
  assert.match(out.brief.unknownTranscript, /未知/)
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's2')
  assert.equal(fx.intake.records[0].mainSessionId, 's2')
  assert.deepEqual(fx.executionRecords, execBefore, '下级在途执行记录不得重启或改写')
  assert.deepEqual({ inbox: oldAgent.inbox, permission: oldAgent.permission, model: oldAgent.model.current }, oldBefore)
  assert.equal(fx.agents.s2.inbox.filter(message => message.kind === 'hive-result').length, 0, '结果在显式投递前不注入')
  const delivered = await fx.coordinator.deliverPendingResults(sid)
  assert.equal(delivered.blocked, false)
  assert.equal(fx.agents.s2.inbox.filter(message => message.kind === 'hive-result').length, 1)
  assert.equal(oldAgent.inbox.filter(message => message.kind === 'hive-result').length, 0)
  assert.throws(() => fx.storeLedger.beginDelivery({ spaceId: sid, resultId: 'r-recover', recipientSessionId: 's1', generation: 1, deliveryKey: 'old-cannot-claim' }), /仅现任唯一有效主管/)
  const oldRead = await fx.coordinator.readOldSession(sid, 's1')
  assert.equal(oldRead.available, false)
  assert.equal(oldRead.events, null)
  assert.equal(oldRead.status, 'unknown')
  assert.equal(oldRead.contentUnknown, true)
const status = await fx.coordinator.recoveryStatus(sid)
  assert.equal(status.session.sessionId, 's2')
  assert.equal(status.session.usable, true)
  assert.equal(status.recoverable, false)
})

test('manager recovery: healthy old session is refused and corrupt listed session is recoverable without restart', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { targetSessionId: 's2' }), error => error.code === 'OLD_SESSION_AVAILABLE')
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's1')
  assert.equal(fx.storeLedger.getSpace(sid), null)
  // Listed in host metadata but the live session cannot be resolved: treat as corrupt, not healthy.
  fx.agents.s1 = null
  const out = await fx.coordinator.recoverSession(sid, { targetSessionId: 's3' })
  assert.equal(out.recovery.oldSession.state, 'corrupted')
  assert.equal(out.recovery.oldSession.usable, false)
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's3')
})

test('manager recovery: projection sync failure rolls back both identities atomically and allows a clean retry', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  await fx.coordinator.configureManager({ spaceId: sid, patch: { model: P2, permissionPreset: 'read-only', supplement: '保留提示' } })
  fx.coordinator.arriveResult(sid, { resultId: 'r-rollback', summary: '必须只投递给唯一有效主管' })
  delete fx.agents.s1
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's1'), 1)
  const original = fx.intake.reassignMainSession
  let failedOnce = false
  fx.intake.reassignMainSession = function (input) {
    if (!failedOnce) { failedOnce = true; throw new Error('injected intake sync failure') }
    return original.call(this, input)
  }
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { targetSessionId: 's2' }), error => error.code === 'HANDOVER_FAILED' && /回滚并保留原主管 s1/.test(error.message))
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's1')
  assert.equal(fx.intake.records[0].mainSessionId, 's1')
  const rolled = fx.storeLedger.getSpace(sid)
  assert.equal(rolled.current.sessionId, 's1')
  assert.equal(rolled.current.generation, 1)
  assert.equal(rolled.pending, null)
  assert.equal(rolled.history.at(-1).status, 'failed')
  assert.equal(rolled.history.at(-1).sync, 'rolled-back')
  assert.throws(() => fx.storeLedger.beginDelivery({ spaceId: sid, resultId: 'r-rollback', recipientSessionId: 's2', generation: 2, deliveryKey: 'new-not-valid-yet' }), /仅现任唯一有效主管/)
  const retried = await fx.coordinator.recoverSession(sid, { targetSessionId: 's2' })
  assert.equal(retried.current.sessionId, 's2')
  assert.equal(retried.current.generation, 2)
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's2')
  assert.equal(fx.intake.records[0].mainSessionId, 's2')
  assert.equal(fx.storeLedger.getSpace(sid).current.sessionId, 's2')
})


test('manager recovery regression: latest effective role model wins over stale baseline, explicit patch still overrides latest', async t => {
  const fx = fixture(t, { effective: P2 })
  await fx.coordinator.configureManager({ spaceId: fx.space.id, patch: { model: P1, permissionPreset: 'read-only', supplement: 'stale baseline v1' } })
  assert.equal(fx.storeLedger.getSpace(fx.space.id).current.model.model, 'm1')
  delete fx.agents.s1
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's1'), 1)
  const out = await fx.coordinator.recoverSession(fx.space.id, { targetSessionId: 's2' })
  assert.deepEqual(out.current.model, P2, '最新角色配置 latest-v2 必须覆盖台账里的旧基线 stale-v1')
  assert.deepEqual(fx.agents.s2.model.current, P2)
  assert.equal(out.recovery.unknown.includes('model'), false)
  const explicit = fixture(t, { effective: P2 })
  const pinned = await explicit.coordinator.startHandover({ spaceId: explicit.space.id, targetSessionId: 's2', patch: { model: P1 } })
  assert.deepEqual(pinned.current.model, P1, '显式 patch.model 优先于最新角色配置')
  assert.deepEqual(explicit.agents.s2.model.current, P1)
})

test('manager handover regression: result never exposes live cyclic host agent and is plain JSON serializable', async t => {
  const fx = fixture(t)
  fx.agents.s2.self = fx.agents.s2
  fx.agents.s2.ownerLoop = { agent: fx.agents.s2 }
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, targetSessionId: 's2' })
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'agent'), false)
  let serialized
  assert.doesNotThrow(() => { serialized = JSON.stringify(out) })
  const roundTrip = JSON.parse(serialized)
  assert.equal(roundTrip.current.sessionId, 's2')
  assert.equal(roundTrip.brief.manager.sessionId, 's2')
  assert.equal(serialized.includes('ownerLoop'), false)
  const recoveredFx = fixture(t)
  recoveredFx.agents.s2.self = recoveredFx.agents.s2
  delete recoveredFx.agents.s1
  recoveredFx.sessionItems.splice(recoveredFx.sessionItems.findIndex(item => item.sessionId === 's1'), 1)
  const recovered = await recoveredFx.coordinator.recoverSession(recoveredFx.space.id, { targetSessionId: 's2' })
  assert.equal(Object.prototype.hasOwnProperty.call(recovered, 'agent'), false)
  assert.doesNotThrow(() => { JSON.stringify(recovered) })
})

test('manager recovery regression: host session-list RPC failure leaves old session unverified, never recoverable or taken over', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  fx.hostState.down = true
  const status = await fx.coordinator.recoveryStatus(sid)
  assert.equal(status.session.state, 'unverified')
  assert.equal(status.session.usable, false)
  assert.equal(status.session.listed, 'unknown')
  assert.equal(status.recoverable, false)
  assert.equal(status.oldSessionHistory, 'unknown')
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { targetSessionId: 's2' }), error => error.code === 'OLD_SESSION_UNVERIFIED')
  assert.equal(fx.store.getSpace(sid).managerSessionId, 's1')
  assert.equal(fx.storeLedger.getSpace(sid), null)
  assert.equal(fx.agents.s2.inbox.length, 0)
})

test('manual pause during native history read keeps manager result pending until the next resume', async t => {
  const { remote, host, agents, hooks, space } = await bootPlugin(t, tmp(t))
  host.managerHandover.ensureBaseline(space.id)
  remote.managerResultArrive(space.id, { resultId: 'pause-read', summary: '核对期间暂停' })
  const pause = async () => remote.changeScheduling('pause', await remote.schedulingStatus(), true)
  const resume = async () => {
    const checked = await remote.changeScheduling('reconcile', await remote.schedulingStatus(), true)
    await remote.changeScheduling('resume', checked, true)
  }
  await pause()
  hooks.onRead = pause
  await resume()
  assert.equal(agents.s1.inbox.length, 0)
  assert.equal(remote.managerHandoverStatus(space.id).results[0].status, 'pending')
  hooks.onRead = null
  await resume()
  assert.equal(agents.s1.inbox.filter(m => m.kind === 'hive-result').length, 1)
})

for (const kind of ['hive-result', 'hive-handover']) {
  test(`${kind} accepted before throw: never replay, confirm only from original session evidence`, async t => {
    const stateDir = tmp(t)
    const first = await bootPlugin(t, stateDir)
    const id = first.space.id
    const target = kind === 'hive-result' ? 's1' : 's2'
    const sent = []
    first.agents[target].inject = message => { sent.push(message); throw new Error('lost receipt') }
    if (kind === 'hive-result') {
      first.remote.managerResultArrive(id, { resultId: 'lost', summary: '已接收' })
      await first.remote.managerResultDeliver(id)
    } else {
      await first.remote.managerHandover(id, { targetSessionId: target })
    }
    first.hooks.onRead = () => { throw new Error('history unavailable') }
    await first.remote.managerRecover()
    assert.equal(sent.length, 1)
    const second = await bootPlugin(t, stateDir, { resume: false })
    const status = () => {
      const state = second.remote.managerHandoverStatus(id)
      return kind === 'hive-result' ? state.results[0].status : state.history[0].brief.status
    }
    second.hooks.onRead = first.hooks.onRead
    await second.remote.changeScheduling('resume', await second.remote.schedulingStatus(), true)
    assert.equal(status(), kind === 'hive-result' ? 'uncertain' : 'pending')
    second.hooks.onRead = null
    second.persistedSessions[target].push({ seq: 2, type: 'message', data: { id: sent[0].id + '-other' } })
    await second.remote.managerRecover()
    assert.notEqual(status(), 'delivered')
    assert.equal(sent[0].role, 'user')
    assert.equal(sent[0].source.kind, kind)
    assert.equal(sent[0].source.form, 'notice')
    assert.deepEqual(sent[0].content, [{ type: 'text', text: sent[0].text }])
    assert.ok([sent[0], sent[0].source, sent[0].content, sent[0].content[0]].every(Object.isFrozen))
    const inserted = structuredClone(sent[0])
    const splice = { seq: 3, sessionId: target, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [inserted] } }
    second.persistedSessions[target].push({ ...splice, sessionId: 'another-session' },
      { ...splice, seq: 4, data: { ...splice.data, inserted: [{ ...inserted, source: { kind: 'user' } }] } })
    await second.remote.managerRecover()
    assert.notEqual(status(), 'delivered')
    second.persistedSessions[target].push({ ...splice, seq: 5 })
    await second.remote.managerRecover()
    await second.remote.managerRecover()
    assert.equal(status(), 'delivered')
    assert.equal(second.agents[target].inbox.length, 0)
  })
}

test('native nextStep queue confirms manager result even with unavailable history', async t => {
  const { remote, agents, space, hooks } = await bootPlugin(t, tmp(t))
  const inbox = { nextTurn: [], nextStep: [] }
  agents.s1.inbox = inbox
  agents.s1.inject = message => { inbox.nextStep.push(message); throw new Error('lost receipt') }
  remote.managerResultArrive(space.id, { resultId: 'queued', summary: '已入队' })
  await remote.managerResultDeliver(space.id)
  hooks.onRead = () => { throw new Error('history unavailable') }
  agents.s1.session.id = 'foreign-session'
  await remote.managerRecover()
  assert.equal(remote.managerHandoverStatus(space.id).results[0].status, 'uncertain')
  agents.s1.session.id = 's1'
  await remote.managerRecover()
  assert.equal(remote.managerHandoverStatus(space.id).results[0].status, 'delivered')
  assert.equal(inbox.nextStep.length, 1)
  assert.equal(inbox.nextStep[0].id, 'hive-result-queued-g1')
})

test('a lost result receipt remains tied to the original manager after handover', async t => {
  const { remote, agents, space, persistedSessions } = await bootPlugin(t, tmp(t))
  let messageId
  agents.s1.inject = message => { messageId = message.id; throw new Error('receipt lost') }
  remote.managerResultArrive(space.id, { resultId: 'old-manager', summary: '仅原主管已收到' })
  await remote.managerResultDeliver(space.id)
  await remote.managerHandover(space.id, { targetSessionId: 's2' })
  const evidence = { seq: 2, type: 'message', data: { id: messageId } }
  persistedSessions.s2.push(evidence)
  await remote.managerRecover()
  assert.equal(remote.managerHandoverStatus(space.id).results[0].status, 'uncertain')
  persistedSessions.s1.push(evidence)
  await remote.managerRecover()
  const result = remote.managerHandoverStatus(space.id).results[0]
  assert.equal(result.status, 'delivered')
  assert.equal(result.recipientSessionId, 's1')
  assert.equal(agents.s2.inbox.filter(item => item.kind === 'hive-result').length, 0)
})
