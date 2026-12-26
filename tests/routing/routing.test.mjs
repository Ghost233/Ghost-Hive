import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openOwnerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/owner/handover-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createConsultService, assertOwnerConfigSource } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { describeSessionRoles, assertActiveRoleSession, resolveExchangeOriginSession, ticketRef, currentManagerSessionId, resolveCurrentRoleSession } from '../../plugin/dsh-ghost-hive/lib/routing/index.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const flush = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
const issueRef = number => ({ repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number })

function setup({ shareSession = true, multiWorktree = false, takeOver = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-routing-'))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Routing Space' })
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
  const ownerHandoverStore = openOwnerHandoverStore(path.join(root, 'owner-handover.json'))
  ownerHandoverStore.ensureBaseline({ spaceId: space.id, workspaceId: 'ws-main', sessionId: 'old-owner', permissionPreset: 'read-only' })
  store.setOwnerSession({ spaceId: space.id, sessionId: 'old-owner', workspaceId: 'ws-main' })
  const managerHandoverStore = openManagerHandoverStore(path.join(root, 'manager-handover.json'))
  managerHandoverStore.ensureBaseline({ spaceId: space.id, sessionId: 'old-manager' })
  store.setManagerSession({ spaceId: space.id, sessionId: 'old-manager' })

  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const worktreeA = path.join(root, 'worktrees/a')
  const worktreeB = path.join(root, 'worktrees/b')
  fs.mkdirSync(worktreeA, { recursive: true })
  fs.mkdirSync(worktreeB, { recursive: true })

  function registerExecutor({ number, sessionId, worktreePath, branch, workspaceId }) {
    const intake = issueRef(number)
    const issueKey = `${REPO_KEY}#${number}`
    const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId }]
      next.worktreePath = worktreePath
      next.branch = branch
      next.status = 'settled'
    })
    return executionStore.getByIssue(REPO_KEY, number)
  }
  const oldB = shareSession || multiWorktree ? 'old-exec' : 'exec-b'
  const execA = registerExecutor({ number: 34, sessionId: 'old-exec', worktreePath: worktreeA, branch: 'issue/34', workspaceId: 'ws-wt-a' })
  const bSameWorktree = shareSession && !multiWorktree
  const execB = registerExecutor({ number: 35, sessionId: oldB, worktreePath: bSameWorktree ? worktreeA : worktreeB, branch: 'issue/35', workspaceId: bSameWorktree ? 'ws-wt-a' : 'ws-wt-b' })
  if (takeOver) {
    for (const number of [34, 35]) {
      intakeStore.takeOver({
        space, ref: issueRef(number), sessionId: 'old-manager', startRequested: true,
        issue: { url: `https://github.com/${OWNER}/${REPO}/issues/${number}`, title: `Ticket ${number}`, state: 'OPEN', labels: [], bodyExcerpt: 'routing', bodyTruncated: false, updatedAt: new Date().toISOString() },
      })
    }
  }

  const workspaceMembers = new Map([
    ['ws-main', new Set(['old-owner', 'new-owner', 'old-manager', 'new-manager', 'requester', ...(multiWorktree ? ['old-exec'] : [])])],
    ['ws-wt-a', new Set(['old-exec', 'new-exec-a'])],
    ['ws-wt-b', new Set([oldB])],
  ])
  const workspacePaths = new Map([['ws-main', mainPath], ['ws-wt-a', worktreeA], ['ws-wt-b', worktreeB]])
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  for (const id of ['old-owner', 'new-owner', 'old-manager', 'new-manager', 'requester', 'old-exec', 'exec-b', 'new-exec-a']) {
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
      async create({ workspaceId }) { calls.push({ type: 'create', workspaceId }); return { sessionId: `created-${workspaceId}` } },
      async rename(input) { calls.push({ type: 'rename', ...input }) },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) }, current() { return 'read-only' } },
    on(name, fn) { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } else if (name === 'agent/pre-step') { ctx._preStep = fn } },
  }
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  const stateDir = path.join(root, 'state')
  const exchange = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore })
  const consult = createConsultService({
    ctx, store, stateDir, ownerHandoverStore, managerHandoverStore, intakeStore, executionStore,
    assertCoordinator: (spaceId, sessionId) => store.getSpace(spaceId)?.managerSessionId === sessionId || intakeStore.listTakeovers().some(record => record.spaceId === spaceId && record.mainSessionId === sessionId),
  })
  const replyText = (exchangeId, extra = {}) => `HIVE-EXCHANGE-REPLY ${JSON.stringify({ exchangeId, answer: `answer-${exchangeId}`, verdict: 'accepted', ...extra })}`
  return { root, store, spaceId: space.id, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore, exchange, consult, calls, events, agents, ctx, emit, replyText, issueRef, flush }
}

