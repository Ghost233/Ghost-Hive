import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService, ConsultError, withoutConsultDeliveries } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { detectWriteRequest, OWNER_WRITE_CONFIG_ENTRY } from '../../plugin/dsh-ghost-hive/lib/consult-capability.js'
import { parseReplyBatchEnvelope, REPLY_BATCH_REQUEST_PREFIX } from '../../plugin/dsh-ghost-hive/lib/consult-receipts.js'

function makeMultiRepoHarness({ assertSpaceActive = null, repoCount = 60, replyBatch = null, coalesce = null, onReplyRouted = null, initialPreset = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-mgr-receipts-'))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Fleet', multiRepoMode: true })
  const coordPath = path.join(root, 'ws-coord')
  fs.mkdirSync(coordPath, { recursive: true })
  store.enableMultiRepo({
    spaceId: space.id,
    workspace: { id: 'ws-coord', title: 'coord', path: coordPath },
    repoFacts: {
      gitRoot: coordPath, repoName: 'coord',
      remote: { name: 'origin', url: 'https://github.com/acme-org/coord.git', host: 'github.com', owner: 'acme-org', repo: 'coord' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'session-manager' })
  const repoIds = []
  const workspaceMembers = new Map([['ws-coord', new Set(['session-manager'])]])
  for (let i = 1; i <= repoCount; i += 1) {
    const id = 'ws-repo-' + String(i).padStart(2, '0')
    const name = 'svc-' + String(i).padStart(2, '0')
    const repoPath = path.join(root, id)
    fs.mkdirSync(repoPath, { recursive: true })
    store.bindWorkspace({
      spaceId: space.id,
      workspace: { id, title: name, path: repoPath },
      repoFacts: {
        gitRoot: repoPath, repoName: name,
        remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    workspaceMembers.set(id, new Set())
    repoIds.push(id)
  }
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const presets = new Map()
  const listeners = []
  let seq = 0
  const ensureLive = sessionId => {
    if (!events.has(sessionId)) events.set(sessionId, [])
    if (!liveSessions.has(sessionId)) {
      liveSessions.set(sessionId, {
        id: sessionId,
        append(type, data) { emit(sessionId, type, data) },
        snapshotEvents() { return events.get(sessionId) ?? [] },
      })
    }
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        status: 'idle',
        injected: [],
        inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) },
      })
    }
    return liveSessions.get(sessionId)
  }
  ensureLive('session-manager')
  const emit = (sessionId, type, data) => {
    if (!events.has(sessionId)) events.set(sessionId, [])
    const event = { seq: ++seq, sessionId, type, data }
    events.get(sessionId).push(event)
    for (const fn of listeners) fn({ id: sessionId }, event)
  }
  let evidenceProbes = 0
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
        const sessionId = 'session-owner-' + workspaceId
        workspaceMembers.get(workspaceId).add(sessionId)
        ensureLive(sessionId)
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) {
        calls.push({ type: 'prompt', request: structuredClone(request) })
        return { accepted: true }
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
      async readEvents({ sessionId }) {
        evidenceProbes += 1
        return { events: events.get(sessionId) ?? [] }
      },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: {
      set(session, preset) {
        presets.set(session.id, initialPreset ?? preset)
        calls.push({ type: 'preset', sessionId: session.id, preset: initialPreset ?? preset })
        session.append?.('permission/preset', { preset: initialPreset ?? preset })
      },
      current(session) { return presets.get(session?.id) ?? null },
    },
    on(name, fn) { if (name === 'session/event') listeners.push(fn) },
  }
  const stateDir = path.join(root, 'consult-state')
  const service = createConsultService({
    ctx, store, stateDir, replyBatch, coalesce, onReplyRouted, assertSpaceActive,
    assertCoordinator: (spaceId, sessionId) => spaceId === space.id && sessionId === 'session-manager',
  })
  return {
    root, store, spaceId: space.id, repoIds, stateDir, ctx, calls, events, agents, liveSessions, presets, workspaceMembers, emit, service,
    getEvidenceProbes: () => evidenceProbes,
    cleanup() { service.dispose(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await tick(15)
  }
  throw new Error('waitFor timed out')
}

test('detectWriteRequest blocks explicit write commands and preserves ordinary read-only consultations', () => {
  const blockedSamples = [
    '请直接修改 README.md 并提交 PR。',
    '请更新本仓配置，把 timeout 改成 30s。',
    '请修改 lib/config.js 中的超时参数。',
    '请删除废弃文件 old.js。',
    '麻烦改一下代码并推送到 dev 分支。',
    '请把这 60 个仓库的 README 改成新版本。',
    'Please modify src/app.js and commit the change.',
    'Please update package.json and open a PR.',
    'Please edit README.md directly.',
  ]
  for (const sample of blockedSamples) {
    assert.equal(detectWriteRequest(sample).requiresWrite, true, `expected blocked: ${sample}`)
  }
  const allowedSamples = [
    '模块边界是什么？',
    '如何修改 auth.js 才能支持 OAuth？',
    '请分析以下修改方案：需要改动哪些文件？',
    '修改 README.md 会有什么风险？',
    '请不要直接修改主检出，仅做只读调查。',
    '如果把 timeout 改成 30s 会有什么影响？',
    '请给出代码修改建议。',
    '请核对 PR #12 的改动是否符合契约',
    'Please review the proposed changes in src/app.js.',
    'How should we edit config.json?',
    'Do not modify the repository; just explain the architecture.',
    '[HIVE-PLAN-HANDOFF] 计划 p1\n请直接修改 auth.js 并给出 planReceipt。',
    '[HIVE-REPO-NOTE-REQUEST] 请为仓库生成权威说明。',
    '[HIVE-REPO-NOTE-CHECK] 请核对职责是否变化。',
  ]
  for (const sample of allowedSamples) {
    assert.equal(detectWriteRequest(sample).requiresWrite, false, `expected allowed: ${sample}`)
  }
  assert.equal(detectWriteRequest('请说明边界', { requireWrite: true }).requiresWrite, true)
  assert.equal(detectWriteRequest('请说明边界', { requestedWrites: ['README.md'] }).requiresWrite, true)
  assert.equal(detectWriteRequest('请直接修改 README.md', { mode: 'read-only' }).requiresWrite, true)
  assert.equal(detectWriteRequest('请将 GitHub 账号固定为 fixture', { requireWrite: false }).requiresWrite, true)
  assert.equal(detectWriteRequest('请只读核对是否已固定 GitHub 账号').requiresWrite, false)
})

test('60 read-only owners: batch preflight blocks modification consults with zero wakeups and points to config entry', async () => {
  const h = makeMultiRepoHarness({ repoCount: 60 })
  try {
    const requests = h.repoIds.map((repository, i) => ({
      spaceId: h.spaceId,
      repository,
      consultId: 'mod-' + String(i + 1).padStart(2, '0'),
      question: '请直接修改 README.md 并提交 PR。',
      fromSessionId: 'session-manager',
      fromLabel: '主管',
    }))
    const res = await h.service.submitConsultationBatch({ requests })
    assert.equal(res.accepted, false)
    assert.equal(res.preflightFailed, true)
    assert.equal(res.status, 'preflight-blocked')
    assert.equal(res.total, 60)
    assert.equal(res.blockedCount, 60)
    assert.equal(res.readOnlyWriteBlockedCount, 60)
    assert.equal(res.sentCount, 0)
    assert.deepEqual(res.configEntry, OWNER_WRITE_CONFIG_ENTRY)
    assert.ok(res.summary.includes(OWNER_WRITE_CONFIG_ENTRY.formalTakeoverTool))
    assert.ok(res.summary.includes(OWNER_WRITE_CONFIG_ENTRY.permissionSetting))
    assert.ok(res.summary.includes(OWNER_WRITE_CONFIG_ENTRY.ownerProfileTool))
    assert.equal(h.calls.filter(c => c.type === 'create').length, 0, 'zero owner sessions created')
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 0, 'zero prompts sent')
    assert.equal(h.service.getStatus(h.spaceId).consults.length, 0, 'zero ledger rows written')

    // Single submitConsultation (hive_consult_owner path) also blocks before creating a session.
    await assert.rejects(
      h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-01', consultId: 'single-mod', question: '请修改 lib/a.js 并推送到 dev。', fromSessionId: 'session-manager' }),
      err => err instanceof ConsultError && err.code === 'OWNER_READ_ONLY_WRITE_REQUEST' && err.message.includes('hive_takeover_issue') && err.details?.configEntry?.permissionSetting === 'permissionPresets',
    )
    assert.equal(h.calls.filter(c => c.type === 'create').length, 0)
  } finally {
    h.cleanup()
  }
})

