// #164 event automation role & ticket addressing: dynamic resolution via lib/routing/address.js
// vs fixed-session rules across handovers, fail-closed ambiguity/gate checks, cross-repo & cross-host isolation.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventNotificationService, EVENT_WAKE_OBSERVATION_PREFIX } from '../../plugin/dsh-ghost-hive/lib/automation/event-rules.js'
import { canonicalTicket, resolveRoleTarget } from '../../plugin/dsh-ghost-hive/lib/routing/address.js'
import { buildInboxSnapshot, ruleDeliveryView } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

const T0 = Date.parse('2026-12-26T01:00:00.000Z')
const REPO_ALPHA = 'github.com/acme/alpha'
const REPO_BETA = 'github.com/acme/beta'
const REPO_GITLAB = 'gitlab.internal/acme/alpha'

function makeEnv(t, options = {}) {
  const root = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive-event-role-'))
  const nowRef = { value: options.nowMs ?? T0 }
  const canDeliverRef = { value: options.canDeliver ?? (() => true) }
  const injected = []
  const promptCalls = []
  const logs = new Map()
  const agentStatus = new Map()
  const agentsMap = new Map()

  const spaces = options.spaces ?? [
    {
      id: 'space-home',
      name: 'Home Space',
      multiRepoMode: true,
      managerSessionId: 'mgr-old',
      coordinationRepo: {
        workspaceId: 'ws-home',
        remote: { host: 'github.com', owner: 'acme', repo: 'home' },
      },
      businessRepos: [
        {
          workspaceId: 'ws-alpha',
          remote: { host: 'github.com', owner: 'acme', repo: 'alpha' },
          owner: { id: 'owner-alpha', sessionId: 'owner-alpha-old' },
        },
        {
          workspaceId: 'ws-beta',
          remote: { host: 'github.com', owner: 'acme', repo: 'beta' },
          owner: { id: 'owner-beta', sessionId: 'owner-beta' },
        },
        {
          workspaceId: 'ws-gitlab',
          remote: { host: 'gitlab.internal', owner: 'acme', repo: 'alpha' },
          owner: { id: 'owner-gitlab', sessionId: 'owner-gitlab' },
        },
      ],
    },
    {
      id: 'space-other',
      name: 'Other Space',
      multiRepoMode: false,
      managerSessionId: 'mgr-other',
      repo: {
        workspaceId: 'ws-other',
        remote: { host: 'github.com', owner: 'acme', repo: 'other' },
        owner: { id: 'owner-other', sessionId: 'owner-other' },
      },
    },
  ]

  const intakes = options.intakes ?? [
    { spaceId: 'space-home', mainSessionId: 'mgr-old', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_ALPHA + '#12' },
    { spaceId: 'space-home', mainSessionId: 'mgr-old', repoKey: REPO_BETA, host: 'github.com', owner: 'acme', repo: 'beta', number: 12, issueKey: REPO_BETA + '#12' },
    { spaceId: 'space-home', mainSessionId: 'mgr-old', repoKey: REPO_GITLAB, host: 'gitlab.internal', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_GITLAB + '#12' },
  ]

  const executions = options.executions ?? [
    {
      id: 'exec-1', spaceId: 'space-home', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_ALPHA + '#12',
      sessionId: 'exec-alpha-old', originalSessionId: 'exec-alpha-old',
      sessions: [{ sessionId: 'exec-alpha-old', workspaceId: 'ws-alpha' }],
      handovers: [], status: 'active',
    },
    {
      id: 'exec-2', spaceId: 'space-home', repoKey: REPO_BETA, host: 'github.com', owner: 'acme', repo: 'beta', number: 12, issueKey: REPO_BETA + '#12',
      sessionId: 'exec-beta-12', originalSessionId: 'exec-beta-12',
      sessions: [{ sessionId: 'exec-beta-12', workspaceId: 'ws-beta' }],
      handovers: [], status: 'active',
    },
    {
      id: 'exec-3', spaceId: 'space-home', repoKey: REPO_GITLAB, host: 'gitlab.internal', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_GITLAB + '#12',
      sessionId: 'exec-gitlab-12', originalSessionId: 'exec-gitlab-12',
      sessions: [{ sessionId: 'exec-gitlab-12', workspaceId: 'ws-gitlab' }],
      handovers: [], status: 'active',
    },
    {
      id: 'exec-4', spaceId: 'space-home', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 13, issueKey: REPO_ALPHA + '#13',
      sessionId: 'exec-alpha-old', originalSessionId: 'exec-alpha-old',
      sessions: [{ sessionId: 'exec-alpha-old', workspaceId: 'ws-alpha' }],
      handovers: [], status: 'active',
    },
  ]

  const registryEntries = options.registryEntries ?? [
    { id: 'ws-home', sessionIds: ['mgr-old', 'mgr-new', 'fixed-home'] },
    { id: 'ws-alpha', sessionIds: ['owner-alpha-old', 'owner-alpha-new', 'exec-alpha-old', 'exec-alpha-new'] },
    { id: 'ws-beta', sessionIds: ['owner-beta', 'exec-beta-12'] },
    { id: 'ws-gitlab', sessionIds: ['owner-gitlab', 'exec-gitlab-12'] },
    { id: 'ws-other', sessionIds: ['mgr-other', 'owner-other', 'exec-other'] },
  ]
  const archivedSessionIds = [...(options.archived ?? [])]
  const managerLedgers = new Map(options.managerLedgers ?? [])
  const ownerLedgers = new Map(options.ownerLedgers ?? [])

  const getAgent = id => {
    if (!agentsMap.has(id)) {
      agentsMap.set(id, {
        get status() { return agentStatus.get(id) ?? 'idle' },
        inject(message) { injected.push({ sessionId: id, message }) },
      })
    }
    return agentsMap.get(id)
  }
  const agents = { get: id => (options.agentsGet ? options.agentsGet(id, getAgent) : getAgent(id)) }
  const sessionController = {
    async list() {
      if (options.listImpl) return await options.listImpl({ registryEntries })
      const ids = registryEntries.flatMap(item => item.sessionIds)
      return { items: ids.map(sessionId => ({ sessionId, agentAvailable: true, running: false, blank: false, updatedAt: nowRef.value })) }
    },
    async prompt(request, signal) {
      promptCalls.push({ request: structuredClone(request), signal })
      if (options.promptImpl) return await options.promptImpl(request, signal, { append, logs })
      return { accepted: true }
    },
    async events(request, signal) {
      if (options.eventsImpl) return await options.eventsImpl(request, signal, { logs })
      const sessionId = request?.address?.sessionId
      return { records: (logs.get(sessionId) ?? []).map(item => ({ type: 'event', event: item })) }
    },
    async state(params) {
      if (options.stateImpl) return await options.stateImpl(params, { logs })
      return { running: false, queue: [], pendingInput: [], events: logs.get(params?.sessionId) ?? [] }
    },
  }
  function append(sessionId, type, data = {}) {
    const list = logs.get(sessionId) ?? []
    const seq = list.length === 0 ? 1 : list.at(-1).seq + 1
    const item = { seq, type, time: nowRef.value, data }
    list.push(item)
    logs.set(sessionId, list)
    return item
  }

  const store = {
    getSpace: id => spaces.find(item => item.id === id),
    listSpaces: () => spaces,
  }
  const intakeStore = { listTakeovers: () => (options.intakeImpl ? options.intakeImpl(intakes) : structuredClone(intakes)) }
  const executionStore = { list: () => (options.executionImpl ? options.executionImpl(executions) : structuredClone(executions)) }
  const managerHandoverStore = { getSpace: spaceId => (managerLedgers.has(spaceId) ? structuredClone(managerLedgers.get(spaceId)) : null) }
  const ownerHandoverStore = { getSpace: spaceId => (ownerLedgers.has(spaceId) ? structuredClone(ownerLedgers.get(spaceId)) : null) }
  const registry = { list: () => registryEntries, archivedSessionIds }
  const ctx = { get: name => ({ agents, sessionController, workspaceRegistry: registry, logger: { warn: () => {} } })[name] }

  const service = createEventNotificationService({
    ctx, stateDir: root, store, intakeStore, executionStore, managerHandoverStore, ownerHandoverStore,
    now: () => nowRef.value, canDeliver: () => canDeliverRef.value(),
  })
  t.after(() => { service.dispose(); if (!options.stateDir) fs.rmSync(root, { recursive: true, force: true }) })

  return {
    root, service, store, spaces, intakes, executions, registryEntries, archivedSessionIds,
    managerLedgers, ownerLedgers, injected, promptCalls, logs, append, agentStatus,
    setNow: value => { nowRef.value = value },
    setCanDeliver: fn => { canDeliverRef.value = fn },
    handoverManager(to = 'mgr-new', from = 'mgr-old') {
      const space = spaces.find(s => s.id === 'space-home')
      space.managerSessionId = to
      for (const intake of intakes) {
        if (intake.spaceId === 'space-home' && intake.mainSessionId === from) intake.mainSessionId = to
      }
      managerLedgers.set('space-home', {
        current: { sessionId: to },
        history: [{ kind: 'handover', status: 'committed', fromSessionId: from, toSessionId: to }],
      })
    },
    handoverOwner(repoKey, to, from) {
      const space = spaces.find(s => s.id === 'space-home')
      const repo = space.businessRepos.find(r => r.remote.host + '/' + r.remote.owner + '/' + r.remote.repo === repoKey)
      repo.owner.sessionId = to
      const ledger = ownerLedgers.get('space-home') ?? {}
      ledger[repo.workspaceId] = {
        current: { sessionId: to },
        history: [{ kind: 'handover', status: 'committed', fromSessionId: from, toSessionId: to }],
      }
      ownerLedgers.set('space-home', ledger)
    },
    handoverExecutor(issueKey, to, from) {
      const record = executions.find(item => item.issueKey === issueKey)
      record.sessionId = to
      record.sessions.push({ sessionId: to, workspaceId: record.sessions.at(-1).workspaceId, replaces: from })
      record.handovers.push({ fromSessionId: from, toSessionId: to })
    },
  }
}

