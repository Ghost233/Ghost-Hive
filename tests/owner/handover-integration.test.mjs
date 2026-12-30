import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'

const P1 = { provider: 'mock', model: 'm1', reasoningEffort: 'low' }
const P2 = { provider: 'mock', model: 'm2', reasoningEffort: 'high' }
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-integration-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }

function fakeAgent(id, permission = 'read-write') {
  return {
    id, ctx: {}, session: { id, header: { id } }, inbox: [], permission,
    model: { current: null, select(selection) { this.current = structuredClone(selection) }, clear() { this.current = null } },
    inject(message) { this.inbox.push(message) },
  }
}

async function failOwnerBrief(host, remote, space, agents) {
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P1 })
  const inject = agents.s2.inject
  agents.s2.inject = message => {
    if (message.kind === 'hive-owner-handover') return { accepted: false }
    inject.call(agents.s2, message)
  }
  await remote.ownerHandover(space.id, { workspaceId: 'ws-main', targetSessionId: 's2' })
  agents.s2.inject = inject
  return inject
}

async function cycleManagement(remote) {
  const paused = await remote.changeScheduling('pause', await remote.schedulingStatus(), true)
  const checked = await remote.changeScheduling('reconcile', paused, true)
  await remote.changeScheduling('resume', checked, true)
}

async function bootPlugin(stateDir, hooks = {}) {
  const captured = []
  const noop = () => {}
  const agents = {
    s1: fakeAgent('s1'),
    s2: fakeAgent('s2'),
    's-owner': fakeAgent('s-owner', 'read-only'),
    s3: fakeAgent('s3'),
  }
  const live = { s1: { id: 's1' }, s2: { id: 's2' }, 's-owner': { id: 's-owner' }, s3: { id: 's3' } }
  const wsPath = path.join(stateDir, 'ws-main')
  fs.mkdirSync(wsPath, { recursive: true })
  const workspaces = []
  const prompts = []
  let promptAccepted = true
  const listeners = []
  const persisted = { 's-owner': [{ seq: 1, type: 'message', data: { text: 's-owner old history' } }] }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null },
    sessionController: {
      resolveAgent: async sessionId => {
        hooks.onResolve?.(sessionId)
        return { agent: agents[sessionId] ?? null }
      },
      list: async () => ({ items: Object.keys(agents).map(sessionId => ({ sessionId })) }),
      state: async () => ({ queue: hooks.queue ?? [] }),
      prompt: async request => { prompts.push(structuredClone(request)); hooks.onPrompt?.(); return { accepted: promptAccepted } },
      events: async ({ address }) => {
        if (hooks.unreadable) throw new Error('history unavailable')
        const history = address.sessionId === 's2' ? hooks.history : persisted[address.sessionId]
        return { records: (history ?? []).map(event => ({ type: 'event', event })), hasMore: false }
      },
    },
    sessions: { get: id => live[id] },
    agents: { get: id => agents[id], list: () => Object.values(agents) },
    permissionPresets: {
      set: (session, preset) => { agents[session.id].permission = preset },
      current: session => agents[session.id]?.permission ?? null,
    },
    llm: { listProviders: () => [{ id: 'mock' }], listModels: async () => [{ provider: 'mock', id: 'm1', name: 'M One' }, { provider: 'mock', id: 'm2', name: 'M Two' }] },
    jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: (name, fn) => { if (name === 'session/event') listeners.push(fn) },
    emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
    workspaceRegistry: stubs.workspaceRegistry, sessionController: stubs.sessionController, agents: stubs.agents,
    sessions: stubs.sessions, permissionPresets: stubs.permissionPresets, logger: stubs.logger, llm: stubs.llm,
  }
  apply(ctx, { stateDir })
  const host = getHostEntry('dsh-ghost-hive')
  const remote = host.hiveRemote
  const existing = host.store.listSpaces()[0]
  const space = existing ?? host.store.createSpace({ name: 'OwnerIntegration' })
  if (!existing) host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: wsPath },
    repoFacts: {
      devBranch: { name: 'main' }, account: { status: 'verified', login: 'tester', host: 'github.com' }, repoName: 'app', gitRoot: wsPath,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  const bound = host.store.getSpace(space.id)
  if (!existing) host.store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  if (!existing) host.store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-main', sessionId: 's-owner' })
  workspaces.push({ id: 'ws-main', title: 'main', path: wsPath, sessionIds: ['s1', 's2', 's-owner', 's3'] })
  await resumeManagement(captured.find(d => d.name === 'hive_lifecycle'), 's1', wsPath)
  return { host, remote, space: bound, agents, prompts, listeners, captured, setPromptAccepted: value => { promptAccepted = value } }
}

