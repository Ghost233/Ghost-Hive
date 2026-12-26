import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'

const OWNER = 'acme-org'
const REPO = 'service'
const HOST = 'github.com'
const REPO_KEY = HOST + '/' + OWNER + '/' + REPO

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-170-')) }
function flush(ms = 20) { return new Promise(resolve => setTimeout(resolve, ms)) }
async function waitFor(label, check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await flush()
  }
  throw new Error('timed out: ' + label)
}

function setup({ multi = false, withConsult = true, ownerHasSession = true, assertSpaceActive = null } = {}) {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Ticket Exchange', multiRepoMode: multi })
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
    workspace: { id: 'ws-main', title: REPO, path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: HOST, owner: OWNER, repo: REPO },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: HOST },
    },
  })
  if (ownerHasSession) store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })

  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const workspaceMembers = new Map()
  const workspacePaths = new Map([['ws-main', mainPath]])
  const listeners = []
  let seq = 0

  function ensureSession(id, workspaceId, directory) {
    if (!events.has(id)) {
      events.set(id, [])
      agents.set(id, { id, status: 'idle', injected: [], inject() {} })
      liveSessions.set(id, { id, snapshotEvents() { return events.get(id) ?? [] } })
    }
    if (!workspaceMembers.has(workspaceId)) workspaceMembers.set(workspaceId, new Set())
    workspaceMembers.get(workspaceId).add(id)
    if (directory) workspacePaths.set(workspaceId, directory)
  }
  ensureSession('session-owner', 'ws-main', mainPath)
  ensureSession('session-manager', 'ws-main', mainPath)

  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const members = workspaceMembers.get(id); return members ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...members] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      promptHook: null,
      async prompt(request, signal) {
        calls.push({ type: 'prompt', request: structuredClone(request) })
        if (this.promptHook) {
          const custom = await this.promptHook(request, signal)
          if (custom) return custom
        }
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, message: request.content[0] })
        return { accepted: true }
      },
      async create({ workspaceId }) {
        const sessionId = 'session-created-' + (calls.filter(c => c.type === 'create').length + 1)
        calls.push({ type: 'create', workspaceId, sessionId })
        ensureSession(sessionId, workspaceId, workspacePaths.get(workspaceId))
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }) },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async cancel(sessionId) { calls.push({ type: 'cancel', sessionId }) },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(id) { return agents.get(id) } },
    sessions: { get(id) { return liveSessions.get(id) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') return dispose },
    on(name, fn) { if (name === 'session/event') listeners.push(fn); return () => {} },
  }

  function emit(sessionId, type, data) {
    const event = { seq: ++seq, type, data }
    if (!events.has(sessionId)) events.set(sessionId, [])
    events.get(sessionId).push(event)
    for (const fn of listeners) fn({ id: sessionId }, event)
  }

  function addExecution({ number, sessionId, directory, workspaceId, status = 'active', seatReason = null }) {
    fs.mkdirSync(directory, { recursive: true })
    const wtId = 'ws-wt-' + number
    workspacePaths.set(wtId, directory)
    const intake = { repoKey: REPO_KEY, host: HOST, owner: OWNER, repo: REPO, number }
    const issueKey = REPO_KEY + '#' + number
    const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-' + number, status: 'granted', spaceId: space.id, issueKey } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: workspaceId ?? wtId }]
      next.worktreePath = directory
      next.branch = 'issue/' + number
      next.status = status
    })
    if (sessionId) ensureSession(sessionId, workspaceId ?? wtId, directory)
    if (seatReason) {
      executionStore.releaseSeat(record.id, { reason: seatReason })
      executionStore.update(record.id, next => { next.status = seatReason.startsWith('settled:') ? 'settled' : 'waiting-verification' })
    }
    return executionStore.getById(record.id)
  }

  function moveSessionToWorkspace(sessionId, fromWorkspaceId, toWorkspaceId) {
    workspaceMembers.get(fromWorkspaceId)?.delete(sessionId)
    if (!workspaceMembers.has(toWorkspaceId)) workspaceMembers.set(toWorkspaceId, new Set())
    workspaceMembers.get(toWorkspaceId).add(sessionId)
  }

  const stateDir = path.join(root, 'hive-state')
  const memoryAdapter = { configured: false, async recall() { return { ok: false } }, lastStatus: {} }
  const consult = withConsult ? createConsultService({ ctx, store, stateDir: path.join(root, 'consult-state'), memoryServiceProvider: () => null, memoryAdapter, assertSpaceActive }) : null
  const exchange = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore, consult, assertSpaceActive })

  return { root, store, spaceId: space.id, space, executionStore, intakeStore, ctx, calls, events, emit, ensureSession, addExecution, moveSessionToWorkspace, workspaceMembers, workspacePaths, consult, exchange, stateDir }
}

