// Ghost-Hive #209: an inbox answer continues ONLY its original request, through
// the current responsible session and (when development resumes) shared capacity.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { createDecisionService } from '../../plugin/dsh-ghost-hive/lib/decisions.js'
import { createAnswerContinuation } from '../../plugin/dsh-ghost-hive/lib/inbox/answer-continuation.js'
import { pendingBindingEventOf, pendingVersionOf } from '../../plugin/dsh-ghost-hive/lib/inbox/pending-binding.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openCapacityBackfill } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../../plugin/dsh-ghost-hive/lib/service.js')

const REPO = 'github.com/acme-org/service'
const ISSUE_A = REPO + '#12'
const ISSUE_B = REPO + '#13'
const QUESTIONS = [{ id: 'scope', header: '发布范围', question: '本次发布是否包含灰度用户？', options: [{ label: '包含灰度用户', description: '观察 24 小时' }, { label: '仅正式用户', description: '无额外观察期' }] }]
const APPROVAL = { id: 'approve', header: '权限', question: '允许执行该命令？', options: [{ label: '允许', description: '本次允许' }, { label: '拒绝', description: '本次拒绝' }], intent: { kind: 'approval', approve: '允许', reject: '拒绝', detail: '执行删除命令' } }

function callEvent(callId, questions) {
  return { seq: 10, type: 'tool/call', time: 1766500000000, data: { callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) } }
}
function heldSeat(id) {
  return { id: 'seat-' + id, slotId: 'slot-' + id, resources: [], status: 'held', deliveryId: 'delivery-' + id, acquiredAt: new Date().toISOString(), releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }
}
function executionRecord(id, issueKey, number, sessionId, { held = true } = {}) {
  return {
    id: 'exec-' + id, spaceId: 'space-a', spaceName: 'Alpha 空间', repoKey: REPO, number, issueKey,
    sessionId, originalSessionId: sessionId, sessions: [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null }],
    seats: [{ ...heldSeat(id), status: held ? 'held' : 'released', releasedAt: held ? null : new Date().toISOString(), releaseReason: held ? null : 'settled', releaseCount: held ? 0 : 1 }],
    deliveries: [{ id: 'delivery-' + id, sessionId, status: 'accepted', requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: 1, endSeq: null, endKind: null, error: null, iteration: null }],
    status: held ? 'waiting-input' : 'settled', dispatchId: 'dispatch-' + id,
  }
}
function controller(configs) {
  const calls = { prompt: [], answer: [] }
  const configOf = args => configs[args?.address?.sessionId ?? args?.sessionId] ?? { active: [], events: [], state: { pendingInput: [], running: false } }
  return {
    calls,
    async state(args) { return configOf(args).state ?? { pendingInput: [], active: true, running: true, queue: null } },
    async projections(args) { const c = configOf(args); return { kind: 'sequenced', values: { userQuestions: { active: c.active ?? [], settled: [] } } } },
    async events(args) { return { records: (configOf(args).events ?? []).map(event => ({ type: 'event', event })), hasMore: false } },
    async prompt(request) { calls.prompt.push(request); const cfg = configOf(request); if (cfg.active) cfg.active = []; return { accepted: true } },
  }
}
function intake(issueKey, number, title) {
  return { id: 'intake-' + number, spaceId: 'space-a', spaceName: 'Alpha 空间', mainSessionId: 'manager-shared', repoKey: REPO, number, issueKey, title, url: 'https://github.com/acme-org/service/issues/' + number, issueState: 'OPEN', takeover: { state: 'taken-over' }, startIntent: { requested: true }, queue: { ready: true }, activity: [] }
}

