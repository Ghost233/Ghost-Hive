import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, assertOwnerConfigSource } from '../../plugin/dsh-ghost-hive/lib/consult.js'

function verifiedFacts(root, repoName, { status = 'verified' } = {}) {
  return {
    gitRoot: path.join(root, 'ws-' + repoName),
    repoName,
    remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status, login: status === 'verified' ? 'alice' : null, host: 'github.com' },
  }
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-convert-consult-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Single Consult' })
  const members = new Map([['ws-service', new Set(['asker-session'])]])
  const calls = []
  const live = new Map()
  const events = new Map()
  const agents = new Map()
  const registry = {
    get(id) { const set = members.get(id); return set ? { id, title: id, path: path.join(root, id), sessionIds: [...set] } : undefined },
    list() { return [...members.keys()].map(id => registry.get(id)) },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: registry,
    sessionController: {
      async create({ workspaceId }) {
        const sessionId = 'owner-created-' + (calls.filter(c => c.type === 'create').length + 1)
        calls.push({ type: 'create', workspaceId, sessionId })
        members.get(workspaceId).add(sessionId)
        events.set(sessionId, [])
        live.set(sessionId, { id: sessionId, append(type, data) { for (const fn of listeners) fn(this.id, type, data) }, snapshotEvents() { return events.get(sessionId) } })
        agents.set(sessionId, { id: sessionId, status: 'idle', inject() {} })
        return { sessionId }
      },
      async rename({ sessionId }) { return { sessionId } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    permissionPresets: { set() {} },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return live.get(sessionId) } },
  }
  const listeners = []
  ctx.on = (name, fn) => { if (name === 'session/event') listeners.push(fn) }
  const create = () => createConsultService({ ctx, store, stateDir: path.join(root, 'state') })
  return { root, store, space, registry, members, calls, create, ctx, emit: (id, type, data) => { for (const fn of listeners) fn({ id }, { type, data }) } }
}

test('converted coordination repo is no longer a consultation target, while prior consults and the old owner session remain auditable', async (t) => {
  const h = setup(t)
  h.store.bindWorkspace({ spaceId: h.space.id, workspace: { id: 'ws-service', title: 'Service', path: path.join(h.root, 'ws-service') }, repoFacts: verifiedFacts(h.root, 'service') })
  h.store.setOwnerSession({ spaceId: h.space.id, workspaceId: 'ws-service', sessionId: 'owner-before' })
  h.members.get('ws-service').add('owner-before')
  const before = h.create()
  const first = await before.submitConsultation({ spaceId: h.space.id, consultId: 'consult-before', question: '转换前的问题', fromSessionId: 'asker-session' })
  assert.equal(first.accepted, true)
  assert.equal(first.ownerSessionId, 'owner-before')
  const ledgerFile = path.join(h.root, 'state', 'consults.json')
  const priorOwners = h.store.getSpace(h.space.id).repo.owner

  h.store.enableMultiRepo({ spaceId: h.space.id, workspace: { id: 'ws-service', title: 'Service', path: path.join(h.root, 'ws-service') }, repoFacts: verifiedFacts(h.root, 'service') })
  const after = h.create()
  await assert.rejects(
    after.submitConsultation({ spaceId: h.space.id, question: '不应再咨询原仓', fromSessionId: 'asker-session', repository: 'ws-service' }),
    error => error.code === 'REPO_OWNER_NOT_APPLICABLE',
  )
  await assert.rejects(
    after.submitConsultation({ spaceId: h.space.id, question: '未指定新业务仓', fromSessionId: 'asker-session' }),
    error => error.code === 'TARGET_REPOSITORY_REQUIRED',
  )
  assert.equal(h.calls.filter(c => c.type === 'create').length, 0)
  assert.deepEqual([...h.members.get('ws-service')].sort(), ['asker-session', 'owner-before'])
  const status = after.getStatus(h.space.id)
  assert.equal(status.ownerId, null)
  assert.equal(status.ownerSessionId, null)
  assert.equal(status.repositories.length, 1)
  assert.equal(status.repositories[0].workspaceId, 'ws-service')
  assert.equal(status.repositories[0].ownerId, null)
  assert.equal(status.repositories[0].ownerSessionId, null)
  assert.equal(status.consults.length, 1)
  assert.equal(status.consults[0].consultId, 'consult-before')
  assert.equal(status.consults[0].ownerId, priorOwners.id)
  assert.equal(status.consults[0].fromSessionId, 'asker-session')
  assert.equal(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).consults['consult-before'].question, '转换前的问题')

  h.members.set('ws-billing', new Set(['billing-asker']))
  h.store.bindWorkspace({ spaceId: h.space.id, workspace: { id: 'ws-billing', title: 'Billing', path: path.join(h.root, 'ws-billing') }, repoFacts: verifiedFacts(h.root, 'billing') })
  const next = await after.submitConsultation({ spaceId: h.space.id, consultId: 'consult-after', question: '新业务仓的问题', fromSessionId: 'billing-asker', repository: 'ws-billing' })
  assert.equal(next.accepted, true)
  assert.notEqual(next.ownerSessionId, 'owner-before')
  const finalStatus = after.getStatus(h.space.id)
  assert.equal(finalStatus.repositories.find(item => item.workspaceId === 'ws-billing').ownerId, h.store.getSpace(h.space.id).businessRepos[0].owner.id)
  assert.equal(finalStatus.repositories.find(item => item.workspaceId === 'ws-service').ownerId, null)
  assert.equal(finalStatus.consults.length, 2)
})

test('same-process conversion invalidates the old owner route before a late reply is enqueued and rejects owner config with a clear code', async (t) => {
  const h = setup(t)
  const facts = verifiedFacts(h.root, 'service')
  const workspace = { id: 'ws-service', title: 'Service', path: path.join(h.root, 'ws-service') }
  h.store.bindWorkspace({ spaceId: h.space.id, workspace, repoFacts: facts })
  h.store.setOwnerSession({ spaceId: h.space.id, workspaceId: 'ws-service', sessionId: 'owner-before' })
  h.members.get('ws-service').add('owner-before')
  const service = h.create()
  const sent = await service.submitConsultation({ spaceId: h.space.id, consultId: 'c1', question: '转换前咨询', fromSessionId: 'asker-session' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.ownerSessionId, 'owner-before')
  const ledgerFile = path.join(h.root, 'state', 'consults.json')
  const ledgerBefore = fs.readFileSync(ledgerFile, 'utf8')
  const statusBefore = service.getStatus(h.space.id).consults.find(item => item.consultId === 'c1').status
  const promptsBefore = h.calls.filter(call => call.type === 'prompt').length

  h.store.enableMultiRepo({ spaceId: h.space.id, workspace, repoFacts: facts })
  await assert.rejects(
    assertOwnerConfigSource({ ctx: h.ctx, space: h.store.getSpace(h.space.id), fromSessionId: 'asker-session' }),
    error => error.code === 'OWNER_NOT_APPLICABLE',
  )
  h.emit('owner-before', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c1', answer: '失效负责人迟到的答复' }) }] } })
  await new Promise(resolve => setTimeout(resolve, 30))
  const ledgerAfter = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
  assert.equal(ledgerAfter.consults.c1.status, statusBefore)
  assert.equal(ledgerAfter.replies['reply:c1'], undefined)
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBefore)
  assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore)
  assert.equal(service.spaceForOwnerSession('owner-before'), null)
})
