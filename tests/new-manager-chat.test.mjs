import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openModelSettings } from '../plugin/dsh-ghost-hive/lib/model-settings.js'
import { openManagerHandoverStore } from '../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { createManagerHandover } from '../plugin/dsh-ghost-hive/lib/manager/handover.js'
import { spaceManagerGuidance } from '../plugin/dsh-ghost-hive/lib/manager/consult-guidance.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})

const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')
const { remoteMethods, bindTypertRemote } = await import('@deepseek-ai/dsh-typert-protocol')
const { TypertGatewayService } = await import('@deepseek-ai/dsh-api-gateway')

const MODEL_SELECTION = { provider: 'mock-provider', model: 'mock-manager-model', reasoningEffort: 'high' }
const CATALOG_MODEL = { provider: 'mock-provider', id: 'mock-manager-model', name: 'Manager Model', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-new-manager-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeGateway(service) {
  service.typertRemote = bindTypertRemote(service, 'hiveRemote', { namespace: 'hive' })
  const ctx = {
    typert: { resources: { entries: () => [] }, local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] }, contexts: { getHost: () => undefined } },
    reflect: { props: { hiveRemote: { type: 'service' } } },
    remoteAccess: { decide: () => ({ kind: 'deny', reason: 'test' }) },
    get: key => key === 'hiveRemote' ? service : undefined,
    extend: () => ({ get: () => service }),
  }
  return Object.assign(Object.create(TypertGatewayService.prototype), { ctx })
}