function ev(id, issueKey = REPO_ALPHA + '#12', extra = {}) {
  return { id: issueKey + '/comment/' + id, issueKey, kind: 'comment', at: new Date(T0).toISOString(), summary: '外部事件 ' + id, ...extra }
}

test('canonicalTicket 严格要求 host 并保留非 github 大小写', () => {
  assert.equal(canonicalTicket('github.com/Acme/Alpha#12'), 'github.com/acme/alpha#12')
  assert.equal(canonicalTicket('https://github.com/Acme/Alpha/issues/12'), 'github.com/acme/alpha#12')
  assert.equal(canonicalTicket('gitlab.internal/Acme/Alpha#12'), 'gitlab.internal/Acme/Alpha#12')
  assert.equal(canonicalTicket('https://GHE.LOCAL/Team/App/issues/9'), 'ghe.local/Team/App#9')
  assert.equal(canonicalTicket('acme/alpha#12'), null)
  assert.equal(canonicalTicket('#12'), null)
  assert.equal(canonicalTicket('alpha#12'), null)
})

test('角色规则保存校验：拒绝未知目标类型、缺失或跨仓负责人、缺失 host 或跨空间执行单', t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: '坏类型', spaceId: 'space-home', targetKind: 'ghost' }), /目标|角色/)
  assert.throws(() => env.service.saveRule({ title: '缺仓库', spaceId: 'space-home', targetKind: 'owner' }), /仓库/)
  assert.throws(() => env.service.saveRule({ title: '跨空间仓库', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: 'github.com/acme/other' }), /不属于|未绑定|仓库/)
  assert.throws(() => env.service.saveRule({ title: '缺host执行单', spaceId: 'space-home', targetKind: 'executor', targetTicket: 'acme/alpha#12' }), /host|完整/)
  assert.throws(() => env.service.saveRule({ title: '短号执行单', spaceId: 'space-home', targetKind: 'executor', targetTicket: '#12' }), /host|完整/)
  assert.throws(() => env.service.saveRule({ title: '跨空间执行单', spaceId: 'space-home', targetKind: 'executor', targetTicket: 'github.com/acme/other#1' }), /不属于|跨空间|仓库/)
  assert.throws(() => env.service.saveRule({ title: '越界固定会话notice', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'mgr-other' }), /不属于|越界|工作区/)
  assert.throws(() => env.service.saveRule({ title: 'role wake 缺提示词', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: ' ' }), /提示词/)
})

