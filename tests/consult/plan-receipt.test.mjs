import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { executeCoordinateIteration, validateOwnerReceipt } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-172-consult-'))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: '按仓接单咨询空间' })
  const workspacePath = path.join(root, 'ws-alpha')
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-alpha', title: 'service-alpha 工作区', path: workspacePath },
    repoFacts: {
      gitRoot: workspacePath, repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const members = new Map([['ws-alpha', new Set(['session-main'])]])
  let seq = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const set = members.get(id); return set ? { id, title: id, path: workspacePath, sessionIds: [...set] } : undefined },
      list() { return [...members.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = 'session-owner-' + String(events.size + 1).padStart(3, '0')
        events.set(sessionId, [])
        members.get(workspaceId).add(sessionId)
        liveSessions.set(sessionId, { id: sessionId, snapshotEvents: () => events.get(sessionId) ?? [] })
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
    permissionPresets: { set(session) { calls.push({ type: 'preset', sessionId: session.id, preset: 'read-only' }) } },
  }
  ctx._listeners = []
  ctx.on = (name, fn) => { if (name === 'session/event') ctx._listeners.push(fn) }
  ctx.effect = fn => { const dispose = fn(); if (typeof dispose === 'function') ctx._disposers.push(dispose) }
  ctx._disposers = []
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners) listener({ id: sessionId }, event)
  }
  store.setManagerSession({ spaceId: space.id, sessionId: 'session-main' })
  const stateDir = path.join(root, 'consult-state')
  const service = createConsultService({
    ctx, store, stateDir,
    assertCoordinator: (spaceId, sessionId) => spaceId === space.id && sessionId === 'session-main',
  })
  return { root, store, spaceId: space.id, stateDir, ctx, calls, agents, emit, service }
}
const flush = () => new Promise(resolve => setTimeout(resolve, 20))
const OWNER_REPO = 'github.com/acme-org/service-alpha'
const K201 = OWNER_REPO + '#201'
const K202 = OWNER_REPO + '#202'
const routedEnvelope = (calls, consultId) => {
  const request = calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-main' && String(call.request.requestId).startsWith('hive:reply:' + consultId)).at(-1)?.request
  assert.ok(request, 'routed reply request exists')
  const text = request.content[0].text
  assert.ok(text.startsWith('[HIVE-CONSULT-REPLY] '))
  return JSON.parse(text.slice('[HIVE-CONSULT-REPLY] '.length))
}