function makeIssue(number, title = 'order ' + number) {
  const now = new Date().toISOString()
  return { number, title, bodyExcerpt: 'body', bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme-org/coord/issues/' + number, author: 'tester', updatedAt: now }
}

function makeRef(number, repo = 'coord') {
  const repoKey = 'acme-org/' + repo
  return { repoKey, host: 'github.com', owner: 'acme-org', repo, number, key: repoKey + '#' + number }
}

function makeRealHarness(t, { multiRepoMode = true, withExistingManager = true, archived = true, failBrief = false, injectAvailable = true, roleModel = MODEL_SELECTION } = {}) {
  const stateDir = makeTmp(t)
  const coordPath = path.join(stateDir, 'coord')
  fs.mkdirSync(coordPath, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const modelSettings = openModelSettings(path.join(stateDir, 'models.json'))
  if (roleModel) modelSettings.setGlobal({ role: 'space-manager', selection: roleModel })
  const managerHandoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))

  const space = store.createSpace({ name: 'DemoSpace', multiRepoMode })
  const repoName = multiRepoMode ? 'coord' : 'app'
  const workspace = { id: 'ws-coord', title: 'Coord', path: coordPath, sessionIds: [] }
  const repoFacts = {
    devBranch: { name: 'main' },
    account: { status: 'verified', login: 'tester', host: 'github.com' },
    repoName,
    gitRoot: coordPath,
    remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
  }
  if (multiRepoMode) {
    store.enableMultiRepo({ spaceId: space.id, workspace, repoFacts })
  } else {
    store.bindWorkspace({ spaceId: space.id, workspace, repoFacts })
  }

  const archivedIds = new Set()
  const registry = {
    get archivedSessionIds() { return archivedIds },
    list: () => [workspace],
    get: id => (id === workspace.id ? workspace : undefined),
  }

  const sessions = new Map()
  const agents = new Map()
  const events = { create: [], rename: [], select: [], inject: [], wake: [], unarchive: 0, delete: 0, copy: 0 }
  let seq = 0

  function addAgent(sessionId) {
    const agent = {
      sessionId,
      session: { header: { id: sessionId } },
      inbox: [],
      selectedModels: [],
      model: {
        select(selection) {
          events.select.push({ sessionId, selection: structuredClone(selection) })
          agent.selectedModels.push(structuredClone(selection))
        },
        clear() {
          events.select.push({ sessionId, selection: null })
          agent.selectedModels.push(null)
        },
      },
      inject(message) {
        events.inject.push({ sessionId, message: structuredClone(message) })
        if (failBrief && message?.kind === 'hive-handover') throw new Error('brief transport down')
        agent.inbox.push(structuredClone(message))
      },
      send() { events.wake.push({ sessionId, method: 'send' }); throw new Error('must not wake') },
      prompt() { events.wake.push({ sessionId, method: 'prompt' }); throw new Error('must not wake') },
      run() { events.wake.push({ sessionId, method: 'run' }); throw new Error('must not wake') },
    }
    agents.set(sessionId, agent)
    sessions.set(sessionId, { sessionId })
    if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
    return agent
  }

  if (withExistingManager) {
    addAgent('old-manager')
    store.setManagerSession({ spaceId: space.id, sessionId: 'old-manager' })
    if (archived) archivedIds.add('old-manager')
  }

  const llm = {
    listProviders: () => [{ id: 'mock-provider' }],
    listModels: async () => [{ provider: 'mock-provider', id: 'mock-manager-model', name: 'Manager Model' }],
    resolveModelInfo: async () => CATALOG_MODEL,
  }

  const sessionController = {
    async create({ workspaceId }) {
      const sessionId = `new-manager-${++seq}`
      events.create.push({ workspaceId, sessionId })
      addAgent(sessionId)
      return { sessionId }
    },
    async rename({ sessionId, title }) {
      events.rename.push({ sessionId, title })
    },
    async resolveAgent(sessionId) {
      return { agent: agents.get(sessionId) ?? null }
    },
    async list() {
      return { items: [...sessions.values()] }
    },
    unarchive() { events.unarchive++; throw new Error('must not unarchive') },
    delete() { events.delete++; throw new Error('must not delete') },
    copy() { events.copy++; throw new Error('must not copy') },
  }

  const managerHandover = createManagerHandover({
    store,
    intakeStore,
    modelSettings,
    handoverStore: managerHandoverStore,
    workspaceRegistry: registry,
    listSessions: async () => [...sessions.values()],
    resolveModel: async targetSpaceId => {
      const sp = store.getSpace(targetSpaceId)
      const rp = sp?.multiRepoMode ? sp.coordinationRepo : sp?.repo
      return modelSettings.resolveRole({ role: 'space-manager', spaceId: targetSpaceId, repoKey: rp ? `${rp.remote.host}/${rp.remote.owner}/${rp.remote.repo}` : null, catalog: [] })
    },
    hosts: {
      resolveAgent: async sessionId => agents.get(sessionId) ?? null,
      inject: injectAvailable ? (agent, message) => agent.inject(message) : null,
      getPermission: () => null,
      setPermission: () => {},
    },
  })

  const ctx = { sessionController, llm }
  const service = Object.assign(Object.create(HiveRemoteService.prototype), {
    ctx,
    store,
    registry,
    intakeStore,
    modelSettings,
    managerCoordinator: managerHandover,
    managerHandoverStore,
  })

  return { stateDir, space, store, intakeStore, modelSettings, managerHandoverStore, managerHandover, registry, workspace, archivedIds, sessions, agents, events, service }
}

test('newManagerChat is registered on real Gateway SRC descriptor and rejects unprivileged remote peer', async t => {
  const h = makeRealHarness(t, { withExistingManager: false })
  const markers = remoteMethods(Object.create(HiveRemoteService.prototype))
  const marker = markers.find(m => m.method === 'newManagerChat')
  assert.ok(marker, 'newManagerChat Remote marker must exist')
  assert.equal(marker.invocation.kind, 'direct')

  const gateway = makeGateway(h.service)
  const descriptor = gateway.srcDescriptor({ service: h.service, serviceKey: 'hiveRemote', namespace: 'hive' }, marker, 'newManagerChat', 'hive/newManagerChat')
  assert.equal(descriptor.namespace, 'hive')
  assert.equal(descriptor.method, 'newManagerChat')
  assert.deepEqual(descriptor.parameters.map(p => p.name), ['spaceId', 'expectedSessionId'])
  assert.equal(descriptor.parameters.every(p => p.source === 'json'), true)

  const invoke = (args, kind = 'owner') => gateway.invoke({
    namespace: 'hive',
    method: 'newManagerChat',
    args,
    peer: { principal: { kind }, signal: new AbortController().signal },
  })
  await assert.rejects(invoke({ spaceId: h.space.id, expectedSessionId: '' }, 'remote'), /access denied/)
  assert.equal(h.events.create.length, 0)

  const res = await invoke({ spaceId: h.space.id, expectedSessionId: '' })
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: null, briefPending: false })
})