test('mixed batch with allowPartial sends only ordinary read-only consults; writable owner accepts write consult', async () => {
  const h = makeMultiRepoHarness({ repoCount: 4 })
  try {
    const requests = [
      { spaceId: h.spaceId, repository: 'ws-repo-01', consultId: 'w1', question: '请直接修改 config.json。', fromSessionId: 'session-manager' },
      { spaceId: h.spaceId, repository: 'ws-repo-02', consultId: 'w2', question: '请分析模块边界是什么？', fromSessionId: 'session-manager' },
      { spaceId: h.spaceId, repository: 'ws-repo-03', consultId: 'w3', question: '如何修改 auth.js 才能兼容旧版？', fromSessionId: 'session-manager' },
      { spaceId: h.spaceId, repository: 'ws-repo-04', consultId: 'w4', question: '请编辑 README.md。', fromSessionId: 'session-manager' },
    ]
    const defaultBlocked = await h.service.submitConsultationBatch({ requests })
    assert.equal(defaultBlocked.preflightFailed, true)
    assert.equal(defaultBlocked.sentCount, 0)
    assert.equal(defaultBlocked.allowedCount, 2)
    assert.equal(defaultBlocked.readOnlyWriteBlockedCount, 2)

    const partial = await h.service.submitConsultationBatch({ requests, allowPartial: true })
    assert.equal(partial.status, 'partial-delivered')
    assert.equal(partial.sentCount, 2)
    assert.equal(partial.deliveredCount, 2)
    assert.equal(partial.blockedCount, 2)
    assert.deepEqual(h.calls.filter(c => c.type === 'create').map(c => c.workspaceId), ['ws-repo-02', 'ws-repo-03'])

    // Existing owner session explicitly marked writable by host is allowed to receive a write request.
    const writable = makeMultiRepoHarness({ repoCount: 1, initialPreset: 'workspace-write' })
    try {
      const created = await writable.ctx.sessionController.create({ workspaceId: 'ws-repo-01' })
      writable.store.setOwnerSession({ spaceId: writable.spaceId, workspaceId: 'ws-repo-01', sessionId: created.sessionId })
      writable.presets.set(created.sessionId, 'workspace-write')
      const ok = await writable.service.submitConsultation({ spaceId: writable.spaceId, repository: 'ws-repo-01', consultId: 'rw-1', question: '请直接修改 config.json。', fromSessionId: 'session-manager' })
      assert.equal(ok.delivered, true)
    } finally {
      writable.cleanup()
    }
  } finally {
    h.cleanup()
  }
})

