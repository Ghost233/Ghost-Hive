import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore, HiveStoreError, DEFAULT_OWNER_AVATAR } from '../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, ConsultError, assertOwnerConfigSource } from '../plugin/dsh-ghost-hive/lib/consult.js'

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
const { apply } = await import('../plugin/dsh-ghost-hive/index.js')

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-owner-'))
}

function bindSpace(store, root, name = 'Alpha', workspaceId = 'ws-alpha', repoName = 'service-alpha') {
  const space = store.createSpace({ name })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspaceId, title: `${name} 工作区`, path: path.join(root, workspaceId) },
    repoFacts: {
      gitRoot: path.join(root, workspaceId),
      repoName,
      remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  return space
}

function repoFacts(dir, repoName) {
  return {
    gitRoot: dir,
    repoName,
    remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function bindMultiRepoSpace(store, root, name = '项目空间') {
  const space = store.createSpace({ name, multiRepoMode: true })
  const coordDir = path.join(root, 'coord')
  const apiDir = path.join(root, 'api-doc')
  const protoDir = path.join(root, 'proto')
  for (const dir of [coordDir, apiDir, protoDir]) fs.mkdirSync(dir, { recursive: true })
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: '协调仓', path: coordDir }, repoFacts: repoFacts(coordDir, 'coord') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-api', title: 'API-Doc 工作区', path: apiDir }, repoFacts: repoFacts(apiDir, 'API-Doc') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-proto', title: 'Proto 工作区', path: protoDir }, repoFacts: repoFacts(protoDir, 'Proto') })
  return { space: store.getSpace(space.id), coordDir, apiDir, protoDir }
}

function bootRegisteredMultiRepo({ ownerSessions = false, manager = false } = {}) {
  const root = tempDir()
  const stateDir = path.join(root, 'state')
  const seed = openHiveStore(path.join(stateDir, 'spaces.json'))
  const fixture = bindMultiRepoSpace(seed, root)
  const noop = () => {}
  const captured = []
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const parents = new Map()
  const members = new Map([
    ['ws-coord', new Set(['session-user'])],
    ['ws-api', new Set(['session-api-user'])],
    ['ws-proto', new Set(['session-proto-user'])],
    ['ws-other', new Set(['session-other-space'])],
  ])
  let seq = 0
  if (ownerSessions) {
    for (const [workspaceId, sessionId] of [['ws-coord', 'session-coord-owner'], ['ws-api', 'session-api-owner'], ['ws-proto', 'session-proto-owner']]) {
      seed.setOwnerSession({ spaceId: fixture.space.id, workspaceId, sessionId })
      members.get(workspaceId).add(sessionId)
      members.get(workspaceId).add(`${sessionId}-child`)
      parents.set(`${sessionId}-child`, sessionId)
    }
  }
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId)?.push(event)
  }
  const workspaceRegistry = {
    get(id) {
      const set = members.get(id)
      if (!set) return undefined
      const dir = id === 'ws-coord' ? fixture.coordDir : id === 'ws-api' ? fixture.apiDir : id === 'ws-proto' ? fixture.protoDir : path.join(root, id)
      return { id, title: id, path: dir, sessionIds: [...set] }
    },
    list() { return [...members.keys()].map(id => workspaceRegistry.get(id)) },
  }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = `session-owner-${++seq}`
        members.get(workspaceId).add(sessionId)
        events.set(sessionId, [])
        liveSessions.set(sessionId, { id: sessionId, append(type, data) { emit(sessionId, type, data) }, snapshotEvents() { return events.get(sessionId) ?? [] } })
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...members.values()].flatMap(set => [...set]).map(sessionId => ({ sessionId, ...(parents.has(sessionId) ? { parentSessionId: parents.get(sessionId), origin: 'subagent' } : {}) })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }); session.append('permission/preset', { preset }) } },
    llm: {}, jobs: {}, subagents: {}, userQuestions: {},
    commands: { register: noop },
  }
  const ctx = {
    ...stubs,
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop,
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  if (manager) seed.setManagerSession({ spaceId: fixture.space.id, sessionId: 'session-user' })
  apply(ctx, { stateDir })
  const tool = name => captured.find(item => item.name === name)
  return { root, stateDir, seed, fixture, ctx, members, parents, calls, agents, tool }
}

