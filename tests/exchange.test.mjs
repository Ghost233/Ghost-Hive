import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService, ExchangeError } from '../plugin/dsh-ghost-hive/lib/exchange.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-exchange-')) }
function flush() { return new Promise(resolve => setTimeout(resolve, 30)) }
function callsPush(calls, request) { calls.push({ type: 'prompt', request: structuredClone(request) }) }
async function waitFor(label, check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (await check()) return; await flush() }
  throw new Error(`timed out: ${label}`)
}

function setup(multi = false) {
  const root = fs.realpathSync(tempDir())
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Exchange Space', multiRepoMode: multi })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  const coord = path.join(root, 'coord')
  if (multi) {
    fs.mkdirSync(coord)
    store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: 'coord', path: coord }, repoFacts: {
      gitRoot: coord, repoName: 'coord', remote: { name: 'origin', url: `https://github.com/${OWNER}/coord.git`, host: 'github.com', owner: OWNER, repo: 'coord' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' }, account: { status: 'verified', login: 'alice', host: 'github.com' },
    } })
  }
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))

  const worktreeA = path.join(root, 'worktrees/a')
  const worktreeB = path.join(root, 'worktrees/b')
  fs.mkdirSync(worktreeA, { recursive: true })
  fs.mkdirSync(worktreeB, { recursive: true })

  function registerExecutor({ number, sessionId, worktreePath, branch }) {
    const intake = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number }
    const issueKey = `${REPO_KEY}#${number}`
    const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: `ws-wt-${number}` }]
      next.worktreePath = worktreePath
      next.branch = branch
      next.status = 'settled'
    })
    return executionStore.getByIssue(REPO_KEY, number)
  }
  const execA = registerExecutor({ number: 34, sessionId: 'session-exec-a', worktreePath: worktreeA, branch: 'issue/34' })
  const execB = registerExecutor({ number: 35, sessionId: 'session-exec-b', worktreePath: worktreeB, branch: 'issue/35' })

  const ref34 = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number: 34 }
  intakeStore.takeOver({
    space, ref: ref34, sessionId: 'session-manager', startRequested: true,
    issue: { url: `https://github.com/${OWNER}/${REPO}/issues/34`, title: 'Exchange evidence', state: 'OPEN', labels: [], bodyExcerpt: 'exchange', bodyTruncated: false, updatedAt: new Date().toISOString() },
  })

  const otherPath = path.join(root, 'other')
  fs.mkdirSync(otherPath, { recursive: true })
  const workspaceMembers = new Map([
    ['ws-main', new Set(['session-owner', 'session-manager'])],
    ['ws-other', new Set(['session-member', 'session-moved-owner'])],
    ['ws-wt-34', new Set(['session-exec-a'])],
    ['ws-wt-35', new Set(['session-exec-b'])],
  ])
  const workspacePaths = new Map([['ws-main', mainPath], ['ws-other', otherPath], ['ws-wt-34', worktreeA], ['ws-wt-35', worktreeB]])
  if (multi) {
    workspaceMembers.get('ws-main').delete('session-manager')
    workspaceMembers.set('ws-coord', new Set(['session-manager']))
    workspacePaths.set('ws-coord', coord)
  }
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  for (const id of ['session-owner', 'session-manager', 'session-exec-a', 'session-exec-b', 'session-member', 'session-moved-owner']) {
    events.set(id, [])
    agents.set(id, { id, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId: id }) } })
    liveSessions.set(id, { id, snapshotEvents() { return events.get(id) ?? [] } })
  }
  let seq = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const members = workspaceMembers.get(id); return members ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...members] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async prompt(request) {
        calls.push({ type: 'prompt', request: structuredClone(request) })
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, message: request.content[0] })
        return { accepted: true }
      },
      async create({ workspaceId }) { calls.push({ type: 'create', workspaceId }); return { sessionId: `session-created-${workspaceId}` } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
  }
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  ctx.on = (name, fn) => { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } }
  const stateDir = path.join(root, 'exchange-state')
  const service = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore })
  const replyText = (exchangeId, extra = {}) => `HIVE-EXCHANGE-REPLY ${JSON.stringify({ exchangeId, answer: `answer-${exchangeId}`, verdict: 'accepted', ...extra })}`
  return { root, store, spaceId: space.id, executionStore, intakeStore, execA, execB, calls, events, agents, liveSessions, workspaceMembers, workspacePaths, emit, service, replyText, stateDir, ctx }
}

const REPO2 = 'contracts'
const REPO2_KEY = `github.com/${OWNER}/${REPO2}`