test('real plugin entry: user handover transfers one repo owner session, redelivers pending consultation to the new owner, ignores the old identity and routes only the new owner reply', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, prompts, listeners } = await bootPlugin(stateDir)
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P1 })
  const first = await host.consult.submitConsultation({ spaceId: space.id, consultId: 'pending-q', question: '请核实 A 仓契约', fromSessionId: 's1', fromLabel: '主管' })
  assert.equal(first.accepted, true)
  assert.equal(first.ownerSessionId, 's-owner')
  assert.equal(prompts.find(p => p.requestId === 'hive:consult:pending-q').sessionId, 's-owner')
  assert.ok(agents['s-owner'].inbox.some(m => m.content?.[0]?.text?.includes('HIVE-OWNER-CHARTER')))
  // Latest effective owner model changes while the old owner still has the unanswered request.
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P2 })
  const out = await remote.ownerHandover(space.id, { workspaceId: 'ws-main', targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '先核对契约再答复' }, reason: '用户决定更换负责人' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(agents.s2.model.current, P2)
  assert.equal(agents.s2.permission, 'read-only')
  assert.equal(agents['s-owner'].permission, 'read-only')
  assert.equal(agents.s1.permission, 'read-write')
  const stored = host.store.getSpace(space.id)
  assert.equal(stored.managerSessionId, 's1')
  assert.equal(stored.repo.owner.sessionId, 's2')
  assert.equal(stored.repo.owner.id, space.repo.owner.id)
  assert.equal(stored.repo.owner.supplement, '先核对契约再答复')
  assert.equal(stored.repo.owner.revision, space.repo.owner.revision + 1)
  const briefMessage = agents.s2.inbox.find(m => m.kind === 'hive-owner-handover')
  assert.ok(briefMessage)
  assert.match(briefMessage.text, /先核对契约再答复/)
  assert.match(briefMessage.text, /pending-q/)
  assert.match(briefMessage.text, /s-owner/)
  assert.equal(briefMessage.text.includes('s-owner old history'), false)
  assert.equal(agents['s-owner'].inbox.some(m => m.kind === 'hive-owner-handover'), false)
  assert.ok(agents.s2.inbox.some(m => m.content?.[0]?.text?.includes('[HIVE-OWNER-CHARTER]')), 'new owner gets its own charter with latest config')
  assert.deepEqual(out.consultationDelivery.delivered, [{ consultId: 'pending-q', ownerSessionId: 's2', status: 'delivered-to-owner', accepted: true }])
  const deliveredPrompts = prompts.filter(p => p.requestId === 'hive:consult:pending-q')
  assert.deepEqual(deliveredPrompts.map(p => p.sessionId), ['s-owner', 's2'], 'the unanswered request is redelivered exactly once to the new owner')
  assert.deepEqual(remote.ownerBrief(space.id).pendingConsultations.map(c => c.consultId), ['pending-q'])
  assert.deepEqual(remote.ownerConsultations(space.id).map(c => c.consultId), ['pending-q'])
  let status = host.consult.getStatus(space.id)
  assert.equal(status.ownerSessionId, 's2')
  assert.equal(status.consults[0].ownerSessionId, 's2')
  assert.equal(status.consults[0].status, 'delivered-to-owner')
  assert.equal(status.consults[0].ownerReassignments.length, 1)
  assert.equal(status.consults[0].ownerReassignments[0].fromSessionId, 's-owner')
  assert.equal(host.consult.spaceForOwnerSession('s-owner'), null)
  assert.equal(host.consult.spaceForOwnerSession('s2'), space.id)
  const flush = () => new Promise(resolve => setTimeout(resolve, 25))
  const emitAssistant = (id, seq, text) => {
    for (const listener of listeners) listener({ id }, { seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
  }
  // A late reply from the released identity must not act as the owner.
  emitAssistant('s-owner', 3, 'HIVE-REPLY {"consultId":"pending-q","answer":"旧负责人的迟到答复"}')
  await flush()
  status = host.consult.getStatus(space.id)
  assert.equal(status.replies.length, 0)
  assert.equal(status.consults[0].status, 'delivered-to-owner')
  assert.equal(prompts.some(p => p.requestId === 'hive:reply:pending-q'), false)
  // The new owner's reply routes back to the original requester.
  emitAssistant('s2', 4, 'HIVE-REPLY {"consultId":"pending-q","answer":"新负责人已核实契约"}')
  await flush()
  status = host.consult.getStatus(space.id)
  assert.equal(status.consults[0].status, 'answered')
  assert.equal(status.replies.length, 1)
  assert.equal(status.replies[0].fromSessionId, 's2')
  assert.equal(status.replies[0].answer, '新负责人已核实契约')
  assert.equal(status.replies[0].routed, true)
  const replyPrompt = prompts.find(p => p.requestId === 'hive:reply:pending-q')
  assert.equal(replyPrompt.sessionId, 's1')
  assert.match(replyPrompt.content[0].text, /新负责人已核实契约/)
  // The outgoing session is kept for user-decided archive/deletion; old history is only read-only accessible.
  const old = await remote.ownerOldSession(space.id, 's-owner')
  assert.equal(old.readOnly, true)
  assert.equal(old.events[0].data.text, 's-owner old history')
  await assert.rejects(() => remote.ownerOldSession(space.id, 's3'), /不是本仓库的负责人会话/)
  const brief = remote.ownerBrief(space.id)
  assert.equal(brief.owner.sessionId, 's2')
  assert.equal(brief.owner.model.model, 'm2')
  assert.equal(brief.owner.permissionPreset, 'read-only')
  assert.equal(brief.owner.supplement, '先核对契约再答复')
  assert.deepEqual(brief.pendingConsultations, [], 'answered consultations are no longer pending')
  assert.equal(remote.ownerHandoverStatus(space.id).history[0].brief.status, 'delivered')
  assert.equal(remote.ownerHandoverStatus(space.id).history[0].sync, 'complete')
  assert.equal(remote.ownerConsultations(space.id).length, 0)
  assert.equal(host.ownerHandoverStore.getRepository(space.id, 'ws-main').current.sessionId, 's2')
})

test('real plugin entry: ownerRecover honors disabled lifecycle and paused spaces, then delivers pending consultations once after resume', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, prompts, setPromptAccepted } = await bootPlugin(stateDir)
  await host.ownerHandoverStartup
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P1 })
  host.ownerHandover.ensureBaseline(space.id, 'ws-main')
  setPromptAccepted(false)
  const queued = await host.consult.submitConsultation({ spaceId: space.id, consultId: 'gated-q', question: '暂停期间不得投递', fromSessionId: 's1' })
  assert.equal(queued.accepted, false)
  assert.equal(queued.status, 'delivery-rejected')
  assert.equal(prompts.length, 1)
  setPromptAccepted(true)
  const inboxBefore = agents['s-owner'].inbox.length
  host.store.setSpaceLifecycle({ spaceId: space.id, state: 'paused', reason: 'fixture-paused' })
  const paused = await remote.ownerRecover()
  assert.equal(paused.deliveries.length, 0, 'paused space must not trigger owner deliveries')
  assert.equal(prompts.length, 1, 'paused space must not redeliver pending consultation')
  assert.equal(agents['s-owner'].inbox.length, inboxBefore, 'paused space must not inject charter or notices')
  assert.equal(host.consult.getStatus(space.id).consults[0].status, 'delivery-rejected', 'paused recovery leaves pending state untouched')
  host.store.setSpaceLifecycle({ spaceId: space.id, state: 'active' })
  host.lifecycle.beginDisable({ reason: 'fixture-disable', inFlight: [], settings: null })
  const disabled = await remote.ownerRecover()
  assert.equal(disabled.skipped, 'lifecycle-closed', 'disabled Hive reports the lifecycle gate')
  assert.equal(prompts.length, 1, 'disabled Hive must not redeliver pending consultation')
  assert.equal(host.consult.getStatus(space.id).consults[0].status, 'delivery-rejected')
  const checked = await remote.changeScheduling('reconcile', await remote.schedulingStatus(), true)
  await remote.changeScheduling('resume', checked, true)
  const resumed = await host.ownerHandoverStartup
  assert.equal(resumed.deliveries.length, 1)
  assert.deepEqual(resumed.deliveries[0].delivered.map(item => item.consultId), ['gated-q'])
  assert.deepEqual(resumed.deliveries[0].delivered.map(item => item.ownerSessionId), ['s-owner'])
  assert.equal(prompts.filter(p => p.requestId === 'hive:consult:gated-q').length, 2)
  assert.equal(host.consult.getStatus(space.id).consults[0].status, 'delivered-to-owner')
  const again = await remote.ownerRecover()
  assert.equal(again.deliveries.length, 0, 'delivered consultation is never resent')
  assert.equal(prompts.filter(p => p.requestId === 'hive:consult:gated-q').length, 2)
  assert.equal(host.ownerHandoverStartup instanceof Promise, true)
})