function managerHandover(f) {
  const pending = f.managerHandoverStore.begin({ spaceId: f.spaceId, fromSessionId: 'old-manager', targetSessionId: 'new-manager' })
  f.managerHandoverStore.commit({ spaceId: f.spaceId, id: pending.id, sync: 'complete' })
  f.store.replaceManagerSession({ spaceId: f.spaceId, sessionId: 'new-manager', expectedSessionId: 'old-manager' })
  f.intakeStore.reassignMainSession({ spaceId: f.spaceId, fromSessionId: 'old-manager', toSessionId: 'new-manager' })
}

function ownerHandover(f) {
  const pending = f.ownerHandoverStore.begin({ spaceId: f.spaceId, workspaceId: 'ws-main', fromSessionId: 'old-owner', targetSessionId: 'new-owner' })
  f.ownerHandoverStore.commit({ spaceId: f.spaceId, workspaceId: 'ws-main', id: pending.id, sync: 'complete' })
  f.store.replaceOwnerSession({ spaceId: f.spaceId, workspaceId: 'ws-main', sessionId: 'new-owner', expectedSessionId: 'old-owner' })
}

function transferA(f) {
  return f.executionStore.transferExecutor({
    id: f.executionStore.getByIssue(REPO_KEY, 34).id, fromSessionId: 'old-exec', toSessionId: 'new-exec-a',
    handover: { id: 'handover-34-1', kind: 'user-designated', deliveryId: 'hive-handover-34-1', fromSessionId: 'old-exec', toSessionId: 'new-exec-a', reason: 'routing test' },
    workspaceId: 'ws-wt-a',
  })
}

const promptsTo = (f, sessionId) => f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === sessionId)

test('manager handover: new business by ticket/repo reaches current manager and retired manager is refused', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const historical = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧主管历史' }] } } }
  f.events.get('old-manager').push({ seq: 1, ...historical })
  managerHandover(f)
  assert.deepEqual(describeSessionRoles({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, managerHandoverStore: f.managerHandoverStore, space: f.store.getSpace(f.spaceId), sessionId: 'old-manager' }).current, [])
  assert.throws(() => assertActiveRoleSession({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, managerHandoverStore: f.managerHandoverStore, space: f.store.getSpace(f.spaceId), sessionId: 'old-manager' }), { code: 'ROLE_RETIRED' })

  const oldManagerSend = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'old-manager-send', fromSessionId: 'old-manager', target: 'old-exec', ticket: `${OWNER}/${REPO}#34`, message: '旧主管仍以主管身份发新请求' })
    .then(() => null, error => error)
  assert.equal(oldManagerSend?.code, 'ROLE_RETIRED')
  assert.equal(promptsTo(f, 'old-exec').length, 0)

  // Escalation is a new manager business message keyed by ticket; it must hit the new manager only.
  const sent = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'esc-to-manager', fromSessionId: 'old-exec', target: 'owner', ticket: `${OWNER}/${REPO}#34`, message: '越过负责人范围', requestedWrites: [path.join(f.root, 'outside.txt')] })
  assert.equal(sent.escalated, true)
  assert.equal(promptsTo(f, 'new-manager').length, 1)
  assert.equal(promptsTo(f, 'old-manager').length, 0)
  assert.equal(promptsTo(f, 'new-manager')[0].request.requestId, 'hive:exchange-escalate:esc-to-manager')
  assert.equal(promptsTo(f, 'old-owner').length, 0, '升级请求不再直投原负责人')
  assert.equal(f.events.get('old-manager').length, 1, '旧会话历史保留')
})

