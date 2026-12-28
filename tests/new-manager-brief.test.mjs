import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { createManagerHandover } from '../plugin/dsh-ghost-hive/lib/manager/handover.js'
import { openManagerHandoverStore } from '../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-new-mgr-brief-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const M_REASON = { provider: 'mock', model: 'm-reason', reasoningEffort: 'high' }
const M_NEXT = { provider: 'mock', model: 'm-next', reasoningEffort: 'medium' }

function strictAgent(id, { header = {}, requireSourceKind = false } = {}) {
  return {
    id,
    session: { id, header: { id, ...header } },
    inbox: [],
    permission: 'read-write',
    model: {
      current: null,
      select(selection) { this.current = structuredClone(selection) },
      clear() { this.current = null },
    },
    inject(message) {
      if (requireSourceKind && (typeof message?.source?.kind !== 'string' || message.source.kind === '')) {
        throw new TypeError("Cannot read properties of undefined (reading 'kind')")
      }
      this.inbox.push(message)
    },
  }
}

function bootPlugin(t, stateDir, { requireSourceKind = false, archivedSessions = [], startAuthorizationStore = null } = {}) {
  const noop = () => {}
  const agents = {
    s1: strictAgent('s1', { requireSourceKind }),
    s2: strictAgent('s2', { requireSourceKind }),
    s3: strictAgent('s3', { requireSourceKind }),
  }
  const archivedSet = new Set(archivedSessions)
  const live = {}
  for (const id of Object.keys(agents)) {
    if (!archivedSet.has(id)) live[id] = { id }
  }
  const unarchiveCalls = []
  let createCalls = 0
  const wsPath = path.join(stateDir, 'ws-main')
  fs.mkdirSync(wsPath, { recursive: true })
  const workspaces = []
  const persistedSessions = {
    s1: [{ seq: 1, type: 'message', data: { text: 's1 PRIVATE old transcript secret_body' } }],
    s2: [],
    s3: [],
  }
  const stubs = {
    tools: { register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(item => item.id === id) ?? null,
      unarchiveSession: id => { unarchiveCalls.push(id); archivedSet.delete(id) },
    },
    sessionController: {
      create: async () => { createCalls += 1; throw new Error('unexpected session create') },
      resolveAgent: async sessionId => ({ agent: agents[sessionId] ?? null }),
      list: async () => ({ items: Object.keys(agents).map(sessionId => ({ sessionId, archived: archivedSet.has(sessionId) })) }),
      events: async ({ address }) => ({ records: (persistedSessions[address.sessionId] ?? []).map(event => ({ type: 'event', event })), hasMore: false }),
    },
    sessions: { get: id => live[id] },
    agents: { get: id => agents[id], list: () => Object.values(agents) },
    permissionPresets: {
      set: (session, preset) => { agents[session.id].permission = preset },
      current: session => agents[session.id]?.permission ?? null,
    },
    llm: {
      listProviders: () => [{ id: 'mock' }],
      listModels: async () => [
        { provider: 'mock', id: 'm-reason', name: 'M Reason', reasoningEfforts: ['low', 'medium', 'high'] },
        { provider: 'mock', id: 'm-next', name: 'M Next', reasoningEfforts: ['low', 'medium', 'high'] },
      ],
      resolveModelInfo: async ({ provider, model }) => ({ provider, id: model, reasoningEfforts: ['low', 'medium', 'high'] }),
    },
    jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, startAuthorizationStore ? { stateDir, startAuthorizationStore } : { stateDir })
  const host = getHostEntry('dsh-ghost-hive')
  const remote = host.hiveRemote
  const space = host.store.createSpace({ name: 'NewManagerTest' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: wsPath },
    repoFacts: {
      devBranch: { name: 'main' },
      account: { status: 'verified', login: 'tester', host: 'github.com' },
      repoName: 'app',
      gitRoot: wsPath,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  const bound = host.store.getSpace(space.id)
  workspaces.push({
    id: 'ws-main',
    title: 'main',
    path: wsPath,
    sessionIds: ['s1', 's2', 's3'],
    archivedSessionIds: [...archivedSet],
  })
  host.store.setManagerSession({ spaceId: bound.id, sessionId: 's1' })
  return { host, remote, space: bound, agents, live, stubs, archivedSet, unarchiveCalls, getCreateCalls: () => createCalls, workspaces }
}

test('targeted manager validation refuses hidden, child and mismatched live identities', async t => {
  const { remote, space, agents, live, stubs, host } = bootPlugin(t, tmp(t))
  const transfer = () => remote.managerHandover(space.id, { targetSessionId: 's2' })
  live.s2 = agents.s2.session
  stubs.remoteAccess = { allows: () => false }
  await assert.rejects(transfer, /原生根会话/)
  stubs.remoteAccess.allows = () => true
  live.s2.header.parentSession = 's3'
  await assert.rejects(transfer, /原生根会话/)
  delete live.s2.header.parentSession
  live.s2 = agents.s3.session
  await assert.rejects(transfer, /原生根会话/)
  assert.equal(host.store.getSpace(space.id).managerSessionId, 's1')
})

test('fresh manager validates only the live target without a global session scan', async t => {
  const { remote, space, agents, live, stubs } = bootPlugin(t, tmp(t))
  stubs.sessionController.create = async () => ({ sessionId: 's2' })
  remote.ctx = { ...remote.ctx, sessionController: stubs.sessionController }
  live.s2 = agents.s2.session
  let scans = 0
  stubs.sessionController.list = async () => { scans++; throw Error('unexpected global scan') }
  stubs.remoteAccess = { allows: target => target.kind === 'session' && target.id === 's2' }
  const result = await remote.newManagerChat(space.id, 's1')
  assert.equal(result.sessionId, 's2')
  assert.equal(scans, 0)
})

test('real plugin entry: handoverHosts.inject wraps notices with native source.kind and preserves stable id', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents } = bootPlugin(t, stateDir, { requireSourceKind: true })
  host.modelSettings.setGlobal({ role: 'space-manager', selection: M_REASON })
  remote.managerResultArrive(space.id, { resultId: 'res-native', kind: 'result', summary: '工单验收完成' })

  const out = await remote.managerHandover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(out.record.brief.status, 'delivered')

  const briefMsg = agents.s2.inbox.find(m => m.kind === 'hive-handover')
  assert.ok(briefMsg, 'brief notice must be delivered even under strict source.kind consumer')
  assert.equal(briefMsg.id, `hive-handover-${out.record.id}`, 'stable message id must be preserved')
  assert.equal(briefMsg.role, 'user')
  assert.equal(briefMsg.source?.kind, 'hive-handover')
  assert.equal(briefMsg.source?.form, 'notice')
  assert.equal(briefMsg.source?.summary, 'Hive 项目主管交接')
  assert.deepEqual(briefMsg.content, [{ type: 'text', text: briefMsg.text }])

  const deliv = await remote.managerResultDeliver(space.id)
  assert.equal(deliv.delivered.length, 1)
  const resMsg = agents.s2.inbox.find(m => m.kind === 'hive-result')
  assert.ok(resMsg)
  assert.equal(resMsg.id, `hive-result-res-native-g${out.current.generation}`)
  assert.equal(resMsg.source?.kind, 'hive-result')
  assert.equal(resMsg.source?.form, 'notice')
  assert.equal(resMsg.content?.[0]?.type, 'text')
})