test('real plugin entry: deleted owner recovery through Remote survives post-consult sync failure, reverts production consult ledger and restores old routing atomically', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, prompts, listeners } = await bootPlugin(stateDir)
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P2 })
  const first = await host.consult.submitConsultation({ spaceId: space.id, consultId: 'recover-q', question: '负责人损坏后由谁接续？', fromSessionId: 's1', fromLabel: '主管' })
  assert.equal(first.ownerSessionId, 's-owner')
  delete agents['s-owner']
  const before = await remote.ownerRecoveryStatus(space.id, 'ws-main')
  assert.equal(before.session.state, 'deleted')
  assert.equal(before.recoverable, true)
  assert.equal(before.oldSessionHistory, 'unknown')
  const markSynced = host.ownerHandoverStore.markSynced
  let failedOnce = false
  host.ownerHandoverStore.markSynced = function (input) {
    if (!failedOnce) { failedOnce = true; throw new Error('injected post-consult sync failure') }
    return markSynced.call(this, input)
  }
  await assert.rejects(() => remote.ownerRecoverSession(space.id, { workspaceId: 'ws-main', targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '最新恢复补充' } }), error => /回滚并保留原负责人 s-owner/.test(error.message))
  host.ownerHandoverStore.markSynced = markSynced
  let stored = host.store.getSpace(space.id)
  assert.equal(stored.repo.owner.sessionId, 's-owner')
  assert.equal(stored.managerSessionId, 's1')
  let ledger = host.ownerHandoverStore.getRepository({ spaceId: space.id, workspaceId: 'ws-main' })
  assert.equal(ledger.current.sessionId, 's-owner')
  assert.equal(ledger.current.generation, 1)
  assert.equal(ledger.pending, null)
  assert.equal(ledger.history[0].status, 'failed')
  let consult = host.consult.getStatus(space.id)
  assert.equal(consult.ownerSessionId, 's-owner')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').ownerSessionId, 's-owner')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').status, 'delivered-to-owner')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').ownerReassignments, undefined)
  assert.equal(prompts.filter(item => item.requestId === 'hive:consult:recover-q').length, 1)
  const out = await remote.ownerRecoverSession(space.id, { workspaceId: 'ws-main', targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '最新恢复补充' } })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(out.current.model, P2)
  assert.equal(out.current.permissionPreset, 'read-only')
  assert.equal(out.current.supplement, '最新恢复补充')
  assert.equal(out.recovery.oldSession.state, 'deleted')
  assert.equal(out.recovery.oldSessionHistory, 'unknown')
  assert.match(out.brief.unknownTranscript, /聊天历史未知/)
  assert.equal(out.brief.oldSessionContentCopied, false)
  stored = host.store.getSpace(space.id)
  assert.equal(stored.repo.owner.sessionId, 's2')
  assert.equal(stored.managerSessionId, 's1')
  consult = host.consult.getStatus(space.id)
  assert.equal(consult.ownerSessionId, 's2')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').ownerSessionId, 's2')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').status, 'delivered-to-owner')
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').ownerReassignments.length, 1)
  assert.equal(prompts.filter(item => item.requestId === 'hive:consult:recover-q').at(-1).sessionId, 's2')
  assert.ok(agents.s2.inbox.some(message => message.content?.[0]?.text?.includes('[HIVE-OWNER-CHARTER]')))
  // Late reply from the unavailable/released old identity still cannot answer.
  const flush = () => new Promise(resolve => setTimeout(resolve, 25))
  for (const listener of listeners) listener({ id: 's-owner' }, { seq: 3, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY {"consultId":"recover-q","answer":"旧身份迟到答复"}' }] } } })
  await flush()
  consult = host.consult.getStatus(space.id)
  assert.equal(consult.replies.length, 0)
  assert.equal(consult.consults.find(item => item.consultId === 'recover-q').status, 'delivered-to-owner')
  const old = await remote.ownerOldSession(space.id, 'ws-main', 's-owner')
  assert.equal(old.available, false)
  assert.equal(old.status, 'unknown')
  assert.equal(old.events, null)
  const after = await remote.ownerRecoveryStatus(space.id, 'ws-main')
  assert.equal(after.session.usable, true)
  assert.equal(after.recoverable, false)
})