function bindSecondRepo(f) {
  const secondPath = path.join(f.root, 'main2')
  fs.mkdirSync(secondPath, { recursive: true })
  f.store.bindWorkspace({
    spaceId: f.spaceId,
    workspace: { id: 'ws-main2', title: 'contracts', path: secondPath },
    repoFacts: {
      gitRoot: secondPath, repoName: REPO2,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO2}.git`, host: 'github.com', owner: OWNER, repo: REPO2 },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  f.store.setOwnerSession({ spaceId: f.spaceId, sessionId: 'session-owner-b', workspaceId: 'ws-main2' })
  f.workspaceMembers.set('ws-main2', new Set(['session-owner-b']))
  f.workspacePaths.set('ws-main2', secondPath)
  f.events.set('session-owner-b', [])
  f.agents.set('session-owner-b', { id: 'session-owner-b', status: 'idle', injected: [], inject(message) { this.injected.push(message); f.calls.push({ type: 'inject', sessionId: 'session-owner-b' }) } })
  f.liveSessions.set('session-owner-b', { id: 'session-owner-b', snapshotEvents() { return f.events.get('session-owner-b') ?? [] } })
  return { repoKey: REPO2_KEY, sessionId: 'session-owner-b' }
}

const adjudicationText = (exchangeId, extra = {}) => `HIVE-EXCHANGE-ADJUDICATION ${JSON.stringify({ exchangeId, decision: 'accepted', basis: '依据公共契约与现有授权裁决', ...extra })}`

test('alpha: expanded executor environment cannot receive a peer prompt', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const registry = f.ctx.workspaceRegistry
  const get = registry.get.bind(registry)
  const primary = get('ws-wt-35').path
  const resources = [{ kind: 'dir', path: primary }, { kind: 'dir', path: f.execA.worktreePath }]
  registry.get = id => id === 'ws-wt-35' ? { ...get(id), path: undefined, defaultEnvironmentId: 'target' } : get(id)
  registry.environments = { mainDirectory: () => primary, get: () => ({ resources }) }
  const input = { spaceId: f.spaceId, fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'integration', message: 'verify' }
  await assert.rejects(f.service.submitExchange(input), { code: 'TARGET_SESSION_UNAVAILABLE' })
  assert.equal(f.calls.some(item => item.type === 'prompt'), false)
  resources.pop()
  assert.equal((await f.service.submitExchange(input)).delivered, true)
})

test('executor exchanges version and integration evidence directly with another executor; the reply routes back to the origin session', async () => {
  const f = setup()
  try {
    const sent = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-int-1', fromSessionId: 'session-exec-a', target: 'session-exec-b',
      kind: 'integration', message: '请核对接口版本。',
      version: { branch: 'issue/34', commit: 'abc123', worktreePath: f.execA.worktreePath },
      evidence: [{ command: 'node --test tests/execution.test.mjs', exitCode: 0, summary: 'all pass' }],
    })
    assert.equal(sent.delivered, true)
    assert.equal(sent.targetSessionId, 'session-exec-b')
    const request = f.calls.find(call => call.type === 'prompt').request
    assert.equal(request.sessionId, 'session-exec-b')
    assert.equal(request.requestId, 'hive:exchange:exchange-int-1')
    assert.match(request.content[0].text, /^\[HIVE-EXCHANGE-REQUEST\] /)
    const envelope = JSON.parse(request.content[0].text.slice('[HIVE-EXCHANGE-REQUEST] '.length))
    assert.equal(envelope.ticket, 'acme-org/service#34')
    assert.equal(envelope.originTicket, 'acme-org/service#34')
    assert.equal(envelope.version.commit, 'abc123')
    assert.equal(envelope.evidence[0].exitCode, 0)

    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-int-1') }] } })
    await waitFor('reply routed', () => f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exchange-int-1'))
    const reply = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exchange-int-1').request
    assert.equal(reply.sessionId, 'session-exec-a')
    const payload = JSON.parse(reply.content[0].text.slice('[HIVE-EXCHANGE-REPLY] '.length))
    assert.equal(payload.ticket, 'acme-org/service#34')
    assert.equal(payload.answer, 'answer-exchange-int-1')
    assert.equal(f.service.getStatus(f.spaceId).exchanges[0].status, 'reply-routed')
    assert.deepEqual(f.calls.filter(call => call.type === 'preset'), [])
    assert.deepEqual(f.executionStore.getByIssue(REPO_KEY, 35), f.execB)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('interleaved concurrent replies stay bound to their own exchange and ticket', async () => {
  const f = setup()
  try {
    await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-a2b', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'integration', message: 'A asks B' })
    await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-b2a', fromSessionId: 'session-exec-b', target: 'session-exec-a', kind: 'integration', message: 'B asks A' })
    // Deliver replies out of order: B answers A's request first, then A answers B's.
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-a2b') }] } })
    f.emit('session-exec-a', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-b2a') }] } })
    await waitFor('both replies routed', () => f.calls.filter(call => call.type === 'prompt' && call.request.requestId.startsWith('hive:exchange-reply:')).length === 2)
    const routed = f.calls.filter(call => call.type === 'prompt' && call.request.requestId.startsWith('hive:exchange-reply:'))
    const a2b = routed.find(call => call.request.requestId === 'hive:exchange-reply:exchange-a2b').request
    const b2a = routed.find(call => call.request.requestId === 'hive:exchange-reply:exchange-b2a').request
    assert.equal(a2b.sessionId, 'session-exec-a')
    assert.equal(b2a.sessionId, 'session-exec-b')
    assert.equal(JSON.parse(a2b.content[0].text.slice('[HIVE-EXCHANGE-REPLY] '.length)).ticket, 'acme-org/service#34')
    assert.equal(JSON.parse(b2a.content[0].text.slice('[HIVE-EXCHANGE-REPLY] '.length)).ticket, 'acme-org/service#35')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a contract change keeps the original ticket and is traced into that ticket intake activity on record and resolution', async () => {
  const f = setup()
  try {
    const sent = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-contract', fromSessionId: 'session-exec-a', target: 'session-exec-b',
      kind: 'contract-change', message: '接口字段需要调整。',
      contractChange: { field: 'payload.version', from: 'v1', to: 'v2', reason: 'compat' },
    })
    assert.equal(sent.contract.originalTicket, 'acme-org/service#34')
    assert.equal(sent.contract.trace, 'intake-activity')
    let intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-contract-change-recorded' && item.detail.exchangeId === 'exchange-contract'))
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-contract', { contractStatus: 'accepted' }) }] } })
    await waitFor('contract reply routed', () => f.service.getStatus(f.spaceId).exchanges[0].status === 'reply-routed')
    intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-contract-change-accepted' && item.detail.exchangeId === 'exchange-contract'))
    const record = f.service.getStatus(f.spaceId).exchanges[0]
    assert.equal(record.contract.status, 'accepted')
    assert.equal(record.contract.trace, 'intake-activity')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('requests outside the receiver write scope are escalated to the manager instead of delivered, and never change permissions', async () => {
  const f = setup()
  try {
    const before = JSON.stringify({ space: f.store.getSpace(f.spaceId), record: f.execB })
    const sent = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-out-of-scope', fromSessionId: 'session-exec-a', target: 'session-exec-b',
      kind: 'scope-request', message: '请写到另一个仓库。', requestedWrites: ['/tmp/not-my-worktree/out.txt'],
    })
    assert.equal(sent.escalated, true)
    assert.equal(sent.delivered, false)
    assert.equal(sent.escalationReason, 'write-outside-receiver-scope')
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-out-of-scope'), false)
    const escalation = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-out-of-scope')
    assert.ok(escalation)
    assert.equal(escalation.request.sessionId, 'session-manager')
    assert.match(escalation.request.content[0].text, /^\[HIVE-EXCHANGE-ESCALATION\] /)
    const data = { id: 'manager-message', source: { kind: 'user', rpcId: escalation.request.requestId }, content: structuredClone(escalation.request.content) }
    const inbox = { type: 'agent/inbox/spliced', seq: 10, data: { inserted: [data] } }
    const user = { type: 'user/message', seq: 11, data }
    const filter = (events, target = 'session-manager') => f.service.withoutDeliveries(events, target, f.spaceId)
    assert.deepEqual(filter([inbox, user]), [inbox])
    assert.deepEqual(filter([user]), [user])
    assert.deepEqual(filter([inbox, user], 'session-exec-a'), [inbox, user])
    data.content[0].text += ' altered'
    assert.deepEqual(filter([inbox, user]), [inbox, user])
    assert.deepEqual(f.calls.filter(call => call.type === 'preset'), [])
    assert.equal(JSON.stringify({ space: f.store.getSpace(f.spaceId), record: f.execB }), before)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('same workspace routes executor questions and owner replies only in the registered worktree', async t => {
  const f = setup(true)
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const root = f.workspacePaths.get('ws-main')
  const dir = path.join(root, '.worktree', 'issue-34')
  fs.mkdirSync(dir, { recursive: true })
  const id = f.execA.sessionId
  f.workspaceMembers.delete('ws-wt-34')
  f.workspaceMembers.get('ws-main').add(id)
  f.executionStore.update(f.execA.id, next => { next.worktreePath = dir; next.sessions[0].workspaceId = 'ws-main' })
  let current = dir
  f.ctx.workingDirectory = { get: session => session.id === id ? current : root }
  const request = { spaceId: f.spaceId, exchangeId: 'shared-owner', fromSessionId: id, target: 'owner', repository: 'ws-main', ticket: 'acme-org/service#34', message: '确认接口版本' }
  const result = await f.service.submitExchange(request)
  assert.equal(result.targetSessionId, 'session-owner')
  assert.equal(result.delivered, true)
  f.emit('session-owner', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('shared-owner') }] } })
  await waitFor('reply', () => f.calls.some(call => call.request?.sessionId === id && call.request?.requestId === 'hive:exchange-reply:shared-owner'))
  current = root
  await assert.rejects(f.service.submitExchange({ ...request, exchangeId: 'wrong-dir' }), { code: 'SOURCE_WORKSPACE_MISMATCH' })
})

test('any write request to the read-only owner is escalated; a normal owner exchange routes its reply back', async () => {
  const f = setup()
  try {
    const normal = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-owner', fromSessionId: 'session-exec-a', target: 'owner', ticket: 'acme-org/service#34', message: '这个模块边界怎么定？' })
    assert.equal(normal.delivered, true)
    assert.equal(normal.targetSessionId, 'session-owner')
    f.emit('session-owner', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner') }] } })
    await waitFor('owner reply routed', () => f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exchange-owner'))

    const denied = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-owner-write', fromSessionId: 'session-exec-a', target: 'owner', message: '请改主检出。', requestedWrites: [path.join(f.root, 'main/file.txt')] })
    assert.equal(denied.escalated, true)
    assert.equal(denied.delivered, false)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-owner-write'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('idempotent retry, conflicting reuse, ticket mismatch, self exchange and cross-space source are refused', async () => {
  const f = setup()
  try {
    await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-dup', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'same' })
    const duplicate = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-dup', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'same' })
    assert.equal(duplicate.duplicate, true)
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-dup', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'different' }),
      error => error instanceof ExchangeError && error.code === 'EXCHANGE_CONFLICT',
    )
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-ticket', fromSessionId: 'session-exec-a', target: 'session-exec-b', ticket: 'acme-org/service#35', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'TICKET_MISMATCH',
    )
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-self', fromSessionId: 'session-exec-a', target: 'session-exec-a', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'SELF_EXCHANGE',
    )
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-outsider', fromSessionId: 'session-outsider', target: 'session-exec-b', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'UNKNOWN_SOURCE_WORKSPACE',
    )
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a plain member cannot act on a ticket, and an owner/manager may only reference a real taken-over ticket in this space', async () => {
  const f = setup()
  try {
    f.workspaceMembers.get('ws-wt-34').add('session-member')
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-member', fromSessionId: 'session-member', target: 'session-exec-b', ticket: 'acme-org/service#34', message: 'q' }),
      error => error instanceof ExchangeError && ['TICKET_NOT_TAKEN_OVER', 'SOURCE_WORKSPACE_MISMATCH'].includes(error.code),
    )
    f.workspaceMembers.get('ws-wt-34').delete('session-member')
    f.workspaceMembers.get('ws-other').add('session-owner')
    f.workspaceMembers.get('ws-main').delete('session-owner')
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-owner-ticket', fromSessionId: 'session-owner', target: 'session-exec-b', ticket: 'acme-org/service#34', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    f.workspaceMembers.get('ws-other').delete('session-owner')
    f.workspaceMembers.get('ws-main').add('session-owner')
    const manager = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-manager-ticket', fromSessionId: 'session-manager', target: 'session-exec-b', ticket: 'acme-org/service#34', message: 'q' })
    assert.equal(manager.ticket, 'acme-org/service#34')
    assert.equal(manager.delivered, true)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-member'), false)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-owner-ticket'), false)
    assert.equal(f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 }).activity.filter(item => item.type === 'exchange-contract-change-recorded').length, 0)
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-recorded'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('an owner session moved out of its bound workspace cannot exchange as owner; a stale executor record is refused delivery', async () => {
  const f = setup()
  try {
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-moved-owner', fromSessionId: 'session-moved-owner', target: 'session-exec-b', ticket: 'acme-org/service#34', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    f.workspaceMembers.get('ws-wt-35').delete('session-exec-b')
    f.workspaceMembers.get('ws-other').add('session-exec-b')
    await assert.rejects(
      f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-stale-target', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'q' }),
      error => error instanceof ExchangeError && error.code === 'TARGET_SESSION_UNAVAILABLE',
    )
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-stale-target'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('any scope-request escalates even without requiresUserDecision; a reply without verdict never defaults to accepted', async () => {
  const f = setup()
  try {
    const managerBefore = f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-manager').length
    const scope = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-scope-no-flag', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '省略决定标记的范围请求。', requestedWrites: [path.join(f.execB.worktreePath, 'ok.txt')] })
    assert.equal(scope.escalated, true)
    assert.equal(scope.escalationReason, 'user-decision-required')
    assert.equal(scope.delivered, false)
    assert.equal(f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-manager').length, managerBefore + 1)
    const contract = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-no-verdict', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'contract-change', message: '契约待定。', contractChange: { field: 'payload.version', to: 'v3' } })
    assert.equal(contract.contract.status, 'pending')
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'exchange-no-verdict', answer: '没有 verdict' }) }] } })
    await waitFor('no-verdict reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-no-verdict' && item.status === 'reply-routed'))
    const record = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-no-verdict')
    assert.equal(record.contract.status, 'pending')
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('an escalation without a live manager in the coordination workspace stays recorded-only and never delivers', async () => {
  const f = setup()
  try {
    f.workspaceMembers.get('ws-main').delete('session-manager')
    const denied = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-no-manager', fromSessionId: 'session-exec-a', target: 'owner', ticket: 'acme-org/service#34', message: '负责人请改主检出。', requestedWrites: [path.join(f.root, 'main/file.txt')] })
    assert.equal(denied.escalated, true)
    assert.equal(denied.escalationDelivered, false)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-no-manager'), false)
    const status = f.service.getStatus(f.spaceId)
    const record = status.exchanges.find(item => item.exchangeId === 'exchange-no-manager')
    assert.equal(record.status, 'escalated')
    const escalation = status.escalations.find(item => item.exchangeId === 'exchange-no-manager')
    assert.equal(escalation.status, 'recorded-only')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a reply without verdict plus contractStatus=accepted never marks the ticket', async () => {
  const f = setup()
  try {
    const sent = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-nv-accepted', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'contract-change', message: '契约待定。', contractChange: { field: 'payload.version', to: 'v3' } })
    assert.equal(sent.delivered, true)
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'exchange-nv-accepted', answer: 'no verdict', contractStatus: 'accepted' }) }] } })
    await waitFor('no-verdict exchange replied', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-nv-accepted' && item.status === 'reply-routed'))
    const record = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-nv-accepted')
    assert.equal(record.contract.status, 'pending')
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a reply emitted before the request lands in the native inbox cannot mark the ticket', async () => {
  const f = setup()
  try {
    let hold = true
    let promptRequest = null
    f.ctx.sessionController.prompt = async request => { promptRequest = request; await new Promise(resolve => { const timer = setInterval(() => { if (!hold) { clearInterval(timer); resolve() } }, 5) }); callsPush(f.calls, request); return { accepted: true } }
    const pending = f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-early', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'contract-change', message: '早到答复。', contractChange: { field: 'payload.version', to: 'v4' } })
    await waitFor('prompt intercepted', () => promptRequest !== null && promptRequest.requestId === 'hive:exchange:exchange-early')
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-early', { contractStatus: 'accepted' }) }] } })
    await flush()
    hold = false
    const sent = await pending
    assert.equal(sent.delivered, true)
    const record = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-early')
    assert.equal(record.contract.status, 'pending')
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a reply never reaches the ledger when the origin moved out of the space', async () => {
  const f = setup()
  try {
    await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-origin-moved', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'q' })
    f.workspaceMembers.get('ws-wt-34').delete('session-exec-a')
    f.workspaceMembers.get('ws-other').add('session-exec-a')
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-origin-moved') }] } })
    await flush()
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exchange-origin-moved'), false)
    const status = f.service.getStatus(f.spaceId)
    const record = status.exchanges.find(item => item.exchangeId === 'exchange-origin-moved')
    assert.equal(record.status, 'delivered')
    assert.equal(record.replyId, null)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})
test('equivalent content reuses an exchange id; changed kind/version/contract/evidence/writes are conflicts', async () => {
  const f = setup()
  try {
    const base = { spaceId: f.spaceId, fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'integration', message: 'same', version: { branch: 'issue/34' }, evidence: [{ command: 'node --test', exitCode: 0 }] }
    const first = await f.service.submitExchange({ ...base, exchangeId: 'exchange-eq' })
    assert.equal(first.delivered, true)
    const dup = await f.service.submitExchange({ ...base, exchangeId: 'exchange-eq' })
    assert.equal(dup.duplicate, true)
    for (const changed of [
      { ...base, exchangeId: 'exchange-eq', kind: 'contract-change' },
      { ...base, exchangeId: 'exchange-eq', version: { branch: 'issue/34', commit: 'abc' } },
      { ...base, exchangeId: 'exchange-eq', contractChange: { field: 'x', to: 'y' } },
      { ...base, exchangeId: 'exchange-eq', evidence: [{ command: 'node --test', exitCode: 1 }] },
      { ...base, exchangeId: 'exchange-eq', requestedWrites: [path.join(f.execB.worktreePath, 'x.txt')] },
    ]) {
      await assert.rejects(f.service.submitExchange(changed), error => error instanceof ExchangeError && error.code === 'EXCHANGE_CONFLICT')
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a reply to an escalated or undelivered exchange cannot mark the contract accepted', async () => {
  const f = setup()
  try {
    const denied = await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-esc-contract', fromSessionId: 'session-exec-a', target: 'owner', ticket: 'acme-org/service#34', message: '负责人请改主检出。', requestedWrites: [path.join(f.root, 'main/file.txt')] })
    assert.equal(denied.escalated, true)
    f.emit('session-owner', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-esc-contract', { contractStatus: 'accepted' }) }] } })
    await waitFor('escalated exchange replied', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-esc-contract' && item.status === 'escalated'))
    const record = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-esc-contract')
    assert.equal(record.contract, null)
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})
test('a reply carrying another exchange id or coming from a non-target session is orphaned, not cross-routed', async () => {
  const f = setup()
  try {
    await f.service.submitExchange({ spaceId: f.spaceId, exchangeId: 'exchange-orphan', fromSessionId: 'session-exec-a', target: 'session-exec-b', message: 'q' })
    f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-unknown') }] } })
    f.emit('session-exec-a', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-orphan') }] } })
    await flush()
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId.startsWith('hive:exchange-reply:')), false)
    const status = f.service.getStatus(f.spaceId)
    assert.equal(status.orphanReplyCount, 2)
    assert.equal(status.exchanges[0].status, 'delivered')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('converted coordination repo reports a null owner in exchange status and refuses owner targets without writes', async () => {
  const f = setup()
  try {
    const before = f.store.getSpace(f.spaceId).repo
    f.store.enableMultiRepo({
      spaceId: f.spaceId,
      workspace: { id: before.workspaceId, title: before.workspaceTitle, path: before.workspacePath },
      repoFacts: { gitRoot: before.workspacePath, repoName: before.repoName, remote: before.remote, account: before.account, empty: false, devBranch: before.devBranch },
    })
    const status = f.service.getStatus(f.spaceId)
    assert.deepEqual(status.repositoryOwners, [{ workspaceId: 'ws-main', displayName: 'service', ownerId: null, ownerSessionId: null }])
    assert.equal(status.executors.length, 2)
    const ledgerFile = path.join(f.stateDir, 'exchanges.json')
    const ledgerBefore = fs.readFileSync(ledgerFile, 'utf8')
    const promptCount = f.calls.filter(call => call.type === 'prompt').length
    for (const [index, input] of [
      { target: 'owner', repository: 'ws-main' },
      { target: 'service' },
    ].entries()) {
      await assert.rejects(
        f.service.submitExchange({ spaceId: f.spaceId, exchangeId: `exchange-coord-target-${index}`, fromSessionId: 'session-exec-a', kind: 'integration', message: '不应派给无负责人的协调仓', ...input }),
        error => error instanceof ExchangeError && error.code === 'REPO_OWNER_NOT_APPLICABLE',
      )
    }
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBefore)
    assert.equal(f.calls.filter(call => call.type === 'prompt').length, promptCount)
    assert.equal(f.service.getStatus(f.spaceId).repositoryOwners[0].ownerId, null)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('clearing exchange state also resets the adjudication ledger', t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.service.clearAll()
  assert.deepEqual(f.service.getStatus(f.spaceId).adjudications, [])
})

test('owners consult each other directly and route the reply to the original owner session', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    const sent = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-owner-consult', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', message: '两个仓库共用的分页游标约定以哪份公共契约为准？',
    })
    assert.equal(sent.delivered, true)
    assert.equal(sent.escalated, false)
    assert.equal(sent.targetSessionId, 'session-owner-b')
    assert.equal(sent.targetKind, 'owner')
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner-consult', { answer: '以 contracts 仓 docs/public-api.md 的分页约定为准。' }) }] } })
    await waitFor('owner consult reply routed to origin owner', () => f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-owner' && call.request.requestId === 'hive:exchange-reply:exchange-owner-consult'))
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-owner-consult'), false)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('owners verify a cross-repo public contract directly; the reply returns to the origin and records the verified public reference', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    const sent = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-owner-contract', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对订单响应公共契约是否允诺 total 改为整数。',
      evidence: [{ command: 'rg "total" docs/public-api.md', exitCode: 0, summary: '现约定为 string' }],
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '跨仓 SDK 统一金额单位' },
    })
    assert.equal(sent.delivered, true)
    assert.equal(sent.escalated, false)
    assert.equal(sent.targetSessionId, 'session-owner-b')
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-owner-contract'), false)
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner-contract', {
      answer: '已核对公共契约和兼容范围，接受以 docs/public-api.md#orders 的 v2 条目为准。', verdict: 'accepted', contractStatus: 'accepted', contractRef: 'docs/public-api.md#orders',
      evidence: [{ command: 'git show dev:docs/public-api.md', exitCode: 0, summary: '公开响应字段与版本化约定' }],
    }) }] } })
    await waitFor('owner contract reply routed', () => f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-owner' && call.request.requestId === 'hive:exchange-reply:exchange-owner-contract'))
    const record = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-owner-contract')
    assert.equal(record.contract.status, 'accepted')
    assert.equal(record.contract.contractRef, 'docs/public-api.md#orders')
    assert.equal(record.contract.verifiedBy.sessionId, 'session-owner-b')
    assert.equal(record.contract.verifiedBy.role, 'owner')
    assert.equal(record.contract.verifiedBy.contractRef, 'docs/public-api.md#orders')
    assert.equal(record.contract.verifiedBy.evidence.length, 1)
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-contract-change-accepted' && item.detail.exchangeId === 'exchange-owner-contract' && item.detail.contractRef === 'docs/public-api.md#orders'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('an owner contract acceptance without a public contract reference stays pending instead of being recorded as verified', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-owner-unverified', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对公共契约。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner-unverified', { verdict: 'accepted', contractStatus: 'accepted' }) }] } })
    await waitFor('owner unverified contract reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-owner-unverified' && item.status === 'reply-routed'))
    const status = f.service.getStatus(f.spaceId)
    const record = status.exchanges.find(item => item.exchangeId === 'exchange-owner-unverified')
    assert.equal(record.contract.status, 'pending')
    assert.equal(record.contract.resolvedAt, null)
    assert.equal(status.replies.find(item => item.exchangeId === 'exchange-owner-unverified').verificationMissing, 'public-basis-required')
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)

    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-owner-internal-citation', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对内部缓存实现是否属于公共契约。',
      contractChange: { field: 'cacheKey', from: 'v1', to: 'v2' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner-internal-citation', { verdict: 'accepted', contractStatus: 'accepted', contractRef: 'https://github.com/acme-org/service/blob/main/src/cache.js#L12' }) }] } })
    await waitFor('owner internal citation reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-owner-internal-citation' && item.status === 'reply-routed'))
    const internal = f.service.getStatus(f.spaceId)
    assert.equal(internal.exchanges.find(item => item.exchangeId === 'exchange-owner-internal-citation').contract.status, 'pending')
    assert.equal(internal.replies.find(item => item.exchangeId === 'exchange-owner-internal-citation').verificationMissing, 'public-basis-required')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('equivalent internal source links and unrelated URLs never prove a public contract across reply, proposal and evidence reuse', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    const internalUrl = 'https://github.com/acme-org/service/blob/main/src/cache.js#L12'
    const accepted = exchangeId => f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 }).activity.some(item => item.type === 'exchange-contract-change-accepted' && item.detail.exchangeId === exchangeId)
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-internal-url-basis', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对内部缓存实现。',
      contractChange: { field: 'cacheKey', from: 'v1', to: 'v2', reason: '内部实现调整', contractRef: internalUrl },
      evidence: [{ command: 'sed -n 1,30p src/cache.js', exitCode: 0, summary: '内部实现见 ' + internalUrl, path: internalUrl }],
    })
    const internalProposal = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-internal-url-basis')
    assert.equal(internalProposal.contract.status, 'pending')
    assert.equal(internalProposal.contract.contractRef, null)
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-internal-url-basis', { verdict: 'accepted', contractStatus: 'accepted', contractRef: internalUrl, evidence: [{ command: 'cat src/cache.js', exitCode: 0, summary: internalUrl }] }) }] } })
    await waitFor('internal URL basis reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-internal-url-basis' && item.status === 'reply-routed'))
    let status = f.service.getStatus(f.spaceId)
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-internal-url-basis').contract.status, 'pending')
    assert.equal(status.replies.find(item => item.exchangeId === 'exchange-internal-url-basis').verificationMissing, 'public-basis-required')
    assert.equal(accepted('exchange-internal-url-basis'), false)

    const newsUrl = 'https://example.com/news/2026'
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-unrelated-link', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对公开约定。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', reason: '参考行业新闻 ' + newsUrl },
      evidence: [{ command: 'curl ' + newsUrl, exitCode: 0, summary: '普通新闻网页' }],
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-unrelated-link', { verdict: 'accepted', contractStatus: 'accepted', contractRef: newsUrl, evidence: [{ command: 'curl ' + newsUrl, exitCode: 0, summary: '与公共契约无关' }] }) }] } })
    await waitFor('unrelated link reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-unrelated-link' && item.status === 'reply-routed'))
    status = f.service.getStatus(f.spaceId)
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-unrelated-link').contract.status, 'pending')
    assert.equal(status.replies.find(item => item.exchangeId === 'exchange-unrelated-link').verificationMissing, 'public-basis-required')
    assert.equal(accepted('exchange-unrelated-link'), false)

    const publicUrl = 'https://github.com/acme-org/service/blob/main/docs/public-api.md#orders'
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-public-link', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请按公开契约链接核对。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', reason: '遵循 ' + publicUrl },
    })
    const publicProposal = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-public-link')
    assert.equal(publicProposal.contract.contractRef, publicUrl)
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-public-link', { verdict: 'accepted', contractStatus: 'accepted' }) }] } })
    await waitFor('public link reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-public-link' && item.status === 'reply-routed'))
    status = f.service.getStatus(f.spaceId)
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-public-link').contract.status, 'accepted')
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-public-link').contract.contractRef, publicUrl)
    assert.ok(f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 }).activity.some(item => item.type === 'exchange-contract-change-accepted' && item.detail.exchangeId === 'exchange-public-link' && item.detail.contractRef === publicUrl))

    const rawSpecUrl = 'https://raw.githubusercontent.com/acme-org/service/main/docs/public-api.md#orders'
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-evidence-public-link', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请按证据中的公开契约核对。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer' },
      evidence: [{ command: 'curl -sL ' + rawSpecUrl, exitCode: 0, summary: '读取公开契约原文', path: rawSpecUrl }],
    })
    const evidenceProposal = f.service.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === 'exchange-evidence-public-link')
    assert.equal(evidenceProposal.contract.contractRef, rawSpecUrl)
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-evidence-public-link', { verdict: 'accepted', contractStatus: 'accepted', evidence: [{ command: 'curl -sL ' + rawSpecUrl, exitCode: 0, summary: '复核公开契约原文' }] }) }] } })
    await waitFor('evidence public link reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-evidence-public-link' && item.status === 'reply-routed'))
    status = f.service.getStatus(f.spaceId)
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-evidence-public-link').contract.status, 'accepted')
    assert.equal(status.exchanges.find(item => item.exchangeId === 'exchange-evidence-public-link').contract.contractRef, rawSpecUrl)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('existing explicit public contract references in request fields or evidence are reused without a dedicated field', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-reuse-field', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请按公共契约核对订单金额。',
      contractChange: { field: 'docs/public-api.md#orders.total', from: 'string', to: 'integer', reason: '统一金额单位' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-reuse-field', { verdict: 'accepted', contractStatus: 'accepted' }) }] } })
    await waitFor('reused field basis reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-reuse-field' && item.status === 'reply-routed'))

    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-reuse-reason', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请按 reason 中的公共依据核对。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', reason: '遵循 docs/public-api.md#orders 的字段类型约定' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-reuse-reason', { verdict: 'accepted', contractStatus: 'accepted' }) }] } })
    await waitFor('reused reason basis reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-reuse-reason' && item.status === 'reply-routed'))

    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-reuse-evidence', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '提案未带引用路径，请负责人核对公开契约。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-reuse-evidence', {
      verdict: 'accepted', contractStatus: 'accepted',
      evidence: [{ command: 'git show dev:docs/public-api.md', exitCode: 0, summary: '核对公开响应字段类型' }],
    }) }] } })
    await waitFor('reused evidence basis reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-reuse-evidence' && item.status === 'reply-routed'))

    const status = f.service.getStatus(f.spaceId)
    const byId = id => status.exchanges.find(item => item.exchangeId === id)
    assert.equal(byId('exchange-reuse-field').contract.status, 'accepted')
    assert.equal(byId('exchange-reuse-field').contract.contractRef, 'docs/public-api.md#orders.total')
    assert.equal(byId('exchange-reuse-field').contract.verifiedBy.contractRef, 'docs/public-api.md#orders.total')
    assert.equal(byId('exchange-reuse-reason').contract.status, 'accepted')
    assert.equal(byId('exchange-reuse-reason').contract.contractRef, 'docs/public-api.md#orders')
    assert.equal(byId('exchange-reuse-reason').contract.verifiedBy.contractRef, 'docs/public-api.md#orders')
    assert.equal(byId('exchange-reuse-evidence').contract.status, 'accepted')
    assert.equal(byId('exchange-reuse-evidence').contract.contractRef, 'docs/public-api.md')
    assert.equal(byId('exchange-reuse-evidence').contract.verifiedBy.contractRef, 'docs/public-api.md')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('internal implementation notes are never recorded as contracts, whether proposed as such or classified by the owner', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    const note = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-internal-note', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '讨论缓存键的内部实现细节。',
      contractChange: { field: 'cacheKey', from: 'v1', to: 'v2', reason: '内部实现调整', scope: 'internal-implementation' },
    })
    assert.equal(note.delivered, true)
    assert.equal(note.contract.status, 'implementation-only')
    assert.equal(note.contract.scope, 'internal-implementation')
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-internal-note', { contractStatus: 'accepted', contractRef: 'src/cache.js#L12' }) }] } })
    await waitFor('internal note reply routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-internal-note' && item.status === 'reply-routed'))

    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-owner-classifies-internal', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对这个约定是否属于公共契约。',
      contractChange: { field: 'retry delay', from: 'fixed 1s', to: 'exponential backoff', contractRef: 'docs/public-api.md#errors' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-owner-classifies-internal', { contractStatus: 'accepted', contractScope: 'internal-implementation', contractRef: 'src/retry.js#L20' }) }] } })
    await waitFor('owner implementation classification routed', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-owner-classifies-internal' && item.status === 'reply-routed'))
    const status = f.service.getStatus(f.spaceId)
    const first = status.exchanges.find(item => item.exchangeId === 'exchange-internal-note')
    const second = status.exchanges.find(item => item.exchangeId === 'exchange-owner-classifies-internal')
    assert.equal(first.contract.status, 'implementation-only')
    assert.equal(second.contract.status, 'implementation-only')
    assert.equal(second.contract.scope, 'internal-implementation')
    assert.equal(second.contract.resolvedBy, 'session-owner-b')
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-accepted'), false)
    assert.equal(intake.activity.some(item => item.type === 'exchange-contract-change-recorded'), false)
    assert.ok(intake.activity.some(item => item.type === 'exchange-implementation-note-recorded' && item.detail.exchangeId === 'exchange-internal-note'))
    assert.ok(intake.activity.some(item => item.type === 'exchange-implementation-note-classified' && item.detail.exchangeId === 'exchange-owner-classifies-internal'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a rejected public contract keeps both sides evidence, escalates to the manager, and the manager adjudicates within authority back to both owners', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-dispute', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对公共契约是否允许 total 改为整数。',
      evidence: [{ command: 'rg "total" service/src/orders.js', exitCode: 0, summary: '提案方看到调用端按整数解析' }],
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '统一金额单位' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-dispute', {
      answer: '拒绝：docs/public-api.md#orders 仍规定 string，改成整数是破坏性变更。', verdict: 'rejected', contractStatus: 'rejected', contractRef: 'docs/public-api.md#orders',
      evidence: [{ command: 'node scripts/check-contract.mjs orders', exitCode: 1, summary: '公开契约字段类型不一致' }],
    }) }] } })
    await waitFor('dispute escalated to manager', () => f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-manager' && call.request.requestId === 'hive:exchange-escalate:exchange-dispute'))
    await waitFor('rejection routed back to origin', () => f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-owner' && call.request.requestId === 'hive:exchange-reply:exchange-dispute'))
    let status = f.service.getStatus(f.spaceId)
    let record = status.exchanges.find(item => item.exchangeId === 'exchange-dispute')
    let escalation = status.escalations.find(item => item.exchangeId === 'exchange-dispute' && item.disposition === 'manager')
    assert.equal(record.contract.status, 'rejected')
    assert.equal(record.dispute.status, 'open')
    assert.equal(record.dispute.positions.proposer.sessionId, 'session-owner')
    assert.equal(record.dispute.positions.proposer.contract.to, 'integer')
    assert.equal(record.dispute.positions.proposer.evidence.length, 1)
    assert.equal(record.dispute.positions.responder.sessionId, 'session-owner-b')
    assert.equal(record.dispute.positions.responder.verdict, 'rejected')
    assert.equal(record.dispute.positions.responder.evidence[0].exitCode, 1)
    assert.equal(escalation.reason, 'contract-dispute')
    assert.equal(escalation.targetSessionId, 'session-manager')
    assert.equal(escalation.detail.dispute.positions.responder.answer.includes('破坏性变更'), true)
    const managerPrompt = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-dispute')
    assert.match(managerPrompt.request.content[0].text, /HIVE-EXCHANGE-ADJUDICATION/)
    f.workspaceMembers.get('ws-other').delete('session-moved-owner')
    f.workspaceMembers.get('ws-main2').add('session-moved-owner')
    f.store.replaceOwnerSession({ spaceId: f.spaceId, workspaceId: 'ws-main2', expectedSessionId: 'session-owner-b', sessionId: 'session-moved-owner' })
    f.emit('session-manager', 'assistant/message', { message: { content: [{ type: 'text', text: adjudicationText('exchange-dispute', {
      adjudicationId: 'adj-exchange-dispute', decision: 'accepted', basis: '依据公共契约及其兼容承诺，批准订单响应 v2 的整数金额约定；不改变原工单授权范围。',
      evidence: [{ command: 'git show dev:docs/public-api.md', exitCode: 0, summary: '核对公开契约与兼容性条款' }],
    }) }] } })
    await waitFor('manager adjudication settled and notified', () => {
      const current = f.service.getStatus(f.spaceId)
      const ex = current.exchanges.find(item => item.exchangeId === 'exchange-dispute')
      return ex?.status === 'adjudicated' && ex.adjudication?.deliveries?.filter(item => item.delivered).length === 2
    })
    status = f.service.getStatus(f.spaceId)
    record = status.exchanges.find(item => item.exchangeId === 'exchange-dispute')
    assert.equal(record.contract.status, 'accepted')
    assert.equal(record.contract.resolvedBy, 'session-manager')
    assert.equal(record.dispute.status, 'resolved-manager')
    assert.equal(record.dispute.resolution.decision, 'accepted')
    assert.equal(record.dispute.resolution.basis.includes('批准订单响应 v2'), true)
    assert.equal(record.dispute.resolution.evidence[0].exitCode, 0)
    assert.equal(record.dispute.positions.responder.verdict, 'rejected')
    assert.equal(record.dispute.positions.responder.evidence[0].exitCode, 1)
    assert.equal(status.replies.find(item => item.exchangeId === 'exchange-dispute').verdict, 'rejected')
    assert.ok(status.adjudications.some(item => item.adjudicationId === 'adj-exchange-dispute' && item.status === 'resolved'))
    assert.equal(status.escalations.some(item => item.exchangeId === 'exchange-dispute' && item.disposition === 'user'), false)
    const originNotice = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-adjudication:exchange-dispute:origin')
    const targetNotice = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-adjudication:exchange-dispute:target')
    assert.equal(originNotice.request.sessionId, 'session-owner')
    assert.equal(targetNotice.request.sessionId, 'session-moved-owner')
    assert.match(originNotice.request.content[0].text, /^\[HIVE-EXCHANGE-ADJUDICATION-RESULT\] /)
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-contract-change-rejected' && item.detail.exchangeId === 'exchange-dispute'))
    assert.ok(intake.activity.some(item => item.type === 'exchange-contract-change-accepted' && item.detail.exchangeId === 'exchange-dispute' && item.detail.resolvedBy === 'session-manager'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a manager may refer a contract dispute to the user and the user escalation is recorded without resolving the contract', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-user-referral', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对公共契约金额单位。',
      contractChange: { field: 'orders response total', from: 'string', to: 'decimal-string', contractRef: 'docs/public-api.md#orders', reason: '兼容多币种' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-user-referral', {
      answer: '拒绝：涉及对外公开契约版本策略。', verdict: 'rejected', contractStatus: 'rejected', contractRef: 'docs/public-api.md#orders',
      evidence: [{ command: 'node scripts/check-contract.mjs orders', exitCode: 1, summary: '公开字段类型不一致' }],
    }) }] } })
    await waitFor('referral dispute escalated to manager', () => f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-manager' && call.request.requestId === 'hive:exchange-escalate:exchange-user-referral'))
    f.emit('session-manager', 'assistant/message', { message: { content: [{ type: 'text', text: adjudicationText('exchange-user-referral', {
      adjudicationId: 'adj-exchange-user-referral', decision: 'escalate-user', basis: '涉及公共契约版本与业务取舍，超出主管授权，交用户决定。',
      evidence: [{ command: 'rg "version" docs/public-api.md', exitCode: 0, summary: '版本策略属于业务决定' }],
    }) }] } })
    await waitFor('user escalation recorded', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-user-referral' && item.dispute?.status === 'awaiting-user'))
    const status = f.service.getStatus(f.spaceId)
    const record = status.exchanges.find(item => item.exchangeId === 'exchange-user-referral')
    assert.equal(record.contract.status, 'rejected')
    assert.equal(record.dispute.status, 'awaiting-user')
    assert.equal(record.escalation.disposition, 'user')
    assert.equal(record.escalation.targetRole, 'user')
    assert.equal(record.escalation.status, 'awaiting-user')
    assert.equal(record.dispute.userReferral.bySessionId, 'session-manager')
    assert.equal(record.dispute.positions.responder.evidence[0].exitCode, 1)
    const userEscalation = status.escalations.find(item => item.exchangeId === 'exchange-user-referral' && item.disposition === 'user')
    assert.equal(userEscalation.reason, 'manager-referred-to-user')
    assert.equal(userEscalation.targetSessionId, null)
    assert.equal(status.adjudications.some(item => item.adjudicationId === 'adj-exchange-user-referral' && item.status === 'referred-to-user'), true)
    const intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-user-decision-required' && item.detail.exchangeId === 'exchange-user-referral'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('contract proposals or replies beyond manager authority go directly to the user and never ask the manager to rule', async () => {
  const f = setup(true)
  try {
    bindSecondRepo(f)
    const beyond = await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-beyond-proposal', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '需要改变原需求验收范围的公共契约调整。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', reason: '改变验收范围', changesRequirements: true },
    })
    assert.equal(beyond.escalated, true)
    assert.equal(beyond.delivered, false)
    assert.equal(beyond.escalationReason, 'beyond-manager-authority')
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exchange-beyond-proposal'), false)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-escalate:exchange-beyond-proposal'), false)
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-manager' && call.request.requestId.includes('exchange-beyond-proposal')), false)
    let status = f.service.getStatus(f.spaceId)
    let record = status.exchanges.find(item => item.exchangeId === 'exchange-beyond-proposal')
    assert.equal(record.contract.status, 'pending')
    assert.equal(record.escalation.disposition, 'user')
    assert.equal(record.escalation.targetRole, 'user')
    let userEscalation = status.escalations.find(item => item.exchangeId === 'exchange-beyond-proposal')
    assert.equal(userEscalation.disposition, 'user')
    assert.equal(userEscalation.status, 'awaiting-user')
    assert.equal(userEscalation.reason, 'beyond-manager-authority')
    let intake = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 34 })
    assert.ok(intake.activity.some(item => item.type === 'exchange-user-decision-required' && item.detail.exchangeId === 'exchange-beyond-proposal'))

    await f.service.submitExchange({
      spaceId: f.spaceId, exchangeId: 'exchange-beyond-reply', fromSessionId: 'session-owner', target: 'owner',
      repository: REPO2_KEY, ticket: 'acme-org/service#34', kind: 'contract-change', message: '请核对公共契约。',
      contractChange: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders' },
    })
    f.emit('session-owner-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exchange-beyond-reply', {
      answer: '拒绝：是否更改对外金额格式需要用户决定。', verdict: 'rejected', contractStatus: 'rejected', contractRef: 'docs/public-api.md#orders', requiresUserDecision: true,
      evidence: [{ command: 'node scripts/check-contract.mjs orders', exitCode: 1, summary: '公开字段类型不一致' }],
    }) }] } })
    await waitFor('reply beyond authority referred to user', () => f.service.getStatus(f.spaceId).exchanges.some(item => item.exchangeId === 'exchange-beyond-reply' && item.dispute?.status === 'awaiting-user'))
    assert.equal(f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-manager' && call.request.requestId.includes('exchange-beyond-reply')), false)
    status = f.service.getStatus(f.spaceId)
    record = status.exchanges.find(item => item.exchangeId === 'exchange-beyond-reply')
    assert.equal(record.dispute.status, 'awaiting-user')
    assert.equal(record.dispute.positions.responder.requiresUserDecision, true)
    assert.equal(record.dispute.positions.responder.evidence[0].exitCode, 1)
    assert.equal(record.escalation.disposition, 'user')
    userEscalation = status.escalations.find(item => item.exchangeId === 'exchange-beyond-reply' && item.disposition === 'user')
    assert.equal(userEscalation.reason, 'beyond-manager-authority')
    assert.ok(f.calls.some(call => call.type === 'prompt' && call.request.sessionId === 'session-owner' && call.request.requestId === 'hive:exchange-reply:exchange-beyond-reply'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})