function requestPayloads(f, sessionId, marker) {
  return f.calls
    .filter(c => c.type === 'prompt' && c.request.sessionId === sessionId && typeof c.request.content?.[0]?.text === 'string' && c.request.content[0].text.startsWith(marker + ' '))
    .map(c => ({ request: c.request, payload: JSON.parse(c.request.content[0].text.slice(marker.length + 1)) }))
}

function replyLine(exchangeId, answer, extra = {}) {
  return 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId, answer, verdict: 'accepted', ...extra })
}

test('AC1: full host/owner/repo#N and GitHub issue URL target the live ticket executor and route exact replies to the original request', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const execA = f.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f.root, 'worktrees/a') })
  const execB = f.addExecution({ number: 35, sessionId: 'session-exec-b', directory: path.join(f.root, 'worktrees/b') })
  assert.ok(execA && execB)

  const byHostRef = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-host-ref',
    target: HOST + '/' + OWNER + '/' + REPO + '#35', message: '按完整引用联调 B 接口', version: { branch: 'issue/34', commit: 'commit-a1' },
    evidence: [{ command: 'npm test', exitCode: 0, summary: 'unit pass' }], kind: 'integration',
  })
  assert.equal(byHostRef.delivered, true)
  assert.equal(byHostRef.targetKind, 'executor')
  assert.equal(byHostRef.targetSessionId, 'session-exec-b')
  const reqB = requestPayloads(f, 'session-exec-b', '[HIVE-EXCHANGE-REQUEST]')
  assert.equal(reqB.length, 1)
  assert.equal(reqB[0].payload.exchangeId, 'ex-host-ref')
  assert.equal(reqB[0].payload.version.commit, 'commit-a1')
  assert.equal(reqB[0].payload.evidence[0].command, 'npm test')

  const byUrl = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-url-ref',
    target: 'https://github.com/' + OWNER + '/' + REPO + '/issues/35', message: 'URL 引用联调', version: { branch: 'issue/34', commit: 'commit-a2' },
    evidence: [{ command: 'npm run check', exitCode: 0 }], kind: 'integration',
  })
  assert.equal(byUrl.delivered, true)
  assert.equal(byUrl.targetSessionId, 'session-exec-b')

  f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-host-ref', 'B 接口已就绪，可联调。') }] } })
  await waitFor('host ref reply routed', () => f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-host-ref')?.status === 'reply-routed')

  f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-url-ref', 'URL 联调答复。') }] } })
  await waitFor('url ref reply routed', () => f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-url-ref')?.status === 'reply-routed')

  const routedA = requestPayloads(f, 'session-exec-a', '[HIVE-EXCHANGE-REPLY]')
  assert.equal(routedA.length, 2)
  const first = routedA.find(r => r.payload.exchangeId === 'ex-host-ref')?.payload
  const second = routedA.find(r => r.payload.exchangeId === 'ex-url-ref')?.payload
  assert.ok(first && second)
  assert.equal(first.answer, 'B 接口已就绪，可联调。')
  assert.equal(first.question, '按完整引用联调 B 接口')
  assert.equal(first.originRequestId, 'hive:exchange:ex-host-ref')
  assert.equal(first.requestId, 'hive:exchange-reply:ex-host-ref')
  assert.equal(second.answer, 'URL 联调答复。')
  assert.equal(second.originRequestId, 'hive:exchange:ex-url-ref')
  assert.notEqual(routedA[0].request.requestId, routedA[1].request.requestId)
  for (const r of routedA) assert.equal(r.request.mode, 'queue')
})