test('newManagerChat validates spaceId and expectedSessionId', async t => {
  const h = makeRealHarness(t, { withExistingManager: false })
  await assert.rejects(() => h.service.newManagerChat('', ''), /空间/)
  await assert.rejects(() => h.service.newManagerChat(h.space.id, undefined), /expectedSessionId|原主管/)
  await assert.rejects(() => h.service.newManagerChat(h.space.id, null), /expectedSessionId|原主管/)
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 123), /expectedSessionId|原主管/)
  assert.equal(h.events.create.length, 0)
})

test('newManagerChat creates first manager without handover on single-repo workspace', async t => {
  const h = makeRealHarness(t, { multiRepoMode: false, withExistingManager: false })
  const origHandover = h.managerHandover.handover
  let handoverCalls = 0
  h.managerHandover.handover = (...args) => { handoverCalls++; return origHandover.apply(h.managerHandover, args) }

  const res = await h.service.newManagerChat(h.space.id, '')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: null, briefPending: false })
  assert.equal(handoverCalls, 0)
  assert.deepEqual(h.events.create, [{ workspaceId: 'ws-coord', sessionId: 'new-manager-1' }])
  assert.deepEqual(h.events.rename, [{ sessionId: 'new-manager-1', title: 'DemoSpace · 项目主管' }])
  assert.deepEqual(h.events.select, [{ sessionId: 'new-manager-1', selection: MODEL_SELECTION }])
  assert.equal(h.events.wake.length, 0)
  assert.equal(h.events.inject.length, 1)
  assert.equal(h.events.inject[0].message.source.kind, 'hive-status')
  assert.equal(h.events.inject[0].message.source.form, 'notice')
  assert.equal(h.events.inject[0].message.content[0].text, spaceManagerGuidance({ spaceId: h.space.id }))
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'new-manager-1')
})

test('newManagerChat replaces an archived manager via handover without unarchiving, deleting, or copying history', async t => {
  const h = makeRealHarness(t, { multiRepoMode: true, withExistingManager: true, archived: true })
  const sp = h.store.getSpace(h.space.id)
  h.intakeStore.takeOver({
    space: sp,
    ref: makeRef(11),
    issue: makeIssue(11, '独立单'),
    sessionId: 'old-manager',
    claimMainSession: false,
  })
  h.intakeStore.takeOver({
    space: sp,
    ref: makeRef(10),
    issue: makeIssue(10, '主单'),
    sessionId: 'old-manager',
    startRequested: true,
  })

  const origHandover = h.managerHandover.handover.bind(h.managerHandover)
  const handoverArgs = []
  h.managerHandover.handover = (spaceId, input) => {
    handoverArgs.push({ spaceId, input: structuredClone(input) })
    return origHandover(spaceId, input)
  }

  const res = await h.service.newManagerChat(h.space.id, 'old-manager')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: 'old-manager', briefPending: false })
  assert.equal(handoverArgs.length, 1)
  assert.equal(handoverArgs[0].spaceId, h.space.id)
  assert.equal(handoverArgs[0].input.targetSessionId, 'new-manager-1')
  assert.deepEqual(handoverArgs[0].input.patch, { model: MODEL_SELECTION })

  assert.equal(h.archivedIds.has('old-manager'), true, 'old manager remains archived')
  assert.equal(h.events.unarchive, 0)
  assert.equal(h.events.delete, 0)
  assert.equal(h.events.copy, 0)
  assert.equal(h.events.wake.length, 0)
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'new-manager-1')
  assert.equal(h.managerHandoverStore.getSpace(h.space.id).current.sessionId, 'new-manager-1')

  const noticeInject = h.events.inject.find(e => e.sessionId === 'new-manager-1' && e.message?.source?.kind === 'hive-status')
  assert.ok(noticeInject, 'spaceManagerGuidance must be injected natively')
  assert.equal(noticeInject.message.content[0].text, spaceManagerGuidance({ spaceId: h.space.id }))
  const handoverInject = h.events.inject.find(e => e.sessionId === 'new-manager-1' && e.message?.kind === 'hive-handover')
  assert.ok(handoverInject, 'handover brief must be injected')

  const intakes = Object.fromEntries(h.intakeStore.listTakeovers().map(r => [r.number, r]))
  assert.equal(intakes[10].mainSessionId, 'new-manager-1')
  assert.equal(intakes[10].startIntent.sessionId, 'new-manager-1')
  assert.equal(intakes[10].startIntent.requested, true)
  assert.equal(intakes[11].mainSessionId, null)

  // Normal managerChat now opens the new manager even though the old one stays archived
  assert.deepEqual(await h.service.managerChat(h.space.id), { sessionId: 'new-manager-1' })
})