test('owner handover: repository address and replies route to new owner; old owner is refused for new requests', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  // A pending exchange addressed to old owner is observed before handover to test stale target/reply refusal.
  const before = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'before-owner-handover', fromSessionId: 'old-exec', target: `${OWNER}/${REPO}`, ticket: `${OWNER}/${REPO}#34`, message: '交接前请求' })
  assert.equal(before.delivered, true)
  assert.equal(promptsTo(f, 'old-owner').length, 1)
  const oldOwnerEvents = f.events.get('old-owner').length
  ownerHandover(f)

  // Old target session replying after retirement must not reach the origin as if still owner.
  const oldReply = JSON.stringify({ exchangeId: 'before-owner-handover', answer: '旧负责人越权答复', verdict: 'accepted' })
  f.emit('old-owner', 'assistant/message', { message: { content: [{ type: 'text', text: `HIVE-EXCHANGE-REPLY ${oldReply}` }] } })
  await flush(60)
  assert.equal(promptsTo(f, 'old-exec').length, 0, '旧负责人无权答复交接后的请求')

  // Repository address resolves to the current owner.
  const byRepo = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'after-owner-handover', fromSessionId: 'old-exec', target: `${OWNER}/${REPO}`, ticket: `${OWNER}/${REPO}#34`, message: '交接后按仓库寻址' })
  assert.equal(byRepo.delivered, true)
  assert.equal(promptsTo(f, 'new-owner').length, 1)
  assert.equal(promptsTo(f, 'old-owner').length, 1, '旧负责人不再收到新请求，仅保留交接前那条历史')
  assert.equal(f.events.get('old-owner').length, oldOwnerEvents + 1, '旧负责人历史不被删除（仅追加自己错误答复的助手事件）')

  // Old owner acting as owner with ticket is refused as retired role.
  const oldOwnerSend = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'old-owner-send', fromSessionId: 'old-owner', target: 'old-exec', ticket: `${OWNER}/${REPO}#34`, message: '旧负责人仍以负责人身份发新请求' })
    .then(() => null, error => error)
  assert.equal(oldOwnerSend?.code, 'ROLE_RETIRED')
  await assert.rejects(() => assertOwnerConfigSource({ ctx: f.ctx, store: f.store, space: f.store.getSpace(f.spaceId), fromSessionId: 'old-owner', ownerHandoverStore: f.ownerHandoverStore }), { code: 'ROLE_RETIRED' })

  // Consult by repository selects the current owner, never the retired one.
  const consult = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'requester', question: '交接后按仓库咨询' })
  assert.equal(consult.ownerSessionId, 'new-owner')
  assert.equal(promptsTo(f, 'new-owner').length, 2)
  assert.equal(promptsTo(f, 'old-owner').length, 1)
})

test('consult reply to a handed-over manager origin reroutes to the current manager', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const asked = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-manager', coordinator: true, ticket: `${OWNER}/${REPO}#34`, question: '交接前发起，交接后答复' })
  assert.equal(asked.accepted, true)
  managerHandover(f)
  const reply = JSON.stringify({ consultId: asked.consultId, answer: '交接后的答复' })
  f.emit('old-owner', 'assistant/message', { message: { content: [{ type: 'text', text: `HIVE-REPLY ${reply}` }] } })
  await flush(80)
  assert.equal(promptsTo(f, 'new-manager').filter(call => call.request.requestId === `hive:reply:${asked.consultId}`).length, 1)
  assert.equal(promptsTo(f, 'old-manager').filter(call => call.request.requestId?.startsWith('hive:reply:')).length, 0)
})