test('AC1: reply envelopes naming a different ticket than the exchange are rejected as mismatches instead of misrouted', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f.root, 'worktrees/a') })
  f.addExecution({ number: 35, sessionId: 'session-exec-b', directory: path.join(f.root, 'worktrees/b') })

  await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-ticket-guard',
    target: 'acme-org/service#35', message: '核对 35 号单的联验版本', version: { commit: 'good-commit' }, kind: 'integration',
  })
  f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-ticket-guard', '冒充无关工单的答复', { ticket: 'acme-org/unrelated#99' }) }] } })
  await flush(60)
  const mid = f.exchange.getStatus(f.spaceId)
  assert.notEqual(mid.exchanges.find(e => e.exchangeId === 'ex-ticket-guard').status, 'replied')
  assert.notEqual(mid.exchanges.find(e => e.exchangeId === 'ex-ticket-guard').status, 'reply-routed')
  assert.equal(requestPayloads(f, 'session-exec-a', '[HIVE-EXCHANGE-REPLY]').length, 0)

  f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-ticket-guard', '35 号单的真实答复', { ticket: 'acme-org/service#35' }) }] } })
  await waitFor('guarded reply routed', () => f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-ticket-guard').status === 'reply-routed')
  const routed = requestPayloads(f, 'session-exec-a', '[HIVE-EXCHANGE-REPLY]')
  assert.equal(routed.length, 1)
  assert.equal(routed[0].payload.answer, '35 号单的真实答复')
})