test('newManagerChat returns briefPending:true when handover commits but brief injection throws', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true, failBrief: true })
  const res = await h.service.newManagerChat(h.space.id, 'old-manager')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: 'old-manager', briefPending: true })
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'new-manager-1')
  const ledger = h.managerHandoverStore.getSpace(h.space.id)
  assert.equal(ledger.current.sessionId, 'new-manager-1')
  assert.equal(ledger.pending, null)
  assert.equal(ledger.history.filter(item => item.kind === 'handover' && item.status === 'committed').length, 1)
  const brief = ledger.history.at(-1).brief
  assert.ok(brief && typeof brief.status === 'string' && brief.status.trim() !== '')
  assert.notEqual(brief.status, 'delivered', 'thrown inject must not be reported as delivered')
  assert.equal(brief.deliveredAt, null, 'undelivered brief must not carry deliveredAt')
  assert.match(String(brief.error ?? ''), /brief transport down/)
  assert.equal(h.agents.get('new-manager-1').inbox.filter(m => m?.kind === 'hive-handover').length, 0)
  assert.equal(h.events.create.length, 1)
  assert.equal(h.events.inject.filter(e => e.sessionId === 'new-manager-1' && e.message?.kind === 'hive-handover').length, 1)
  assert.equal(h.events.inject.filter(e => e.sessionId === 'new-manager-1' && e.message?.source?.kind === 'hive-status').length, 1)
})

test('newManagerChat records brief.status failed when inject adapter is unavailable', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true, injectAvailable: false })
  const res = await h.service.newManagerChat(h.space.id, 'old-manager')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: 'old-manager', briefPending: true })
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'new-manager-1')
  const ledger = h.managerHandoverStore.getSpace(h.space.id)
  assert.equal(ledger.current.sessionId, 'new-manager-1')
  assert.equal(ledger.pending, null)
  const brief = ledger.history.at(-1).brief
  assert.equal(brief.status, 'failed')
  assert.equal(brief.deliveredAt, null)
  assert.match(String(brief.error ?? ''), /^(?:宿主未提供消息注入|原生会话或注入入口不可用)。$/)
  assert.equal(h.events.create.length, 1)
  assert.equal(h.events.inject.filter(e => e.message?.kind === 'hive-handover').length, 0)
})