test('real plugin entry regression: failed recovery rollback restores owner consult maps, rejects failed new owner reply and routes restored old owner reply', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, prompts, listeners } = await bootPlugin(stateDir)
  host.modelSettings.setGlobal({ role: 'repo-owner', selection: P2 })
  const first = await host.consult.submitConsultation({ spaceId: space.id, consultId: 'rollback-map-q', question: '回滚后原负责人可否答复？', fromSessionId: 's1', fromLabel: '主管' })
  assert.equal(first.ownerSessionId, 's-owner')
  delete agents['s-owner']
  const markSynced = host.ownerHandoverStore.markSynced
  let failedOnce = false
  host.ownerHandoverStore.markSynced = function (input) {
    if (!failedOnce) { failedOnce = true; throw new Error('injected post-consult sync failure') }
    return markSynced.call(this, input)
  }
  await assert.rejects(() => remote.ownerRecoverSession(space.id, { workspaceId: 'ws-main', targetSessionId: 's2', patch: { permissionPreset: 'read-only', supplement: '失败新任' } }), /回滚并保留原负责人 s-owner/)
  host.ownerHandoverStore.markSynced = markSynced
  assert.equal(host.consult.spaceForOwnerSession('s-owner'), space.id, '回滚后原负责人映射必须恢复')
  assert.equal(host.consult.spaceForOwnerSession('s2'), null, '回滚后失败的新任负责人映射必须清理')
  const flush = () => new Promise(resolve => setTimeout(resolve, 25))
  const emitAssistant = (id, seq, text) => {
    for (const listener of listeners) listener({ id }, { seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
  }
  emitAssistant('s2', 3, 'HIVE-REPLY {"consultId":"rollback-map-q","answer":"失败新任答复"}')
  await flush()
  let status = host.consult.getStatus(space.id)
  assert.equal(status.replies.length, 0, '回滚后失败新任答复必须被拒绝')
  assert.equal(status.consults.find(item => item.consultId === 'rollback-map-q').status, 'delivered-to-owner')
  emitAssistant('s-owner', 4, 'HIVE-REPLY {"consultId":"rollback-map-q","answer":"恢复后的原负责人合法答复"}')
  await flush()
  status = host.consult.getStatus(space.id)
  assert.equal(status.replies.length, 1, '回滚后原负责人答复必须正常接受')
  assert.equal(status.replies[0].fromSessionId, 's-owner')
  assert.equal(status.replies[0].answer, '恢复后的原负责人合法答复')
  assert.equal(status.replies[0].routed, true)
  assert.equal(status.consults.find(item => item.consultId === 'rollback-map-q').status, 'answered')
  const replyPrompt = prompts.find(item => item.requestId === 'hive:reply:rollback-map-q')
  assert.equal(replyPrompt?.sessionId, 's1')
})