test('archived old manager: handover succeeds without unarchiving, preserves baseline permission, adopts latest role model with reasoningEffort', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, live, archivedSet, unarchiveCalls } = bootPlugin(t, stateDir, { requireSourceKind: true })
  // Baseline recorded while s1 was active with read-only permission.
  agents.s1.permission = 'read-only'
  host.managerHandover.ensureBaseline(space.id)
  // Archive s1 and remove it from live sessions (history stays intact).
  delete live.s1
  archivedSet.add('s1')
  // Update effective space-manager role model including reasoningEffort.
  host.modelSettings.setGlobal({ role: 'space-manager', selection: M_REASON })
  const historyBefore = structuredClone(remote.managerHandoverStatus(space.id).history)

  const out = await remote.managerHandover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(host.store.getSpace(space.id).managerSessionId, 's2')
  assert.deepEqual(agents.s2.model.current, M_REASON, 'must apply effective role model AND reasoningEffort')
  assert.equal(agents.s2.permission, 'read-only', 'must preserve baseline permission preset')
  assert.equal(archivedSet.has('s1'), true, 'old archived manager must stay archived')
  assert.equal(unarchiveCalls.length, 0, 'must never call unarchive')
  assert.equal(agents.s1.inbox.length, 0, 'must not inject into old archived manager')
  assert.ok(remote.managerHandoverStatus(space.id).history.length > historyBefore.length, 'must keep history')
  assert.equal(out.brief.oldSessionContentCopied, false)
  assert.equal(out.record.brief.status, 'delivered')
})