test('newManagerChat rejects stale expectedSessionId, workspace mismatch, claim conflict, and handover failures without switching', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true })

  await assert.rejects(() => h.service.newManagerChat(h.space.id, ''), /变更|过时|不一致/)
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'wrong-old'), /变更|过时|不一致/)
  assert.equal(h.events.create.length, 0)
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'old-manager')

  // Handover failure keeps old manager intact and never injects manager guidance or renames/deletes the unused session
  const origHandover = h.managerHandover.handover
  h.managerHandover.handover = async () => { throw new Error('handover rejected') }
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /handover rejected/)
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'old-manager')
  assert.equal(h.events.inject.filter(e => e.sessionId === 'new-manager-1').length, 0, 'failed handover must not inject manager guidance')
  assert.equal(h.events.rename.filter(e => e.sessionId === 'new-manager-1').length, 0, 'failed handover must not rename session as manager')
  assert.equal(h.events.delete, 0, 'failed handover must not delete session')
  h.managerHandover.handover = origHandover

  // Missing handover coordinator rejects BEFORE creating a new session
  const beforeCreates = h.events.create.length
  const origCoordinator = h.service.managerCoordinator
  h.service.managerCoordinator = null
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /交接服务/)
  assert.equal(h.events.create.length, beforeCreates)
  h.service.managerCoordinator = origCoordinator

  // Pending handover rejects BEFORE creating a new session
  const origGetSpace = h.managerHandoverStore.getSpace
  h.managerHandoverStore.getSpace = () => ({ current: { sessionId: 'old-manager' }, pending: { id: 'p1' } })
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /正在进行/)
  assert.equal(h.events.create.length, beforeCreates)

  // Ledger current mismatch rejects BEFORE creating a new session
  h.managerHandoverStore.getSpace = () => ({ current: { sessionId: 'different-manager' }, pending: null })
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /不一致|变更/)
  assert.equal(h.events.create.length, beforeCreates)
  h.managerHandoverStore.getSpace = origGetSpace

  // Workspace path drift rejects BEFORE creating a new session
  const origPath = h.workspace.path
  h.workspace.path = '/elsewhere'
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /绑定/)
  assert.equal(h.events.create.length, beforeCreates)
  h.workspace.path = origPath

  // Old manager missing from workspace rejects
  h.workspace.sessionIds = []
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /冲突|离开/)
  assert.equal(h.events.create.length, beforeCreates)
  h.workspace.sessionIds = ['old-manager']

  // Intake claim conflict rejects
  h.intakeStore.takeOver({
    space: h.store.getSpace(h.space.id),
    ref: makeRef(99),
    issue: makeIssue(99, '冲突单'),
    sessionId: 'another-manager',
  })
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /冲突/)
  assert.equal(h.events.create.length, beforeCreates)
})

test('newManagerChat refuses to switch if manager changes during session creation', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true })
  const origCreate = h.service.ctx.sessionController.create
  h.service.ctx.sessionController.create = async args => {
    const created = await origCreate(args)
    h.store.replaceManagerSession({ spaceId: h.space.id, sessionId: 'concurrent-other', expectedSessionId: 'old-manager' })
    h.workspace.sessionIds.push('concurrent-other')
    return created
  }
  await assert.rejects(() => h.service.newManagerChat(h.space.id, 'old-manager'), /变更|过时|不一致/)
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'concurrent-other')
  assert.equal(h.events.inject.filter(e => e.sessionId === 'new-manager-1').length, 0, 'aborted stale request must not inject manager guidance')
  assert.equal(h.events.rename.filter(e => e.sessionId === 'new-manager-1').length, 0, 'aborted stale request must not rename session as manager')
  assert.equal(h.events.delete, 0, 'aborted stale request must not delete session')
})

test('newManagerChat does not inject manager guidance or rename when first-time registration fails', async t => {
  const h = makeRealHarness(t, { withExistingManager: false })
  const origSet = h.store.setManagerSession
  h.store.setManagerSession = () => { throw new Error('store write failed') }
  await assert.rejects(() => h.service.newManagerChat(h.space.id, ''), /store write failed/)
  assert.equal(h.events.inject.length, 0)
  assert.equal(h.events.rename.length, 0)
  assert.equal(h.events.delete, 0)
  h.store.setManagerSession = origSet
})

test('newManagerChat returns briefPending:true when guidance injection fails after committed handover', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true })
  const origCreate = h.service.ctx.sessionController.create
  h.service.ctx.sessionController.create = async args => {
    const created = await origCreate(args)
    const agent = h.agents.get(created.sessionId)
    const origInject = agent.inject.bind(agent)
    agent.inject = message => {
      if (message?.source?.kind === 'hive-status') throw new Error('guidance inject down')
      return origInject(message)
    }
    return created
  }
  const res = await h.service.newManagerChat(h.space.id, 'old-manager')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: 'old-manager', briefPending: true })
  assert.equal(h.store.getSpace(h.space.id).managerSessionId, 'new-manager-1')
  assert.equal(h.managerHandoverStore.getSpace(h.space.id).history.at(-1).brief.status, 'delivered')
})