test('same session owns A and B: only A transfers; interleaved requests and replies never cross tickets', async t => {
  const f = setup({ shareSession: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  transferA(f)
  const a = f.executionStore.getByIssue(REPO_KEY, 34)
  const b = f.executionStore.getByIssue(REPO_KEY, 35)
  assert.equal(a.sessionId, 'new-exec-a')
  assert.equal(b.sessionId, 'old-exec')
  assert.deepEqual(b.handovers ?? [], [], '未转交的 B 不得记录交接')
  const roles = describeSessionRoles({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, space: f.store.getSpace(f.spaceId), sessionId: 'old-exec' })
  assert.deepEqual(roles.current.map(item => item.ticket).sort(), [`${OWNER}/${REPO}#35`])
  assert.deepEqual(roles.retired.map(item => item.ticket), [`${OWNER}/${REPO}#34`])

  // Same session can still send for B, including by explicit B ticket; A ticket is refused.
  const bSelf = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'b-from-old-exec', fromSessionId: 'old-exec', target: 'owner', ticket: `${OWNER}/${REPO}#35`, message: 'B 仍在原会话' })
  assert.equal(bSelf.delivered, true)
  const aWrong = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'a-from-old-exec', fromSessionId: 'old-exec', target: 'owner', ticket: `${OWNER}/${REPO}#34`, message: '旧执行者冒充 A' })
    .then(() => null, error => error)
  assert.equal(aWrong?.code, 'TICKET_MISMATCH')

  // Interleave new business requests by full ticket reference with a current manager origin.
  managerHandover(f)
  ownerHandover(f)
  const aReq = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'req-a', fromSessionId: 'new-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, message: 'A 新请求' })
  const bReq = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'req-b', fromSessionId: 'new-manager', target: `${OWNER}/${REPO}#35`, ticket: `${OWNER}/${REPO}#35`, message: 'B 新请求' })
  assert.equal(aReq.delivered, true)
  assert.equal(bReq.delivered, true)
  const aPrompt = promptsTo(f, 'new-exec-a').find(call => call.request.requestId === 'hive:exchange:req-a')
  const bPrompt = promptsTo(f, 'old-exec').find(call => call.request.requestId === 'hive:exchange:req-b')
  assert.ok(aPrompt, 'A 请求发给新执行者')
  assert.ok(bPrompt, 'B 请求仍发给原会话')
  assert.equal(promptsTo(f, 'old-exec').some(call => call.request.requestId === 'hive:exchange:req-a'), false, 'B 原会话不得收到 A 请求')
  assert.equal(promptsTo(f, 'new-exec-a').some(call => call.request.requestId === 'hive:exchange:req-b'), false, 'A 新任不得收到 B 请求')

  // Replies route by exchange id and ticket independently.
  f.emit('new-exec-a', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('req-a') }] } })
  f.emit('old-exec', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('req-b') }] } })
  await flush(80)
  const replies = promptsTo(f, 'new-manager').filter(call => call.request.requestId?.startsWith('hive:exchange-reply:'))
  assert.equal(replies.length, 2)
  assert.deepEqual(replies.map(call => JSON.parse(call.request.content[0].text.slice('[HIVE-EXCHANGE-REPLY] '.length)).ticket).sort(), [`${OWNER}/${REPO}#34`, `${OWNER}/${REPO}#35`])

  // Origin resolver follows the current session of each ticket independently.
  assert.equal(resolveExchangeOriginSession({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, space: f.store.getSpace(f.spaceId), exchange: { originKind: 'executor', originTicket: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, originSessionId: 'old-exec' } }), 'new-exec-a')
  assert.equal(resolveExchangeOriginSession({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, space: f.store.getSpace(f.spaceId), exchange: { originKind: 'executor', originTicket: `${OWNER}/${REPO}#35`, ticket: `${OWNER}/${REPO}#35`, originSessionId: 'old-exec' } }), 'old-exec')
  assert.equal(f.executionStore.getByIssue(REPO_KEY, 34).sessionId, 'new-exec-a')
})