test('archived old manager when permissions.get throws still hands over cleanly without unarchiving', async t => {
  const stateDir = tmp(t)
  const hiveStore = openHiveStore(path.join(stateDir, 'hive.json'))
  const handoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  const wsPath = path.join(stateDir, 'ws')
  fs.mkdirSync(wsPath, { recursive: true })
  const space = hiveStore.createSpace({ name: 'ThrowPerm' })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'main', path: wsPath },
    repoFacts: {
      devBranch: { name: 'main' },
      account: { status: 'verified', login: 'tester', host: 'github.com' },
      repoName: 'app', gitRoot: wsPath,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const agents = { s1: strictAgent('s1'), s2: strictAgent('s2') }
  const coordinator = createManagerHandover({
    hiveStore, handoverStore,
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: wsPath, sessionIds: ['s1', 's2'] }] },
    listSessions: async () => [{ sessionId: 's1' }, { sessionId: 's2' }],
    resolveAgent: async id => agents[id] ?? null,
    resolveEffectiveModel: async () => M_NEXT,
    permissions: {
      get: id => { if (id === 's1') throw new Error('archived session has no live handle'); return agents[id]?.permission ?? null },
      set: (id, preset) => { agents[id].permission = preset },
    },
    inject: async (agent, msg) => agent.inject(msg),
  })
  handoverStore.ensureBaseline({ spaceId: space.id, sessionId: 's1', permissionPreset: 'read-only' })
  const out = await coordinator.handover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(agents.s2.permission, 'read-only')
  assert.deepEqual(agents.s2.model.current, M_NEXT)
})

