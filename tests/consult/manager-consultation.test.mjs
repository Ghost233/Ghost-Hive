import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, ConsultError } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { resolveSpaceManagerClaim } from '../../plugin/dsh-ghost-hive/lib/manager/authority.js'

function repoFacts(dir, repoName) {
  return {
    gitRoot: dir, repoName,
    remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function setup({ prepareDocument, registerManager = true, intakeManagerClaims = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-manager-consult-'))
  let store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: '项目空间', multiRepoMode: true })
  const dirs = { coord: path.join(root, 'coord'), api: path.join(root, 'api-doc'), proto: path.join(root, 'proto') }
  for (const [key, dir] of Object.entries(dirs)) { fs.mkdirSync(dir, { recursive: true }) }
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: '协调仓', path: dirs.coord }, repoFacts: repoFacts(dirs.coord, 'coord') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-api', title: 'API-Doc', path: dirs.api }, repoFacts: repoFacts(dirs.api, 'API-Doc') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-proto', title: 'Proto', path: dirs.proto }, repoFacts: repoFacts(dirs.proto, 'Proto') })
  if (registerManager) store.setManagerSession({ spaceId: space.id, sessionId: 'session-manager' })
  const intakeClaims = intakeManagerClaims.map(mainSessionId => ({ spaceId: space.id, mainSessionId }))
  if (prepareDocument) {
    const rawStore = store
    store = { ...rawStore, getSpace(id) { const value = rawStore.getSpace(id); if (value) prepareDocument(value); return value } }
  }
  const members = new Map([
    ['ws-coord', new Set(['session-manager', 'session-coord-resident', ...intakeManagerClaims])],
    ['ws-api', new Set(['session-api-user'])],
    ['ws-proto', new Set(['session-proto-user'])],
    ['ws-other', new Set(['session-other-space'])],
  ])
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const set = members.get(id); const dir = id === 'ws-coord' ? dirs.coord : id === 'ws-api' ? dirs.api : id === 'ws-proto' ? dirs.proto : path.join(root, id); return set ? { id, title: id, path: dir, sessionIds: [...set] } : undefined },
      list() { return [...members.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = `session-owner-${String(events.size + 1).padStart(3, '0')}`
        events.set(sessionId, [])
        members.get(workspaceId).add(sessionId)
        liveSessions.set(sessionId, { id: sessionId, snapshotEvents() { return events.get(sessionId) ?? [] } })
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
  }
  ctx.on = (name, fn) => { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } }
  ctx.effect = fn => { const dispose = fn(); if (typeof dispose === 'function') ctx._disposers.push(dispose) }
  ctx._disposers = []
  const service = createConsultService({ ctx, store, stateDir: path.join(root, 'consult-state'), memoryServiceProvider: () => null, resolveManagerClaim: value => resolveSpaceManagerClaim(value, intakeClaims) })
  return { ctx, root, store, spaceId: space.id, calls, events, agents, members, intakeClaims, emit, service }
}

async function flush() { await new Promise(resolve => setTimeout(resolve, 10)) }

function envelope(text, marker) { return JSON.parse(text.slice(marker.length)) }

test('manager losing workspace membership during owner creation cannot dispatch a consultation', async t => {
  const fx = setup()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  const create = fx.ctx.sessionController.create
  fx.ctx.sessionController.create = async options => {
    const result = await create(options)
    fx.members.get('ws-coord').delete('session-manager')
    return result
  }
  await assert.rejects(fx.service.submitConsultation({ spaceId: fx.spaceId, repository: 'ws-api', question: 'status', fromSessionId: 'session-manager' }), { code: 'UNKNOWN_SOURCE_WORKSPACE' })
  assert.equal(fx.calls.filter(item => item.type === 'prompt').length, 0)
  assert.equal(fx.service.getStatus(fx.spaceId).consults.length, 0)
})