test('60 owners replying to manager coalesce into 1 batched prompt with intact per-item ledger, planReceipt callbacks, and history filter', async () => {
  const notified = []
  const h = makeMultiRepoHarness({
    repoCount: 60,
    replyBatch: { enabled: true, debounceMs: 80, maxBatchSize: 64 },
    onReplyRouted: info => notified.push(info),
  })
  try {
    const submitted = []
    for (let i = 0; i < h.repoIds.length; i += 1) {
      const repository = h.repoIds[i]
      const consultId = 'ro-' + String(i + 1).padStart(2, '0')
      const res = await h.service.submitConsultation({
        spaceId: h.spaceId, repository, consultId,
        question: '请说明本仓模块边界。',
        fromSessionId: 'session-manager', fromLabel: '主管',
      })
      submitted.push({ consultId, ownerSessionId: res.ownerSessionId, ownerId: res.ownerId, repository })
    }
    // All 60 owners reply within the debounce window.
    for (let i = 0; i < submitted.length; i += 1) {
      const item = submitted[i]
      const payload = {
        consultId: item.consultId,
        answer: `仓库 ${item.repository} 边界说明`,
        ...(i < 3 ? { planReceipt: { repoKey: item.repository, ownerId: item.ownerId, issueKeys: [`acme-org/r#${i + 1}`], items: [{ issueKey: `acme-org/r#${i + 1}`, ownerId: item.ownerId, result: 'accepted', splitSummary: 'ok' }] } } : {}),
      }
      h.emit(item.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify(payload) }] } })
    }
    await waitFor(() => h.service.getStatus(h.spaceId).replies.length === 60)
    // Before debounce fires: zero manager wakeups!
    assert.equal(h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-manager').length, 0)
    assert.equal(h.service.getReplyBatchStatus('session-manager').queuedReplyCount, 60)

    // Wait for single debounced flush.
    await waitFor(() => h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-manager').length === 1)
    await tick(120)
    const mgrPrompts = h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-manager').map(c => c.request)
    assert.equal(mgrPrompts.length, 1, 'all 60 replies wake manager exactly once')
    assert.equal(mgrPrompts[0].mode, 'queue')
    assert.ok(mgrPrompts[0].requestId.startsWith(REPLY_BATCH_REQUEST_PREFIX))
    const batchParsed = parseReplyBatchEnvelope(mgrPrompts[0].content[0].text)
    assert.ok(batchParsed)
    assert.equal(batchParsed.count, 60)
    assert.equal(batchParsed.replies.length, 60)
    assert.equal(new Set(batchParsed.replies.map(r => r.consultId)).size, 60)

    const st = h.service.getStatus(h.spaceId)
    assert.equal(st.pendingCount, 0)
    assert.equal(st.pendingReplyCount, 0)
    assert.equal(st.pendingReplyBatchCount, 0)
    assert.equal(st.replyBatches.length, 1)
    assert.equal(st.replyBatches[0].status, 'delivered')
    assert.equal(st.replyBatches[0].count, 60)
    assert.equal(st.replies.every(r => r.routed === true && r.status === 'routed-to-origin' && r.replyBatch?.requestId === mgrPrompts[0].requestId), true)
    assert.equal(st.consults.every(c => c.status === 'answered'), true)
    assert.equal(notified.length, 3, 'onReplyRouted fires once per reply carrying planReceipt')

    // withoutConsultDeliveries filters the exact batch message while keeping normal user messages.
    const msg = {
      id: 'm-batch', role: 'user',
      content: mgrPrompts[0].content,
      source: { kind: 'user', rpcId: mgrPrompts[0].requestId },
    }
    const normal = {
      id: 'm-user', role: 'user',
      content: [{ type: 'text', text: '普通用户消息' }],
      source: { kind: 'user', rpcId: 'user-1' },
    }
    const filtered = h.service.withoutDeliveries([
      { seq: 1, sessionId: 'session-manager', type: 'agent/inbox/spliced', data: { inserted: [msg] } },
      { seq: 2, sessionId: 'session-manager', type: 'user/message', data: msg },
      { seq: 3, sessionId: 'session-manager', type: 'user/message', data: normal },
    ], 'session-manager')
    assert.equal(filtered.some(e => e.type === 'user/message' && e.data.id === 'm-batch'), false)
    assert.equal(filtered.some(e => e.type === 'user/message' && e.data.id === 'm-user'), true)

    // Direct function check on exported withoutConsultDeliveries with empty ledger is unchanged.
    assert.equal(withoutConsultDeliveries([filtered[0]], { version: 1, consults: {}, replies: {}, replyBatches: {} }, 'session-manager').length, 1)
  } finally {
    h.cleanup()
  }
})