test('space paused while resolving the new owner defers a failed brief until the next resume', async t => {
  const hooks = {}
  const { remote, host, agents, space } = await bootPlugin(tmp(t), hooks)
  await failOwnerBrief(host, remote, space, agents)
  hooks.onResolve = id => {
    if (id === 's2') host.store.setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
  }
  await cycleManagement(remote)
  assert.equal(host.store.getSpace(space.id).lifecycle.state, 'paused')
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-owner-handover').length, 0)
  hooks.onResolve = null
  host.store.setSpaceLifecycle({ spaceId: space.id, state: 'active' })
  await cycleManagement(remote)
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-owner-handover').length, 1)
})

test('late owner prompt receipt stays unverified until the native queue confirms delivery', async t => {
  const hooks = {}
  const { remote, host, space, prompts, setPromptAccepted } = await bootPlugin(tmp(t), hooks)
  host.ownerHandover.ensureBaseline(space.id, 'ws-main')
  setPromptAccepted(false)
  await host.consult.submitConsultation({ spaceId: space.id, consultId: 'late', question: '核实回执', fromSessionId: 's1' })
  setPromptAccepted(true)
  hooks.onPrompt = () => host.store.setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
  await cycleManagement(remote)
  hooks.onPrompt = null
  host.store.setSpaceLifecycle({ spaceId: space.id, state: 'active' })
  await cycleManagement(remote)
  assert.equal(host.consult.getStatus(space.id).consults[0].status, 'delivery-unknown')
  assert.equal(prompts.length, 2)
  hooks.queue = [{ rpcId: 'hive:consult:late' }]
  await cycleManagement(remote)
  assert.equal(host.consult.getStatus(space.id).consults[0].status, 'delivered-to-owner')
  assert.equal(prompts.length, 2)
})