test('AC2: unstarted, waiting-resource and completed tickets consult the target repo owner without pre-creating worktrees or executor runs, and recover via exchange retry after interruption', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f.root, 'worktrees/a') })

  // (1) never started ticket (no execution record, no intake)
  const execCountBefore = f.executionStore.list().length
  const unstarted = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-unstarted',
    target: HOST + '/' + OWNER + '/' + REPO + '#61', message: '61 未开工，想确认契约方向', version: { branch: 'issue/34', commit: 'c34' }, evidence: [{ command: 'node --test', exitCode: 0 }],
  })
  assert.equal(unstarted.delivered, true)
  assert.equal(unstarted.targetKind, 'owner')
  assert.equal(unstarted.targetSessionId, 'session-owner')
  const stUnstarted = f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-fb-unstarted')
  assert.equal(stUnstarted.targetTicket, OWNER + '/' + REPO + '#61')
  assert.equal(stUnstarted.fallbackReason, 'not-started')
  await assert.rejects(f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-unstarted',
    target: HOST + '/' + OWNER + '/' + REPO + '#99', message: '61 未开工，想确认契约方向', version: { branch: 'issue/34', commit: 'c34' }, evidence: [{ command: 'node --test', exitCode: 0 }],
  }), { code: 'EXCHANGE_CONFLICT' })

  // (2) taken over and start-requested but no seat yet -> waiting for resource
  f.intakeStore.takeOver({
    space: f.store.getSpace(f.spaceId), sessionId: 'session-manager', startRequested: true,
    ref: { key: REPO_KEY + '#62', repoKey: REPO_KEY, host: HOST, owner: OWNER, repo: REPO, number: 62 },
    issue: { url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/62', title: '62', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() },
  })
  const waiting = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-waiting', target: OWNER + '/' + REPO + '#62', message: '62 等名额期间先对齐验证方式',
  })
  assert.equal(waiting.targetKind, 'owner')
  assert.equal(waiting.targetSessionId, 'session-owner')
  assert.equal(f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-fb-waiting').fallbackReason, 'waiting-resource')

  // (3) seat released without completion (capacity / gate release) -> waiting-resource
  f.addExecution({ number: 63, sessionId: 'session-exec-63', directory: path.join(f.root, 'worktrees/63'), seatReason: 'manual-gate-latched-precheck' })
  const released = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-seat-released', target: OWNER + '/' + REPO + '#63', message: '63 暂停期间咨询负责人',
  })
  assert.equal(released.targetKind, 'owner')
  assert.equal(released.targetSessionId, 'session-owner')
  assert.equal(f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-fb-seat-released').fallbackReason, 'waiting-resource')

  // (4) completed execution -> completed fallback, including closed intake
  f.addExecution({ number: 64, sessionId: 'session-exec-64', directory: path.join(f.root, 'worktrees/64'), seatReason: 'settled:latest-root-turn-ended+no-background-activity+native-quiescence' })
  const completed = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-completed', target: 'https://github.com/' + OWNER + '/' + REPO + '/issues/64', message: '64 已完成，验收联验证据是否齐全？',
  })
  assert.equal(completed.targetKind, 'owner')
  assert.equal(completed.targetSessionId, 'session-owner')
  assert.equal(f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-fb-completed').fallbackReason, 'completed')

  // Never created executor sessions, worktrees, seats, or mutated execution records; never prompted non-owner sessions.
  assert.equal(f.executionStore.list().length, execCountBefore + 2)
  assert.equal(f.calls.filter(c => c.type === 'create').length, 0)
  for (const ticket of [61, 62, 63, 64]) {
    assert.equal(f.executionStore.list().filter(r => r.number === ticket).length, ticket >= 63 ? 1 : 0)
  }
  const ownerRequests = requestPayloads(f, 'session-owner', '[HIVE-EXCHANGE-REQUEST]').map(r => r.payload)
  for (const id of ['ex-fb-unstarted', 'ex-fb-waiting', 'ex-fb-seat-released', 'ex-fb-completed']) {
    const found = ownerRequests.find(p => p.exchangeId === id)
    assert.ok(found, 'owner received ' + id)
    assert.equal(found.targetTicket, OWNER + '/' + REPO + '#' + (id === 'ex-fb-unstarted' ? '61' : id === 'ex-fb-waiting' ? '62' : id === 'ex-fb-seat-released' ? '63' : '64'))
    assert.ok(found.fallbackReason)
  }

  // (5) abnormal interruption on owner delivery: prompt throws before inbox write -> delivery-unknown, same exchangeId retries cleanly
  const originalHook = f.ctx.sessionController.promptHook
  f.ctx.sessionController.promptHook = async request => {
    if (request.requestId === 'hive:exchange:ex-fb-interrupt' && !f.calls.some(c => c.type === 'interrupt-sim')) {
      f.calls.push({ type: 'interrupt-sim' })
      throw new Error('simulated host interruption during prompt')
    }
    return null
  }
  const interrupted = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-interrupt', target: OWNER + '/' + REPO + '#65', message: '异常中断演练',
  })
  assert.equal(interrupted.delivered, false)
  assert.equal(interrupted.status, 'delivery-unknown')
  const retried = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-fb-interrupt', target: OWNER + '/' + REPO + '#65', message: '异常中断演练',
  })
  assert.equal(retried.retried, true)
  assert.equal(retried.delivered, true)
  f.ctx.sessionController.promptHook = originalHook

  // (6) when the target repo owner has no session yet, owner session is established (read-only, repo workspace), never an executor
  const f2 = setup({ ownerHasSession: false })
  t.after(() => fs.rmSync(f2.root, { recursive: true, force: true }))
  f2.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f2.root, 'worktrees/a') })
  const viaNewOwner = await f2.exchange.submitExchange({
    spaceId: f2.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-new-owner-fb', target: OWNER + '/' + REPO + '#66', message: '负责人尚未建会话的转询',
  })
  assert.equal(viaNewOwner.targetKind, 'owner')
  assert.equal(viaNewOwner.delivered, true)
  const created = f2.calls.filter(c => c.type === 'create')
  assert.equal(created.length, 1)
  assert.equal(created[0].workspaceId, 'ws-main')
  const presetCalls = f2.calls.filter(c => c.type === 'preset')
  assert.ok(presetCalls.some(p => p.preset === 'read-only'))
  assert.equal(f2.executionStore.list().length, 1)
  assert.equal(f2.store.getSpace(f2.spaceId).repo.owner.sessionId, viaNewOwner.targetSessionId)
})

