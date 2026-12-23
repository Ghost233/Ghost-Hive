import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, HiveStoreError, DEFAULT_OWNER_AVATAR } from '../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, ConsultError, assertOwnerConfigSource } from '../plugin/dsh-ghost-hive/lib/consult.js'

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
        id: 'space-a', name: 'A', homeRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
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
