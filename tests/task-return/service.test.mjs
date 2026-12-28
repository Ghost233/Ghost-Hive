import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { attemptNoticeDelivery } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { createTaskReturnService } from '../../plugin/dsh-ghost-hive/lib/task-return/index.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

function bindSpace(store, root, name, workspaceId, repoName) {
  const space = store.createSpace({ name })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspaceId, title: name + ' 工作区', path: path.join(root, workspaceId) },
    repoFacts: {
      gitRoot: path.join(root, workspaceId),
      repoName,
      remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  return store.getSpace(space.id)
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-task-return-'))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = bindSpace(store, root, 'Alpha', 'ws-alpha', 'service-a')
  store.setManagerSession({ spaceId: space.id, sessionId: 'sess-manager' })

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const lifecycle = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
  const agents = new Map()
  const agentCalls = []
  for (const id of ['sess-manager', 'sess-owner-b', 'sess-exec-a', 'sess-exec-b']) {
    agents.set(id, {
      id, status: 'idle', injected: [],
      inject(message) { this.injected.push(message); agentCalls.push({ sessionId: id, message }) },
    })
  }
  let seq = 0
  const events = new Map()
  const sessions = new Map()
  const workspaceMembers = new Map([['ws-alpha', new Set(['sess-manager', 'sess-owner-b'])]])
  const ctx = {
    logger: { info() {}, warn() {} },
    agents: { get: id => agents.get(id) },
    workspaceRegistry: {
      get(id) { return workspaceMembers.has(id) ? { id, path: path.join(root, id), sessionIds: [...workspaceMembers.get(id)] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessions: { get: id => sessions.get(id) },
    sessionController: {
      async create({ workspaceId }) {
        const sessionId = 'sess-owner-' + (++seq)
        workspaceMembers.get(workspaceId)?.add(sessionId)
        events.set(sessionId, [])
        const session = { id: sessionId, append(type, data) { const ev = { seq: events.get(sessionId).length + 1, type, data }; events.get(sessionId).push(ev) } }
        sessions.set(sessionId, session)
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(m) { this.injected.push(m) } })
        return { sessionId }
      },
      async rename() { return { title: 'owner', seq: 1 } },
      async prompt() { return { accepted: true } },
      async resolveAgent(sessionId) { return agents.has(sessionId) ? { agent: agents.get(sessionId) } : null },
      async list() { return { items: [...agents.keys()].map(sessionId => ({ sessionId })) } },
    },
    permissionPresets: { set() {} },
    on() {},
    effect(fn) { const d = fn(); return d ?? (() => {}) },
  }
  const consult = createConsultService({ ctx, store, stateDir: path.join(stateDir, 'consult'), memoryServiceProvider: () => null, memoryAdapter: null })
  const taskReturn = createTaskReturnService({
    stateDir, store, intakeStore, executionStore, consult, lifecycle, ctx,
  })
  return { root, stateDir, store, space: store.getSpace(space.id), intakeStore, executionStore, lifecycle, consult, taskReturn, ctx, agents, agentCalls }
}

function issue(number, title) {
  return {
    url: 'https://github.com/acme-org/service-a/issues/' + number,
    title, state: 'OPEN', labels: [], bodyExcerpt: '', updatedAt: '2026-12-26T00:00:00Z', closedAt: null,
  }
}

function take(env, { number, title, sessionId, claimMainSession, parentKey = null, role = 'root' }) {
  const ref = parseIssueReference('acme-org/service-a#' + number)
  const { record } = env.intakeStore.takeOver({
    space: env.store.getSpace(env.space.id), ref, issue: issue(number, title),
    sessionId, startRequested: true, parentKey, role, claimMainSession,
  })
  if (sessionId === 'sess-manager' || claimMainSession === false) {
    const execSession = number === 10 ? 'sess-exec-a' : 'sess-exec-b'
    const seat = env.executionStore.acquireSeat({
      space: env.store.getSpace(env.space.id), intake: record,
      slot: { status: 'granted', slotId: 'slot-' + number, issueKey: record.repoKey + '#' + number, spaceId: env.space.id, resources: [] },
    })
    env.executionStore.update(seat.record.id, next => { next.sessionId = execSession; next.originalSessionId = execSession; next.sessions = [{ sessionId: execSession, reason: 'initial', replaces: null }] })
  }
  return record
}

function stateSnapshot(dir) {
  const out = {}
  const walk = current => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

function noticesOf(env, sessionId) {
  return env.agents.get(sessionId).injected.filter(m => m.source?.kind === 'hive-status')
    .map(m => JSON.parse(m.content[0].text.slice('[HIVE-STATUS] '.length)))
}

test('主动暂停只收件，重载拒绝新结果，恢复后按原归属各投递一次', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  take(env, { number: 10, title: '主任务', sessionId: 'sess-manager', claimMainSession: true })
  take(env, { number: 20, title: '业务任务', sessionId: 'sess-owner-b', claimMainSession: false })
  let phase = 'settings'
  const lifecycle = { canAct: () => phase === 'active', isManuallyPaused: () => phase === 'settings' }
  const open = () => createTaskReturnService({ ...env, lifecycle })
  const service = open()
  const a = { reference: 'acme-org/service-a#10', summary: '甲', evidence: ['a'], sessionId: 'sess-exec-a' }
  const b = { reference: 'acme-org/service-a#20', summary: '乙', evidence: ['b'], sessionId: 'sess-owner-b' }
  await assert.rejects(service.returnResult({ ...a, sessionId: 'stranger' }))
  const results = await Promise.all([a, b, a].map(input => service.returnResult(input)))
  assert.deepEqual(results.map(r => r.counted), [true, true, false])
  assert.equal(results[2].batch.returnedCount, 2)
  assert.equal(env.agentCalls.length, 0)
  phase = 'plugin-loaded'
  const reopened = open()
  await assert.rejects(reopened.returnResult(a), { code: 'HIVE_DISABLED' })
  await reopened.resumePending()
  assert.equal(env.agentCalls.length, 0)
  phase = 'active'
  await reopened.resumePending()
  await reopened.resumePending()
  assert.equal(noticesOf(env, 'sess-owner-b').length, 1)
  assert.equal(noticesOf(env, 'sess-manager').length, 2)
})

test('同一会话连续交办按投递去重，批次只计一单，历史回执不确认新交办', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  const intake = take(env, { number: 10, title: '任务', sessionId: 'sess-manager', claimMainSession: true })
  const execution = env.executionStore.getByIssue(intake.repoKey, intake.number)
  const input = { reference: 'acme-org/service-a#10', sessionId: 'sess-exec-a', summary: '第一次', evidence: ['ev'] }
  const assign = id => env.executionStore.update(execution.id, next => {
    next.seats.at(-1).deliveryId = id
    next.deliveries.push({ id, sessionId: input.sessionId, status: 'accepted' })
  })
  assign('d1')
  const first = await env.taskReturn.returnResult(input)
  const assignment = { intakeId: intake.id, executionId: execution.id, deliveryId: 'd1' }
  for (const [key, value] of Object.entries(assignment)) assert.equal(first.delivery[key], value)
  const queued = env.taskReturn.returnResult(input)
  assign('d2')
  await assert.rejects(queued, { code: 'RECEIPT_CONFLICT' })
  const reopened = createTaskReturnService(env)
  const batch = () => reopened.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })
  assert.equal((await batch()).returnedCount, 0)
  await assert.rejects(reopened.returnResult({ ...input, receiptId: first.delivery.receiptId }), { code: 'RECEIPT_CONFLICT' })
  await assert.rejects(reopened.returnResult({ ...input, assignment }), { code: 'RECEIPT_CONFLICT' })
  const second = await reopened.returnResult({ ...input, summary: '第二次' })
  assert.equal(second.duplicate, false)
  assert.equal(second.counted, false)
  assert.notEqual(first.delivery.receiptId, second.delivery.receiptId)
  assert.equal(second.delivery.deliveryId, 'd2')
  assert.equal(second.batch.returnedCount, 1)
  assert.equal((await batch()).items[0].summary, '第二次')
  assert.equal((await reopened.returnResult(input)).duplicate, true)
  assert.deepEqual((await reopened.listReturns()).map(item => item.deliveryId), ['d1', 'd2'])
})