test('AC2: owner fallback for a ticket in another bound repository reaches THAT repository owner', async t => {
  const f = setup({ multi: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const otherPath = path.join(f.root, 'other-repo')
  fs.mkdirSync(otherPath, { recursive: true })
  f.store.bindWorkspace({
    spaceId: f.spaceId,
    workspace: { id: 'ws-other-repo', title: 'other', path: otherPath },
    repoFacts: {
      gitRoot: otherPath, repoName: 'other',
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/other.git', host: HOST, owner: OWNER, repo: 'other' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main' },
      account: { status: 'verified', login: 'alice', host: HOST },
    },
  })
  f.store.setOwnerSession({ spaceId: f.spaceId, sessionId: 'session-owner-other', workspaceId: 'ws-other-repo' })
  f.ensureSession('session-owner-other', 'ws-other-repo', otherPath)
  f.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f.root, 'worktrees/a') })

  const res = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-exec-a', exchangeId: 'ex-other-repo-owner', target: HOST + '/' + OWNER + '/other#9', message: 'other 仓 #9 尚未开工，想确认它的接口', ticket: OWNER + '/service#34',
  })
  assert.equal(res.delivered, true)
  assert.equal(res.targetKind, 'owner')
  assert.equal(res.targetSessionId, 'session-owner-other')
  assert.equal(requestPayloads(f, 'session-owner', '[HIVE-EXCHANGE-REQUEST]').length, 0)
  const sent = requestPayloads(f, 'session-owner-other', '[HIVE-EXCHANGE-REQUEST]')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.targetTicket, OWNER + '/other#9')
  assert.equal(sent[0].payload.originTicket, OWNER + '/service#34')
})

