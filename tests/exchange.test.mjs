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

function setup() {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Exchange Space' })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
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
  return { root, store, spaceId: space.id, executionStore, intakeStore, execA, execB, calls, events, agents, workspaceMembers, emit, service, replyText, stateDir, ctx }
}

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
    assert.deepEqual(f.calls.filter(call => call.type === 'preset'), [])
    assert.equal(JSON.stringify({ space: f.store.getSpace(f.spaceId), record: f.execB }), before)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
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
    f.store.enableHomeRepo({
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