test('无交办标识的旧台账可读但不能确认当前交办', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  const intake = take(env, { number: 10, title: '任务', sessionId: 'sess-manager', claimMainSession: true })
  const old = { issueKey: intake.repoKey + '#10', receiptId: 'legacy', spaceId: env.space.id, summary: '旧数据', evidence: ['ev'] }
  fs.writeFileSync(path.join(env.stateDir, 'task-return.json'), JSON.stringify({ version: 1, receipts: { legacy: old }, byIssue: { [old.issueKey]: old } }))
  const reopened = createTaskReturnService(env)
  assert.deepEqual(await reopened.listReturns(), [old])
  assert.equal((await reopened.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 0)
  const current = await reopened.returnResult({ reference: old.issueKey, sessionId: 'sess-exec-a', summary: '本次', evidence: ['ev'] })
  assert.equal(current.duplicate, false)
  assert.equal(current.batch.returnedCount, 1)
  assert.equal((await reopened.listReturns()).length, 2)
})

for (const pending of ['notify', 'resumePending']) {
  test(`旧实例 ${pending} 迟到时不能覆盖新实例暂停期间收到的回执`, async t => {
    const env = setup()
    t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
    const intake = take(env, { number: 10, title: '任务', sessionId: 'sess-manager', claimMainSession: true })
    const resume = gate => {
      gate.recordReconciliation({ report: { entries: [] } })
      gate.manualResume()
    }
    const load = () => {
      const gate = openLifecycleGate(env.lifecycle.filePath, { startup: true })
      resume(gate)
      return gate
    }
    const input = { reference: 'acme-org/service-a#10', sessionId: 'sess-exec-a', evidence: ['ev'] }
    const lifecycle = load()
    const replace = async () => {
      if (pending === 'notify') lifecycle.dispose()
      const current = load()
      current.beginDisable({ reason: 'settings' })
      const service = createTaskReturnService({ ...env, lifecycle: current })
      const receipt = await service.returnResult({ ...input, summary: '新回执' })
      assert.equal(receipt.delivery.pendingNotice, true)
      return { accepted: true }
    }
    const old = createTaskReturnService({ ...env, lifecycle, consult: { injectStatus: replace } })
    if (pending === 'notify') {
      const result = await old.returnResult({ ...input, summary: '旧回执' }).catch(error => error)
      assert.equal(result.code, 'WINDOW_CHANGED')
    } else {
      lifecycle.beginDisable({ reason: 'settings' })
      const execution = env.executionStore.getByIssue(intake.repoKey, intake.number)
      const review = { id: 'r10', issueKey: intake.repoKey + '#10', spaceId: env.space.id, executionId: execution.id,
        executorSessionId: execution.sessionId, currentCandidate: { commit: 'a'.repeat(40), round: 1 }, reviewer: { sessionId: 'reviewer' } }
      old.receiveDecision({ kind: 'review', record: review, review, sessionId: 'reviewer', args: {} })
      resume(lifecycle)
      await old.resumePending({ review: replace })
    }
    assert.deepEqual((await createTaskReturnService(env).listReturns()).map(item => item.summary), ['新回执'])
  })
}