test('#172 consult: owner HIVE-REPLY planReceipt is persisted and routed to the coordinator with the same per-issue ownership, result and split summary', async () => {
  const f = setup()
  try {
    const consultId = 'plan:demo:github.com/acme-org/service-alpha'
    const result = await f.service.submitConsultation({
      spaceId: f.spaceId, consultId, coordinator: true, fromSessionId: 'session-main', fromLabel: '空间总管',
      ticket: K201 + ' ' + K202,
      question: '[HIVE-PLAN-HANDOFF] 本仓纳入工单：' + K201 + ', ' + K202 + '。请逐单给出 planReceipt（ownerId/result/splitSummary）。',
    })
    assert.equal(result.delivered, true)
    const ownerSessionId = result.ownerSessionId
    const receipt = {
      repoKey: OWNER_REPO, ownerId: result.ownerId, issueKeys: [K201, K202],
      items: [
        { issueKey: K201, ownerId: result.ownerId, result: 'accepted', splitSummary: '拆出接口设计、实现、验证三步' },
        { issueKey: K202, ownerId: result.ownerId, result: 'accepted', splitSummary: '保留为独立回归任务，与 201 分开交付' },
      ],
    }
    const text = '乙：逐单核对后按仓接单。\nHIVE-REPLY ' + JSON.stringify({ consultId, answer: '本仓接收两单并按单拆分安排。', planReceipt: receipt })
    f.emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await flush()
    const status = f.service.getStatus(f.spaceId)
    const replyRecord = status.replies.find(item => item.replyId === 'reply:' + consultId)
    assert.deepEqual(replyRecord.planReceipt, receipt, 'ledger keeps the structured receipt')
    const routed = routedEnvelope(f.calls, consultId)
    assert.deepEqual(routed.planReceipt, receipt, 'coordinator receives receipt and split summary')
    assert.equal(routed.fromSessionId, ownerSessionId)
    assert.equal(routed.toSessionId, 'session-main')
    // Durable: a fresh service handle reads the same receipt and can retry routing without loss.
    const reopened = createConsultService({ ctx: f.ctx, store: f.store, stateDir: f.stateDir, assertCoordinator: () => true, memoryServiceProvider: () => null })
    assert.deepEqual(reopened.getStatus(f.spaceId).replies.find(item => item.replyId === 'reply:' + consultId).planReceipt, receipt)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('#172 consult: a routed ordinary reply has no planReceipt and therefore cannot be read as acceptance', async () => {
  const f = setup()
  try {
    const consultId = 'plan:plain:github.com/acme-org/service-alpha'
    const result = await f.service.submitConsultation({
      spaceId: f.spaceId, consultId, coordinator: true, fromSessionId: 'session-main',
      question: '[HIVE-PLAN-HANDOFF] 已读请回复。',
    })
    const text = 'HIVE-REPLY ' + JSON.stringify({ consultId, answer: '消息已读，收到。' })
    f.emit(result.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await flush()
    const status = f.service.getStatus(f.spaceId)
    const replyRecord = status.replies.find(item => item.replyId === 'reply:' + consultId)
    assert.equal(replyRecord.routed, true)
    assert.equal(Object.hasOwn(replyRecord, 'planReceipt'), false)
    const routed = routedEnvelope(f.calls, consultId)
    assert.equal(Object.hasOwn(routed, 'planReceipt'), false)
    assert.equal(routed.answer, '消息已读，收到。')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

function agentIn(cwd, text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: 'session-main', header: { id: 'session-main', cwd }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
  }
}
const issueOf = ref => ({
  number: ref.number, title: '工单 ' + ref.number, url: ref.url, state: 'OPEN', labels: [],
  bodyExcerpt: '', bodyTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
  subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
})

test('#172 integration: real consult ledger arrays drive the plan tool acceptance summary; one same-repo batch confirms per ticket without waking twice', async () => {
  const f = setup()
  try {
    const space = f.store.getSpace(f.spaceId)
    const refs = ['acme-org/service-alpha#201', 'acme-org/service-alpha#202']
    const run = text => executeCoordinateIteration({
      listSpaces: () => f.store.listSpaces(),
      workspaceRegistry: f.ctx.workspaceRegistry,
      agent: agentIn(space.repo.workspacePath, text),
      spaceId: f.spaceId,
      references: refs,
      readIssue: async ({ ref }) => issueOf(ref),
      consult: f.service,
    })
    const text = '制定迭代计划：' + refs.join(' ').replace('#201 #202', '#201 和 acme-org/service-alpha#202') + '，并开工，协商'
    const first = await run(text)
    assert.equal(first.plan.participants.length, 1)
    assert.deepEqual(first.plan.participants[0].issueKeys, [K201, K202].sort())
    assert.equal(first.deliveries.length, 1)
    assert.equal(first.deliveries[0].delivered, true)
    assert.equal(first.acceptance.status, 'pending')
    assert.equal(first.acceptance.repos[0].status, 'pending-reply', 'delivered message alone is not acceptance')
    assert.equal(first.acceptance.repos[0].delivered, true)
    assert.equal(first.acceptance.repos[0].accepted, false)
    const envelope = first.plan.handoff.ownerEnvelopes[0]
    const receipt = {
      repoKey: OWNER_REPO, ownerId: envelope.ownerId, issueKeys: envelope.issueKeys,
      items: [
        { issueKey: K201, ownerId: envelope.ownerId, result: 'accepted', splitSummary: '首日实现接口，次日联调' },
        { issueKey: K202, ownerId: envelope.ownerId, result: 'accepted', splitSummary: '独立完成回归与证据整理' },
      ],
    }
    const ordinaryReply = { consultId: envelope.consultId, answer: '已收到，稍后逐单确认。' }
    const ordinaryText = 'HIVE-REPLY ' + JSON.stringify(ordinaryReply)
    f.emit(first.deliveries[0].ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: ordinaryText }] } })
    await flush()
    const ordinaryStatus = f.service.getStatus(f.spaceId)
    const ordinaryRecord = ordinaryStatus.replies.find(item => item.replyId === 'reply:' + envelope.consultId)
    assert.equal(ordinaryRecord.answer, ordinaryReply.answer)
    assert.equal(ordinaryRecord.routed, true)
    assert.equal(Object.hasOwn(ordinaryRecord, 'planReceipt'), false)
    const afterOrdinary = await run(text)
    assert.equal(afterOrdinary.acceptance.complete, false)
    assert.equal(afterOrdinary.acceptance.repos[0].status, 'pending-acceptance')
    assert.deepEqual(afterOrdinary.acceptance.confirmation.dispatchableIssueKeys, [])
    const ordinaryMainPrompts = f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-main').length
    f.emit(first.deliveries[0].ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: ordinaryText }] } })
    await flush()
    const duplicateRetry = await f.service.retryReply({ spaceId: f.spaceId, replyId: ordinaryRecord.replyId })
    assert.equal(duplicateRetry.duplicate, true)
    assert.equal(f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-main').length, ordinaryMainPrompts, 'repeat ordinary reply is durably deduplicated')
    assert.equal(f.service.getStatus(f.spaceId).replies.filter(item => item.consultId === envelope.consultId).length, 1)
    const replyText = 'HIVE-REPLY ' + JSON.stringify({ consultId: envelope.consultId, answer: '本仓两单逐单接单。', planReceipt: receipt })
    f.emit(first.deliveries[0].ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } })
    await flush()
    const second = await run(text)
    assert.equal(second.acceptance.complete, true)
    const historyStatus = f.service.getStatus(f.spaceId)
    const history = historyStatus.replies.filter(item => item.consultId === envelope.consultId)
    assert.equal(history.length, 2, 'ordinary acknowledgement and later formal receipt are both preserved')
    assert.equal(history[0].replyId, 'reply:' + envelope.consultId)
    assert.equal(Object.hasOwn(history[0], 'planReceipt'), false)
    assert.equal(history[1].answer, '本仓两单逐单接单。')
    assert.deepEqual(history[1].planReceipt, receipt)
    assert.notEqual(history[0].replyId, history[1].replyId)
    assert.equal(second.acceptance.repos[0].replyHistory.filter(entry => entry.ok).length, 2)
    assert.equal(second.acceptance.status, 'complete')
    assert.equal(second.acceptance.acceptedRepoCount, 1)
    assert.deepEqual(second.acceptance.repos[0].items.map(item => [item.issueKey, item.ownerId, item.result, item.splitSummary, item.accepted]), [
      [K201, envelope.ownerId, 'accepted', '首日实现接口，次日联调', true],
      [K202, envelope.ownerId, 'accepted', '独立完成回归与证据整理', true],
    ])
    const ownerPrompts = f.calls.filter(call => call.type === 'prompt' && call.request.sessionId === first.deliveries[0].ownerSessionId)
    assert.equal(ownerPrompts.length, 1, 'repeat handoff reuses the same consult, no second owner wake')
    const verified = validateOwnerReceipt(second.plan, { repoKey: OWNER_REPO, ownerId: envelope.ownerId, issueKeys: envelope.issueKeys, summary: '已逐单接单' }, { consultStatus: f.service.getStatus(f.spaceId), mainSessionId: 'session-main' })
    assert.equal(verified.accepted, true, 'the existing receipt check also reads real consult status arrays')
    assert.equal(verified.status, 'verified')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})