test('interrupted owner brief retry is not sent again after its receipt becomes uncertain', async t => {
  const { remote, host, agents, space } = await bootPlugin(tmp(t))
  const inject = await failOwnerBrief(host, remote, space, agents)
  agents.s2.inject = message => {
    inject.call(agents.s2, message)
    host.store.setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
  }
  await cycleManagement(remote)
  assert.equal(remote.ownerHandoverStatus(space.id).history[0].brief.status, 'pending')
  agents.s2.inject = inject
  host.store.setSpaceLifecycle({ spaceId: space.id, state: 'active' })
  await cycleManagement(remote)
  assert.equal(remote.ownerHandoverStatus(space.id).history[0].brief.status, 'delivered')
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-owner-handover').length, 1)
})

test('owner brief accepted before throw is confirmed from history without replay after reload', async t => {
  const dir = tmp(t)
  const hooks = {}
  const first = await bootPlugin(dir, hooks)
  const id = first.space.id
  const sent = []
  first.agents.s2.inject = message => {
    if (message.kind === 'hive-owner-handover') { sent.push(message); throw new Error('lost receipt') }
  }
  await first.remote.ownerHandover(id, { workspaceId: 'ws-main', targetSessionId: 's2' })
  hooks.unreadable = true
  await first.remote.ownerRecover()
  assert.equal(sent.length, 1)
  const second = await bootPlugin(dir, hooks)
  const status = () => second.remote.ownerHandoverStatus(id).history[0].brief.status
  assert.equal(status(), 'pending')
  hooks.unreadable = false
  assert.equal(sent[0].role, 'user')
  assert.equal(sent[0].source.kind, 'hive-owner-handover')
  assert.equal(sent[0].source.form, 'notice')
  assert.deepEqual(sent[0].content, [{ type: 'text', text: sent[0].text }])
  assert.ok([sent[0], sent[0].source, sent[0].content, sent[0].content[0]].every(Object.isFrozen))
  hooks.history = [{ seq: 3, sessionId: 's2', type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [structuredClone(sent[0])] } }]
  await second.remote.ownerRecover()
  await second.remote.ownerRecover()
  assert.equal(status(), 'delivered')
  assert.equal(second.agents.s2.inbox.length, 0)
})