test('暂停收件重启后复核审查与裁定，候选冲突仅阻断本单', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  let paused = true
  const lifecycle = { canAct: () => !paused, isManuallyPaused: () => paused }
  const open = () => createTaskReturnService({ ...env, lifecycle })
  const service = open()
  const inputs = ['review', 'adjudication'].map((kind, index) => {
    const number = 10 + index
    const intake = take(env, { number, title: kind, sessionId: 'sess-manager', claimMainSession: true })
    const execution = env.executionStore.getByIssue(intake.repoKey, number)
    const review = { id: 'r' + number, issueKey: intake.repoKey + '#' + number, spaceId: env.space.id, executionId: execution.id,
      executorSessionId: execution.sessionId, currentCandidate: { commit: 'a'.repeat(40), round: index ? 4 : 1 }, rounds: [], reviewer: { sessionId: 'reviewer' } }
    const record = index ? { ...review, id: 'a11', reviewId: review.id, adjudicator: { sessionId: 'arbiter' } } : review
    return { kind, record, review, sessionId: index ? 'arbiter' : 'reviewer', args: { evidence: 'checked' } }
  })
  assert.throws(() => service.receiveDecision({ ...inputs[0], sessionId: 'arbiter' }), { code: 'UNAUTHORIZED_SESSION' })
  for (const input of inputs) {
    assert.equal(service.receiveDecision(input).accepted, true)
    assert.equal(service.receiveDecision(input).duplicate, true)
    assert.throws(() => service.receiveDecision({ ...input, args: {} }), { code: 'RECEIPT_CONFLICT' })
  }
  const reopened = open()
  const processed = []
  const submit = input => replay => {
    assert.equal(reopened.receiveDecision({ ...input, replay }), null)
    processed.push(input.kind)
    return { record: input.record }
  }
  const handlers = { review: submit(inputs[0]), adjudication: submit(inputs[1]) }
  await reopened.resumePending(handlers)
  assert.deepEqual(processed, [])
  paused = false
  inputs[0].review.currentCandidate.commit = 'b'.repeat(40)
  await reopened.resumePending(handlers)
  assert.deepEqual(processed, ['adjudication'])
  assert.deepEqual(reopened.listPendingDecisions().map(item => item.kind), ['review'])
  inputs[0].review.currentCandidate.commit = 'a'.repeat(40)
  await reopened.resumePending(handlers)
  await reopened.resumePending(handlers)
  assert.deepEqual(processed, ['adjudication', 'review'])
  assert.deepEqual(open().listPendingDecisions(), [])
})