test('brief includes inFlight, pendingDecisions, outcomes, and authorization status without leaking secrets or inferring approval', async t => {
  const stateDir = tmp(t)
  const hiveStore = openHiveStore(path.join(stateDir, 'hive.json'))
  const handoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const authStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })

  const wsPath = path.join(stateDir, 'ws')
  fs.mkdirSync(wsPath, { recursive: true })
  const space = hiveStore.createSpace({ name: 'BriefFacts' })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'main', path: wsPath },
    repoFacts: {
      devBranch: { name: 'main' },
      account: { status: 'verified', login: 'tester', host: 'github.com' },
      repoName: 'app', gitRoot: wsPath,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const repoKey = 'github.com/acme/app'

  const nowIso = '2026-12-28T03:00:00.000Z'
  const makeRef = number => ({ repoKey, host: 'github.com', owner: 'acme', repo: 'app', number, key: `${repoKey}#${number}` })
  // Active in-flight issue with startIntent requested (NOT an approval) and sensitive body.
  const t101 = intakeStore.takeOver({
    space,
    ref: makeRef(101),
    issue: {
      number: 101,
      title: '实现登录 token=super_secret_value_123',
      bodyExcerpt: 'SENSITIVE_ISSUE_BODY_DO_NOT_LEAK ghp_1234567890abcdefghij123456',
      bodyTruncated: false,
      state: 'OPEN',
      labels: [],
      url: 'https://github.com/acme/app/issues/101',
      author: 'tester',
      updatedAt: nowIso,
    },
    sessionId: 's1',
    startRequested: true,
  })
  // Closed/completed issue representing an existing outcome.
  intakeStore.takeOver({
    space,
    ref: makeRef(99),
    issue: {
      number: 99,
      title: '已完成基线迁移',
      bodyExcerpt: 'SENSITIVE_CLOSED_BODY',
      bodyTruncated: false,
      state: 'CLOSED',
      labels: [],
      url: 'https://github.com/acme/app/issues/99',
      author: 'tester',
      updatedAt: nowIso,
    },
    sessionId: 's1',
    startRequested: false,
  })
  // Active execution record — must NOT be re-dispatched by handover.
  executionStore.acquireSeat({
    space,
    intake: t101.record,
    slot: {
      status: 'granted',
      slotId: 'slot-101',
      issueKey: `${repoKey}#101`,
      spaceId: space.id,
      globalLimit: 2,
      repositoryLimit: 2,
      globalActive: 1,
      repositoryActive: 1,
    },
  })
  const deliveriesBefore = executionStore.list().map(r => r.deliveries?.length ?? 0)

  // Authorization store: manual policy + one recorded denial + one recorded manual approval on another issue.
  authStore.setMode({ scope: 'space', id: space.id }, 'manual')
  authStore.recordManualDecision({ issueKey: `${repoKey}#99`, fingerprint: 'fp-secret-1', decision: 'approved', recordedAt: '2026-12-28T01:00:00Z' })
  authStore.recordDenial({ issueKey: `${repoKey}#101`, bindingKey: 'bind-secret-2', fingerprint: 'fp-secret-2', reason: 'model-denied', recordedAt: '2026-12-28T02:00:00Z' })
  // Delivered result with sensitive payload.
  handoverStore.arriveResult({
    spaceId: space.id,
    resultId: 'done-1',
    kind: 'result',
    summary: 'issue #99 已验证通过 sk-abc1234567890',
    payload: { rawSecret: 'PAYLOAD_SECRET_MUST_NOT_APPEAR' },
  })

  const agents = { s1: strictAgent('s1'), s2: strictAgent('s2') }
  const coordinator = createManagerHandover({
    hiveStore, handoverStore, intakeStore, executionStore,
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: wsPath, sessionIds: ['s1', 's2'] }] },
    listSessions: async () => [{ sessionId: 's1' }, { sessionId: 's2' }],
    resolveAgent: async id => agents[id] ?? null,
    permissions: { get: id => agents[id]?.permission ?? null, set: (id, p) => { agents[id].permission = p } },
    inject: async (agent, msg) => agent.inject(msg),
    briefSources: {
      pendingDecisions: () => [{ id: 'dec-1', issueKey: `${repoKey}#101`, type: 'scope', title: '确认 api_key=abc123 范围' }],
      outcomes: () => [{ key: `${repoKey}#99`, kind: 'final-merge', status: 'merged', summary: 'PR #12 已合入' }],
      authorization: () => ({
        policyStatus: 'verified',
        policyRevision: authStore.revision(),
        startMode: 'manual',
        forbidden: false,
        sourceRule: `space:${space.id}:mode`,
        manualDecisions: [{ issueKey: `${repoKey}#99`, decision: 'approved', recordedAt: '2026-12-28T01:00:00Z' }],
        denials: [{ issueKey: `${repoKey}#101`, reason: 'model-denied', recordedAt: '2026-12-28T02:00:00Z' }],
      }),
    },
  })

  // Deliver result first so it appears as an existing outcome.
  handoverStore.ensureBaseline({ spaceId: space.id, sessionId: 's1', permissionPreset: 'read-write' })
  await coordinator.deliverPendingResults(space.id)

  const out = await coordinator.handover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  const briefMsg = agents.s2.inbox.find(m => m.kind === 'hive-handover')
  assert.ok(briefMsg)
  const text = briefMsg.text

  // 1. In-flight
  assert.match(text, /在办指令|在途工单/)
  assert.match(text, /#101/)
  // 2. Pending decisions
  assert.match(text, /待决事项/)
  assert.match(text, /确认/)
  // 3. Outcomes
  assert.ok(Array.isArray(out.brief.outcomes) && out.brief.outcomes.length >= 2, 'brief.outcomes must be populated')
  assert.match(text, /已有成果/)
  assert.match(text, /#99/)
  assert.match(text, /PR #12 已合入|merged/)
  assert.match(text, /done-1/)
  // 4. Authorization status (explicit facts, NO inferred approval!)
  assert.ok(out.brief.authorization, 'brief.authorization must be populated')
  assert.match(text, /授权状态/)
  assert.match(text, /manual/)
  assert.match(text, /#101.*model-denied|拒绝/)
  assert.match(text, /非审批|不代表批准|不推断批准/)
  // 5. No secrets / sensitive body leaked
  for (const secret of ['SENSITIVE_ISSUE_BODY_DO_NOT_LEAK', 'SENSITIVE_CLOSED_BODY', 'PAYLOAD_SECRET_MUST_NOT_APPEAR', 'super_secret_value_123', 'ghp_1234567890abcdefghij123456', 'sk-abc1234567890', 'abc123', 'fp-secret-1', 'bind-secret-2']) {
    assert.equal(text.includes(secret), false, `brief text must not leak sensitive value: ${secret}`)
  }
  // 6. No task re-dispatch
  const deliveriesAfter = executionStore.list().map(r => r.deliveries?.length ?? 0)
  assert.deepEqual(deliveriesAfter, deliveriesBefore, 'handover must never re-dispatch tasks')
})

test('brief injection throw keeps brief undelivered with accurate error while committing the single new manager', async t => {
  const stateDir = tmp(t)
  const { host, remote, space, agents, getCreateCalls } = bootPlugin(t, stateDir, { requireSourceKind: true })
  let injectAttempts = 0
  agents.s2.inject = () => {
    injectAttempts += 1
    throw new Error('transport unavailable')
  }
  const out = await remote.managerHandover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  const status = remote.managerHandoverStatus(space.id)
  const persisted = status.history.find(item => item.id === out.record.id)

  // Single new manager identity committed, no pending handover lock.
  assert.equal(out.current.sessionId, 's2')
  assert.equal(host.store.getSpace(space.id).managerSessionId, 's2')
  assert.equal(status.current.sessionId, 's2')
  assert.equal(status.pending, null)
  assert.equal(status.history.filter(item => item.kind === 'handover' && item.status === 'committed').length, 1)

  // Public undelivered contract: not delivered, no deliveredAt, accurate error, never falsely reported delivered.
  assert.ok(out.record.brief)
  assert.notEqual(out.record.brief.status, 'delivered')
  assert.equal(Boolean(out.record.brief && out.record.brief.status !== 'delivered'), true)
  assert.equal(out.record.brief.deliveredAt, null)
  assert.match(String(out.record.brief.error ?? ''), /transport unavailable/)

  assert.ok(persisted?.brief)
  assert.notEqual(persisted.brief.status, 'delivered')
  assert.equal(persisted.brief.deliveredAt, null)
  assert.match(String(persisted.brief.error ?? ''), /transport unavailable/)

  // No duplicate session creation or duplicate delivery.
  assert.equal(getCreateCalls(), 0)
  assert.equal(injectAttempts, 1)
  assert.equal(status.history.length, 1)
  assert.equal(agents.s2.inbox.filter(m => m.kind === 'hive-handover').length, 0)
  assert.equal(agents.s1.inbox.filter(m => m.kind === 'hive-handover').length, 0)
})

test('missing brief inject adapter deterministically marks record.brief.status=failed while committing new manager identity', async t => {
  const stateDir = tmp(t)
  const hiveStore = openHiveStore(path.join(stateDir, 'hive.json'))
  const handoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  const wsPath = path.join(stateDir, 'ws')
  fs.mkdirSync(wsPath, { recursive: true })
  const space = hiveStore.createSpace({ name: 'MissingInject' })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'main', path: wsPath },
    repoFacts: {
      devBranch: { name: 'main' },
      account: { status: 'verified', login: 'tester', host: 'github.com' },
      repoName: 'app', gitRoot: wsPath,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const agents = { s1: strictAgent('s1'), s2: strictAgent('s2') }
  const coordinator = createManagerHandover({
    hiveStore, handoverStore,
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: wsPath, sessionIds: ['s1', 's2'] }] },
    listSessions: async () => [{ sessionId: 's1' }, { sessionId: 's2' }],
    resolveAgent: async id => agents[id] ?? null,
    permissions: { get: id => agents[id]?.permission ?? null, set: (id, p) => { agents[id].permission = p } },
  })
  const out = await coordinator.handover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  assert.equal(out.current.sessionId, 's2')
  assert.equal(hiveStore.getSpace(space.id).managerSessionId, 's2')
  const persisted = handoverStore.history(space.id).history.find(item => item.id === out.record.id)
  assert.equal(out.record.brief.status, 'failed')
  assert.equal(out.record.brief.deliveredAt, null)
  assert.match(String(out.record.brief.error ?? ''), /注入/)
  assert.equal(persisted?.brief?.status, 'failed')
  assert.equal(persisted?.brief?.deliveredAt, null)
  assert.match(String(persisted?.brief?.error ?? ''), /注入/)
  assert.equal(agents.s2.inbox.length, 0)
  assert.equal(agents.s1.inbox.length, 0)
})