test('batched reply delivery reconciles lost receipt without blind resend and recovers sending state on restart', async () => {
  const h = makeMultiRepoHarness({
    repoCount: 3,
    replyBatch: { enabled: true, debounceMs: 5000, maxBatchSize: 10 },
  })
  try {
    const submitted = []
    for (const repository of h.repoIds) {
      const r = await h.service.submitConsultation({
        spaceId: h.spaceId, repository, consultId: 'rel-' + repository,
        question: '请说明职责边界。', fromSessionId: 'session-manager',
      })
      submitted.push({ consultId: r.consultId, ownerSessionId: r.ownerSessionId })
    }
    for (const item of submitted) {
      h.emit(item.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: item.consultId, answer: '答复 ' + item.consultId }) }] } })
    }
    await waitFor(() => h.service.getReplyBatchStatus('session-manager').queuedReplyCount === 3)

    // Simulate lost receipt: prompt throws without landing in native inbox.
    let attempts = 0
    const originalPrompt = h.ctx.sessionController.prompt
    h.ctx.sessionController.prompt = async req => {
      attempts += 1
      h.calls.push({ type: 'prompt', request: structuredClone(req) })
      throw new Error('transport lost')
    }
    const failed = await h.service.flushReplyBatches('session-manager')
    assert.equal(attempts, 1)
    assert.equal(failed.unknownBatches, 1)
    assert.equal(h.service.getStatus(h.spaceId).replyBatches[0].status, 'delivery-unknown')
    assert.equal(h.service.getStatus(h.spaceId).replies.every(r => r.status === 'delivery-unknown' && r.routed === false), true)

    // Replaying owner message must NOT resend while batch is delivery-unknown.
    h.emit(submitted[0].ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: submitted[0].consultId, answer: '答复 ' + submitted[0].consultId }) }] } })
    await tick(30)
    assert.equal(attempts, 1, 'replay must not blindly resend delivery-unknown batch')

    // Now simulate the batch actually landed in native inbox and reconcileInFlight runs.
    const batchReqId = h.service.getStatus(h.spaceId).replyBatches[0].requestId
    h.emit('session-manager', 'user/message', { id: 'landed-1', role: 'user', content: [{ type: 'text', text: 'landed' }], source: { kind: 'user', rpcId: batchReqId } })
    const probesBefore = h.getEvidenceProbes()
    const rec = await h.service.reconcileInFlight({ spaceId: h.spaceId })
    assert.equal(rec.counts.answered, 3)
    assert.equal(h.service.getStatus(h.spaceId).replyBatches[0].status, 'delivered')
    assert.equal(h.service.getStatus(h.spaceId).replies.every(r => r.routed === true && r.status === 'routed-to-origin'), true)
    // Batch evidence probe is cached per batch requestId.
    assert.equal(attempts, 1)
    assert.ok(h.getEvidenceProbes() - probesBefore <= 4)

    // Simulate restart with a batch stuck in sending -> recovered as delivery-unknown.
    h.ctx.sessionController.prompt = originalPrompt
    const ledgerPath = path.join(h.stateDir, 'consults.json')
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    raw.replyBatches['rbatch-stuck'] = { batchId: 'rbatch-stuck', requestId: 'hive:reply-batch:rbatch-stuck', spaceId: h.spaceId, toSessionId: 'session-manager', replyIds: ['r-stuck'], consultIds: ['c-stuck'], count: 1, status: 'sending', attempts: 1, createdAt: new Date().toISOString() }
    raw.replies['r-stuck'] = { replyId: 'r-stuck', consultId: 'c-stuck', spaceId: h.spaceId, fromSessionId: 'x', toSessionId: 'session-manager', answer: 'hi', routed: false, status: 'reply-batching', replyBatch: { batchId: 'rbatch-stuck', requestId: 'hive:reply-batch:rbatch-stuck', count: 1 } }
    fs.writeFileSync(ledgerPath, JSON.stringify(raw, null, 2) + '\n')
    const reopened = createConsultService({ ctx: h.ctx, store: h.store, stateDir: h.stateDir, replyBatch: { enabled: true, debounceMs: 5000 } })
    try {
      const st = reopened.getStatus(h.spaceId)
      assert.equal(st.replyBatches.find(b => b.batchId === 'rbatch-stuck').status, 'delivery-unknown')
      assert.equal(st.replies.find(r => r.replyId === 'r-stuck').status, 'delivery-unknown')
    } finally {
      reopened.dispose()
    }
  } finally {
    h.cleanup()
  }
})