test('加载接收会话期间暂停时零投递、零计数', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  take(env, { number: 10, title: '主任务', sessionId: 'sess-manager', claimMainSession: true })
  env.ctx.agents.get = () => undefined
  env.ctx.sessionController.resolveAgent = async id => {
    env.store.setSpaceLifecycle({ spaceId: env.space.id, state: 'paused', reason: 'test' })
    return { agent: env.agents.get(id) }
  }
  await assert.rejects(env.taskReturn.returnResult({ reference: 'acme-org/service-a#10', summary: '完成', evidence: ['ev-10'], sessionId: 'sess-exec-a' }), { code: 'SPACE_INACTIVE' })
  assert.equal(env.agentCalls.length, 0)
  assert.equal((await env.taskReturn.listReturns()).length, 0)
})

test('同一工单并发提交相同回执只投递和计数一次', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  take(env, { number: 10, title: '主任务', sessionId: 'sess-manager', claimMainSession: true })
  const input = { reference: 'acme-org/service-a#10', summary: '完成', evidence: ['ev-10'], sessionId: 'sess-exec-a' }
  const results = await Promise.all([env.taskReturn.returnResult(input), env.taskReturn.returnResult(input)])
  assert.equal(results.filter(item => item.counted).length, 1)
  assert.equal(noticesOf(env, 'sess-manager').length, 2)
})

test('受管工单键和短引用共享回执，非 GitHub 主机和错误工单不能借用回执', async t => {
  const env = setup()
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
  take(env, { number: 10, title: '主任务', sessionId: 'sess-manager', claimMainSession: true })
  const input = { reference: 'acme-org/service-a#10', summary: '完成', evidence: ['ev-10'], sessionId: 'sess-exec-a' }
  for (const reference of ['other.example/acme-org/service-a#10', 'github.com/acme-org/service-a#11', 'github.com/acme-org/service-a#0']) {
    await assert.rejects(env.taskReturn.returnResult({ ...input, reference }))
  }
  assert.equal(noticesOf(env, 'sess-manager').length, 0)
  const first = await env.taskReturn.returnResult({ ...input, reference: 'github.com/' + input.reference })
  assert.equal(first.delivery.issueKey, 'github.com/acme-org/service-a#10')
  assert.equal((await env.taskReturn.returnResult(input)).duplicate, true)
  assert.equal(noticesOf(env, 'sess-manager').length, 2)
})