test('two interleaved native pending requests: answering one steers only it, duplicate is a no-op, approval stays native', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-continuation-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const decisions = createDecisionService({ stateDir: root })
  const sessions = {
    'sess-a': { active: [{ callId: 'call-a', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-a', QUESTIONS)], state: { pendingInput: ['question'], running: true, active: true } },
    'sess-b': { active: [{ callId: 'call-b', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-b', QUESTIONS)], state: { pendingInput: ['question'], running: true, active: true } },
  }
  const ctrl = controller(sessions)
  const agents = { get: id => ({ 'sess-a': { id: 'sess-a' }, 'sess-b': { id: 'sess-b' } }[id]) }
  const answerCalls = []
  const userQuestions = {
    answer(agent, callId, answer) {
      answerCalls.push({ agent: agent.id, callId, answer: structuredClone(answer) })
      const cfg = Object.values(sessions).find(item => (item.active ?? []).some(entry => entry.callId === callId))
      if (!cfg) return false
      cfg.active = cfg.active.filter(entry => entry.callId !== callId)
      cfg.events.push({ seq: 11, type: 'user/message', time: 1766500001000, data: { source: { kind: 'user-question-reply', callId, outcome: 'answered' } } })
      if (cfg.state?.pendingInput) cfg.state.pendingInput = []
      return true
    },
  }
  const records = [executionRecord('a', ISSUE_A, 12, 'sess-a'), executionRecord('b', ISSUE_B, 13, 'sess-b')]
  const executionStore = {
    list: () => records,
    getByIssue: (repoKey, number) => records.find(record => record.repoKey === repoKey && record.number === number),
    update(id, mutate) { const record = records.find(item => item.id === id); mutate(record); return structuredClone(record) },
    releaseSeat() { throw new Error('held answer must not release a seat') },
  }
  const spaces = [{ id: 'space-a', name: 'Alpha 空间' }]
  const ctx = {
    store: { listSpaces: () => spaces, getSpace: id => spaces.find(space => space.id === id) },
    intakeStore: { listTakeovers: () => [intake(ISSUE_A, 12, 'A 工单'), intake(ISSUE_B, 13, 'B 工单')] },
    executionStore,
    registry: { list: () => [] },
    decisions,
    ctx: { get: name => ({ sessionController: ctrl, agents, userQuestions }[name]) },
    call(method, ...args) { return HiveRemoteService.prototype[method].call(this, ...args) },
  }
  const before = await ctx.call('inboxPriority')
  assert.equal(before.userPending.length, 2)
  const a = before.userPending.find(item => item.issueKey === ISSUE_A)
  const b = before.userPending.find(item => item.issueKey === ISSUE_B)
  assert.equal(a.answerable, true)
  assert.equal(b.answerable, true)
  const first = await ctx.call('inboxAnswerPending', a.id, { bindingVersion: a.bindingVersion, kind: 'choose', option: 'option-1' })
  assert.equal(first.ok, true)
  assert.equal(first.deliveredToSession, true)
  assert.equal(first.continuation.status, 'accepted')
  assert.equal(answerCalls.length, 1)
  assert.equal(answerCalls[0].agent, 'sess-a')
  assert.equal(answerCalls[0].callId, 'call-a')
  assert.deepEqual(answerCalls[0].answer, { answers: [{ id: 'scope', selected: ['包含灰度用户'] }] })
  const after = await ctx.call('inboxPriority')
  assert.equal(after.userPending.some(item => item.issueKey === ISSUE_A), false, 'answered native call is closed in the projection: ' + JSON.stringify(after.userPending.map(row => ({ id: row.id, issueKey: row.issueKey, source: row.source, decision: row.decision }))))
  assert.equal(after.userPending.length, 1)
  assert.equal(after.userPending[0].issueKey, ISSUE_B)
  assert.equal(after.userPending[0].decision, null, 'the other ticket never inherits the answer')
  assert.equal(decisions.deliveryFor(b.id), null)
  assert.equal(records[1].seats[0].slotId, 'slot-b')
  // Exact duplicate after the original question closed: observe receipt, never execute again.
  const duplicate = await ctx.call('inboxAnswerPending', a.id, { bindingVersion: a.bindingVersion, kind: 'choose', option: 'option-1' })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.deliveredToSession, true)
  assert.equal(duplicate.continuation.status, 'accepted')
  assert.equal(answerCalls.length, 1)
  assert.equal(decisions.deliveryFor(a.id).attempts, 1)
  // Even while still active, a duplicate can only read the accepted receipt.
  const c2 = await ctx.call('inboxPriority')
  const stillB = c2.userPending.find(item => item.issueKey === ISSUE_B)
  assert.equal(stillB.decision, null)
  // Native approval is refused before any write or continuation, even with a native transport present.
  sessions['sess-a'].active.push({ callId: 'call-approve', questions: [APPROVAL], state: 'open' })
  sessions['sess-a'].events.push(callEvent('call-approve', [APPROVAL]))
  const approvalView = await ctx.call('inboxPriority')
  const approval = approvalView.userPending.find(item => item.nativeApproval === true)
  assert.ok(approval)
  const historyBefore = JSON.stringify(decisions.view())
  await assert.rejects(ctx.call('inboxAnswerPending', approval.id, { bindingVersion: approval.bindingVersion, kind: 'agree' }), /原生审批/)
  assert.equal(JSON.stringify(decisions.view()), historyBefore)
  assert.equal(answerCalls.length, 1)
  const opinion = await ctx.call('inboxAnswerPending', stillB.id, { bindingVersion: stillB.bindingVersion, kind: 'supplement', note: '请保留观察期' })
  assert.equal(opinion.deliveredToSession, true)
  assert.equal(answerCalls.length, 2)
  assert.deepEqual(answerCalls[1].answer, { answers: [{ id: 'scope', selected: [], custom: '请保留观察期' }] })
  const foreign = { callId: 'call-other', questions: QUESTIONS, state: 'continued' }
  sessions['sess-a'].active.push(foreign)
  sessions['sess-a'].events.push({ ...callEvent(foreign.callId, QUESTIONS), seq: 15 })
  const another = (await ctx.call('inboxPriority')).userPending.find(row => row.callId === foreign.callId)
  userQuestions.answer = () => { throw Object.assign(new Error('another answer queued'), { code: 'REPLY_QUEUED' }) }
  const uncertain = await ctx.call('inboxAnswerPending', another.id, { bindingVersion: another.bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(uncertain.deliveredToSession, false)
  assert.equal(uncertain.continuation.status, 'unknown')
})

test('queued answer waits for capacity and only its ticket resumes when one slot is freed; duplicate never re-sends', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-capacity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const decisions = createDecisionService({ stateDir: root })
  const store = openExecutionStore(path.join(root, 'executions.json'))
  const space = { id: 'space-a', name: 'Alpha 空间' }
  const intakes = [intake(ISSUE_A, 12, 'A 待恢复'), intake(ISSUE_B, 13, 'B 未回答'), intake(REPO + '#14', 14, 'C 占满名额')]
  const slotOf = (issueKey, number) => ({ status: 'granted', slotId: 'slot-' + number, issueKey, spaceId: space.id, resources: [] })
  // A previously settled (released); C currently holds the only slot.
  const aSeat = store.acquireSeat({ space, intake: intakes[0], slot: slotOf(ISSUE_A, 12) })
  store.update(aSeat.record.id, next => { next.sessionId = 'sess-a'; next.originalSessionId = 'sess-a'; next.sessions = [{ sessionId: 'sess-a', openedAt: new Date().toISOString(), reason: 'initial', replaces: null }]; next.status = 'settled' })
  store.releaseSeat(aSeat.record.id, { reason: 'waiting-user' })
  const cSeat = store.acquireSeat({ space, intake: intakes[2], slot: slotOf(REPO + '#14', 14) })
  store.update(cSeat.record.id, next => { next.sessionId = 'sess-c'; next.originalSessionId = 'sess-c'; next.sessions = [{ sessionId: 'sess-c', openedAt: new Date().toISOString(), reason: 'initial', replaces: null }]; next.status = 'active' })
  const sessions = { 'sess-a': { active: [{ callId: 'call-a', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-a', QUESTIONS)], state: { pendingInput: ['question'], running: false, active: false } } }
  const ctrl = controller(sessions)
  const agentA = { id: 'sess-a' }
  const agents = { get: id => (id === 'sess-a' ? agentA : undefined) }
  const answerCalls = []
  const userQuestions = {
    answer(agent, callId, answer) {
      answerCalls.push({ agent, callId, answer: structuredClone(answer) })
      const cfg = sessions['sess-a']
      if (!cfg.active.some(entry => entry.callId === callId)) return false
      cfg.active = cfg.active.filter(entry => entry.callId !== callId)
      return true
    },
  }
  const native = { sessionController: ctrl, agents, subagents: null, jobs: null, userQuestions }
  let continuation
  let backfill
  const capacityService = {
    async continueAnswer(decisionId) {
      const { pending, ...summary } = backfill.start({ answerOnlyDecisionId: decisionId })
      const results = await Promise.all(pending)
      return { ...summary, results }
    },
  }
  continuation = createAnswerContinuation({
    decisions,
    executionStore: store,
    intakeStore: { listTakeovers: () => intakes },
    store: { listSpaces: () => [space], getSpace: () => space },
    getNativeServices: () => native,
    getCapacityService: () => capacityService,
  })
  backfill = openCapacityBackfill({
    intakeStore: { listTakeovers: () => intakes },
    executionStore: store,
    capacity: 1,
    answerOf: (entry, intakeRecord, execution) => continuation.planFor({ entry, intake: intakeRecord, execution }),
    spaceLifecycle: () => 'active',
    dispatch: async ({ space: targetSpace, intake: intakeRecord, slot, deliveryId, resume }) => {
      assert.equal(resume?.kind, 'answer')
      assert.equal(deliveryId.startsWith('hive-answer:'), true)
      return continuation.dispatchAnswerPlan({ space: targetSpace, intake: intakeRecord, slot, plan: resume, executionStore: store, intakeStore: { listTakeovers: () => intakes } })
    },
  })
  const ctx = {
    store: { listSpaces: () => [space], getSpace: () => space },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: store,
    capacityService,
    registry: { list: () => [] },
    decisions,
    ctx: { get: name => ({ sessionController: ctrl, agents, userQuestions }[name]) },
    call(method, ...args) { return HiveRemoteService.prototype[method].call(this, ...args) },
  }
  const view = await ctx.call('inboxPriority')
  assert.equal(view.userPending.length, 1)
  const item = view.userPending[0]
  assert.equal(item.issueKey, ISSUE_A)
  const queued = await ctx.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(queued.deliveredToSession, false)
  assert.equal(queued.continuation.status, 'queued')
  assert.equal(queued.continuation.reason, 'capacity')
  assert.equal(answerCalls.length, 0, 'no native resume while capacity is full')
  assert.equal(store.getByIssue(REPO, 12).seats.at(-1).status, 'released')
  assert.equal(store.getByIssue(REPO, 13), undefined)
  // Duplicate while still full stays queued and never sends.
  const duplicateQueued = await ctx.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(duplicateQueued.duplicate, true)
  assert.equal(duplicateQueued.deliveredToSession, false)
  assert.equal(answerCalls.length, 0)
  assert.equal(decisions.view().decisions[item.id].history.length, 1)
  // Release the unrelated holder; one ordinary backfill tick grants the waiting ANSWER, not the unanswered ticket.
  store.releaseSeat(store.getByIssue(REPO, 14).id, { reason: 'settled-test' })
  const originalGet = agents.get
  agents.get = id => {
    space.lifecycle = { state: 'paused' }
    return originalGet(id)
  }
  await capacityService.continueAnswer(item.id)
  assert.equal(answerCalls.length, 0)
  assert.equal(store.getByIssue(REPO, 12).seats.at(-1).status, 'released')
  agents.get = originalGet
  space.lifecycle = { state: 'active' }
  store.update(aSeat.record.id, next => { next.authorizationStop = { active: true } })
  await capacityService.continueAnswer(item.id)
  assert.equal(answerCalls.length, 0)
  store.update(aSeat.record.id, next => { delete next.authorizationStop })
  const prePlan = continuation.planFor({ entry: { key: ISSUE_A }, intake: intakes[0], execution: store.getByIssue(REPO, 12) })
  assert.equal(prePlan?.action, 'answer', 'plan: ' + JSON.stringify(prePlan) + ' ledger: ' + JSON.stringify(decisions.deliveryFor(item.id)) + ' execution: ' + JSON.stringify(store.getByIssue(REPO, 12).seats))
  const preview = backfill.preview()
  const tick = await backfill.tick()
  assert.deepEqual(tick.granted, [ISSUE_A], 'preview=' + JSON.stringify(preview) + ' tick=' + JSON.stringify(tick))
  assert.equal(tick.granted.includes(ISSUE_B), false)
  assert.equal(answerCalls.length, 1)
  assert.equal(answerCalls[0].agent, agentA)
  assert.equal(answerCalls[0].callId, 'call-a')
  assert.deepEqual(answerCalls[0].answer, { answers: [{ id: 'scope', selected: ['仅正式用户'] }] })
  const resumed = store.getByIssue(REPO, 12)
  assert.equal(resumed.seats.at(-1).status, 'held')
  assert.equal(resumed.seats.at(-1).deliveryId, 'hive-answer:call-a')
  assert.equal(resumed.deliveries.find(delivery => delivery.id === 'hive-answer:call-a').status, 'accepted')
  assert.equal(store.getByIssue(REPO, 13), undefined, 'unanswered B is not restored')
  assert.equal(decisions.deliveryFor(item.id).status, 'accepted')
  // Repeat after delivery: receipt only, no second native answer or new seat.
  const duplicateDone = await ctx.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(duplicateDone.duplicate, true)
  assert.equal(duplicateDone.deliveredToSession, true)
  assert.equal(answerCalls.length, 1)
  assert.equal(store.getByIssue(REPO, 12).seats.length, 2)
})

test('paused space, archived lifecycle and disabled Hive record the choice but never wake the session', async t => {
  for (const scenario of ['space-paused', 'space-archived', 'hive-disabled']) {
    await t.test(scenario, async t2 => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-gate-'))
      t2.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const decisions = createDecisionService({ stateDir: root })
      const sessions = { 'sess-a': { active: [{ callId: 'call-a', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-a', QUESTIONS)], state: { pendingInput: ['question'], running: true } } }
      const ctrl = controller(sessions)
      const agents = { 'sess-a': { id: 'sess-a' } }
      let answerCalls = 0
      const userQuestions = { answer() { answerCalls += 1; return true } }
      const record = executionRecord('a', ISSUE_A, 12, 'sess-a')
      const lifecycleState = scenario === 'space-archived' ? 'archived' : scenario === 'space-paused' ? 'paused' : 'active'
      const space = { id: 'space-a', name: 'Alpha 空间', lifecycle: { state: lifecycleState, since: new Date().toISOString(), reason: null } }
      const ctx = {
        store: { listSpaces: () => [space], getSpace: () => space },
        intakeStore: { listTakeovers: () => [intake(ISSUE_A, 12, 'A')] },
        executionStore: { list: () => [record], getByIssue: () => record },
        registry: { list: () => [] },
        decisions,
        lifecycleGate: { canAct: () => scenario !== 'hive-disabled' },
        ctx: { get: name => ({ sessionController: ctrl, agents, userQuestions }[name]) },
        call(method, ...args) { return HiveRemoteService.prototype[method].call(this, ...args) },
      }
      const view = await ctx.call('inboxPriority')
      const item = view.userPending[0]
      const result = await ctx.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-1' })
      assert.equal(result.ok, true)
      assert.equal(result.decision.kind, 'choose')
      assert.equal(result.deliveredToSession, false)
      assert.equal(result.continuation.status, 'queued')
      const expectedReason = scenario === 'hive-disabled' ? 'hive-disabled' : 'space-' + lifecycleState
      assert.equal(result.continuation.reason, expectedReason)
      assert.equal(answerCalls, 0)
      assert.equal(ctrl.calls.prompt.length, 0)
    })
  }
})

test('hive-pending consultation decision reaches only the current responsible manager with one stable delivery', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-consult-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const decisions = createDecisionService({ stateDir: root })
  const calls = []
  const ctrl = { async prompt(request) { calls.push(request); return { accepted: true } } }
  const intakeRecord = { ...intake(ISSUE_A, 12, 'A'), mainSessionId: 'manager-a' }
  const executionStore = { list: () => [], getByIssue: () => undefined }
  const continuation = createAnswerContinuation({
    decisions, executionStore, intakeStore: { listTakeovers: () => [intakeRecord] }, store: null,
    getNativeServices: () => ({ sessionController: ctrl, userQuestions: { answer() { throw new Error('must not use native question answer for a Hive decision') } } }),
  })
  const item = {
    id: 'hive-pending/item-1', issueKey: ISSUE_A, repoKey: REPO, number: 12, spaceId: 'space-a', spaceName: 'Alpha 空间', title: 'A', url: 'https://github.com/acme-org/service/issues/12',
    classification: 'business-choice', nativeApproval: false, requiresAuthorization: true, answerable: true, sessionId: 'manager-a', callId: null, questionId: null,
    question: '是否调整发布策略？', header: '业务选择', options: [{ key: 'option-1', label: '调整', description: '改期' }, { key: 'option-2', label: '不调整', description: '维持' }], multiSelect: false,
    facts: ['当前风险已核实'], situation: null, impact: '影响发布日期', recommendation: '调整', consequences: '延后一天',
    original: { available: true, source: 'hive-pending' }, source: { kind: 'hive-pending', sessionId: 'manager-a', issueKey: ISSUE_A, url: 'https://github.com/acme-org/service/issues/12', spaceId: 'space-a' },
  }
  const event = pendingBindingEventOf(item); event.bindingVersion = pendingVersionOf(event)
  const decided = decisions.decide(event, { bindingVersion: event.bindingVersion, kind: 'choose', option: 'option-1', note: '请提前通知' })
  const first = await continuation.continueAfterAnswer({ item, event, decision: decided.decision })
  assert.equal(first.deliveredToSession, true)
  assert.equal(first.status, 'accepted')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'manager-a')
  assert.match(calls[0].requestId, /^hive-answer:/)
  assert.match(calls[0].content[0].text, /HIVE-INBOX-ANSWER/)
  assert.match(calls[0].content[0].text, /请提前通知/)
  // Same exact decision again: existing accepted receipt is returned unchanged.
  const again = await continuation.continueAfterAnswer({ item, event, decision: decided.decision })
  assert.equal(again.deliveredToSession, true)
  assert.equal(calls.length, 1)
  // If the manager changed before an answer was delivered, current responsibility refuses it.
  const item2 = { ...item, id: 'hive-pending/item-2' }
  const event2 = pendingBindingEventOf(item2); event2.bindingVersion = pendingVersionOf(event2)
  const decided2 = decisions.decide(event2, { bindingVersion: event2.bindingVersion, kind: 'choose', option: 'option-2' })
  intakeRecord.mainSessionId = 'manager-new'
  const changed = await continuation.continueAfterAnswer({ item: item2, event: event2, decision: decided2.decision })
  assert.equal(changed.deliveredToSession, false)
  assert.equal(changed.status, 'failed')
  assert.equal(changed.reason, 'not-current-responsible')
  assert.equal(calls.length, 1)
})

test('hive-pending reaches the current bound repository owner in single-repo and multi-repo spaces; a former owner is refused', async t => {
  const layouts = {
    single: space => ({ ...space, repo: { workspaceId: 'ws-a', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, owner: { sessionId: 'owner-current' } } }),
    homeBusiness: space => ({
      ...space,
      multiRepoMode: true,
      coordinationRepo: { workspaceId: 'ws-coord', remote: { host: 'github.com', owner: 'acme-org', repo: 'coord' }, owner: { sessionId: 'coord-owner' } },
      businessRepos: [{ workspaceId: 'ws-biz', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, owner: { sessionId: 'owner-current' } }],
    }),
  }
  for (const [name, makeSpace] of Object.entries(layouts)) {
    await t.test(name, async t2 => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-owner-'))
      t2.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const decisions = createDecisionService({ stateDir: root })
      const calls = []
      const ctrl = { async prompt(request) { calls.push(request); return { accepted: true } } }
      const space = makeSpace({ id: 'space-a', name: 'Alpha 空间', managerSessionId: 'manager-a' })
      const intakeRecord = { ...intake(ISSUE_A, 12, 'A'), mainSessionId: 'manager-a', takeover: { state: 'taken-over', sessionId: 'manager-a' } }
      const continuation = createAnswerContinuation({
        decisions,
        executionStore: { list: () => [], getByIssue: () => undefined },
        intakeStore: { listTakeovers: () => [intakeRecord] },
        store: { listSpaces: () => [space], getSpace: id => (id === space.id ? space : null) },
        getNativeServices: () => ({ sessionController: ctrl }),
      })
      const makeItem = (id, ownerSessionId) => ({
        id, issueKey: ISSUE_A, repoKey: REPO, number: 12, spaceId: 'space-a', spaceName: 'Alpha 空间', title: 'A', url: 'https://github.com/acme-org/service/issues/12',
        classification: 'business-choice', nativeApproval: false, requiresAuthorization: true, answerable: true, sessionId: ownerSessionId, callId: null, questionId: null,
        question: '是否调整发布策略？', header: '业务选择', options: [{ key: 'option-1', label: '调整', description: '改期' }, { key: 'option-2', label: '不调整', description: '维持' }], multiSelect: false,
        facts: ['当前风险已核实'], situation: null, impact: '影响发布日期', recommendation: '调整', consequences: '延后一天',
        original: { available: true, source: 'hive-pending' }, source: { kind: 'hive-pending', sessionId: ownerSessionId, issueKey: ISSUE_A, url: 'https://github.com/acme-org/service/issues/12', spaceId: 'space-a' },
      })
      const current = makeItem('hive-pending/owner-current', 'owner-current')
      const event = pendingBindingEventOf(current); event.bindingVersion = pendingVersionOf(event)
      const decided = decisions.decide(event, { bindingVersion: event.bindingVersion, kind: 'choose', option: 'option-1' })
      const delivered = await continuation.continueAfterAnswer({ item: current, event, decision: decided.decision })
      assert.equal(delivered.deliveredToSession, true, name + ' current owner must continue: ' + JSON.stringify(delivered))
      assert.equal(delivered.status, 'accepted')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].sessionId, 'owner-current')
      const former = makeItem('hive-pending/owner-former', 'owner-former')
      const formerEvent = pendingBindingEventOf(former); formerEvent.bindingVersion = pendingVersionOf(formerEvent)
      const formerDecision = decisions.decide(formerEvent, { bindingVersion: formerEvent.bindingVersion, kind: 'choose', option: 'option-2' })
      const refused = await continuation.continueAfterAnswer({ item: former, event: formerEvent, decision: formerDecision.decision })
      assert.equal(refused.deliveredToSession, false)
      assert.equal(refused.status, 'failed')
      assert.equal(refused.reason, 'not-current-responsible')
      assert.equal(calls.length, 1, 'former owner must never receive the answer')
    })
  }
})

test('manager handoff rejects historical takeover.sessionId and accepts only the current manager', async t => {
  for (const changed of ['intake-main', 'space-manager']) {
    await t.test(changed, async t2 => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-manager-'))
      t2.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const decisions = createDecisionService({ stateDir: root })
      const calls = []
      const ctrl = { async prompt(request) { calls.push(request); return { accepted: true } } }
      const space = { id: 'space-a', name: 'Alpha 空间', managerSessionId: changed === 'space-manager' ? 'manager-new' : 'manager-old' }
      const intakeRecord = { ...intake(ISSUE_A, 12, 'A'), mainSessionId: changed === 'intake-main' ? 'manager-new' : 'manager-old', takeover: { state: 'taken-over', sessionId: 'manager-old' } }
      const continuation = createAnswerContinuation({
        decisions,
        executionStore: { list: () => [], getByIssue: () => undefined },
        intakeStore: { listTakeovers: () => [intakeRecord] },
        store: { listSpaces: () => [space], getSpace: id => (id === space.id ? space : null) },
        getNativeServices: () => ({ sessionController: ctrl }),
      })
      const makeItem = (id, managerSessionId) => ({
        id, issueKey: ISSUE_A, repoKey: REPO, number: 12, spaceId: 'space-a', spaceName: 'Alpha 空间', title: 'A', url: 'https://github.com/acme-org/service/issues/12',
        classification: 'business-choice', nativeApproval: false, requiresAuthorization: true, answerable: true, sessionId: managerSessionId, callId: null, questionId: null,
        question: '是否调整发布策略？', header: '业务选择', options: [{ key: 'option-1', label: '调整', description: '改期' }, { key: 'option-2', label: '不调整', description: '维持' }], multiSelect: false,
        facts: ['当前风险已核实'], situation: null, impact: '影响发布日期', recommendation: '调整', consequences: '延后一天',
        original: { available: true, source: 'hive-pending' }, source: { kind: 'hive-pending', sessionId: managerSessionId, issueKey: ISSUE_A, url: 'https://github.com/acme-org/service/issues/12', spaceId: 'space-a' },
      })
      const oldItem = makeItem('hive-pending/manager-old', 'manager-old')
      const oldEvent = pendingBindingEventOf(oldItem); oldEvent.bindingVersion = pendingVersionOf(oldEvent)
      const oldDecision = decisions.decide(oldEvent, { bindingVersion: oldEvent.bindingVersion, kind: 'choose', option: 'option-1' })
      const refused = await continuation.continueAfterAnswer({ item: oldItem, event: oldEvent, decision: oldDecision.decision })
      assert.equal(refused.deliveredToSession, false, changed + ': old manager must not be resumed')
      assert.equal(refused.status, 'failed')
      assert.equal(refused.reason, 'not-current-responsible')
      assert.equal(calls.length, 0)
      const newItem = makeItem('hive-pending/manager-new', 'manager-new')
      const newEvent = pendingBindingEventOf(newItem); newEvent.bindingVersion = pendingVersionOf(newEvent)
      const newDecision = decisions.decide(newEvent, { bindingVersion: newEvent.bindingVersion, kind: 'choose', option: 'option-2' })
      const delivered = await continuation.continueAfterAnswer({ item: newItem, event: newEvent, decision: newDecision.decision })
      assert.equal(delivered.deliveredToSession, true, changed + ': current manager must continue: ' + JSON.stringify(delivered))
      assert.equal(delivered.status, 'accepted')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].sessionId, 'manager-new')
    })
  }
})

test('a missing bound space fails closed: the answer is kept queued and nothing is delivered', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-answer-missing-space-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const decisions = createDecisionService({ stateDir: root })
  const calls = []
  const ctrl = { async prompt(request) { calls.push(request); return { accepted: true } } }
  const intakeRecord = { ...intake(ISSUE_A, 12, 'A'), mainSessionId: 'manager-a' }
  const continuation = createAnswerContinuation({
    decisions,
    executionStore: { list: () => [], getByIssue: () => undefined },
    intakeStore: { listTakeovers: () => [intakeRecord] },
    store: { listSpaces: () => [], getSpace: () => null, isRemovedSpace: () => false },
    getNativeServices: () => ({ sessionController: ctrl }),
  })
  const item = {
    id: 'hive-pending/missing-space', issueKey: ISSUE_A, repoKey: REPO, number: 12, spaceId: 'space-missing', spaceName: '已丢失空间', title: 'A', url: 'https://github.com/acme-org/service/issues/12',
    classification: 'business-choice', nativeApproval: false, requiresAuthorization: true, answerable: true, sessionId: 'manager-a', callId: null, questionId: null,
    question: '是否调整发布策略？', header: '业务选择', options: [{ key: 'option-1', label: '调整', description: '改期' }, { key: 'option-2', label: '不调整', description: '维持' }], multiSelect: false,
    facts: ['当前风险已核实'], situation: null, impact: '影响发布日期', recommendation: '调整', consequences: '延后一天',
    original: { available: true, source: 'hive-pending' }, source: { kind: 'hive-pending', sessionId: 'manager-a', issueKey: ISSUE_A, url: 'https://github.com/acme-org/service/issues/12', spaceId: 'space-missing' },
  }
  const event = pendingBindingEventOf(item); event.bindingVersion = pendingVersionOf(event)
  const decided = decisions.decide(event, { bindingVersion: event.bindingVersion, kind: 'choose', option: 'option-1' })
  const outcome = await continuation.continueAfterAnswer({ item, event, decision: decided.decision })
  assert.equal(outcome.deliveredToSession, false)
  assert.equal(outcome.status, 'queued')
  assert.equal(outcome.reason, 'space-missing')
  assert.equal(calls.length, 0, 'a missing space must never be treated as active')
  assert.equal(decisions.deliveryFor(item.id).status, 'queued')
})