test('主管交接前后对照：notice/wake 角色规则切到新主管且旧任零收到，固定会话规则保持原目标', async t => {
  const env = makeEnv(t)
  const mgrNotice = env.service.saveRule({ title: '主管通知', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  const mgrWake = env.service.saveRule({ title: '主管唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '请核对主管事件。', eventTypes: ['comment'] })
  const fixedNotice = env.service.saveRule({ title: '固定主管通知', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'mgr-old', eventTypes: ['comment'] })
  const fixedWake = env.service.saveRule({ title: '固定主管唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'mgr-old', prompt: '固定会话核对。', eventTypes: ['comment'] })

  await env.service.consumeEvents({ events: [ev('1')] })
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['mgr-old', 'mgr-old'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['mgr-old', 'mgr-old'])
  env.injected.length = 0
  env.promptCalls.length = 0

  // Handover manager from mgr-old -> mgr-new
  env.handoverManager('mgr-new', 'mgr-old')
  env.setNow(T0 + 1000)
  await env.service.consumeEvents({ events: [ev('2')] })

  const nInjects = env.injected.map(x => x.sessionId).sort()
  const wPrompts = env.promptCalls.map(x => x.request.sessionId).sort()
  assert.deepEqual(nInjects, ['mgr-new', 'mgr-old'], 'role notice switches to mgr-new; fixed notice stays on mgr-old')
  assert.deepEqual(wPrompts, ['mgr-new', 'mgr-old'], 'role wake switches to mgr-new; fixed wake stays on mgr-old')

  const rows = env.service.deliveries().filter(r => r.eventId === REPO_ALPHA + '#12/comment/2')
  assert.equal(rows.find(r => r.ruleId === mgrNotice.id).sessionId, 'mgr-new')
  assert.equal(rows.find(r => r.ruleId === mgrWake.id).sessionId, 'mgr-new')
  assert.equal(rows.find(r => r.ruleId === fixedNotice.id).sessionId, 'mgr-old')
  assert.equal(rows.find(r => r.ruleId === fixedWake.id).sessionId, 'mgr-old')
  // Check observation separation on role wake
  const wakeReq = env.promptCalls.find(x => x.request.sessionId === 'mgr-new').request
  assert.equal(wakeReq.content[0].text, '请核对主管事件。')
  assert.ok(wakeReq.content[1].text.startsWith(EVENT_WAKE_OBSERVATION_PREFIX))
  // Check view shape preserves backward compatibility and exposes role metadata
  const inbox = buildInboxSnapshot({ eventDeliveries: rows, nowMs: T0 + 2000 })
  assert.equal(inbox.notifications.length, 4)
  const view = ruleDeliveryView(rows.find(r => r.ruleId === mgrWake.id))
  assert.equal(view.targetKind, 'manager')
  assert.equal(view.resolvedSessionId, 'mgr-new')
})

test('负责人交接前后对照：显式指定业务仓负责人动态切换，同空间其他业务仓负责人不受影响', async t => {
  const env = makeEnv(t)
  const ownerNotice = env.service.saveRule({ title: 'Alpha负责人通知', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, eventTypes: ['comment'] })
  const ownerWake = env.service.saveRule({ title: 'Alpha负责人唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, prompt: '核对 Alpha 仓库事件。', eventTypes: ['comment'] })
  const fixedRule = env.service.saveRule({ title: '固定旧负责人', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'owner-alpha-old', prompt: '固定旧负责人。', eventTypes: ['comment'] })

  await env.service.consumeEvents({ events: [ev('10')] })
  assert.deepEqual(env.injected.map(x => x.sessionId), ['owner-alpha-old'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['owner-alpha-old', 'owner-alpha-old'])
  env.injected.length = 0
  env.promptCalls.length = 0

  env.handoverOwner(REPO_ALPHA, 'owner-alpha-new', 'owner-alpha-old')
  env.setNow(T0 + 1000)
  await env.service.consumeEvents({ events: [ev('11')] })

  assert.deepEqual(env.injected.map(x => x.sessionId), ['owner-alpha-new'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['owner-alpha-new', 'owner-alpha-old'])
  assert.equal(env.promptCalls.some(x => x.request.sessionId === 'owner-beta'), false)
  const rows = env.service.deliveries().filter(r => r.eventId === REPO_ALPHA + '#12/comment/11')
  assert.equal(rows.find(r => r.ruleId === ownerNotice.id).sessionId, 'owner-alpha-new')
  assert.equal(rows.find(r => r.ruleId === ownerWake.id).sessionId, 'owner-alpha-new')
  assert.equal(rows.find(r => r.ruleId === fixedRule.id).sessionId, 'owner-alpha-old')
})

test('notice rechecks manager after resolving the native agent and retries only the new recipient', async t => {
  const env = makeEnv(t, { agentsGet(id, get) {
    if (id === 'mgr-old') env.handoverManager()
    return get(id)
  } })
  env.service.saveRule({ title: '通知', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  await env.service.consumeEvents([ev('switch', REPO_ALPHA + '#12')])
  await env.service.retry()
  assert.deepEqual(env.injected.map(row => row.sessionId), ['mgr-new'])
})

test('executor role wake rejects stopped work even with a live native session', async t => {
  const env = makeEnv(t)
  env.service.saveRule({ title: '执行者', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'executor', prompt: '核实', eventTypes: ['comment'] })
  env.executions[0].authorizationStop = { active: true }
  await env.service.consumeEvents([ev('stopped', REPO_ALPHA + '#12')])
  assert.equal(env.promptCalls.length, 0)
})

test('执行者按完整规范 ticket 与按命中事件工单寻址：交接仅切本单；同号跨仓与跨 host 绝不串投', async t => {
  const env = makeEnv(t)
  const explicitRule = env.service.saveRule({ title: '显式Alpha12', spaceId: 'space-home', targetKind: 'executor', targetTicket: REPO_ALPHA + '#12', eventTypes: ['comment'] })
  const dynamicNotice = env.service.saveRule({ title: '事件工单执行者', spaceId: 'space-home', targetKind: 'executor', eventTypes: ['comment'] })
  const dynamicWake = env.service.saveRule({ title: '事件工单执行者唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'executor', prompt: '处理命中工单事件。', eventTypes: ['comment'] })
  const fixedOldExec = env.service.saveRule({ title: '固定旧执行者', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'exec-alpha-old', prompt: '固定旧执行者。', eventTypes: ['comment'] })

  // Handover ONLY alpha#12; alpha#13 stays with exec-alpha-old, beta#12 stays with exec-beta-12, gitlab alpha#12 stays with exec-gitlab-12
  env.handoverExecutor(REPO_ALPHA + '#12', 'exec-alpha-new', 'exec-alpha-old')

  // 1) Event on github.com/acme/alpha#12
  await env.service.consumeEvents({ events: [ev('a12', REPO_ALPHA + '#12')] })
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['exec-alpha-new', 'exec-alpha-new'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['exec-alpha-new', 'exec-alpha-old'])
  env.injected.length = 0
  env.promptCalls.length = 0

  // 2) Same number #12 in github.com/acme/beta#12 -> dynamic rules hit exec-beta-12, explicit alpha#12 hits exec-alpha-new
  await env.service.consumeEvents({ events: [ev('b12', REPO_BETA + '#12')] })
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['exec-alpha-new', 'exec-beta-12'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['exec-alpha-old', 'exec-beta-12'])
  env.injected.length = 0
  env.promptCalls.length = 0

  // 3) Same owner/repo/number #12 on DIFFERENT host gitlab.internal/acme/alpha#12 -> dynamic rules hit exec-gitlab-12
  await env.service.consumeEvents({ events: [ev('g12', REPO_GITLAB + '#12')] })
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['exec-alpha-new', 'exec-gitlab-12'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['exec-alpha-old', 'exec-gitlab-12'])
  env.injected.length = 0
  env.promptCalls.length = 0

  // 4) Same session held alpha#13 -> alpha#13 still hits exec-alpha-old, never exec-alpha-new!
  await env.service.consumeEvents({ events: [ev('a13', REPO_ALPHA + '#13')] })
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['exec-alpha-new', 'exec-alpha-old'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['exec-alpha-old', 'exec-alpha-old'])
  const a13Row = env.service.deliveries().find(r => r.ruleId === dynamicNotice.id && r.issueKey === REPO_ALPHA + '#13')
  assert.equal(a13Row.sessionId, 'exec-alpha-old')
  assert.ok(env.service.deliveries().find(r => r.ruleId === explicitRule.id && r.issueKey === REPO_ALPHA + '#13').sessionId === 'exec-alpha-new')
  assert.ok(env.service.deliveries().find(r => r.ruleId === dynamicWake.id && r.issueKey === REPO_GITLAB + '#12').sessionId === 'exec-gitlab-12')
  assert.ok(env.service.deliveries().find(r => r.ruleId === fixedOldExec.id && r.issueKey === REPO_ALPHA + '#12').sessionId === 'exec-alpha-old')
})

test('失败关闭且保留真实原因：多主管冲突、已卸任/缺失、跨空间、工作区不符、空间暂停/归档、缺 host 事件', async t => {
  // 1) Multi-manager conflict (space.managerSessionId disagrees with intake without committed handover)
  const conflictEnv = makeEnv(t, {
    spaces: [{
      id: 'space-c', name: 'Conflict', multiRepoMode: false, managerSessionId: 'mgr-new',
      repo: { workspaceId: 'ws-c', remote: { host: 'github.com', owner: 'acme', repo: 'c' } },
    }],
    intakes: [{ spaceId: 'space-c', mainSessionId: 'mgr-old', repoKey: 'github.com/acme/c', number: 1 }],
    registryEntries: [{ id: 'ws-c', sessionIds: ['mgr-old', 'mgr-new'] }],
  })
  const cNotice = conflictEnv.service.saveRule({ title: '冲突notice', spaceId: 'space-c', targetKind: 'manager', eventTypes: ['comment'] })
  const cWake = conflictEnv.service.saveRule({ title: '冲突wake', deliveryMode: 'wake', spaceId: 'space-c', targetKind: 'manager', prompt: '冲突唤醒', eventTypes: ['comment'] })
  await conflictEnv.service.consumeEvents({ events: [ev('c1', 'github.com/acme/c#1', { spaceId: 'space-c' })] })
  assert.equal(conflictEnv.injected.length, 0)
  assert.equal(conflictEnv.promptCalls.length, 0)
  const cnRow = conflictEnv.service.deliveries().find(r => r.ruleId === cNotice.id)
  const cwRow = conflictEnv.service.deliveries().find(r => r.ruleId === cWake.id)
  assert.equal(cnRow.sessionId, null)
  assert.equal(cnRow.noticeErrorCode, 'manager-conflict')
  assert.match(cnRow.noticeError, /conflict|not unique/i)
  assert.equal(cwRow.sessionId, null)
  assert.equal(cwRow.noticeStatus, 'manager-conflict')

  // 2) Retired / missing / workspace mismatch / missing-host event
  const env = makeEnv(t)
  env.executions.find(x => x.issueKey === REPO_ALPHA + '#12').sessionId = null // missing executor
  const execMissing = env.service.saveRule({ title: '缺失执行者', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'executor', targetTicket: REPO_ALPHA + '#12', prompt: 'p', eventTypes: ['comment'] })
  const execDyn = env.service.saveRule({ title: '动态执行者', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'executor', prompt: 'p', eventTypes: ['comment'] })
  // Corrupt owner session onto wrong workspace
  env.spaces[0].businessRepos[0].owner.sessionId = 'mgr-other'
  const ownerMismatch = env.service.saveRule({ title: '工作区不符负责人', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, prompt: 'p', eventTypes: ['comment'] })
  // Missing-host event
  await env.service.consumeEvents({ events: [
    ev('m1', REPO_ALPHA + '#12', { spaceId: 'space-home' }),
    ev('m2', 'acme/alpha#12', { spaceId: 'space-home' }),
  ] })
  assert.equal(env.promptCalls.length, 0)
  assert.equal(env.service.deliveries().find(r => r.ruleId === execMissing.id && r.eventId.endsWith('m1')).noticeStatus, 'executor-missing')
  assert.equal(env.service.deliveries().find(r => r.ruleId === execDyn.id && r.eventId.endsWith('m2')).noticeStatus, 'ticket-missing-host')
  assert.equal(env.service.deliveries().find(r => r.ruleId === ownerMismatch.id && r.eventId.endsWith('m1')).noticeStatus, 'target-workspace-mismatch')

  // 3) Paused / archived space & Hive disabled gate
  let active = false
  const gatedEnv = makeEnv(t, { canDeliver: () => active })
  const gWake = gatedEnv.service.saveRule({ title: '停用闸门role', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '恢复后发给新任', eventTypes: ['comment'] })
  await gatedEnv.service.consumeEvents({ events: [ev('g1')] })
  assert.equal(gatedEnv.promptCalls.length, 0)
  assert.equal(gatedEnv.service.deliveries().find(r => r.ruleId === gWake.id).noticeStatus, 'pending')

  // Handover while Hive is disabled; when resumed, the pending role wake goes to mgr-new!
  gatedEnv.handoverManager('mgr-new', 'mgr-old')
  active = true
  gatedEnv.setNow(T0 + 2000)
  await gatedEnv.service.retry()
  assert.deepEqual(gatedEnv.promptCalls.map(x => x.request.sessionId), ['mgr-new'])

  // Paused and archived block role delivery
  gatedEnv.spaces[0].lifecycle = { state: 'paused', since: new Date(T0).toISOString(), reason: null }
  await gatedEnv.service.consumeEvents({ events: [ev('p1')] })
  assert.equal(gatedEnv.promptCalls.length, 1)
  assert.equal(gatedEnv.service.deliveries().find(r => r.eventId.endsWith('p1')).noticeStatus, 'space-paused')
  gatedEnv.spaces[0].lifecycle = { state: 'archived', since: new Date(T0).toISOString(), reason: null }
  await gatedEnv.service.consumeEvents({ events: [ev('a1')] })
  assert.equal(gatedEnv.promptCalls.length, 1)
  assert.equal(gatedEnv.service.deliveries().find(r => r.eventId.endsWith('a1')).noticeStatus, 'space-archived')
})

test('跨空间同号执行单归属不明绝不串投；非 github host 大小写敏感不串投', async t => {
  const env = makeEnv(t, {
    executions: [
      { id: 'ex-home', spaceId: 'space-home', repoKey: 'gitlab.internal/Acme/alpha', host: 'gitlab.internal', owner: 'Acme', repo: 'alpha', number: 7, issueKey: 'gitlab.internal/Acme/alpha#7', sessionId: 'exec-upper', originalSessionId: 'exec-upper', sessions: [{ sessionId: 'exec-upper', workspaceId: 'ws-gitlab' }], handovers: [], status: 'active' },
      { id: 'ex-lower', spaceId: 'space-home', repoKey: 'gitlab.internal/acme/alpha', host: 'gitlab.internal', owner: 'acme', repo: 'alpha', number: 7, issueKey: 'gitlab.internal/acme/alpha#7', sessionId: 'exec-lower', originalSessionId: 'exec-lower', sessions: [{ sessionId: 'exec-lower', workspaceId: 'ws-gitlab' }], handovers: [], status: 'active' },
      { id: 'ex-dup-a', spaceId: 'space-home', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 99, issueKey: REPO_ALPHA + '#99', sessionId: 'exec-alpha-old', originalSessionId: 'exec-alpha-old', sessions: [{ sessionId: 'exec-alpha-old', workspaceId: 'ws-alpha' }], handovers: [], status: 'active' },
      { id: 'ex-dup-b', spaceId: 'space-other', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 99, issueKey: REPO_ALPHA + '#99', sessionId: 'exec-other', originalSessionId: 'exec-other', sessions: [{ sessionId: 'exec-other', workspaceId: 'ws-other' }], handovers: [], status: 'active' },
    ],
    registryEntries: [
      { id: 'ws-home', sessionIds: ['mgr-old'] },
      { id: 'ws-alpha', sessionIds: ['exec-alpha-old'] },
      { id: 'ws-gitlab', sessionIds: ['exec-upper', 'exec-lower'] },
      { id: 'ws-other', sessionIds: ['exec-other'] },
    ],
  })
  const space = env.store.getSpace('space-home')
  const upperRes = resolveRoleTarget({ store: env.store, executionStore: { list: () => env.executions }, workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] }, spaceId: space.id, role: 'executor', ticket: 'gitlab.internal/Acme/alpha#7' })
  assert.equal(upperRes.ok, true)
  assert.equal(upperRes.sessionId, 'exec-upper')
  const lowerRes = resolveRoleTarget({ store: env.store, executionStore: { list: () => env.executions }, workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] }, spaceId: space.id, role: 'executor', ticket: 'gitlab.internal/acme/alpha#7' })
  assert.equal(lowerRes.ok, true)
  assert.equal(lowerRes.sessionId, 'exec-lower')
  const crossSpace = resolveRoleTarget({ store: env.store, executionStore: { list: () => env.executions }, workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] }, spaceId: space.id, role: 'executor', ticket: REPO_ALPHA + '#99' })
  assert.equal(crossSpace.ok, false)
  assert.equal(crossSpace.code, 'ticket-cross-space')
})

test('角色 wake 崩溃/抛错重试保留 #162 三态探测：探测原 sealed sessionId，observed 不改投新任', async t => {
  let first = true
  const env = makeEnv(t, {
    promptImpl: async (request, _signal, { append }) => {
      if (first) {
        first = false
        append(request.sessionId, 'user/message', { source: { rpcId: request.requestId } })
        throw new Error('connection reset after enqueue')
      }
      return { accepted: true }
    },
  })
  const rule = env.service.saveRule({ title: '主管唤醒崩溃核对', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '请查收。', eventTypes: ['comment'] })
  await env.service.consumeEvents({ events: [ev('r1')] })
  // Already observed on mgr-old!
  let row = env.service.deliveries().find(r => r.ruleId === rule.id)
  assert.equal(row.sessionId, 'mgr-old')
  assert.equal(row.noticeStatus, 'accepted')
  assert.equal(env.promptCalls.length, 1)

  // Handover happens after mgr-old accepted; retrying must NOT send to mgr-new!
  env.handoverManager('mgr-new', 'mgr-old')
  env.append('mgr-old', 'turn/start', { turn: 1 })
  env.append('mgr-old', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await env.service.retry()
  row = env.service.deliveries().find(r => r.ruleId === rule.id)
  assert.equal(row.sessionId, 'mgr-old')
  assert.equal(row.workStatus, 'completed')
  assert.equal(env.promptCalls.length, 1, 'never re-sends accepted role wake to new manager')

  // Unreadable probe on sealed session also never re-sends to new manager
  let failProbe = true
  const env2 = makeEnv(t, {
    promptImpl: async () => { throw new Error('timeout') },
    eventsImpl: async () => { if (failProbe) throw new Error('log unavailable'); return { records: [] } },
  })
  const r2 = env2.service.saveRule({ title: '不可读核对', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '请查收。', eventTypes: ['comment'] })
  await env2.service.consumeEvents({ events: [ev('r2')] })
  assert.equal(env2.service.deliveries().find(r => r.ruleId === r2.id).sessionId, 'mgr-old')
  env2.handoverManager('mgr-new', 'mgr-old')
  await env2.service.retry()
  assert.equal(env2.promptCalls.length, 1, 'unreadable probe never re-sends to mgr-new')
  // Once probe becomes readable and proves not-found on mgr-old, retry may safely target current mgr-new
  failProbe = false
  env2.setNow(T0 + 5000)
  // Reset promptImpl is not needed; check attempted count increments and targets mgr-new!
  await env2.service.retry()
  assert.deepEqual(env2.promptCalls.map(x => x.request.sessionId), ['mgr-old', 'mgr-new'])
})

test('交接台账一致/冲突、并发改规则及 #158 保留期/clearAll 契约', async t => {
  // 1) Stale intake.mainSessionId superseded by committed manager handover ledger resolves to new manager
  const staleIntakeEnv = makeEnv(t, {
    spaces: [{
      id: 'space-home', name: 'Home', multiRepoMode: true, managerSessionId: 'mgr-new',
      coordinationRepo: { workspaceId: 'ws-home', remote: { host: 'github.com', owner: 'acme', repo: 'home' } },
      businessRepos: [{ workspaceId: 'ws-alpha', remote: { host: 'github.com', owner: 'acme', repo: 'alpha' }, owner: { id: 'o-a', sessionId: 'owner-alpha-new' } }],
    }],
    intakes: [{ spaceId: 'space-home', mainSessionId: 'mgr-old', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_ALPHA + '#12' }],
    managerLedgers: [['space-home', { current: { sessionId: 'mgr-new' }, history: [{ kind: 'handover', status: 'committed', fromSessionId: 'mgr-old', toSessionId: 'mgr-new' }] }]],
    ownerLedgers: [['space-home', { 'ws-alpha': { current: { sessionId: 'owner-alpha-old' }, history: [] } }]],
  })
  const mgrRule = staleIntakeEnv.service.saveRule({ title: '已交接主管', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  const ownerConflictRule = staleIntakeEnv.service.saveRule({ title: '冲突负责人', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, prompt: '核对', eventTypes: ['comment'] })
  await staleIntakeEnv.service.consumeEvents({ events: [ev('h1')] })
  assert.deepEqual(staleIntakeEnv.injected.map(x => x.sessionId), ['mgr-new'])
  assert.equal(staleIntakeEnv.service.deliveries().find(r => r.ruleId === mgrRule.id).sessionId, 'mgr-new')
  assert.equal(staleIntakeEnv.promptCalls.length, 0)
  assert.equal(staleIntakeEnv.service.deliveries().find(r => r.ruleId === ownerConflictRule.id).noticeStatus, 'owner-conflict')

  // 2) Concurrent rule edit changing targetKind during async list check cancels stale role wake
  let signalList
  let releaseList
  const listStarted = new Promise(resolve => { signalList = resolve })
  const listGate = new Promise(resolve => { releaseList = resolve })
  const raceEnv = makeEnv(t, {
    listImpl: async ({ registryEntries }) => {
      signalList()
      await listGate
      return { items: registryEntries.flatMap(e => e.sessionIds).map(sessionId => ({ sessionId, agentAvailable: true, running: false, blank: false, updatedAt: T0 })) }
    },
  })
  const raceRule = raceEnv.service.saveRule({ title: '竞态规则', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '原提示词', eventTypes: ['comment'] })
  const run = raceEnv.service.consumeEvents({ events: [ev('race1')] })
  await listStarted
  raceEnv.service.saveRule({ id: raceRule.id, targetKind: 'owner', targetRepoKey: REPO_ALPHA })
  releaseList()
  await run
  assert.equal(raceEnv.promptCalls.length, 0, 'stale role wake cancelled after concurrent targetKind edit')
  assert.equal(raceEnv.service.deliveries()[0].noticeStatus, 'cancelled')

  // 3) #158 retention & clearAll keep contract on role rules
  const keepEnv = makeEnv(t)
  const kept = keepEnv.service.saveRule({ title: '保留期测试', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  await keepEnv.service.consumeEvents({ events: [ev('old1', REPO_ALPHA + '#12', { at: new Date(T0 - 40 * 86400_000).toISOString() })] })
  assert.equal(keepEnv.service.deliveries().length, 1)
  const pruned = keepEnv.service.pruneHistory({ nowMs: T0 })
  assert.equal(pruned.removed, 1)
  assert.equal(keepEnv.service.listRules().some(r => r.id === kept.id), true, 'rule config survives delivery pruning')
  keepEnv.service.clearAll()
  assert.deepEqual(keepEnv.service.listRules(), [])
  assert.deepEqual(keepEnv.service.deliveries(), [])
})


test('R1-1 多工作区场景：无关工作区排在绑定工作区之前时 manager/owner/executor/固定会话保存与投递均成功且越界仍拒绝', async t => {
  const spaces = [
    {
      id: 'space-home',
      name: 'Home Space',
      multiRepoMode: true,
      managerSessionId: 'mgr-new',
      coordinationRepo: { workspaceId: 'ws-home', remote: { host: 'github.com', owner: 'acme', repo: 'home' } },
      businessRepos: [
        { workspaceId: 'ws-alpha', remote: { host: 'github.com', owner: 'acme', repo: 'alpha' }, owner: { id: 'owner-alpha', sessionId: 'owner-alpha-new' } },
        { workspaceId: 'ws-extra', remote: { host: 'github.com', owner: 'acme', repo: 'extra' }, owner: { id: 'owner-extra', sessionId: 'owner-extra' } },
      ],
    },
    {
      id: 'space-other',
      name: 'Other Space',
      multiRepoMode: false,
      managerSessionId: 'mgr-other',
      repo: { workspaceId: 'ws-other', remote: { host: 'github.com', owner: 'acme', repo: 'other' }, owner: { id: 'owner-other', sessionId: 'owner-other' } },
    },
  ]
  const shared = ['mgr-new', 'owner-alpha-new', 'exec-alpha-new', 'fixed-home']
  // Unrelated workspaces appear BEFORE the real bound workspaces and also list the same sessionIds.
  const registryEntries = [
    { id: 'ws-unrelated-1', sessionIds: [...shared] },
    { id: 'ws-other', sessionIds: ['mgr-other', 'owner-other', 'exec-other'] },
    { id: 'ws-home', sessionIds: ['mgr-new', 'fixed-home'] },
    { id: 'ws-alpha', sessionIds: ['owner-alpha-new', 'exec-alpha-new'] },
    { id: 'ws-extra', sessionIds: ['owner-extra'] },
  ]
  const env = makeEnv(t, {
    spaces,
    intakes: [{ spaceId: 'space-home', mainSessionId: 'mgr-new', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_ALPHA + '#12' }],
    executions: [
      { id: 'ex-1', spaceId: 'space-home', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 12, issueKey: REPO_ALPHA + '#12', sessionId: 'exec-alpha-new', originalSessionId: 'exec-alpha-new', sessions: [{ sessionId: 'exec-alpha-new', workspaceId: 'ws-alpha' }], handovers: [], status: 'active' },
      { id: 'ex-out', spaceId: 'space-home', repoKey: 'github.com/acme/beta', host: 'github.com', owner: 'acme', repo: 'beta', number: 4, issueKey: 'github.com/acme/beta#4', sessionId: 'exec-unrelated-only', originalSessionId: 'exec-unrelated-only', sessions: [{ sessionId: 'exec-unrelated-only', workspaceId: 'ws-alpha' }], handovers: [], status: 'active' },
    ],
    registryEntries: [...registryEntries, { id: 'ws-unrelated-only', sessionIds: ['exec-unrelated-only', 'fixed-outside-only'] }],
  })
  // ensure unrelated-only appears before ws-alpha too for executor outside check
  env.registryEntries.unshift({ id: 'ws-unrelated-only', sessionIds: ['exec-unrelated-only', 'fixed-outside-only'] })

  // Save-time validation for fixed session: fixed-home is also in unrelated-1 which comes first, yet ws-home is bound.
  const fixedNotice = env.service.saveRule({ title: '固定通知', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'fixed-home', eventTypes: ['comment'] })
  const fixedWake = env.service.saveRule({ title: '固定唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'fixed-home', prompt: '固定核对', eventTypes: ['comment'] })
  assert.equal(fixedNotice.targetSessionId, 'fixed-home')
  assert.equal(fixedWake.targetSessionId, 'fixed-home')

  // Outside-only fixed session must still be rejected at save time and wake delivery.
  assert.throws(() => env.service.saveRule({ title: '越界固定', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'fixed-outside-only', eventTypes: ['comment'] }), /不属于|越界|工作区/)
  const mgrNotice = env.service.saveRule({ title: '主管通知', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  const mgrWake = env.service.saveRule({ title: '主管唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'manager', prompt: '主管核对', eventTypes: ['comment'] })
  const ownerNotice = env.service.saveRule({ title: '负责人通知', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, eventTypes: ['comment'] })
  const ownerWake = env.service.saveRule({ title: '负责人唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, prompt: '负责人核对', eventTypes: ['comment'] })
  const execNotice = env.service.saveRule({ title: '执行者通知', spaceId: 'space-home', targetKind: 'executor', targetTicket: REPO_ALPHA + '#12', eventTypes: ['comment'] })
  const execWake = env.service.saveRule({ title: '执行者唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'executor', targetTicket: REPO_ALPHA + '#12', prompt: '执行者核对', eventTypes: ['comment'] })

  await env.service.consumeEvents({ events: [ev('mw1', REPO_ALPHA + '#12')] })
  // 4 notices: fixed, mgr, owner, exec; 4 wake prompts: fixed, mgr, owner, exec
  assert.deepEqual(env.injected.map(x => x.sessionId).sort(), ['exec-alpha-new', 'fixed-home', 'mgr-new', 'owner-alpha-new'])
  assert.deepEqual(env.promptCalls.map(x => x.request.sessionId).sort(), ['exec-alpha-new', 'fixed-home', 'mgr-new', 'owner-alpha-new'])
  const rows = env.service.deliveries().filter(r => r.eventId === REPO_ALPHA + '#12/comment/mw1')
  for (const rule of [mgrNotice, mgrWake, ownerNotice, ownerWake, execNotice, execWake, fixedNotice, fixedWake]) {
    assert.equal(rows.some(r => r.ruleId === rule.id), true, 'rule delivered: ' + rule.title)
  }
  for (const rule of [mgrNotice, ownerNotice, execNotice, fixedNotice]) {
    assert.equal(rows.find(r => r.ruleId === rule.id).noticeStatus, 'delivered', 'notice delivered: ' + rule.title)
  }
  for (const rule of [mgrWake, ownerWake, execWake, fixedWake]) {
    assert.equal(rows.find(r => r.ruleId === rule.id).noticeStatus, 'accepted', 'wake accepted: ' + rule.title)
  }

  // Fixed session whose membership later disappears from bound workspace (only unrelated/other-space remains) fails closed at delivery with target-outside-space
  const outsideWake = env.service.saveRule({ title: '投递时越界固定唤醒', deliveryMode: 'wake', spaceId: 'space-home', targetKind: 'session', targetSessionId: 'fixed-home', prompt: '不应送达', eventTypes: ['issue-facts'] })
  env.registryEntries.find(item => item.id === 'ws-home').sessionIds = ['mgr-new']
  env.registryEntries.find(item => item.id === 'ws-other').sessionIds.push('fixed-home')
  env.setNow(T0 + 1000)
  await env.service.consumeEvents({ events: [ev('mw2', REPO_ALPHA + '#12', { spaceId: 'space-home', kind: 'issue-facts' })] })
  const outsideRow = env.service.deliveries().find(r => r.ruleId === outsideWake.id)
  assert.equal(outsideRow.noticeStatus, 'target-outside-space')

  // Executor whose session is ONLY in ws-unrelated-only (bound elsewhere? not bound to other space, but not in ownWorkspaces) fails outside-space when recorded workspace mismatches
  const outsideExec = resolveRoleTarget({
    store: env.store,
    executionStore: { list: () => env.executions.map(x => x.issueKey === 'github.com/acme/beta#4' ? { ...x, sessions: [{ sessionId: 'exec-unrelated-only', workspaceId: 'ws-other' }] } : x) },
    intakeStore: env.intakeStore,
    workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] },
    spaceId: 'space-home', role: 'executor', ticket: 'github.com/acme/beta#4',
  })
  assert.equal(outsideExec.ok, false)
  assert.equal(outsideExec.code, 'target-workspace-mismatch')
})

test('R1-1b executor expectedWorkspaceId 为空时优先同空间绑定工作区，否则允许未绑定其他空间的 worktree 工作区', async t => {
  const env = makeEnv(t, {
    registryEntries: [
      { id: 'ws-unrelated', sessionIds: ['exec-free'] },
      { id: 'ws-alpha', sessionIds: ['exec-free'] },
      { id: 'ws-other', sessionIds: ['exec-bound-other'] },
    ],
  })
  const baseRecord = {
    id: 'ex-free', spaceId: 'space-home', repoKey: REPO_ALPHA, host: 'github.com', owner: 'acme', repo: 'alpha', number: 21, issueKey: REPO_ALPHA + '#21',
    sessions: [], handovers: [], status: 'active',
  }
  // expectedWorkspaceId empty: session appears in unrelated ws first AND in own ws-alpha -> prefer ws-alpha
  const preferOwn = resolveRoleTarget({
    store: env.store, executionStore: { list: () => [{ ...baseRecord, sessionId: 'exec-free', originalSessionId: 'exec-free' }] },
    intakeStore: env.intakeStore, workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] },
    spaceId: 'space-home', role: 'executor', ticket: REPO_ALPHA + '#21',
  })
  assert.equal(preferOwn.ok, true)
  assert.equal(preferOwn.workspaceId, 'ws-alpha')

  // expectedWorkspaceId empty and no own-workspace match: worktree workspace not bound elsewhere is accepted
  const worktreeOk = resolveRoleTarget({
    store: env.store,
    executionStore: { list: () => [{ ...baseRecord, sessionId: 'exec-bound-other', originalSessionId: 'exec-bound-other' }] },
    intakeStore: env.intakeStore, workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] },
    spaceId: 'space-home', role: 'executor', ticket: REPO_ALPHA + '#21',
  })
  assert.equal(worktreeOk.ok, false, 'ws-other is bound to another space, not a compliant worktree workspace')
  assert.equal(worktreeOk.code, 'target-outside-space')

  // With an unbound worktree workspace containing the session, expectedWorkspaceId empty accepts it
  const withWorktree = [...env.registryEntries, { id: 'ws-worktree-free', sessionIds: ['exec-wt'] }]
  const wt = resolveRoleTarget({
    store: env.store,
    executionStore: { list: () => [{ ...baseRecord, sessionId: 'exec-wt', originalSessionId: 'exec-wt' }] },
    intakeStore: env.intakeStore, workspaceRegistry: { list: () => withWorktree, archivedSessionIds: [] },
    spaceId: 'space-home', role: 'executor', ticket: REPO_ALPHA + '#21',
  })
  assert.equal(wt.ok, true)
  assert.equal(wt.workspaceId, 'ws-worktree-free')
})

test('R1-2 协调仓不能作为 owner 目标保存或投递；单仓模式唯一绑定仓仍允许 owner', async t => {
  const env = makeEnv(t)
  const coordinationKey = 'github.com/acme/home'
  // Save-time rejection in multi-repo mode for coordination repo targetRepoKey
  assert.throws(
    () => env.service.saveRule({ title: '协调仓负责人', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: coordinationKey, eventTypes: ['comment'] }),
    /协调|业务仓|主管/
  )
  // Also workspace:id form rejected when coordination coordinationRepo has no remote
  const wsOnlyEnv = makeEnv(t, {
    spaces: [{
      id: 'space-ws', name: 'WS', multiRepoMode: true, managerSessionId: 'mgr-ws',
      coordinationRepo: { workspaceId: 'ws-coord' },
      businessRepos: [{ workspaceId: 'ws-biz', remote: { host: 'github.com', owner: 'acme', repo: 'biz' }, owner: { id: 'o-biz', sessionId: 'owner-biz' } }],
    }],
    intakes: [], executions: [], registryEntries: [{ id: 'ws-coord', sessionIds: ['mgr-ws'] }, { id: 'ws-biz', sessionIds: ['owner-biz'] }],
  })
  assert.throws(
    () => wsOnlyEnv.service.saveRule({ title: '协调仓负责人带ws', spaceId: 'space-ws', targetKind: 'owner', targetRepoKey: 'workspace:ws-coord', eventTypes: ['comment'] }),
    /协调|业务仓|主管/
  )
  // resolveRoleTarget rejects coordination coordinationRepo with owner-coordination-repo, even if bypassed validation
  const resolved = resolveRoleTarget({
    store: env.store, executionStore: { list: () => env.executions }, intakeStore: env.intakeStore,
    workspaceRegistry: { list: () => env.registryEntries, archivedSessionIds: [] },
    spaceId: 'space-home', role: 'owner', repoKey: coordinationKey,
  })
  assert.equal(resolved.ok, false)
  assert.equal(resolved.code, 'owner-coordination-repo')

  // A business repo in the same multi-repo space still saves and delivers
  const businessOwner = env.service.saveRule({ title: '业务仓负责人', spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA, eventTypes: ['comment'] })
  await env.service.consumeEvents({ events: [ev('hr1', REPO_ALPHA + '#12')] })
  assert.equal(env.service.deliveries().find(r => r.ruleId === businessOwner.id).sessionId, 'owner-alpha-old')
  assert.equal(env.injected.some(x => x.sessionId === 'owner-alpha-old'), true)

  // Single-repo mode (!multiRepoMode): space.repo is allowed as owner target
  const singleEnv = makeEnv(t, {
    spaces: [{
      id: 'space-single', name: 'Single', multiRepoMode: false, managerSessionId: 'mgr-single',
      repo: { workspaceId: 'ws-single', remote: { host: 'github.com', owner: 'acme', repo: 'single' }, owner: { id: 'owner-single', sessionId: 'owner-single' } },
    }],
    intakes: [{ spaceId: 'space-single', mainSessionId: 'mgr-single', repoKey: 'github.com/acme/single', host: 'github.com', owner: 'acme', repo: 'single', number: 5, issueKey: 'github.com/acme/single#5' }],
    executions: [],
    registryEntries: [{ id: 'ws-single', sessionIds: ['mgr-single', 'owner-single'] }],
  })
  const singleRule = singleEnv.service.saveRule({ title: '单仓负责人', spaceId: 'space-single', targetKind: 'owner', targetRepoKey: 'github.com/acme/single', eventTypes: ['comment'] })
  assert.equal(singleRule.targetRepoKey, 'github.com/acme/single')
  await singleEnv.service.consumeEvents({ events: [ev('sr1', 'github.com/acme/single#5')] })
  assert.equal(singleEnv.service.deliveries().find(r => r.ruleId === singleRule.id).sessionId, 'owner-single')
})

test('R1-3 notice 规则编辑更改目标/范围时取消待发重试行、保留已投递历史与其他规则', async t => {
  let active = true
  const env = makeEnv(t, { canDeliver: () => active })
  const rule = env.service.saveRule({ title: 'notice规则', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })
  const other = env.service.saveRule({ title: '其他notice规则', spaceId: 'space-home', targetKind: 'manager', eventTypes: ['comment'] })

  // First event while active -> delivered to manager; this historical row must be preserved.
  await env.service.consumeEvents({ events: [ev('n1', REPO_ALPHA + '#12')] })
  const firstRow = env.service.deliveries().find(r => r.ruleId === rule.id)
  assert.equal(firstRow.noticeStatus, 'delivered')
  assert.equal(firstRow.sessionId, 'mgr-old')
  const injectedBefore = env.injected.filter(x => x.sessionId === 'mgr-old').length
  assert.equal(injectedBefore, 2)

  // Second event while Hive gate inactive -> pending/unavailable rows for both rules
  active = false
  env.setNow(T0 + 1000)
  await env.service.consumeEvents({ events: [ev('n2', REPO_ALPHA + '#12')] })
  const pendingRow = env.service.deliveries().find(r => r.ruleId === rule.id && r.eventId === REPO_ALPHA + '#12/comment/n2')
  const otherPending = env.service.deliveries().find(r => r.ruleId === other.id && r.eventId === REPO_ALPHA + '#12/comment/n2')
  assert.equal(pendingRow.noticeStatus, 'unavailable')
  assert.equal(otherPending.noticeStatus, 'unavailable')

  // Edit notice rule: manager -> owner; pending row must be cancelled, not retried to old target.
  const edited = env.service.saveRule({ id: rule.id, spaceId: 'space-home', targetKind: 'owner', targetRepoKey: REPO_ALPHA })
  assert.equal(edited.targetKind, 'owner')
  const afterEdit = env.service.deliveries().find(r => r.id === pendingRow.id)
  assert.equal(afterEdit.noticeStatus, 'cancelled')
  assert.equal(afterEdit.noticeError, 'rule edited')
  // Delivered historical row stays delivered and unchanged
  assert.equal(env.service.deliveries().find(r => r.id === firstRow.id).noticeStatus, 'delivered')
  // Other rule pending row remains pending/unavailable
  assert.equal(env.service.deliveries().find(r => r.id === otherPending.id).noticeStatus, 'unavailable')

  // Re-enable gate and retry: old pending/cancelled row never re-delivers to manager; other rule delivers to manager
  active = true
  env.setNow(T0 + 5000)
  await env.service.retry()
  assert.equal(env.service.deliveries().find(r => r.id === pendingRow.id).noticeStatus, 'cancelled')
  assert.equal(env.service.deliveries().find(r => r.id === otherPending.id).noticeStatus, 'delivered')
  assert.equal(env.injected.filter(x => x.sessionId === 'mgr-old').length, 3, 'only other rule delivered once more; cancelled rule stayed inert')
  // New event on edited rule goes to owner, proving new target applies going forward
  await env.service.consumeEvents({ events: [ev('n3', REPO_ALPHA + '#12')] })
  const newRow = env.service.deliveries().find(r => r.ruleId === rule.id && r.eventId === REPO_ALPHA + '#12/comment/n3')
  assert.equal(newRow.sessionId, 'owner-alpha-old')
  assert.equal(newRow.noticeStatus, 'delivered')

  // Editing notice rule scope/targetKind fields also cancels pending: change spaceId / eventTypes / issueKey
  active = false
  env.setNow(T0 + 6000)
  await env.service.consumeEvents({ events: [ev('n4', REPO_ALPHA + '#12')] })
  const p4 = env.service.deliveries().find(r => r.ruleId === rule.id && r.eventId === REPO_ALPHA + '#12/comment/n4')
  assert.equal(p4.noticeStatus, 'unavailable')
  env.service.saveRule({ id: rule.id, eventTypes: ['comment', 'issue-facts'] })
  assert.equal(env.service.deliveries().find(r => r.id === p4.id).noticeStatus, 'cancelled')
  assert.equal(env.service.deliveries().find(r => r.id === p4.id).noticeError, 'rule edited')
})