test('两张已受管任务交错完成并回传到实际管理者或发起方，主管收到批次汇总，重复回执不重计', async () => {
  const env = setup()
  const rootTask = take(env, { number: 10, title: '主任务', sessionId: 'sess-manager', claimMainSession: true })
  const bizTask = take(env, { number: 20, title: '独立业务任务', sessionId: 'sess-owner-b', claimMainSession: false })

  const first = await env.taskReturn.returnResult({
    reference: 'acme-org/service-a#10',
    summary: '主任务实现完成并通过审查',
    evidence: ['https://github.com/acme-org/service-a/pull/110', 'tests: 12 passed'],
    sessionId: 'sess-exec-a',
  })
  assert.equal(first.accepted, true)
  assert.equal(first.counted, true)
  assert.equal(first.delivery.recipientSessionId, 'sess-manager')
  assert.equal(first.batch.returnedCount, 1)
  assert.equal(first.batch.totalManaged, 2)
  assert.equal(first.batch.pendingCount, 1)

  // Interleave a temporary consultation notice while tasks finish.
  await env.consult.injectStatus({ sessionId: 'sess-owner-b', noticeId: 'consult-progress-1', text: '临时咨询仍在调查，不构成正式回传' })
  assert.equal((await env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 1)

  const second = await env.taskReturn.returnResult({
    reference: 'acme-org/service-a#20',
    summary: '业务任务已交付候选',
    evidence: ['commit:' + 'a'.repeat(40)],
    sessionId: 'sess-owner-b',
  })
  assert.equal(second.delivery.recipientSessionId, 'sess-owner-b')
  assert.equal(second.delivery.route, 'requester')
  assert.equal(second.batch.returnedCount, 2)
  assert.equal(second.batch.pendingCount, 0)

  // Duplicate receipt for task 10 (same issue, same receiptId or repeated callback) must not double-count or re-notify.
  const beforeNotices = env.agentCalls.length
  const dup = await env.taskReturn.returnResult({
    reference: 'https://github.com/acme-org/service-a/issues/10',
    summary: '主任务实现完成并通过审查',
    evidence: ['https://github.com/acme-org/service-a/pull/110'],
    receiptId: 'receipt-dup-10',
    sessionId: 'sess-exec-a',
  })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.counted, false)
  assert.equal(env.agentCalls.length, beforeNotices, '重复回执不得再次注入通知')

  const batch = await env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })
  assert.equal(batch.returnedCount, 2)
  assert.equal(batch.pendingCount, 0)
  assert.deepEqual(batch.items.map(item => item.issueKey), [rootTask.repoKey + '#10', bizTask.repoKey + '#20'])
  assert.deepEqual(batch.items.map(item => item.recipientSessionId), ['sess-manager', 'sess-owner-b'])

  const managerNotices = noticesOf(env, 'sess-manager')
  // Manager gets: task-10 formal return + 2 batch summaries = 3 hive-status notices.
  assert.equal(managerNotices.length, 3)
  const itemNotice = managerNotices.find(n => n.text.includes('github.com/acme-org/service-a#10') && n.text.includes('证据入口') && !n.text.includes('批次汇总'))
  assert.ok(itemNotice, '主管收到任务 10 的来源/结果/证据入口')
  assert.ok(itemNotice.text.includes('主任务实现完成并通过审查'))
  const lastBatch = managerNotices.filter(n => n.text.includes('批次汇总')).at(-1)
  assert.ok(lastBatch, '主管收到批次汇总')
  assert.ok(lastBatch.text.includes('2/2'), '批次汇总包含进度 2/2')
  assert.ok(lastBatch.text.includes('acme-org/service-b') || lastBatch.text.includes('service-a#20'), '批次汇总列出第二单')
  assert.ok(lastBatch.text.includes('tests: 12 passed') || lastBatch.text.includes('commit:'), '批次汇总带证据入口')

  // Requester receives its own task receipt, never the manager-only item receipt of task 10.
  const ownerBNotices = noticesOf(env, 'sess-owner-b')
  assert.equal(ownerBNotices.filter(n => n.text.includes('业务任务已交付候选')).length, 1)
  assert.equal(ownerBNotices.some(n => n.text.includes('主任务实现完成并通过审查') && !n.text.includes('批次汇总')), false)
});