test('newManagerChat and managerChat are mutually exclusive per space', async t => {
  // 1) Two concurrent newManagerChat calls with same expectedSessionId: only one succeeds and creates once
  const h1 = makeRealHarness(t, { withExistingManager: true, archived: true })
  let releaseCreate
  const gate = new Promise(resolve => { releaseCreate = resolve })
  const origCreate1 = h1.service.ctx.sessionController.create
  h1.service.ctx.sessionController.create = async args => {
    await gate
    return origCreate1(args)
  }
  const p1 = h1.service.newManagerChat(h1.space.id, 'old-manager')
  const p2 = h1.service.newManagerChat(h1.space.id, 'old-manager')
  await Promise.resolve()
  releaseCreate()
  const settled1 = await Promise.allSettled([p1, p2])
  assert.equal(settled1.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(settled1.filter(r => r.status === 'rejected').length, 1)
  assert.equal(h1.events.create.length, 1)
  assert.equal(h1.store.getSpace(h1.space.id).managerSessionId, 'new-manager-1')

  // 2) Concurrent newManagerChat + managerChat: managerChat waits and opens the newly handed-over session
  const h2 = makeRealHarness(t, { withExistingManager: true, archived: true })
  let releaseCreate2
  const gate2 = new Promise(resolve => { releaseCreate2 = resolve })
  const origCreate2 = h2.service.ctx.sessionController.create
  h2.service.ctx.sessionController.create = async args => {
    await gate2
    return origCreate2(args)
  }
  const newP = h2.service.newManagerChat(h2.space.id, 'old-manager')
  const openP = h2.service.managerChat(h2.space.id)
  await Promise.resolve()
  releaseCreate2()
  const [newRes, openRes] = await Promise.all([newP, openP])
  assert.equal(newRes.sessionId, 'new-manager-1')
  assert.deepEqual(openRes, { sessionId: 'new-manager-1' })
  assert.equal(h2.events.create.length, 1)

  // 3) Concurrent first-time managerChat + newManagerChat(''): managerChat creates once, newManagerChat rejects as stale
  const h3 = makeRealHarness(t, { withExistingManager: false })
  let releaseCreate3
  const gate3 = new Promise(resolve => { releaseCreate3 = resolve })
  const origCreate3 = h3.service.ctx.sessionController.create
  h3.service.ctx.sessionController.create = async args => {
    await gate3
    return origCreate3(args)
  }
  const firstOpen = h3.service.managerChat(h3.space.id)
  const racingNew = h3.service.newManagerChat(h3.space.id, '')
  await Promise.resolve()
  releaseCreate3()
  const [firstRes, racingSettled] = await Promise.all([firstOpen, Promise.allSettled([racingNew])])
  assert.deepEqual(firstRes, { sessionId: 'new-manager-1' })
  assert.equal(racingSettled[0].status, 'rejected')
  assert.equal(h3.events.create.length, 1)
})

test('newManagerChat passes empty patch when no role model is set, preserving existing handover configure settings', async t => {
  const h = makeRealHarness(t, { withExistingManager: true, archived: true, roleModel: null })
  await h.managerHandover.configure(h.space.id, { supplement: '保持原有补充提示', model: { provider: 'legacy', model: 'legacy-m' } })
  const origHandover = h.managerHandover.handover.bind(h.managerHandover)
  let capturedPatch = null
  h.managerHandover.handover = (spaceId, input) => {
    capturedPatch = input.patch
    return origHandover(spaceId, input)
  }
  const res = await h.service.newManagerChat(h.space.id, 'old-manager')
  assert.deepEqual(res, { sessionId: 'new-manager-1', previousSessionId: 'old-manager', briefPending: false })
  assert.deepEqual(capturedPatch, {})
  assert.equal(h.managerHandoverStore.getSpace(h.space.id).current.supplement, '保持原有补充提示')
})