test('A-only retired executor session is refused for new business requests', async t => {
  const f = setup({ shareSession: false })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  transferA(f)
  assert.throws(() => assertActiveRoleSession({ store: f.store, executionStore: f.executionStore, intakeStore: f.intakeStore, space: f.store.getSpace(f.spaceId), sessionId: 'old-exec' }), { code: 'ROLE_RETIRED' })
  const denied = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'retired-exec-send', fromSessionId: 'old-exec', target: 'old-owner', message: '旧执行者发新业务请求' })
    .then(() => null, error => error)
  assert.equal(denied?.code, 'ROLE_RETIRED')
  assert.equal(promptsTo(f, 'old-owner').length, 0)
  const consultDenied = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-exec', question: '旧执行者发起普通咨询' })
    .then(() => null, error => error)
  assert.equal(consultDenied?.code, 'ROLE_RETIRED')
})

test('repair #1a: consult records executor role from input.ticket when one session holds A and B', async t => {
  const f = setup({ multiWorktree: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const asked = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-exec', ticket: `${OWNER}/${REPO}#35`, question: 'B 的咨询' })
  assert.equal(asked.accepted, true)
  const stored = f.consult.getStatus(f.spaceId).consults.find(item => item.consultId === asked.consultId)
  assert.equal(stored.fromRole.kind, 'executor')
  assert.equal(stored.fromRole.ticket, `${OWNER}/${REPO}#35`, 'fromRole 必须匹配 input.ticket 的 B，而不是首条 A')
  transferA(f)
  const reply = JSON.stringify({ consultId: asked.consultId, answer: 'B 答复' })
  f.emit('old-owner', 'assistant/message', { message: { content: [{ type: 'text', text: `HIVE-REPLY ${reply}` }] } })
  await flush(80)
  assert.equal(promptsTo(f, 'old-exec').filter(call => call.request.requestId === `hive:reply:${asked.consultId}`).length, 1)
  assert.equal(promptsTo(f, 'new-exec-a').filter(call => call.request.requestId === `hive:reply:${asked.consultId}`).length, 0)
  // Still-current B role remains allowed to consult.
  const bAgain = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-exec', ticket: `${OWNER}/${REPO}#35`, question: '转交 A 后继续咨询 B' })
  assert.equal(bAgain.accepted, true)
})

test('repair #1b/#1c: shared session with independent worktrees routes B correctly and refuses retired A by session id', async t => {
  const f = setup({ multiWorktree: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  // Before transfer: same session holds A and B; sourceInfo must pick B from input.ticket.
  const before = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'b-before-transfer', fromSessionId: 'old-exec', target: 'owner', ticket: `${OWNER}/${REPO}#35`, message: 'B 转交前交流' })
  assert.equal(before.delivered, true)
  const beforePrompt = promptsTo(f, 'old-owner').find(call => call.request.requestId === 'hive:exchange:b-before-transfer')
  assert.ok(beforePrompt)
  assert.equal(JSON.parse(beforePrompt.request.content[0].text.slice('[HIVE-EXCHANGE-REQUEST] '.length)).ticket, `${OWNER}/${REPO}#35`)
  transferA(f)
  managerHandover(f)
  // B's independent worktree/workspace must be found even though old-exec is also registered in ws-wt-a.
  const bReq = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'b-after-transfer', fromSessionId: 'new-manager', target: `${OWNER}/${REPO}#35`, ticket: `${OWNER}/${REPO}#35`, message: 'B 仍由原会话处理' })
  assert.equal(bReq.delivered, true)
  assert.ok(promptsTo(f, 'old-exec').find(call => call.request.requestId === 'hive:exchange:b-after-transfer'))
  const aReq = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'a-after-transfer', fromSessionId: 'new-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, message: 'A 由新执行者处理' })
  assert.equal(aReq.delivered, true)
  assert.ok(promptsTo(f, 'new-exec-a').find(call => call.request.requestId === 'hive:exchange:a-after-transfer'))
  // Addressing old-exec by session id with retired A ticket must never deliver A to the remaining B session.
  const wrong = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'a-misaddressed-old-session', fromSessionId: 'new-manager', target: 'old-exec', ticket: `${OWNER}/${REPO}#34`, message: '不能把 A 投给旧会话' })
    .then(() => null, error => error)
  assert.equal(wrong?.code, 'TARGET_ROLE_RETIRED')
  assert.equal(promptsTo(f, 'old-exec').some(call => call.request.requestId === 'hive:exchange:a-misaddressed-old-session'), false)
  // Explicit old-exec + B ticket still works and stays separate from A.
  const bExplicit = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'b-explicit-session', fromSessionId: 'new-manager', target: 'old-exec', ticket: `${OWNER}/${REPO}#35`, message: 'B 明确寻址旧会话' })
  assert.equal(bExplicit.delivered, true)
  assert.ok(promptsTo(f, 'old-exec').find(call => call.request.requestId === 'hive:exchange:b-explicit-session'))
})