test('registered manager consults an explicitly selected business owner from the coordination workspace and receives the answer for the original request', async () => {
  const fx = setup()
  try {
    const api = await fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'manager-api', repository: 'acme-org/API-Doc', question: 'API 契约的兼容边界是什么？', fromSessionId: 'session-manager', fromLabel: '项目主管', ticket: 'acme-org/API-Doc#12' })
    const proto = await fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'manager-proto', repository: 'ws-proto', question: 'Proto 何时需要升级版本？', fromSessionId: 'session-manager', fromLabel: '项目主管' })
    assert.equal(api.delivered, true)
    assert.equal(proto.delivered, true)
    assert.notEqual(api.ownerSessionId, proto.ownerSessionId)
    assert.notEqual(api.ownerId, proto.ownerId)
    assert.equal(api.formalSlotUsed, false)
    assert.equal(proto.formalSlotUsed, false)
    assert.deepEqual(fx.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-api', 'ws-proto'])
    const space = fx.store.getSpace(fx.spaceId)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    assert.equal(space.businessRepos[0].owner.sessionId, api.ownerSessionId)
    assert.equal(space.businessRepos[1].owner.sessionId, proto.ownerSessionId)
    const delivered = fx.calls.filter(call => call.type === 'prompt').map(call => call.request)
    assert.deepEqual(delivered.map(request => request.sessionId), [api.ownerSessionId, proto.ownerSessionId])
    const first = envelope(delivered[0].content[0].text, '[HIVE-CONSULT-REQUEST] ')
    assert.equal(first.question, 'API 契约的兼容边界是什么？')
    assert.equal(first.fromSessionId, 'session-manager')
    assert.equal(first.repoName, 'API-Doc')
    assert.equal(first.ticket, 'acme-org/API-Doc#12')

    const text = [
      'HIVE-REPLY ' + JSON.stringify({ consultId: 'manager-proto', answer: '新增字段可选，删除或改类型才升级。' }),
      'HIVE-REPLY ' + JSON.stringify({ consultId: 'manager-api', answer: '只允许向后兼容的可选字段。' }),
    ].join('\n')
    fx.emit(api.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
    fx.emit(proto.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await flush()
    const replies = fx.calls.filter(call => call.type === 'prompt' && call.request.requestId.startsWith('hive:reply:')).map(call => call.request)
    assert.equal(replies.length, 2)
    assert.deepEqual(replies.map(request => [request.sessionId, request.requestId]), [
      ['session-manager', 'hive:reply:manager-api'],
      ['session-manager', 'hive:reply:manager-proto'],
    ])
    const original = envelope(replies[0].content[0].text, '[HIVE-CONSULT-REPLY] ')
    assert.equal(original.consultId, 'manager-api')
    assert.equal(original.question, 'API 契约的兼容边界是什么？')
    assert.equal(original.answer, '只允许向后兼容的可选字段。')
    assert.equal(original.toSessionId, 'session-manager')
    const status = fx.service.getStatus(fx.spaceId)
    assert.equal(status.formalSlotUsed, false)
    assert.deepEqual(status.replies.map(reply => [reply.consultId, reply.routed, reply.status]).sort(), [
      ['manager-api', true, 'routed-to-origin'],
      ['manager-proto', true, 'routed-to-origin'],
    ])
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
test('coordination repository is refused as a consult target whether it has no owner or an already configured owner', async () => {
  for (const configured of [false, true]) {
    const fx = setup()
    try {
      if (configured) {
        fx.members.get('ws-coord').add('session-coord-owner')
        fx.store.setOwnerSession({ spaceId: fx.spaceId, workspaceId: 'ws-coord', sessionId: 'session-coord-owner' })
      }
      const ledgerFile = path.join(fx.root, 'consult-state', 'consults.json')
      const spacesFile = path.join(fx.root, 'spaces.json')
      const before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
      for (const repository of ['ws-coord', 'acme-org/coord']) {
        await assert.rejects(
          fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: `manager-coord-${configured}-${repository}`, repository, question: '协调仓谁负责？', fromSessionId: 'session-manager' }),
          error => error.code === 'TARGET_COORDINATION_REPOSITORY' && /协调/.test(error.message),
        )
      }
      assert.deepEqual(fx.calls, [])
      assert.deepEqual([fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)], before)
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true })
    }
  }
})
test('coordination manager authorization is limited to the exact registered session still in the coordination workspace and never widens ordinary cross-repo access', async () => {
  const fx = setup()
  try {
    const ledgerFile = path.join(fx.root, 'consult-state', 'consults.json')
    const spacesFile = path.join(fx.root, 'spaces.json')
    const before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
    fx.members.get('ws-coord').add('session-spoof')
    const cases = [
      ['session-coord-resident', 'ws-api', 'SOURCE_WORKSPACE_MISMATCH'],
      ['session-spoof', 'ws-api', 'SOURCE_WORKSPACE_MISMATCH'],
      ['session-api-user', 'acme-org/Proto', 'SOURCE_WORKSPACE_MISMATCH'],
      ['session-other-space', 'ws-api', 'SOURCE_WORKSPACE_MISMATCH'],
      ['session-unknown', 'ws-api', 'UNKNOWN_SOURCE_WORKSPACE'],
    ]
    for (const [index, [fromSessionId, repository, code]] of cases.entries()) {
      await assert.rejects(
        fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: `denied-${index}`, repository, question: '可以跨仓咨询吗？', fromSessionId }),
        error => error.code === code,
      )
    }
    fx.members.get('ws-coord').delete('session-manager')
    fx.members.get('ws-proto').add('session-manager')
    await assert.rejects(
      fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'moved-manager', repository: 'ws-api', question: '已离开协调工作区还能咨询吗？', fromSessionId: 'session-manager' }),
      error => error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    assert.deepEqual(fx.calls, [])
    assert.deepEqual([fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)], before)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