function setupConsult() {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = bindSpace(store, root)
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const workspaceMembers = new Map([['ws-alpha', new Set(['session-asker']) ]])
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const members = workspaceMembers.get(id); return members ? { id, title: id, path: path.join(root, id), sessionIds: [...members] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = `session-owner-${String(events.size + 1).padStart(3, '0')}`
        events.set(sessionId, [])
        workspaceMembers.get(workspaceId).add(sessionId)
        liveSessions.set(sessionId, { id: sessionId, append(type, data) { emit(sessionId, type, data) }, snapshotEvents() { return events.get(sessionId) ?? [] } })
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }); session.append('permission/preset', { preset }) } },
  }
  ctx.on = (name, fn) => { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } }
  const stateDir = path.join(root, 'consult-state')
  const service = createConsultService({ ctx, store, stateDir })
  return { root, store, spaceId: space.id, stateDir, ctx, calls, agents, service }
}

test('owner settings are edited in place: same owner ID, session, role and space count', () => {
  const root = tempDir()
  try {
    const file = path.join(root, 'spaces.json')
    const store = openHiveStore(file)
    const space = bindSpace(store, root)
    store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner-1' })
    const before = store.getSpace(space.id)
    const updated = store.updateOwnerSettings({
      spaceId: space.id,
      displayName: '  平台负责人  ',
      avatar: '🧭',
      responsibility: '负责架构评审与发布规则核对。',
      supplement: '回答前先核对 dev 分支与只读边界。',
    })
    assert.equal(updated.repo.owner.id, before.repo.owner.id)
    assert.equal(updated.repo.owner.sessionId, 'session-owner-1')
    assert.equal(updated.repo.owner.role, 'repo-owner')
    assert.equal(updated.repo.owner.displayName, '平台负责人')
    assert.equal(updated.repo.owner.avatar, '🧭')
    assert.equal(updated.repo.owner.responsibility, '负责架构评审与发布规则核对。')
    assert.equal(updated.repo.owner.supplement, '回答前先核对 dev 分支与只读边界。')
    assert.equal(updated.repo.owner.revision, 1)
    assert.equal(store.listSpaces().length, 1)
    const reopened = openHiveStore(file)
    assert.equal(reopened.listSpaces().length, 1)
    assert.equal(reopened.getSpace(space.id).repo.owner.revision, 1)
    assert.equal(reopened.getSpace(space.id).repo.owner.displayName, '平台负责人')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('no-op edits keep the revision and invalid edits fail closed without touching the file', () => {
  const root = tempDir()
  try {
    const file = path.join(root, 'spaces.json')
    const store = openHiveStore(file)
    const space = bindSpace(store, root)
    const updated = store.updateOwnerSettings({ spaceId: space.id, avatar: '🚀' })
    assert.equal(updated.repo.owner.revision, 1)
    const bytes = fs.readFileSync(file)
    const again = store.updateOwnerSettings({ spaceId: space.id, avatar: '🚀' })
    assert.equal(again.repo.owner.revision, 1)
    assert.deepEqual(fs.readFileSync(file), bytes)
    const invalid = [
      { spaceId: space.id },
      { spaceId: space.id, displayName: '   ' },
      { spaceId: space.id, displayName: 'x'.repeat(81) },
      { spaceId: space.id, avatar: 'x'.repeat(17) },
      { spaceId: space.id, responsibility: 'x'.repeat(601) },
      { spaceId: space.id, supplement: 'x'.repeat(1201) },
      { spaceId: space.id, avatar: 42 },
      { spaceId: 'space-missing', avatar: 'x' },
    ]
    for (const input of invalid) {
      assert.throws(() => store.updateOwnerSettings(input), error => error instanceof HiveStoreError)
    }
    assert.deepEqual(fs.readFileSync(file), bytes)
    const unbound = store.createSpace({ name: 'Unbound' })
    assert.throws(() => store.updateOwnerSettings({ spaceId: unbound.id, avatar: 'x' }), error => error.code === 'SPACE_NOT_BOUND')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('legacy owner records get in-memory defaults without rewriting spaces.json on read', () => {
  const root = tempDir()
  try {
    const file = path.join(root, 'spaces.json')
    const legacy = {
      version: 1,
      spaces: [{
        id: 'space-a', name: 'A', multiRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        repo: { workspaceId: 'ws-1', workspacePath: '/repo', owner: { id: 'owner-a', role: 'repo-owner', displayName: 'A 仓库负责人', createdAt: '2026-01-01T00:00:00.000Z', sessionId: null } },
      }],
    }
    fs.writeFileSync(file, JSON.stringify(legacy))
    const bytes = fs.readFileSync(file)
    const store = openHiveStore(file)
    const owner = store.getSpace('space-a').repo.owner
    assert.equal(owner.avatar, DEFAULT_OWNER_AVATAR)
    assert.equal(owner.responsibility, '')
    assert.equal(owner.supplement, '')
    assert.equal(owner.revision, 0)
    assert.deepEqual(fs.readFileSync(file), bytes)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a later consultation after editing reuses the same owner session and injects the new profile once', async () => {
  const { root, store, spaceId, calls, agents, service } = setupConsult()
  try {
    const first = await service.submitConsultation({ spaceId, consultId: 'c-1', question: '第一问', fromSessionId: 'session-asker' })
    assert.equal(first.createdSession, true)
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    const owner = agents.get(ownerSessionId)
    assert.equal(owner.injected.length, 1)
    assert.match(owner.injected[0].content[0].text, /service-alpha 仓库负责人/)
    assert.match(owner.injected[0].content[0].text, /回答需求与技术咨询/)

    store.updateOwnerSettings({ spaceId, displayName: '平台负责人', avatar: '🧭', responsibility: '负责架构评审与发布规则核对。', supplement: '回答前先核对 dev 分支与只读边界。' })
    const spacesBytes = fs.readFileSync(path.join(root, 'spaces.json'))
    const second = await service.submitConsultation({ spaceId, consultId: 'c-2', question: '第二问', fromSessionId: 'session-asker' })
    assert.equal(second.createdSession, false)
    assert.equal(second.ownerSessionId, ownerSessionId)
    assert.equal(calls.filter(c => c.type === 'create').length, 1)
    assert.equal(calls.filter(c => c.type === 'rename').length, 1)
    assert.equal(owner.injected.length, 2)
    const charter = owner.injected[1].content[0].text
    assert.match(charter, /平台负责人/)
    assert.match(charter, /🧭/)
    assert.match(charter, /负责架构评审与发布规则核对。/)
    assert.match(charter, /补充提示：回答前先核对 dev 分支与只读边界。/)
    assert.match(charter, /"profileRevision":1/)
    assert.deepEqual(fs.readFileSync(path.join(root, 'spaces.json')), spacesBytes)
    assert.deepEqual([...new Set(calls.map(c => c.type))].sort(), ['create', 'inject', 'preset', 'prompt', 'rename'])

    await service.submitConsultation({ spaceId, consultId: 'c-3', question: '第三问', fromSessionId: 'session-asker' })
    assert.equal(owner.injected.length, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('applied profile revision survives a consult service restart and is not injected twice', async () => {
  const { root, store, spaceId, stateDir, ctx, agents, service } = setupConsult()
  try {
    await service.submitConsultation({ spaceId, consultId: 'c-1', question: 'q1', fromSessionId: 'session-asker' })
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    store.updateOwnerSettings({ spaceId, responsibility: '新的职责。' })
    const service2 = createConsultService({ ctx, store, stateDir })
    await service2.submitConsultation({ spaceId, consultId: 'c-2', question: 'q2', fromSessionId: 'session-asker' })
    assert.equal(agents.get(ownerSessionId).injected.length, 2)
    const service3 = createConsultService({ ctx, store, stateDir })
    await service3.submitConsultation({ spaceId, consultId: 'c-3', question: 'q3', fromSessionId: 'session-asker' })
    assert.equal(agents.get(ownerSessionId).injected.length, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('owner config edits require the bound workspace and reject owner, owner descendants and cross-space sources', async () => {
  const root = tempDir()
  try {
    const file = path.join(root, 'spaces.json')
    const store = openHiveStore(file)
    const alpha = bindSpace(store, root)
    bindSpace(store, root, 'Beta', 'ws-beta', 'service-beta')
    store.setOwnerSession({ spaceId: alpha.id, sessionId: 'session-owner' })
    const members = new Map([
      ['ws-alpha', new Set(['session-user', 'session-owner', 'session-owner-child', 'session-owner-grandchild'])],
      ['ws-beta', new Set(['session-beta-user'])],
    ])
    const parents = new Map([['session-owner-child', 'session-owner'], ['session-owner-grandchild', 'session-owner-child']])
    const ctx = {
      workspaceRegistry: {
        get(id) { const set = members.get(id); return set ? { id, title: id, path: path.join(root, id), sessionIds: [...set] } : undefined },
        list() { return [...members.keys()].map(id => ctx.workspaceRegistry.get(id)) },
      },
      sessionController: {
        async list() {
          return { items: ['session-user', 'session-owner', 'session-owner-child', 'session-owner-grandchild', 'session-beta-user'].map(sessionId => ({ sessionId, ...(parents.has(sessionId) ? { parentSessionId: parents.get(sessionId), origin: 'subagent' } : {}) })) }
        },
      },
    }
    const space = store.getSpace(alpha.id)
    const bytes = fs.readFileSync(file)
    await assert.doesNotReject(assertOwnerConfigSource({ ctx, space, fromSessionId: 'session-user' }))
    const cases = [
      ['', 'INVALID_SOURCE'],
      ['session-owner', 'OWNER_SELF_CONFIG'],
      ['session-owner-child', 'OWNER_DESCENDANT_CONFIG'],
      ['session-owner-grandchild', 'OWNER_DESCENDANT_CONFIG'],
      ['session-beta-user', 'SOURCE_WORKSPACE_MISMATCH'],
      ['session-unknown', 'UNKNOWN_SOURCE_WORKSPACE'],
    ]
    for (const [fromSessionId, code] of cases) {
      await assert.rejects(
        assertOwnerConfigSource({ ctx, space, fromSessionId }),
        error => error instanceof ConsultError && error.code === code,
      )
    }
    assert.deepEqual(fs.readFileSync(file), bytes)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('API-Doc and Proto owners are configured independently with one stable unique identity per repository', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const { space } = bindMultiRepoSpace(store, root)
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-api', sessionId: 'session-api-owner' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-proto', sessionId: 'session-proto-owner' })
  const before = store.getSpace(space.id)
  const [coordBefore, apiBefore, protoBefore] = [before.coordinationRepo, ...before.businessRepos]
  assert.equal(before.businessRepos.length, 2)
  assert.equal(new Set([coordBefore.owner.id, apiBefore.owner.id, protoBefore.owner.id]).size, 3)

  const afterApi = store.updateOwnerSettings({
    spaceId: space.id,
    repository: 'acme-org/API-Doc',
    displayName: 'API 文档负责人',
    avatar: '📘',
    responsibility: '负责 API 文档维护。',
    supplement: '先核对接口契约。',
  })
  const [coordAfterApi, apiAfter, protoAfterApi] = [afterApi.coordinationRepo, ...afterApi.businessRepos]
  assert.deepEqual(coordAfterApi, coordBefore)
  assert.deepEqual(protoAfterApi, protoBefore)
  assert.equal(apiAfter.owner.id, apiBefore.owner.id)
  assert.equal(apiAfter.owner.sessionId, 'session-api-owner')
  assert.equal(apiAfter.owner.role, 'repo-owner')
  assert.equal(apiAfter.owner.displayName, 'API 文档负责人')
  assert.equal(apiAfter.owner.avatar, '📘')
  assert.equal(apiAfter.owner.responsibility, '负责 API 文档维护。')
  assert.equal(apiAfter.owner.supplement, '先核对接口契约。')
  assert.equal(apiAfter.owner.revision, apiBefore.owner.revision + 1)

  const afterProto = store.updateOwnerSettings({
    spaceId: space.id,
    workspaceId: 'ws-proto',
    displayName: '协议负责人',
    responsibility: '负责 Proto 协议评审。',
    supplement: '',
  })
  const [coordAfterProto, apiAfterProto, protoAfter] = [afterProto.coordinationRepo, ...afterProto.businessRepos]
  assert.deepEqual(coordAfterProto, coordAfterApi)
  assert.deepEqual(apiAfterProto, apiAfter)
  assert.equal(protoAfter.owner.id, protoBefore.owner.id)
  assert.equal(protoAfter.owner.sessionId, 'session-proto-owner')
  assert.equal(protoAfter.owner.displayName, '协议负责人')
  assert.equal(protoAfter.owner.responsibility, '负责 Proto 协议评审。')
  assert.equal(protoAfter.owner.supplement, '')
  assert.equal(protoAfter.owner.revision, protoBefore.owner.revision + 1)

  const reopened = openHiveStore(file).getSpace(space.id)
  assert.deepEqual(reopened.coordinationRepo, coordBefore)
  assert.deepEqual(reopened.businessRepos.map(repo => repo.owner.id), [apiBefore.owner.id, protoBefore.owner.id])
  assert.deepEqual(reopened.businessRepos.map(repo => repo.owner.sessionId), ['session-api-owner', 'session-proto-owner'])
  assert.deepEqual(reopened.businessRepos.map(repo => repo.owner.displayName), ['API 文档负责人', '协议负责人'])
  assert.deepEqual(reopened.businessRepos.map(repo => repo.owner.revision), [1, 1])
  for (const repo of [reopened.coordinationRepo, ...reopened.businessRepos]) {
    assert.equal(repo.owner.role, 'repo-owner')
    assert.equal(Object.hasOwn(repo.owner, 'owners'), false)
  }

  const protoBytes = JSON.stringify(reopened.businessRepos[1])
  const noop = store.updateOwnerSettings({ spaceId: space.id, repository: 'acme-org/API-Doc', displayName: 'API 文档负责人' })
  assert.equal(noop.businessRepos[0].owner.revision, 1)
  assert.equal(JSON.stringify(noop.businessRepos[1]), protoBytes)
  const bytes = fs.readFileSync(file)
  for (const input of [
    { spaceId: space.id, repository: 'acme-org/missing', displayName: '越权目标' },
    { spaceId: space.id, repository: 'acme-org/API-Doc', workspaceId: 'ws-proto', displayName: '冲突目标' },
    { spaceId: space.id, repository: '   ', displayName: '空白仓库目标' },
    { spaceId: space.id, workspaceId: '', displayName: '空白工作区目标' },
    { spaceId: space.id, repository: 42, displayName: '非字符串仓库目标' },
    { spaceId: space.id, repository: 'acme-org/API-Doc', displayName: '   ' },
  ]) {
    assert.throws(() => store.updateOwnerSettings(input), error => error instanceof HiveStoreError)
  }
  assert.deepEqual(fs.readFileSync(file), bytes)
})

test('real registered hive_update_owner edits the selected business repo and hive_list_spaces reads each owner independently', async (t) => {
  const fx = bootRegisteredMultiRepo()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  const spaceId = fx.fixture.space.id
  const ids = fx.fixture.space.businessRepos.map(repo => repo.owner.id)
  const update = fx.tool('hive_update_owner')
  const listing = fx.tool('hive_list_spaces')

  const api = await update.execute({ spaceId, repository: 'acme-org/API-Doc', displayName: 'API 文档负责人', responsibility: '维护接口文档。' }, { agent: { id: 'session-api-user' } })
  assert.deepEqual(api.space.businessRepos.map(repo => repo.owner.id), ids)
  assert.equal(api.space.businessRepos[0].owner.displayName, 'API 文档负责人')
  assert.equal(api.space.businessRepos[1].owner.displayName, 'Proto 仓库负责人')
  assert.equal(api.space.coordinationRepo.owner.displayName, 'coord 仓库负责人')

  const proto = await update.execute({ spaceId, workspaceId: 'ws-proto', displayName: '协议负责人', supplement: '先核对协议兼容性。' }, { agent: { id: 'session-user' } })
  assert.deepEqual(proto.space.businessRepos.map(repo => repo.owner.id), ids)
  assert.equal(proto.space.businessRepos[0].owner.displayName, 'API 文档负责人')
  assert.equal(proto.space.businessRepos[0].owner.revision, 1)
  assert.equal(proto.space.businessRepos[1].owner.displayName, '协议负责人')
  assert.equal(proto.space.businessRepos[1].owner.supplement, '先核对协议兼容性。')
  assert.equal(proto.space.businessRepos[1].owner.revision, 1)

  const read = await listing.execute({})
  const persisted = read.spaces.find(space => space.id === spaceId)
  assert.deepEqual(persisted.businessRepos.map(repo => repo.owner.id), ids)
  assert.deepEqual(persisted.businessRepos.map(repo => repo.owner.displayName), ['API 文档负责人', '协议负责人'])
  const rendered = update.output.render({}, proto).map(block => block.text).join('\n')
  assert.match(rendered, /API 文档负责人/)
  assert.match(rendered, /协议负责人/)
  const reread = openHiveStore(path.join(fx.stateDir, 'spaces.json')).getSpace(spaceId)
  assert.deepEqual(reread.businessRepos.map(repo => repo.owner.displayName), ['API 文档负责人', '协议负责人'])
  assert.deepEqual(reread.businessRepos.map(repo => repo.owner.id), ids)
})

test('owner config source matrix keeps coordination and same-repo editing while refusing sibling cross-repo writes and blank or conflicting targets', async (t) => {
  const fx = bootRegisteredMultiRepo({ ownerSessions: true })
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  const spaceId = fx.fixture.space.id
  const update = fx.tool('hive_update_owner')
  const call = (args, id) => update.execute({ spaceId, ...args }, { agent: { id } })
  const file = path.join(fx.stateDir, 'spaces.json')
  const bytes = fs.readFileSync(file)
  const cases = [
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, '', 'INVALID_SOURCE'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-api-owner', 'OWNER_SELF_CONFIG'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-api-owner-child', 'OWNER_DESCENDANT_CONFIG'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-proto-owner', 'OWNER_SELF_CONFIG'],
    [{ workspaceId: 'ws-proto', displayName: 'x' }, 'session-proto-owner-child', 'OWNER_DESCENDANT_CONFIG'],
    [{ displayName: 'x' }, 'session-coord-owner', 'OWNER_SELF_CONFIG'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-coord-owner-child', 'OWNER_DESCENDANT_CONFIG'],
    [{ repository: 'acme-org/API-Doc', supplement: 'source session-proto-user' }, 'session-proto-user', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ workspaceId: 'ws-api', supplement: 'source session-proto-user' }, 'session-proto-user', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ repository: 'acme-org/Proto', displayName: 'x' }, 'session-api-user', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ displayName: '借道协调仓' }, 'session-api-user', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ displayName: '借道协调仓' }, 'session-proto-user', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ repository: '   ', displayName: 'x' }, 'session-user', 'INVALID_OWNER_SETTINGS'],
    [{ workspaceId: '', displayName: 'x' }, 'session-user', 'INVALID_OWNER_SETTINGS'],
    [{ repository: 'acme-org/API-Doc', workspaceId: 'ws-proto', displayName: 'x' }, 'session-user', 'INVALID_OWNER_SETTINGS'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-other-space', 'SOURCE_WORKSPACE_MISMATCH'],
    [{ repository: 'acme-org/API-Doc', displayName: 'x' }, 'session-missing', 'UNKNOWN_SOURCE_WORKSPACE'],
  ]
  for (const [args, id, code] of cases) {
    await assert.rejects(call(args, id), error => error instanceof ConsultError && error.code === code)
  }
  assert.deepEqual(fs.readFileSync(file), bytes)

  const coord = await call({ displayName: '协调仓负责人' }, 'session-user')
  assert.equal(coord.space.coordinationRepo.owner.displayName, '协调仓负责人')
  assert.equal(coord.space.businessRepos[0].owner.displayName, 'API-Doc 仓库负责人')
  assert.equal(coord.space.businessRepos[1].owner.displayName, 'Proto 仓库负责人')

  const proto = await call({ repository: 'acme-org/Proto', supplement: '仅本仓修改。' }, 'session-proto-user')
  assert.equal(proto.space.businessRepos[1].owner.supplement, '仅本仓修改。')
  assert.equal(proto.space.businessRepos[1].owner.revision, 1)

  const edited = await call({ repository: 'acme-org/API-Doc', displayName: 'API 文档负责人' }, 'session-api-user')
  assert.equal(edited.space.businessRepos[0].owner.displayName, 'API 文档负责人')
  assert.equal(edited.space.businessRepos[1].owner.displayName, 'Proto 仓库负责人')
  assert.equal(edited.space.coordinationRepo.owner.displayName, '协调仓负责人')
})

test('registered consult route delivers each business repo to its own single stable owner and never to the sibling owner', async (t) => {
  const fx = bootRegisteredMultiRepo({ manager: true })
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  const spaceId = fx.fixture.space.id
  await resumeManagement(fx.tool('hive_lifecycle'), 'session-user', fx.fixture.coordDir)
  const consultTool = fx.tool('hive_consult_owner')
  const update = fx.tool('hive_update_owner')
  const ask = (repository, from) => consultTool.execute({ spaceId, repository, question: `${repository} 咨询` }, { agent: { id: from } })

  const api = await ask('acme-org/API-Doc', 'session-api-user')
  const proto = await ask('acme-org/Proto', 'session-proto-user')
  assert.equal(api.createdSession, true)
  assert.equal(proto.createdSession, true)
  assert.notEqual(api.ownerSessionId, proto.ownerSessionId)
  assert.notEqual(api.ownerId, proto.ownerId)
  assert.equal(fx.calls.filter(call => call.type === 'create').length, 2)
  assert.deepEqual(fx.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-api', 'ws-proto'])
  assert.deepEqual(fx.calls.filter(call => call.type === 'rename').map(call => call.title), ['API-Doc 仓库负责人', 'Proto 仓库负责人'])
  for (const [sessionId, ownerId] of [[api.ownerSessionId, api.ownerId], [proto.ownerSessionId, proto.ownerId]]) {
    assert.equal(fx.members.get('ws-api').has(sessionId) || fx.members.get('ws-proto').has(sessionId), true)
    assert.equal(fx.agents.get(sessionId).injected.length, 1)
    assert.equal(fx.agents.get(sessionId).injected[0].content[0].text.includes(ownerId), true)
  }
  const prompts = fx.calls.filter(call => call.type === 'prompt')
  assert.deepEqual(prompts.map(call => call.request.sessionId), [api.ownerSessionId, proto.ownerSessionId])

  const edited = await update.execute({ spaceId, repository: 'acme-org/API-Doc', displayName: 'API 文档负责人', supplement: '先读 OpenAPI 契约。' }, { agent: { id: 'session-user' } })
  assert.equal(edited.space.businessRepos[0].owner.displayName, 'API 文档负责人')
  assert.equal(edited.space.businessRepos[1].owner.displayName, 'Proto 仓库负责人')
  const apiAgain = await ask('acme-org/API-Doc', 'session-api-user')
  assert.equal(apiAgain.createdSession, false)
  assert.equal(apiAgain.ownerSessionId, api.ownerSessionId)
  assert.equal(apiAgain.ownerId, api.ownerId)
  assert.equal(fx.calls.filter(call => call.type === 'create').length, 2)
  const apiAgent = fx.agents.get(api.ownerSessionId)
  const protoAgent = fx.agents.get(proto.ownerSessionId)
  assert.equal(apiAgent.injected.length, 2)
  assert.match(apiAgent.injected[1].content[0].text, /API 文档负责人/)
  assert.match(apiAgent.injected[1].content[0].text, /先读 OpenAPI 契约。/)
  assert.equal(protoAgent.injected.length, 1)
  assert.equal(fx.calls.filter(call => call.type === 'prompt').length, 3)
  assert.equal(fx.calls.filter(call => call.type === 'prompt')[2].request.sessionId, api.ownerSessionId)
})