test('repair #2: manager address, escalation to space.managerSessionId without intake, retired manager refused', async t => {
  const f = setup({ takeOver: false })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const pending = f.managerHandoverStore.begin({ spaceId: f.spaceId, fromSessionId: 'old-manager', targetSessionId: 'new-manager' })
  f.managerHandoverStore.commit({ spaceId: f.spaceId, id: pending.id, sync: 'complete' })
  f.store.replaceManagerSession({ spaceId: f.spaceId, sessionId: 'new-manager', expectedSessionId: 'old-manager' })
  for (const [id, target] of [['to-manager-alias', 'manager'], ['to-space-manager', 'space-manager'], ['to-manager-session', 'new-manager']]) {
    const sent = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: id, fromSessionId: 'old-exec', target, ticket: `${OWNER}/${REPO}#34`, message: `寻址主管 ${target}` })
    assert.equal(sent.delivered, true, `${target} 应投递给当前主管`)
    assert.ok(promptsTo(f, 'new-manager').find(call => call.request.requestId === `hive:exchange:${id}`))
  }
  assert.equal(promptsTo(f, 'old-manager').length, 0)
  const oldBySession = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'to-old-manager', fromSessionId: 'old-exec', target: 'old-manager', ticket: `${OWNER}/${REPO}#34`, message: '旧主管' })
    .then(() => null, error => error)
  assert.equal(oldBySession?.code, 'TARGET_ROLE_RETIRED')
  // No intake mainSessionId exists at all; escalation must still reach space.managerSessionId.
  const esc = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'esc-no-intake', fromSessionId: 'old-exec', target: 'owner', ticket: `${OWNER}/${REPO}#34`, message: '升级到空间现任主管', requestedWrites: [path.join(f.root, 'outside.txt')] })
  assert.equal(esc.escalated, true)
  assert.equal(esc.escalationDelivered, true)
  assert.ok(promptsTo(f, 'new-manager').find(call => call.request.requestId === 'hive:exchange-escalate:esc-no-intake'))
  assert.equal(promptsTo(f, 'old-manager').length, 0)
})