test('real plugin entry: handover brief pulls outcomes and authorization from real stores without leaking secrets', async t => {
  const stateDir = tmp(t)
  const authStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  const { host, remote, space, agents } = bootPlugin(t, stateDir, { requireSourceKind: true, startAuthorizationStore: authStore })
  const repoKey = 'github.com/acme/app'
  const nowIso = '2026-12-28T03:00:00.000Z'
  host.intakeStore.takeOver({
    space,
    ref: { repoKey, host: 'github.com', owner: 'acme', repo: 'app', number: 201, key: `${repoKey}#201` },
    issue: {
      number: 201,
      title: '敏感工单 token=leaked_value_999',
      bodyExcerpt: 'REAL_ISSUE_BODY_SECRET',
      bodyTruncated: false,
      state: 'OPEN',
      labels: [],
      url: 'https://github.com/acme/app/issues/201',
      author: 'tester',
      updatedAt: nowIso,
    },
    sessionId: 's1',
    startRequested: true,
  })
  host.intakeStore.takeOver({
    space,
    ref: { repoKey, host: 'github.com', owner: 'acme', repo: 'app', number: 200, key: `${repoKey}#200` },
    issue: {
      number: 200,
      title: '已完成功能',
      bodyExcerpt: 'CLOSED_BODY_SECRET',
      bodyTruncated: false,
      state: 'CLOSED',
      labels: [],
      url: 'https://github.com/acme/app/issues/200',
      author: 'tester',
      updatedAt: nowIso,
    },
    sessionId: 's1',
    startRequested: false,
  })
  authStore.setMode({ scope: 'space', id: space.id }, 'manual')
  authStore.recordDenial({
    issueKey: `${repoKey}#201`,
    bindingKey: 'bind-real-secret',
    fingerprint: 'fp-real-secret',
    reason: 'forbidden',
    recordedAt: nowIso,
  })
  const out = await remote.managerHandover(space.id, { targetSessionId: 's2', reason: 'new-manager-chat' })
  assert.equal(out.record.brief.status, 'delivered')
  const briefMsg = agents.s2.inbox.find(m => m.kind === 'hive-handover')
  assert.ok(briefMsg)
  assert.match(briefMsg.text, /已有成果/)
  assert.match(briefMsg.text, /#200/)
  assert.match(briefMsg.text, /授权状态/)
  assert.match(briefMsg.text, /manual/)
  assert.match(briefMsg.text, /#201.*forbidden/)
  assert.equal(briefMsg.text.includes('REAL_ISSUE_BODY_SECRET'), false)
  assert.equal(briefMsg.text.includes('CLOSED_BODY_SECRET'), false)
  assert.equal(briefMsg.text.includes('leaked_value_999'), false)
  assert.equal(briefMsg.text.includes('bind-real-secret'), false)
  assert.equal(briefMsg.text.includes('fp-real-secret'), false)
})