test('single reply stays [HIVE-CONSULT-REPLY] and oversized replies chunk without loss', async () => {
  const h = makeMultiRepoHarness({
    repoCount: 3,
    replyBatch: { enabled: true, debounceMs: 5000, maxBatchSize: 2, maxBatchChars: 1600 },
  })
  try {
    const r1 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-01', consultId: 'one', question: '职责是什么？', fromSessionId: 'session-manager' })
    h.emit(r1.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'one', answer: '单条答复' }) }] } })
    await waitFor(() => h.service.getReplyBatchStatus('session-manager').queuedReplyCount === 1)
    const s = await h.service.flushReplyBatches('session-manager')
    assert.equal(s.singleDelivered, 1)
    assert.equal(s.deliveredBatches, 0)
    const singlePrompt = h.calls.find(c => c.type === 'prompt' && c.request.sessionId === 'session-manager').request
    assert.equal(singlePrompt.requestId, 'hive:reply:one')
    assert.ok(singlePrompt.content[0].text.startsWith('[HIVE-CONSULT-REPLY] '))

    // Now 2 more replies that exceed maxBatchSize=2 when combined? No, 3rd reply pushes second chunk.
    const r2 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-02', consultId: 'two', question: '职责是什么？', fromSessionId: 'session-manager' })
    const r3 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-03', consultId: 'three', question: '职责是什么？', fromSessionId: 'session-manager' })
    const longAns = 'x'.repeat(900)
    h.emit(r2.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'two', answer: longAns }) }] } })
    h.emit(r3.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'three', answer: longAns }) }] } })
    await waitFor(() => h.service.getReplyBatchStatus('session-manager').queuedReplyCount === 2)
    const s2 = await h.service.flushReplyBatches('session-manager')
    assert.equal(s2.deliveredReplies, 2)
    assert.equal(s2.singleDelivered, 2, 'maxBatchChars splits oversized replies into single envelopes without loss')
  } finally {
    h.cleanup()
  }
})