test('与真实临时咨询交错时各自归位不串单，重大异常沿用既有通知且主管不接收日常工具日志', async () => {
  const env = setup()
  take(env, { number: 10, title: '正式任务A', sessionId: 'sess-manager', claimMainSession: true })
  take(env, { number: 20, title: '正式任务B', sessionId: 'sess-owner-b', claimMainSession: false })

  const consultAccepted = await env.consult.submitConsultation({
    spaceId: env.space.id, fromSessionId: 'sess-owner-b', question: '临时确认接口语义', consultId: 'consult-196-a', repository: 'service-a',
  })
  assert.equal(consultAccepted.accepted, true)
  assert.equal(consultAccepted.formalSlotUsed, false)

  // Daily tool/session activity happens on executor sessions — no task return should fire from that.
  const major = await attemptNoticeDelivery({
    sessionId: 'sess-manager', envelope: '[HIVE-REMIND] 重大异常：联验失败，待主管决定', summary: '重大异常',
    agents: env.ctx.agents, sourceKind: 'hive-reminder',
  })
  assert.equal(major.status, 'delivered')

  await env.taskReturn.returnResult({
    reference: 'acme-org/service-a#20', summary: 'B 完成', evidence: ['https://example.test/b-proof'], sessionId: 'sess-exec-b',
  })

  const consultStatus = env.consult.getStatus(env.space.id)
  assert.equal(consultStatus.consults.length, 1)
  assert.equal(consultStatus.consults[0].id ?? consultStatus.consults[0].consultId, 'consult-196-a')

  const batch = await env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })
  assert.equal(batch.returnedCount, 1)
  const returnedItems = batch.items.filter(item => item.status === 'returned')
  assert.equal(returnedItems.length, 1)
  assert.equal(returnedItems[0].issueKey, 'github.com/acme-org/service-a#20')
  assert.equal(batch.items.some(i => String(i.summary ?? '').includes('重大异常') || String(i.summary ?? '').includes('临时')), false)

  const reminderMessages = env.agents.get('sess-manager').injected.filter(m => m.source?.kind === 'hive-reminder')
  assert.equal(reminderMessages.length, 1)
  assert.ok(reminderMessages[0].content[0].text.includes('重大异常'))
  // Every task-return notice is non-waking hive-status, never tool log content.
  for (const id of ['sess-manager', 'sess-owner-b']) {
    for (const msg of env.agents.get(id).injected) {
      assert.notEqual(msg.source?.kind, 'hive-tool-log')
      assert.ok(!String(msg.content?.[0]?.text ?? '').includes('tool_calls:'))
    }
  }
});

