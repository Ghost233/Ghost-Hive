import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, ConsultError } from '../plugin/dsh-ghost-hive/lib/consult.js'

function memoryWorkspace(workspace, { peerId, peerScope } = {}) {
  fs.mkdirSync(workspace, { recursive: true })
  if (peerId !== undefined) {
    fs.mkdirSync(path.join(workspace, '.openviking'), { recursive: true })
    const config = { version: 1 }
    if (peerId !== null) config.peer = { id: peerId }
    if (peerScope !== undefined) config.recall = { peer_scope: peerScope }
    fs.writeFileSync(path.join(workspace, '.openviking', 'config.local.json'), JSON.stringify(config) + '\n')
  }
  return workspace
}

function policyStub({ withResolver = false } = {}) {
  const calls = []
  const resolvers = []
  const overrides = new Map()
  const effective = sessionId => {
    if (overrides.has(sessionId)) return overrides.get(sessionId)
    let mode = 'normal'
    for (const resolve of resolvers) { const next = resolve(sessionId); if (next === 'off' || (next === 'read-only' && mode === 'normal')) mode = next }
    return mode
  }
  const stub = {
    calls,
    resolvers,
    overrides,
    getSessionPolicy: sessionId => effective(sessionId),
    getOwnSessionPolicy: sessionId => overrides.get(sessionId) ?? 'normal',
    getPolicySnapshot: () => ({ overrides: Object.fromEntries(overrides) }),
    clearSessionPolicy(sessionId) { overrides.delete(sessionId) },
    setSessionPolicy(sessionId, mode) { calls.push({ sessionId, mode }); overrides.set(sessionId, mode); return mode },
  }
  if (withResolver) {
    stub.registerPolicyResolver = resolve => { resolvers.push(resolve); return () => resolvers.splice(resolvers.indexOf(resolve), 1) }
  }
  return stub
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-consult-'))
}

function bindSpace(store, root, name, workspaceId, repoName) {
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

function setup({ memoryAdapter = null } = {}) {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = bindSpace(store, root, 'Alpha', 'ws-alpha', 'service-alpha')
  const betaSpace = bindSpace(store, root, 'Beta', 'ws-beta', 'service-beta')
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const workspaceMembers = new Map([
    ['ws-alpha', new Set(['session-asker-a', 'session-asker-b'])],
    ['ws-beta', new Set(['session-beta-asker'])],
  ])
  let seq = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) {
        const members = workspaceMembers.get(id)
        return members ? { id, title: id, path: path.join(root, id), sessionIds: [...members] } : undefined
      },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = `session-owner-${String(events.size + 1).padStart(3, '0')}`
        events.set(sessionId, [])
        workspaceMembers.get(workspaceId).add(sessionId)
        liveSessions.set(sessionId, {
          id: sessionId,
          append(type, data) { emit(sessionId, type, data) },
          snapshotEvents() { return events.get(sessionId) ?? [] },
        })
        agents.set(sessionId, {
          id: sessionId,
          status: 'idle',
          injected: [],
          inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) },
        })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) {
        calls.push({ type: 'prompt', request })
        return { accepted: true }
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: {
      set(session, preset) {
        calls.push({ type: 'preset', sessionId: session.id, preset })
        session.append('permission/preset', { preset })
        session.append('sandbox/mode', { mode: preset === 'read-only' ? 'read-only' : 'workspace-write' })
      },
    },
  }
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  ctx.on = (name, fn) => { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } }
  ctx._disposers = []
  ctx.effect = fn => { const dispose = fn(); if (typeof dispose === 'function') ctx._disposers.push(dispose) }
  const stateDir = path.join(root, 'consult-state')
  const service = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => null, memoryAdapter })
  return { root, store, spaceId: space.id, betaSpaceId: betaSpace.id, stateDir, ctx, calls, events, agents, workspaceMembers, emit, service }
}

async function flush() { await new Promise(resolve => setTimeout(resolve, 10)) }