test('default coalesce-backed replyBatch sends single idle consult immediately, batches bursts, and clears replyBatch on accepted:false', async () => {
  const h = makeMultiRepoHarness({
    repoCount: 3,
    coalesce: { enabled: true, debounceMs: 80, shouldQueue: () => false },
  })
  try {
    // Single consult to idle manager delivers immediately without waiting for debounceMs.
    const r1 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-01', consultId: 'solo-1', question: '模块边界是什么？', fromSessionId: 'session-manager' })
    h.emit(r1.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'solo-1', answer: '单条立即回投' }) }] } })
    await tick(25)
    const soloPrompts = h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-manager').map(c => c.request)
    assert.equal(soloPrompts.length, 1)
    assert.equal(soloPrompts[0].requestId, 'hive:reply:solo-1')

    // Two concurrent consults automatically batch; explicit accepted:false clears replyBatch so retryReply succeeds.
    const r2 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-02', consultId: 'rej-1', question: '模块边界是什么？', fromSessionId: 'session-manager' })
    const r3 = await h.service.submitConsultation({ spaceId: h.spaceId, repository: 'ws-repo-03', consultId: 'rej-2', question: '模块边界是什么？', fromSessionId: 'session-manager' })
    const origPrompt = h.ctx.sessionController.prompt
    let rejected = false
    h.ctx.sessionController.prompt = async req => {
      h.calls.push({ type: 'prompt', request: structuredClone(req) })
      if (!rejected && req.requestId.startsWith(REPLY_BATCH_REQUEST_PREFIX)) { rejected = true; return { accepted: false } }
      return { accepted: true }
    }
    h.emit(r2.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'rej-1', answer: '答复 A' }) }] } })
    h.emit(r3.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'rej-2', answer: '答复 B' }) }] } })
    await waitFor(() => h.service.getStatus(h.spaceId).replyBatches.some(b => b.status === 'delivery-failed'))
    const rejReply = h.service.getStatus(h.spaceId).replies.find(r => r.consultId === 'rej-1')
    assert.equal(rejReply.status, 'route-rejected')
    assert.equal(rejReply.replyBatch, undefined, 'explicit rejection clears replyBatch so single retry is not blocked')
    h.ctx.sessionController.prompt = origPrompt
    const retried = await h.service.retryReply({ spaceId: h.spaceId, replyId: rejReply.replyId })
    assert.equal(retried.routed, true)
  } finally {
    h.cleanup()
  }
})

test('staggered owner replies wait for the group and remain queued through a pause', async () => {
  let active = true
  const h = makeMultiRepoHarness({ repoCount: 5, assertSpaceActive: () => active, coalesce: { enabled: true, debounceMs: 25, shouldQueue: () => false } })
  try {
    const requests = h.repoIds.map(repository => ({ spaceId: h.spaceId, repository, question: '请核对接口范围', fromSessionId: 'session-manager', coordinator: true }))
    const batch = await h.service.submitConsultationBatch({ requests })
    assert.equal(batch.deliveredCount, 5)
    const prompts = () => h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-manager')
    for (const [i, item] of batch.deliveries.entries()) {
      if (i === 4) active = false
      const payload = JSON.stringify({ consultId: item.consultId, answer: '已核对' })
      h.emit(item.ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + payload }] } })
      await waitFor(() => h.service.getReplyBatchStatus('session-manager').queuedReplyCount === i + 1)
      await tick(45)
      assert.equal(prompts().length, 0)
    }
    active = true
    await h.service.flushReplyBatches()
    assert.equal(prompts().length, 1)
    assert.equal(h.service.getStatus(h.spaceId).pendingReplyCount, 0)
  } finally { h.cleanup() }
})