test('暂停空间、归档空间、Hive 停用门禁与参数/权限失败均拒绝且零写入', async () => {
  for (const mode of ['paused', 'archived', 'disabled', 'bad-input', 'unauthorized', 'unknown-issue']) {
    const env = setup()
    take(env, { number: 10, title: '门禁任务', sessionId: 'sess-manager', claimMainSession: true })
    if (mode === 'paused') env.store.setSpaceLifecycle({ spaceId: env.space.id, state: 'paused', reason: 'test' })
    if (mode === 'archived') env.store.setSpaceLifecycle({ spaceId: env.space.id, state: 'archived', reason: 'test' })
    if (mode === 'disabled') env.lifecycle.beginDisable({ reason: 'test' })

    const before = stateSnapshot(env.stateDir)
    const args = { reference: 'acme-org/service-a#10', summary: '完成', evidence: ['ev-1'], sessionId: 'sess-exec-a' }
    if (mode === 'bad-input') { args.evidence = [] }
    if (mode === 'unauthorized') { args.sessionId = 'sess-stranger' }
    if (mode === 'unknown-issue') { args.reference = 'acme-org/service-a#999' }
    await assert.rejects(env.taskReturn.returnResult(args), undefined, mode + ' must reject')
    assert.deepEqual(stateSnapshot(env.stateDir), before, mode + ' must not write any state file')
    assert.equal(env.agentCalls.length, 0, mode + ' must not inject notices')
  }
});

test('重启后持久化去重，clearAll 同时清空内存与磁盘', async () => {
  const env = setup()
  take(env, { number: 10, title: '持久化任务', sessionId: 'sess-manager', claimMainSession: true })
  await env.taskReturn.returnResult({ reference: 'acme-org/service-a#10', summary: 'done', evidence: ['ev'], sessionId: 'sess-manager' })

  const reopened = createTaskReturnService({
    stateDir: env.stateDir, store: openHiveStore(path.join(env.stateDir, 'spaces.json')),
    intakeStore: openIntakeStore(path.join(env.stateDir, 'intake.json')),
    executionStore: openExecutionStore(path.join(env.stateDir, 'executions.json')),
    consult: env.consult, lifecycle: env.lifecycle,
  })
  const again = await reopened.returnResult({ reference: 'acme-org/service-a#10', summary: 'done', evidence: ['ev'], sessionId: 'sess-manager' })
  assert.equal(again.duplicate, true)
  assert.equal((await reopened.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 1)

  reopened.clearAll()
  assert.equal((await reopened.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 0)
  const third = createTaskReturnService({
    stateDir: env.stateDir, store: env.store, intakeStore: env.intakeStore, consult: env.consult, lifecycle: env.lifecycle,
  })
  assert.equal((await third.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 0)
});
test('跨工单回执号冲突拒绝且不覆盖原记录，批次汇总通知失败时已落库的单单回传不回滚', async () => {
  const env = setup()
  take(env, { number: 10, title: '任务甲', sessionId: 'sess-owner-b', claimMainSession: false })
  take(env, { number: 11, title: '任务乙', sessionId: 'sess-manager', claimMainSession: true })
  const first = await env.taskReturn.returnResult({ reference: 'acme-org/service-a#10', receiptId: 'shared-receipt', summary: '甲完成', evidence: ['ev-a'], sessionId: 'sess-exec-a' })
  assert.equal(first.delivery.recipientSessionId, 'sess-owner-b', '独立发起的业务单回到发起方会话')
  await assert.rejects(
    env.taskReturn.returnResult({ reference: 'acme-org/service-a#11', receiptId: 'shared-receipt', summary: '乙冒用同回执号', evidence: ['ev-b'], sessionId: 'sess-manager' }),
    error => error?.code === 'RECEIPT_CONFLICT',
  )
  assert.equal((await env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-manager' })).returnedCount, 1)
  assert.equal(env.agents.get('sess-owner-b').injected.filter(m => m.source?.kind === 'hive-status').length, 1)
})

test('接收会话不可用导致投递失败时零写入回传台账且不注入任何通知', async () => {
  const env = setup()
  take(env, { number: 12, title: '孤儿发起任务', sessionId: 'sess-ghost', claimMainSession: false })
  const before = stateSnapshot(env.stateDir)
  await assert.rejects(
    env.taskReturn.returnResult({ reference: 'acme-org/service-a#12', summary: '完成', evidence: ['ev'], sessionId: 'sess-ghost' }),
  )
  assert.deepEqual(stateSnapshot(env.stateDir), before)
  assert.equal(env.agentCalls.length, 0)
})