test('reusing one consultId for a different business repository conflicts without writes or consulting the new target', async () => {
  const fx = setup()
  try {
    const first = await fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'same-id-1', repository: 'acme-org/API-Doc', question: '同一个问题问两个仓库', fromSessionId: 'session-manager' })
    assert.equal(first.delivered, true)
    const ledgerFile = path.join(fx.root, 'consult-state', 'consults.json')
    const spacesFile = path.join(fx.root, 'spaces.json')
    const before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
    const callsBefore = fx.calls.length
    await assert.rejects(
      fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'same-id-1', repository: 'acme-org/Proto', question: '同一个问题问两个仓库', fromSessionId: 'session-manager' }),
      error => error instanceof ConsultError && error.code === 'CONSULT_CONFLICT' && /目标/.test(error.message),
    )
    assert.equal(fx.calls.length, callsBefore)
    assert.deepEqual([fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)], before)
    const status = fx.service.getStatus(fx.spaceId)
    assert.equal(status.consults.length, 1)
    assert.equal(status.consults[0].consultId, 'same-id-1')
    assert.equal(status.consults[0].repositoryWorkspaceId, 'ws-api')
    assert.equal(status.consults[0].ownerSessionId, first.ownerSessionId)
    assert.equal(status.repositories.find(repo => repo.workspaceId === 'ws-proto').ownerSessionId, null)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
test('manager identified only by a unique intake mainSessionId can consult from the coordination workspace and receive replies, while a conflicting second claim or a child session is refused', async () => {
  const fx = setup({ registerManager: false, intakeManagerClaims: ['session-legacy-manager'] })
  try {
    assert.equal(fx.store.getSpace(fx.spaceId).managerSessionId, undefined)
    const sent = await fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'legacy-manager-api', repository: 'acme-org/API-Doc', question: '接管工单后的唯一主管可以咨询吗？', fromSessionId: 'session-legacy-manager' })
    assert.equal(sent.delivered, true)
    fx.emit(sent.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'legacy-manager-api', answer: '可以，答复仍回原主管会话。' }) }] } })
    await flush()
    const reply = fx.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:reply:legacy-manager-api')
    assert.equal(reply.request.sessionId, 'session-legacy-manager')
    assert.equal(fx.service.getStatus(fx.spaceId).replies[0].routed, true)

    fx.members.get('ws-coord').add('session-legacy-child')
    const ledgerFile = path.join(fx.root, 'consult-state', 'consults.json')
    const spacesFile = path.join(fx.root, 'spaces.json')
    let before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
    const callsBefore = fx.calls.length
    for (const fromSessionId of ['session-legacy-child', 'session-coord-resident']) {
      await assert.rejects(
        fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: `denied-${fromSessionId}`, repository: 'ws-proto', question: '子代理或普通会话能借主管权限吗？', fromSessionId }),
        error => error instanceof ConsultError && error.code === 'SOURCE_WORKSPACE_MISMATCH',
      )
    }
    fx.intakeClaims.push({ spaceId: fx.spaceId, mainSessionId: 'session-second-manager' })
    fx.members.get('ws-coord').add('session-second-manager')
    before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
    for (const fromSessionId of ['session-legacy-manager', 'session-second-manager']) {
      await assert.rejects(
        fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: `conflict-${fromSessionId}`, repository: 'ws-proto', question: '存在两个主管声明时仍可咨询吗？', fromSessionId }),
        error => error instanceof ConsultError && error.code === 'MANAGER_SESSION_CONFLICT' && /冲突/.test(error.message),
      )
    }
    assert.equal(fx.calls.length, callsBefore)
    assert.deepEqual([fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)], before)
    assert.equal(fx.service.getStatus(fx.spaceId).consults.length, 1)
    assert.equal(fx.store.getSpace(fx.spaceId).businessRepos[1].owner.sessionId, null)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})