test('AC3: after a shared session hands off from ticket A to B, interleaved A-old and B-new replies verify by actual ticket and original request, never misroute and never interrupt B', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const wtA = path.join(f.root, 'worktrees/34')
  const wtB = path.join(f.root, 'worktrees/35')
  f.addExecution({ number: 34, sessionId: 'session-shared', directory: wtA })
  f.addExecution({ number: 41, sessionId: 'session-target-41', directory: path.join(f.root, 'worktrees/41') })

  // S (session-shared) is on ticket A (#34) and initiates exchange X_A with #41's executor.
  const exAInit = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-A-old', target: OWNER + '/' + REPO + '#41',
    message: 'A 单联调请求', version: { branch: 'issue/34', commit: 'commit-A' }, evidence: [{ command: 'node --test A', exitCode: 0 }], kind: 'integration',
  })
  assert.equal(exAInit.delivered, true)
  assert.equal(exAInit.ticket, OWNER + '/' + REPO + '#34')

  // Handoff: A releases session binding (sessionId null + empty lineage), S moves to B's worktree for ticket B (#35).
  const recAId = f.executionStore.list().find(r => r.number === 34).id
  f.executionStore.releaseSeat(recAId, { reason: 'settled:latest-root-turn-ended+no-background-activity+native-quiescence' })
  f.executionStore.update(recAId, next => { next.status = 'settled'; next.sessionId = null; next.sessions = [] })
  f.addExecution({ number: 35, sessionId: 'session-shared', directory: wtB })
  f.moveSessionToWorkspace('session-shared', 'ws-wt-34', 'ws-wt-35')
  f.workspacePaths.set('ws-wt-35', wtB)

  // S initiates from B with explicit full ticket reference for B; B's ticket must be origin/ticket, not A's.
  const exBInit = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-B-new', target: 'github.com/' + OWNER + '/' + REPO + '#41',
    ticket: 'https://github.com/' + OWNER + '/' + REPO + '/issues/35',
    message: 'B 单新协作请求', version: { branch: 'issue/35', commit: 'commit-B' }, evidence: [{ command: 'node --test B', exitCode: 0 }], kind: 'integration',
  })
  assert.equal(exBInit.delivered, true)
  assert.equal(exBInit.ticket, OWNER + '/' + REPO + '#35')
  assert.equal(exBInit.originTicket, OWNER + '/' + REPO + '#35')
  const exARec = f.exchange.getStatus(f.spaceId).exchanges.find(e => e.exchangeId === 'ex-A-old')
  assert.equal(exARec.originTicket, OWNER + '/' + REPO + '#34')

  // Also S initiates without explicit ticket field: its current B workspace decides B ticket.
  const exBImplicit = await f.exchange.submitExchange({
    spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-B-implicit', target: OWNER + '/' + REPO + '#41', message: 'B 单默认工单协作',
  })
  assert.equal(exBImplicit.ticket, OWNER + '/' + REPO + '#35')

  // Replies interleave at the shared target: B-new first, then B-implicit, then A-old (late reply for A).
  f.emit('session-target-41', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-B-new', 'B 的新答复', { ticket: OWNER + '/' + REPO + '#35' }) }] } })
  f.emit('session-target-41', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-A-old', 'A 的迟到旧答复', { ticket: OWNER + '/' + REPO + '#34' }) }] } })
  f.emit('session-target-41', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-B-implicit', 'B 的另一条答复') }] } })

  await waitFor('all three replies routed', () => {
    const list = f.exchange.getStatus(f.spaceId).exchanges
    return ['ex-A-old', 'ex-B-new', 'ex-B-implicit'].every(id => list.find(e => e.exchangeId === id)?.status === 'reply-routed')
  }, 3000)

  const repliesToShared = requestPayloads(f, 'session-shared', '[HIVE-EXCHANGE-REPLY]')
  assert.equal(repliesToShared.length, 3)
  assert.equal(new Set(repliesToShared.map(r => r.request.requestId)).size, 3)
  const byExchange = Object.fromEntries(repliesToShared.map(r => [r.payload.exchangeId, r]))
  assert.equal(byExchange['ex-A-old'].payload.answer, 'A 的迟到旧答复')
  assert.equal(byExchange['ex-A-old'].payload.originTicket, OWNER + '/' + REPO + '#34')
  assert.equal(byExchange['ex-A-old'].payload.originRequestId, 'hive:exchange:ex-A-old')
  assert.equal(byExchange['ex-A-old'].payload.question, 'A 单联调请求')
  assert.equal(byExchange['ex-B-new'].payload.answer, 'B 的新答复')
  assert.equal(byExchange['ex-B-new'].payload.ticket, OWNER + '/' + REPO + '#35')
  assert.equal(byExchange['ex-B-new'].payload.originRequestId, 'hive:exchange:ex-B-new')
  assert.equal(byExchange['ex-B-implicit'].payload.question, 'B 单默认工单协作')
  for (const r of repliesToShared) assert.equal(r.request.mode, 'queue')

  // B's active work is never force-interrupted and no A reply is quarantined as stale.
  assert.equal(f.calls.filter(c => c.type === 'cancel').length, 0)
  const orphans = f.exchange.getStatus(f.spaceId).orphanReplyCount
  assert.equal(orphans, 0)
})

test('lifecycle and space gates: paused/archived spaces and closed global lifecycle refuse new exchange and consultation without sending prompts or creating sessions', async t => {
  const f = setup({ assertSpaceActive: spaceId => f.lifecycleOpen && f.store.getSpace(spaceId)?.lifecycle?.state !== 'paused' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.lifecycleOpen = true
  f.addExecution({ number: 34, sessionId: 'session-exec-a', directory: path.join(f.root, 'worktrees/a') })
  f.addExecution({ number: 35, sessionId: 'session-exec-b', directory: path.join(f.root, 'worktrees/b') })

  f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'paused', reason: 'test pause' })
  await assert.rejects(
    f.exchange.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-exec-a', target: OWNER + '/' + REPO + '#35', message: 'paused 测试' }),
    /SPACE_INACTIVE|已暂停|active|暂停/,
  )
  await assert.rejects(
    f.exchange.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-exec-a', target: OWNER + '/' + REPO + '#99', message: 'paused owner 转询测试' }),
    /SPACE_INACTIVE|已暂停|active|暂停/,
  )
  assert.equal(f.calls.filter(c => c.type === 'prompt').length, 0)
  assert.equal(f.calls.filter(c => c.type === 'create').length, 0)

  f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'active', reason: null })
  f.lifecycleOpen = false
  await assert.rejects(
    f.exchange.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-exec-a', target: OWNER + '/' + REPO + '#35', message: 'lifecycle closed' }),
    /SPACE_INACTIVE|停用|lifecycle|暂停|门禁/,
  )
  assert.equal(f.calls.filter(c => c.type === 'prompt').length, 0)
})