test('repair #3: retired manager and owner cannot submit ordinary non-coordinator consult', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const historical = { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '历史保留' }] } } }
  f.events.get('old-manager').push(historical)
  f.events.get('old-owner').push(historical)
  managerHandover(f)
  ownerHandover(f)
  const oldMgr = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-manager', question: '旧主管普通咨询' })
    .then(() => null, error => error)
  assert.equal(oldMgr?.code, 'ROLE_RETIRED')
  const oldOwner = await f.consult.submitConsultation({ spaceId: f.spaceId, fromSessionId: 'old-owner', question: '旧负责人普通咨询' })
    .then(() => null, error => error)
  assert.equal(oldOwner?.code, 'ROLE_RETIRED')
  assert.equal(f.consult.getStatus(f.spaceId).consults.length, 0, '拒绝必须零写入')
  assert.equal(promptsTo(f, 'new-owner').length, 0, '拒绝必须零投递')
  assert.equal(promptsTo(f, 'old-owner').length, 0)
  assert.equal(f.events.get('old-manager')[0].data.message.content[0].text, '历史保留')
  assert.equal(f.events.get('old-owner')[0].data.message.content[0].text, '历史保留')
})

test('repair #4: canonical host/owner/repo#N and GitHub issue URL addressing with host validation', async t => {
  assert.deepEqual(ticketRef('github.com/acme/alpha#34'), { host: 'github.com', owner: 'acme', repo: 'alpha', number: 34, text: 'github.com/acme/alpha#34' })
  assert.deepEqual(ticketRef('https://github.com/acme/alpha/issues/34'), { host: 'github.com', owner: 'acme', repo: 'alpha', number: 34, text: 'github.com/acme/alpha#34' })
  const f = setup({ multiWorktree: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  transferA(f)
  managerHandover(f)
  assert.equal(currentManagerSessionId({ store: f.store, intakeStore: f.intakeStore, space: f.store.getSpace(f.spaceId), ticket: `github.com/${OWNER}/${REPO}#34` }), 'new-manager')
  assert.equal(resolveCurrentRoleSession({ store: f.store, executionStore: f.executionStore, space: f.store.getSpace(f.spaceId), role: 'executor', ticket: `github.com/${OWNER}/${REPO}#34` }), 'new-exec-a')
  const canonical = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'canonical-a', fromSessionId: 'new-manager', target: `github.com/${OWNER}/${REPO}#34`, ticket: `github.com/${OWNER}/${REPO}#34`, message: '规范键寻址 A' })
  assert.equal(canonical.delivered, true)
  assert.ok(promptsTo(f, 'new-exec-a').find(call => call.request.requestId === 'hive:exchange:canonical-a'))
  const byUrl = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'url-b', fromSessionId: 'new-manager', target: `https://github.com/${OWNER}/${REPO}/issues/35`, ticket: `https://github.com/${OWNER}/${REPO}/issues/35`, message: 'Issue URL 寻址 B' })
  assert.equal(byUrl.delivered, true)
  assert.ok(promptsTo(f, 'old-exec').find(call => call.request.requestId === 'hive:exchange:url-b'))
  const wrongHost = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'wrong-host', fromSessionId: 'new-manager', target: `gitlab.com/${OWNER}/${REPO}#34`, ticket: `gitlab.com/${OWNER}/${REPO}#34`, message: '错误 host' })
    .then(() => null, error => error)
  assert.equal(wrongHost?.code, 'TICKET_NOT_TAKEN_OVER')
  assert.equal(promptsTo(f, 'new-exec-a').some(call => call.request.requestId === 'hive:exchange:wrong-host'), false)
  const wrongTargetHost = await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'wrong-target-host', fromSessionId: 'new-manager', target: `gitlab.com/${OWNER}/${REPO}#34`, ticket: `github.com/${OWNER}/${REPO}#34`, message: '错误目标 host' })
    .then(() => null, error => error)
  assert.equal(wrongTargetHost?.code, 'TARGET_NOT_FOUND')
  assert.equal(promptsTo(f, 'new-exec-a').some(call => call.request.requestId === 'hive:exchange:wrong-target-host'), false)
})