test('null coordination owner does not break consultation, reply routing or status, and a missing business owner fails as ConsultError without writes', async () => {
  const fx = setup({ prepareDocument(space) { space.coordinationRepo.owner = null } })
  try {
    const space = fx.store.getSpace(fx.spaceId)
    const initial = fx.service.getStatus(fx.spaceId)
    assert.equal(initial.owner, null)
    assert.deepEqual(initial.repositories.map(repo => [repo.workspaceId, repo.ownerId, repo.ownerSessionId]), [
      ['ws-coord', null, null],
      ['ws-api', space.businessRepos[0].owner.id, null],
      ['ws-proto', space.businessRepos[1].owner.id, null],
    ])

    const sent = await fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'null-coord-owner', repository: 'acme-org/API-Doc', question: '负责人登记与答复路径是否仍可用？', fromSessionId: 'session-manager' })
    assert.equal(sent.delivered, true)
    fx.emit(sent.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'null-coord-owner', answer: '协调仓无负责人不影响业务仓咨询与答复。' }) }] } })
    await flush()
    const replyCall = fx.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:reply:null-coord-owner')
    assert.equal(replyCall.request.sessionId, 'session-manager')
    const replyEnvelope = envelope(replyCall.request.content[0].text, '[HIVE-CONSULT-REPLY] ')
    assert.equal(replyEnvelope.question, '负责人登记与答复路径是否仍可用？')
    assert.equal(replyEnvelope.answer, '协调仓无负责人不影响业务仓咨询与答复。')
    const answered = fx.service.getStatus(fx.spaceId)
    assert.equal(answered.owner, null)
    assert.equal(answered.ownerId, null)
    assert.equal(answered.replies[0].routed, true)
    assert.deepEqual(answered.repositories.map(repo => [repo.workspaceId, repo.ownerId, repo.ownerSessionId]), [
      ['ws-coord', null, null],
      ['ws-api', space.businessRepos[0].owner.id, sent.ownerSessionId],
      ['ws-proto', space.businessRepos[1].owner.id, null],
    ])
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('a non-coordination target with a missing owner fails as ConsultError and status still lists it with null owner fields', async () => {
  const fx = setup({ prepareDocument(space) { space.businessRepos[1].owner = null } })
  try {
    const status = fx.service.getStatus(fx.spaceId)
    assert.deepEqual(status.repositories[2], { workspaceId: 'ws-proto', displayName: 'Proto', ownerId: null, ownerSessionId: null })
    assert.equal(status.ownerId, fx.store.getSpace(fx.spaceId).coordinationRepo.owner.id)
    const ledgerFile = path.join(fx.root, 'consult-state', 'consults.json')
    const spacesFile = path.join(fx.root, 'spaces.json')
    const before = [fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)]
    await assert.rejects(
      fx.service.submitConsultation({ spaceId: fx.spaceId, consultId: 'missing-target-owner', repository: 'ws-proto', question: '缺失负责人登记怎么办？', fromSessionId: 'session-manager' }),
      error => error instanceof ConsultError && error.code === 'OWNER_NOT_CONFIGURED' && /负责人/.test(error.message),
    )
    assert.deepEqual(fx.calls, [])
    assert.deepEqual([fs.readFileSync(ledgerFile), fs.readFileSync(spacesFile)], before)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