test('AC3 (overlapping historical records): when historical execution rows still carry the same sessionId, current workspace and explicit B ticket select B and all replies route without stale orphans', async t => {
  const f = setup()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const wtA = path.join(f.root, 'worktrees/34')
  const wtB = path.join(f.root, 'worktrees/35')
  const recA = f.addExecution({ number: 34, sessionId: 'session-shared', directory: wtA })
  f.addExecution({ number: 41, sessionId: 'session-target-41', directory: path.join(f.root, 'worktrees/41') })
  await f.exchange.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-multi-A', target: OWNER + '/' + REPO + '#41', message: 'multi A question', ticket: OWNER + '/' + REPO + '#34' })

  // Simulate a session handoff store snapshot where A's historical row still lists sessionId S while B is S's active row.
  const recBHolder = f.addExecution({ number: 35, sessionId: 'session-holder-b', directory: wtB })
  f.ensureSession('session-shared', 'ws-wt-35', wtB)
  f.moveSessionToWorkspace('session-shared', 'ws-wt-34', 'ws-wt-35')
  f.workspacePaths.set('ws-wt-35', wtB)
  const stubExec = {
    list() {
      return f.executionStore.list().map(r => r.id === recA.id ? { ...r, sessionId: 'session-shared', status: 'settled', seats: [{ ...r.seats.at(-1), status: 'released', releaseReason: 'settled:handoff' }] } : r.id === recBHolder.id ? { ...r, sessionId: 'session-shared' } : r)
    },
  }
  const exchange2 = createExchangeService({ ctx: f.ctx, store: f.store, stateDir: path.join(f.root, 'exchange2-state'), executionStore: stubExec, intakeStore: f.intakeStore, consult: f.consult })
  const exB = await exchange2.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-multi-B', target: OWNER + '/' + REPO + '#41', ticket: OWNER + '/' + REPO + '#35', message: 'multi B question' })
  assert.equal(exB.ticket, OWNER + '/' + REPO + '#35')
  assert.equal(exB.originTicket, OWNER + '/' + REPO + '#35')

  const exBImplicit = await exchange2.submitExchange({ spaceId: f.spaceId, fromSessionId: 'session-shared', exchangeId: 'ex-multi-B-implicit', target: OWNER + '/' + REPO + '#41', message: 'implicit from B workspace' })
  assert.equal(exBImplicit.ticket, OWNER + '/' + REPO + '#35')

  // Both exchanges live in different state dirs here: re-submit ex-multi-A into exchange2's ledger with identical origin while S was on A is not allowed (originTicket would be B),
  // so route B replies via exchange2 and assert no misroute.
  f.emit('session-target-41', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-multi-B', 'reply for B', { ticket: OWNER + '/' + REPO + '#35' }) }] } })
  f.emit('session-target-41', 'assistant/message', { message: { content: [{ type: 'text', text: replyLine('ex-multi-B-implicit', 'reply for implicit B', { ticket: OWNER + '/' + REPO + '#35' }) }] } })
  await waitFor('multi record B replies routed', () => {
    const exs = exchange2.getStatus(f.spaceId).exchanges
    return exs.find(e => e.exchangeId === 'ex-multi-B')?.status === 'reply-routed' && exs.find(e => e.exchangeId === 'ex-multi-B-implicit')?.status === 'reply-routed'
  })
  assert.equal(f.calls.filter(c => c.type === 'cancel').length, 0)
})

test('consult lifecycle/space gate blocks new consultations, and consult replies still route when requester session moved to another bound workspace', async t => {
  const f = setup({ multi: true, assertSpaceActive: spaceId => f.consultGateOpen !== false && f.store.getSpace(spaceId)?.lifecycle?.state !== 'paused' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.consultGateOpen = true
  const secondPath = path.join(f.root, 'second-bound')
  fs.mkdirSync(secondPath, { recursive: true })
  f.workspacePaths.set('ws-second-bound', secondPath)
  f.store.bindWorkspace({
    spaceId: f.spaceId,
    workspace: { id: 'ws-second-bound', title: 'second', path: secondPath },
    repoFacts: {
      gitRoot: secondPath, repoName: 'second',
      remote: { name: 'origin', url: 'https://github.com/acme-org/second.git', host: 'github.com', owner: 'acme-org', repo: 'second' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  f.ensureSession('session-asker', 'ws-main', f.workspacePaths.get('ws-main'))

  const submitted = await f.consult.submitConsultation({
    spaceId: f.spaceId, repository: REPO_KEY, fromSessionId: 'session-asker', consultId: 'c-move-1', question: '联调前确认模块边界', ticket: 'acme-org/service#34',
  })
  assert.equal(submitted.accepted, true)
  assert.ok(requestPayloads(f, 'session-owner', '[HIVE-CONSULT-REQUEST]').length >= 1)

  // Requester session moves to another bound workspace of the same space before the owner replies.
  f.moveSessionToWorkspace('session-asker', 'ws-main', 'ws-second-bound')
  f.emit('session-owner', 'assistant/message', { message: { content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c-move-1', answer: '模块边界不变' }) }] } })
  await waitFor('consult reply routed after workspace move', () => requestPayloads(f, 'session-asker', '[HIVE-CONSULT-REPLY]').length === 1)
  const consultReplies = requestPayloads(f, 'session-asker', '[HIVE-CONSULT-REPLY]')
  assert.equal(consultReplies[0].payload.answer, '模块边界不变')
  assert.equal(consultReplies[0].payload.originRequestId, 'hive:consult:c-move-1')
  assert.equal(consultReplies[0].request.mode, 'queue')

  f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'paused', reason: 'pause for consult gate' })
  await assert.rejects(
    f.consult.submitConsultation({ spaceId: f.spaceId, repository: REPO_KEY, fromSessionId: 'session-asker', consultId: 'c-paused-1', question: '暂停期咨询应被拒绝' }),
    /SPACE_INACTIVE|暂停|active/,
  )
  f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'active', reason: null })
  f.consultGateOpen = false
  await assert.rejects(
    f.consult.submitConsultation({ spaceId: f.spaceId, repository: REPO_KEY, fromSessionId: 'session-asker', consultId: 'c-gate-1', question: 'lifecycle 关闭期咨询应被拒绝' }),
    /SPACE_INACTIVE|暂停|门禁|active/,
  )
})