test('first consultation creates the unique owner session pinned to host read-only preset; later consults and reloads reuse it', async () => {
  const { root, store, spaceId, ctx, calls, events, service } = setup()
  try {
    assert.equal(store.getSpace(spaceId).repo.owner.sessionId, null)
    const first = await service.submitConsultation({ spaceId, consultId: 'consult-1', question: '模块边界是什么？', fromSessionId: 'session-asker-a', fromLabel: '总管' })
    assert.equal(first.createdSession, true)
    assert.equal(first.delivered, true)
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    assert.match(ownerSessionId, /^session-/)
    const second = await service.submitConsultation({ spaceId, consultId: 'consult-2', question: '测试策略是什么？', fromSessionId: 'session-asker-b', fromLabel: '执行者 B' })
    assert.equal(second.createdSession, false)
    assert.equal(second.ownerSessionId, ownerSessionId)
    assert.equal(calls.filter(c => c.type === 'create').length, 1)
    assert.deepEqual(calls.find(c => c.type === 'create'), { type: 'create', workspaceId: 'ws-alpha' })
    assert.equal(calls.find(c => c.type === 'rename').title, 'service-alpha 仓库负责人')
    assert.deepEqual(calls.find(c => c.type === 'preset'), { type: 'preset', sessionId: ownerSessionId, preset: 'read-only' })
    assert.ok(events.get(ownerSessionId).some(e => e.type === 'sandbox/mode' && e.data.mode === 'read-only'))
    const prompts = calls.filter(c => c.type === 'prompt').map(c => c.request)
    assert.equal(prompts.length, 2)
    assert.equal(prompts[0].sessionId, ownerSessionId)
    assert.equal(prompts[0].requestId, 'hive:consult:consult-1')
    assert.equal(prompts[0].mode, 'queue')
    assert.match(prompts[0].content[0].text, /^\[HIVE-CONSULT-REQUEST\] /)
    assert.match(prompts[0].content[0].text, /总管/)

    const reopenedStore = openHiveStore(path.join(root, 'spaces.json'))
    const service2 = createConsultService({ ctx, store: reopenedStore, stateDir: path.join(root, 'consult-state') })
    const third = await service2.submitConsultation({ spaceId, consultId: 'consult-3', question: '重启后继续咨询', fromSessionId: 'session-asker-a' })
    assert.equal(third.createdSession, false)
    assert.equal(third.ownerSessionId, ownerSessionId)
    assert.equal(calls.filter(c => c.type === 'create').length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('missing, unknown, cross-space or self-consulting sources are refused before any creation, delivery or state change', async () => {
  const { root, spaceId, betaSpaceId, calls, events, workspaceMembers, service } = setup()
  try {
    // Create a legitimate owner for Alpha first, then snapshot all observable state.
    const alpha = await service.submitConsultation({ spaceId, consultId: 'consult-alpha-ok', question: '正常咨询', fromSessionId: 'session-asker-a' })
    const snapshot = () => JSON.stringify({
      spaces: service.getStatus(spaceId),
      beta: service.getStatus(betaSpaceId),
      calls: calls.length,
      events: [...events.entries()],
      members: [...workspaceMembers.entries()].map(([k, v]) => [k, [...v]]),
    })
    const before = snapshot()
    const attempts = [
      { spaceId, consultId: 'c-missing', question: 'q', fromSessionId: '' },
      { spaceId, consultId: 'c-unknown', question: 'q', fromSessionId: 'session-not-registered' },
      { spaceId, consultId: 'c-cross', question: 'q', fromSessionId: 'session-beta-asker' },
      { spaceId: betaSpaceId, consultId: 'c-cross-2', question: 'q', fromSessionId: 'session-asker-a' },
      { spaceId, consultId: 'c-self', question: 'q', fromSessionId: alpha.ownerSessionId },
    ]
    for (const input of attempts) {
      await assert.rejects(service.submitConsultation(input), error => error instanceof ConsultError && ['INVALID_SOURCE', 'UNKNOWN_SOURCE_WORKSPACE', 'SOURCE_WORKSPACE_MISMATCH', 'OWNER_SELF_CONSULT'].includes(error.code))
    }
    assert.equal(snapshot(), before)
    assert.equal(calls.filter(c => c.type === 'create').length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('duplicate consultId from the same source is idempotent; conflicting reuse is rejected', async () => {
  const { root, spaceId, calls, service } = setup()
  try {
    await service.submitConsultation({ spaceId, consultId: 'consult-dup', question: '同一问题', fromSessionId: 'session-asker-a' })
    const dup = await service.submitConsultation({ spaceId, consultId: 'consult-dup', question: '同一问题', fromSessionId: 'session-asker-a' })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.delivered, true)
    await assert.rejects(
      service.submitConsultation({ spaceId, consultId: 'consult-dup', question: '同一问题', fromSessionId: 'session-asker-b' }),
      error => error instanceof ConsultError && error.code === 'CONSULT_CONFLICT',
    )
    await assert.rejects(
      service.submitConsultation({ spaceId, consultId: 'consult-dup', question: '不同问题', fromSessionId: 'session-asker-a' }),
      error => error instanceof ConsultError && error.code === 'CONSULT_CONFLICT',
    )
    assert.equal(calls.filter(c => c.type === 'prompt').length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('namespaced native requestIds never collide with ordinary user requestIds carrying the same consultId', async () => {
  const { root, spaceId, calls, service } = setup()
  try {
    const result = await service.submitConsultation({ spaceId, consultId: 'user-prompt-123', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(result.ownerRequestId, 'hive:consult:user-prompt-123')
    assert.notEqual(result.ownerRequestId, 'user-prompt-123')
    assert.equal(calls.find(c => c.type === 'prompt').request.requestId, 'hive:consult:user-prompt-123')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('one owner turn with two line-start HIVE-REPLY envelopes routes each reply only to its own source; inline or unknown replies are ignored', async () => {
  const { root, spaceId, calls, emit, service } = setup()
  try {
    await service.submitConsultation({ spaceId, consultId: 'consult-a', question: '接口 A 怎么设计？', ticket: '#31', fromSessionId: 'session-asker-a', fromLabel: 'asker-a' })
    await service.submitConsultation({ spaceId, consultId: 'consult-b', question: '接口 B 怎么设计？', ticket: '#32', fromSessionId: 'session-asker-b', fromLabel: 'asker-b' })
    const ownerSessionId = service.getStatus(spaceId).ownerSessionId
    const text = [
      '以下是合并分析后的分别答复：',
      'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-b', answer: 'B 的答复' }),
      'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-a', answer: 'A 的答复' }),
      '正文里顺带提到 HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-b', answer: '行内提及不应重复触发' }),
      'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-unknown', answer: '未知来源不可送达' }),
    ].join('\n')
    emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await flush()
    const replies = calls.filter(c => c.type === 'prompt' && c.request.sessionId !== ownerSessionId).map(c => c.request)
    assert.equal(replies.length, 2)
    assert.deepEqual(replies.map(r => [r.sessionId, r.requestId]), [
      ['session-asker-b', 'hive:reply:consult-b'],
      ['session-asker-a', 'hive:reply:consult-a'],
    ])
    const parsedA = JSON.parse(replies[1].content[0].text.slice('[HIVE-CONSULT-REPLY] '.length))
    assert.equal(parsedA.replyId, 'reply:consult-a')
    assert.equal(parsedA.question, '接口 A 怎么设计？')
    assert.equal(parsedA.answer, 'A 的答复')
    assert.equal(parsedA.fromSessionId, ownerSessionId)
    assert.equal(parsedA.toSessionId, 'session-asker-a')
    assert.equal(service.getStatus(spaceId).orphanReplyCount, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('status notices use native Agent.inject into next-step without waking an idle session', async () => {
  const { root, spaceId, agents, service } = setup()
  try {
    const result = await service.submitConsultation({ spaceId, consultId: 'consult-status', question: 'q', fromSessionId: 'session-asker-a' })
    const ownerSessionId = result.ownerSessionId
    agents.get(ownerSessionId).status = 'running'
    const notice = await service.injectStatus({ sessionId: ownerSessionId, noticeId: 'notice-1', text: '已有新咨询排队' })
    assert.equal(notice.waking, false)
    assert.equal(agents.get(ownerSessionId).injected.length, 2)
    assert.equal(agents.get(ownerSessionId).injected[1].source.kind, 'hive-status')
    assert.equal(agents.get(ownerSessionId).injected[1].source.noticeId, 'notice-1')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})


test('native prompt accepted:false is never reported as delivered and allows one resend; accepted consults never replay', async () => {
  const { root, spaceId, ctx, calls, service } = setup()
  try {
    let ownerCalls = 0
    ctx.sessionController.prompt = async request => {
      calls.push({ type: 'prompt', request })
      if (request.sessionId.startsWith('session-owner-')) {
        ownerCalls += 1
        return { accepted: ownerCalls > 1 }
      }
      return { accepted: true }
    }
    const first = await service.submitConsultation({ spaceId, consultId: 'consult-retry', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(first.accepted, false)
    assert.equal(first.delivered, false)
    assert.equal(first.status, 'delivery-rejected')
    assert.equal(service.getStatus(spaceId).consults[0].status, 'delivery-rejected')

    const resent = await service.submitConsultation({ spaceId, consultId: 'consult-retry', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(resent.accepted, true)
    assert.equal(resent.delivered, true)
    assert.equal(resent.retried, true)
    assert.equal(resent.status, 'delivered-to-owner')

    const replay = await service.submitConsultation({ spaceId, consultId: 'consult-retry', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(replay.accepted, true)
    assert.equal(replay.duplicate, true)
    assert.equal(replay.delivered, true)
    assert.equal(ownerCalls, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prompt exception reconciles durable owner events: committed inbox counts as delivered, otherwise retry can resend', async () => {
  const { root, spaceId, ctx, calls, emit, service } = setup()
  try {
    let shouldCommitBeforeThrow = false
    ctx.sessionController.prompt = async request => {
      calls.push({ type: 'prompt', request })
      if (shouldCommitBeforeThrow) {
        emit(request.sessionId, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'm1', role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }] })
      }
      throw new Error('simulated transport drop')
    }
    await assert.rejects(service.submitConsultation({ spaceId, consultId: 'consult-unknown-outcome', question: 'q', fromSessionId: 'session-asker-a' }), /simulated transport drop/)
    let status = service.getStatus(spaceId)
    assert.equal(status.consults[0].delivered, false)
    assert.equal(status.consults[0].status, 'delivery-unknown')

    shouldCommitBeforeThrow = true
    const resent = await service.submitConsultation({ spaceId, consultId: 'consult-unknown-outcome', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(resent.delivered, true)
    assert.equal(resent.status, 'delivered-to-owner')
    assert.equal(resent.retried, true)

    const noReplay = await service.submitConsultation({ spaceId, consultId: 'consult-unknown-outcome', question: 'q', fromSessionId: 'session-asker-a' })
    assert.equal(noReplay.duplicate, true)
    assert.equal(calls.filter(c => c.type === 'prompt').length, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('owner consult becomes answered only after reply acceptance; duplicate reply or retryReply completes failed routing', async () => {
  const { root, spaceId, ctx, calls, emit, service } = setup()
  try {
    let replyMode = 'reject'
    ctx.sessionController.prompt = async request => {
      calls.push({ type: 'prompt', request })
      if (request.sessionId === 'session-asker-a') {
        if (replyMode === 'reject') return { accepted: false }
        if (replyMode === 'throw') throw new Error('reply transport drop')
      }
      return { accepted: true }
    }
    await service.submitConsultation({ spaceId, consultId: 'consult-r1', question: 'q1', fromSessionId: 'session-asker-a' })
    const ownerSessionId = service.getStatus(spaceId).ownerSessionId
    const emitReply = id => emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: id, answer: '答复 ' + id }) }] } })

    emitReply('consult-r1')
    await flush()
    let status = service.getStatus(spaceId)
    assert.equal(status.consults[0].status, 'reply-pending')
    assert.equal(status.replies[0].routed, false)
    assert.equal(status.replies[0].status, 'route-rejected')
    assert.equal(status.pendingReplyCount, 1)

    // Duplicate owner reply retries the undelivered reply.
    replyMode = 'accept'
    emitReply('consult-r1')
    await flush()
    status = service.getStatus(spaceId)
    assert.equal(status.consults[0].status, 'answered')
    assert.equal(status.replies[0].routed, true)
    assert.equal(status.pendingReplyCount, 0)
    assert.equal(calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-asker-a').length, 2)

    // Transport throw on reply stays pending; explicit retryReply completes it without replay after success.
    await service.submitConsultation({ spaceId, consultId: 'consult-r2', question: 'q2', fromSessionId: 'session-asker-a' })
    replyMode = 'throw'
    emitReply('consult-r2')
    await flush()
    status = service.getStatus(spaceId)
    assert.equal(status.consults.find(c => c.consultId === 'consult-r2').status, 'reply-pending')
    assert.equal(status.replies.find(r => r.replyId === 'reply:consult-r2').status, 'route-failed')
    replyMode = 'accept'
    const retried = await service.retryReply({ spaceId, replyId: 'reply:consult-r2' })
    assert.equal(retried.routed, true)
    const again = await service.retryReply({ spaceId, replyId: 'reply:consult-r2' })
    assert.equal(again.duplicate, true)
    assert.equal(calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-asker-a').length, 4)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('cross-space or removed origin session is never routed a reply', async () => {
  const { root, spaceId, workspaceMembers, calls, emit, service } = setup()
  try {
    await service.submitConsultation({ spaceId, consultId: 'consult-removed', question: 'q', fromSessionId: 'session-asker-a' })
    const ownerSessionId = service.getStatus(spaceId).ownerSessionId
    workspaceMembers.get('ws-alpha').delete('session-asker-a')
    emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-removed', answer: 'x' }) }] } })
    await flush()
    const status = service.getStatus(spaceId)
    assert.equal(status.replies[0].routed, false)
    assert.equal(status.replies[0].status, 'route-forbidden')
    assert.equal(calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-asker-a').length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('unbound space or blank question is refused before creating any session', async () => {
  const { root, store, calls, service } = setup()
  try {
    const unbound = store.createSpace({ name: 'Unbound' })
    await assert.rejects(service.submitConsultation({ spaceId: unbound.id, question: 'q', fromSessionId: 'session-asker-a' }), error => error.code === 'SPACE_NOT_BOUND')
    await assert.rejects(service.submitConsultation({ spaceId: unbound.id, question: '   ', fromSessionId: 'session-asker-a' }), error => error.code === 'INVALID_QUESTION')
    assert.equal(calls.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Home Repo consultations target one bound repository and reject missing, foreign or mismatched selectors', async () => {
  const probes = []
  const recalls = []
  const h = setup({ memoryAdapter: {
    configured: true,
    async statusForSpace(space) { probes.push(space.id); return { verdict: 'verified', publicBinding: { peerId: 'fixture' } } },
    async recall(spaceId) { recalls.push(spaceId); return { ok: true, entries: [] } },
  } })
  try {
    // Promote the bound single repo to coordination, then bind an out-of-tree business repo.
    h.store.enableHomeRepo({
      spaceId: h.spaceId,
      workspace: { id: 'ws-alpha', title: 'Alpha 工作区', path: path.join(h.root, 'ws-alpha') },
      repoFacts: {
        gitRoot: path.join(h.root, 'ws-alpha'),
        repoName: 'service-alpha',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    h.workspaceMembers.set('ws-biz', new Set(['session-biz-asker']))
    h.store.bindWorkspace({
      spaceId: h.spaceId,
      workspace: { id: 'ws-biz', title: 'Biz 工作区', path: path.join(h.root, 'ws-biz') },
      repoFacts: {
        gitRoot: path.join(h.root, 'ws-biz'),
        repoName: 'service-biz',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service-biz.git', host: 'github.com', owner: 'acme-org', repo: 'service-biz' },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'bob', host: 'github.com' },
      },
    })

    await assert.rejects(
      h.service.submitConsultation({ spaceId: h.spaceId, question: '未指定仓库', fromSessionId: 'session-biz-asker' }),
      error => error.code === 'TARGET_REPOSITORY_REQUIRED',
    )
    await assert.rejects(
      h.service.submitConsultation({ spaceId: h.spaceId, question: '跨空间选择', fromSessionId: 'session-biz-asker', repository: 'ws-beta' }),
      error => error.code === 'REPOSITORY_NOT_FOUND',
    )
    await assert.rejects(
      h.service.submitConsultation({ spaceId: h.spaceId, question: '来源不匹配', fromSessionId: 'session-asker-a', repository: 'ws-biz' }),
      error => error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )

    const result = await h.service.submitConsultation({ spaceId: h.spaceId, question: '多仓业务问题', consultId: 'consult-multi-biz', fromSessionId: 'session-biz-asker', repository: 'ws-biz' })
    assert.equal(result.accepted, true)
    const record = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'consults.json'), 'utf8')).consults['consult-multi-biz']
    assert.equal(record.repositoryWorkspaceId, 'ws-biz')
    assert.equal(record.ownerId, h.store.getSpace(h.spaceId).businessRepos[0].owner.id)
    const bound = h.store.getSpace(h.spaceId).businessRepos[0]
    assert.equal(typeof bound.owner.sessionId, 'string')
    assert.equal(h.store.getSpace(h.spaceId).homeRepo.owner, null)
    const created = h.calls.find(call => call.type === 'create')
    assert.equal(created.workspaceId, 'ws-biz')
    const status = h.service.getStatus(h.spaceId)
    assert.equal(status.repositories.length, 2)
    assert.equal(status.repositories.find(item => item.workspaceId === 'ws-biz').ownerSessionId, bound.owner.sessionId)

    // The owner answer must route back to the originating business-workspace session.
    h.emit(bound.owner.sessionId, 'assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-multi-biz', answer: '多仓业务答复' }) }] },
    })
    await flush()
    const ledger = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'consults.json'), 'utf8'))
    const reply = ledger.replies['reply:consult-multi-biz']
    assert.equal(reply.repositoryWorkspaceId, 'ws-biz')
    assert.equal(reply.routed, true)
    assert.equal(ledger.consults['consult-multi-biz'].status, 'answered')
    const routed = h.calls.filter(call => call.type === 'prompt').at(-1)
    assert.equal(routed.request.sessionId, 'session-biz-asker')
    assert.match(JSON.stringify(routed.request.content), /多仓业务答复/)
    assert.equal(h.store.getSpace(h.spaceId).homeRepo.owner, null)
    const configDir = path.join(h.root, 'ws-biz', '.openviking')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'config.local.json'), JSON.stringify({ version: 1, recall: { enabled: false } }))
    const probesBeforeSearch = probes.length
    const search = await h.service.searchOwnerMemory({ sessionId: bound.owner.sessionId, query: '旧结论' })
    assert.equal(search.ok, false)
    assert.match(search.reason, /recall.enabled=false/)
    assert.equal(probes.length, probesBeforeSearch)
    assert.deepEqual(recalls, [])
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('owner memory decision follows the workspace memory scope and is auditable per consultation', async () => {
  const { root, spaceId, store, calls, ctx, stateDir, service } = setup()
  try {
    // Default fixture has no memory plugin and no workspace config: memory is
    // reported unavailable, not degraded, and no policy is written anywhere.
    const first = await service.submitConsultation({ spaceId, consultId: 'consult-mem-d', question: '默认场景', fromSessionId: 'session-asker-a' })
    assert.equal(first.delivered, true)
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    let status = service.getStatus(spaceId)
    assert.equal(status.memory.verdict, 'memory-unavailable')
    assert.equal(status.memory.policyMode, null)
    assert.equal(status.memory.policyApplied, false, 'without the memory plugin the policy is not written')
    assert.equal(status.memory.sharedUserRootRisk, 'cannot-rule-out')
    const ledger = JSON.parse(fs.readFileSync(path.join(root, 'consult-state', 'consults.json'), 'utf8'))
    assert.equal(ledger.consults['consult-mem-d'].memory.policyMode, null)
    assert.equal(ledger.consults['consult-mem-d'].memory.verdict, 'memory-unavailable')

    // The mocked owner charter records the unavailable notice.
    const agentInjects = JSON.stringify(calls.find(c => c.type === 'inject'))
    assert.match(agentInjects, /外部长期记忆不可用/)
    assert.match(agentInjects, /不另建记忆系统/)

    // A workspace that declares peer.id + actor is still not trusted: the repo can
    // rewrite these files, and the user root is shared. Memory stays off.
    memoryWorkspace(store.getSpace(spaceId).repo.workspacePath, { peerId: 'hive-space-alpha', peerScope: 'actor' })
    const plugin = policyStub()
    const store2 = openHiveStore(path.join(root, 'spaces.json'))
    const service2 = createConsultService({ ctx, store: store2, stateDir, memoryServiceProvider: () => plugin })
    await service2.submitConsultation({ spaceId, consultId: 'consult-mem-s', question: '隔离场景', fromSessionId: 'session-asker-a' })
    status = service2.getStatus(spaceId)
    assert.equal(status.memory.verdict, 'memory-degraded')
    assert.equal(status.memory.policyMode, 'off')
    assert.equal(status.memory.policyApplied, true)
    assert.equal(status.memory.diagnosticPeerId, 'hive-space-alpha')
    assert.deepEqual(plugin.calls, [{ sessionId: ownerSessionId, mode: 'off' }])
    const ledger2 = JSON.parse(fs.readFileSync(path.join(root, 'consult-state', 'consults.json'), 'utf8'))
    assert.equal(ledger2.consults['consult-mem-s'].memory.verdict, 'memory-degraded')
    assert.equal(ledger2.consults['consult-mem-s'].memory.isolation, 'unverified')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('with the memory plugin mounted but an unproven scope, the owner session policy is explicitly off', async () => {
  const { root, spaceId, store, ctx, stateDir } = setup()
  try {
    const plugin = policyStub()
    const service2 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => plugin })
    await service2.submitConsultation({ spaceId, consultId: 'consult-mem-off', question: '无法证明隔离', fromSessionId: 'session-asker-a' })
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    // No resolver on this stub: the in-process LRU override is the fallback.
    assert.deepEqual(plugin.calls, [{ sessionId: ownerSessionId, mode: 'off' }])
    const status = service2.getStatus(spaceId)
    assert.equal(status.memory.verdict, 'memory-degraded')
    assert.equal(status.memory.policyApplied, true)
    assert.equal(status.memory.policyMode, 'off')
    assert.equal(status.memory.policyVia, 'setSessionPolicy')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the resolver entry covers the owner speaking directly and survives a restart', async () => {
  const { root, spaceId, store, ctx, stateDir } = setup()
  try {
    const plugin = policyStub({ withResolver: true })
    const service2 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => plugin })
    await service2.submitConsultation({ spaceId, consultId: 'consult-mem-r', question: '解析器场景', fromSessionId: 'session-asker-a' })
    const ownerSessionId = store.getSpace(spaceId).repo.owner.sessionId
    assert.equal(plugin.resolvers.length, 1)
    assert.equal(plugin.resolvers[0](ownerSessionId), 'off')
    assert.equal(plugin.resolvers[0]('session-someone-else'), 'normal')
    assert.equal(plugin.getSessionPolicy(ownerSessionId), 'off')
    assert.equal(plugin.getSessionPolicy('session-asker-a'), 'normal')

    // A pre-existing `normal` override masks the resolver (policy.mjs reads
    // overrides first), so the next consultation must notice and override it.
    plugin.setSessionPolicy(ownerSessionId, 'normal')
    assert.equal(plugin.getSessionPolicy(ownerSessionId), 'normal')
    await service2.submitConsultation({ spaceId, consultId: 'consult-mem-r2', question: '覆盖已有 normal', fromSessionId: 'session-asker-a' })
    assert.equal(plugin.getSessionPolicy(ownerSessionId), 'off')
    assert.equal(plugin.getSessionPolicy('session-asker-a'), 'normal', 'ordinary sessions keep their policy')

    // Hive scope exit disposes the resolver and restores the previous own policy.
    const ownerPolicyBeforeExit = plugin.getSessionPolicy(ownerSessionId)
    for (const dispose of ctx._disposers.splice(0)) dispose()
    assert.equal(ownerPolicyBeforeExit, 'off')
    assert.equal(plugin.resolvers.length, 0)
    // The pre-existing own override is restored, not silently dropped.
    assert.equal(plugin.overrides.get(ownerSessionId), 'normal')

    // A new Host process (fresh service) re-registers from spaces.json.
    const restartedPlugin = policyStub({ withResolver: true })
    const service3 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => restartedPlugin })
    service3.ensureMemoryEnforcement()
    assert.equal(restartedPlugin.resolvers.length, 1)
    assert.equal(restartedPlugin.resolvers[0](ownerSessionId), 'off')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a present but policy-incapable service is not treated as a missing plugin; the consult fails closed', async () => {
  const { root, spaceId, store, ctx, calls, stateDir } = setup()
  try {
    const service2 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => ({}) })
    await assert.rejects(
      service2.submitConsultation({ spaceId, consultId: 'consult-mem-incapable', question: '服务不支持策略', fromSessionId: 'session-asker-a' }),
      error => error instanceof ConsultError && error.code === 'MEMORY_POLICY_UNAVAILABLE',
    )
    assert.equal(calls.filter(c => c.type === 'prompt').length, 0)
    const status = service2.getStatus(spaceId)
    assert.equal(status.memory.verdict, 'memory-degraded') // not 'memory-unavailable'
    assert.equal(status.memory.policyApplied, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a service that applies a weaker mode than required is reported as a failed policy', async () => {
  const { root, spaceId, store, ctx, calls, stateDir } = setup()
  try {
    const weak = { setSessionPolicy() { return 'read-only' }, getSessionPolicy() { return 'read-only' } }
    const service2 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => weak })
    await assert.rejects(
      service2.submitConsultation({ spaceId, consultId: 'consult-mem-weak', question: '策略不足', fromSessionId: 'session-asker-a' }),
      error => error instanceof ConsultError && error.code === 'MEMORY_POLICY_UNAVAILABLE',
    )
    assert.equal(calls.filter(c => c.type === 'prompt').length, 0)
    const status = service2.getStatus(spaceId)
    assert.equal(status.memory.policyApplied, false)
    assert.match(status.memory.policyError, /覆盖后实际策略仍不是 off/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('when a mounted memory plugin cannot be constrained, the consultation fails closed before delivery', async () => {
  const { root, spaceId, store, ctx, calls, stateDir } = setup()
  try {
    const plugin = { setSessionPolicy() { throw new Error('policy store locked') }, getSessionPolicy() { return 'normal' } }
    const service2 = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => plugin })
    await assert.rejects(
      service2.submitConsultation({ spaceId, consultId: 'consult-mem-blocked', question: '策略不可写', fromSessionId: 'session-asker-a' }),
      error => error instanceof ConsultError && error.code === 'MEMORY_POLICY_UNAVAILABLE',
    )
    // No owner turn may be started on a path that could recall the shared root.
    assert.equal(calls.filter(c => c.type === 'prompt').length, 0)
    const status = service2.getStatus(spaceId)
    assert.equal(status.memory.policyApplied, false)
    assert.match(status.memory.policyError, /policy store locked/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
