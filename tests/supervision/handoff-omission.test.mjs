import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyHandoffOmission, planHandoffRecall, buildHandoffRecallPrompt,
  buildHandoffRecallRequest, recallDelivered, recallBlocked, recallResolved,
  shouldResolveRecallState, registerExecutionWait, toolReceiptsInRound,
  HANDOFF_RECALL_KIND,
} from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const REPO = 'github.com/acme-org/service-alpha'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const BODY = ['## 验收标准', '', '- [x] 第一项已完成', '- [ ] 第二项待做', '- [ ] 第三项待做'].join('\n')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-handoff-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeIntake(overrides = {}) {
  return {
    repoKey: REPO, number: 7, spaceId: 'space-a', issueState: 'OPEN', title: '回合遗漏交接验收',
    bodyExcerpt: BODY, bodyTruncated: false, startIntent: { requested: true }, queue: { ready: true },
    ...overrides,
  }
}

function makeRecord(overrides = {}) {
  return {
    id: 'execution-7', issueKey: REPO + '#7', repoKey: REPO, number: 7, spaceId: 'space-a',
    sessionId: 'sess-current', originalSessionId: 'sess-current',
    sessions: [{ sessionId: 'sess-current', reason: 'initial', replaces: null }],
    worktreePath: '/tmp/hive-handoff-worktree-7', branch: 'issue/7', baseCommit: BASE, resume: null,
    seats: [{ id: 'seat-1', status: 'released', deliveryId: 'd1', acquiredAt: '2026-12-21T10:00:00.000Z', releasedAt: '2026-12-21T10:01:00.000Z', releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
    deliveries: [{ id: 'd1', sessionId: 'sess-current', requestedAt: '2026-12-21T10:00:10.000Z', acceptedAt: '2026-12-21T10:00:11.000Z', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null }],
    manualGate: null, autoResendBlocked: false, status: 'settled',
    ...overrides,
  }
}

const QUIET = { headCommit: BASE, commitProgress: 'same', events: [], eventsReadable: true, pendingInput: [], nativeRunning: false, queueLength: 0, issueState: 'OPEN', body: BODY }

function toolPair(seq, name) {
  const callId = `call-${seq}`
  return [
    { seq, type: 'tool/call', data: { callId, name, turn: 1 } },
    { seq: seq + 1, type: 'tool/result', data: { turn: 1, message: { toolCallId: callId, isError: false } } },
  ]
}

test('nested receipts require a successful dispatch for the matching inner call in this round', () => {
  const data = { name: 'hive_exchange', rootCallId: 'root', parentCallId: 'root', subCallId: 'inner' }
  const start = { type: 'tool/ptc-dispatch-start', seq: 6, data }
  const end = { type: 'tool/ptc-dispatch', seq: 7, data: { ...data, isError: false } }
  const receipt = events => toolReceiptsInRound(events, makeRecord().deliveries[0])
  for (const change of [{ isError: true }, { isError: undefined }, { rootCallId: 'wrong' }, { subCallId: 'wrong' }, { name: 'read' }]) {
    assert.equal(receipt([start, { ...end, data: { ...end.data, ...change } }]).count, 0)
  }
  assert.equal(receipt([start]).count, 0)
  assert.equal(receipt([end]).count, 0)
  assert.deepEqual(receipt([start, end, end]), { count: 1, seqs: [7], names: ['hive_exchange'] })
  const scoped = { ...start, data: { ...data, turn: 1, step: 3 } }
  const wrong = { ...end, data: { ...end.data, turn: 1, step: 4 } }
  assert.equal(receipt([scoped, wrong]).count, 0)
  assert.deepEqual(receipt([scoped, wrong, { ...end, seq: 8 }]).seqs, [8])
})

test('unpaired, failed, mismatched and stale results cannot suppress recall', () => {
  const [call, result] = toolPair(6, 'hive_exchange')
  for (const events of [
    [result], [result, call], [{ ...call, seq: 4 }, result],
    [call, { ...result, data: { ...result.data, error: 'rejected' } }],
    [call, { ...result, data: { ...result.data, callId: 'other' } }],
    [call, { ...result, data: { ...result.data, turn: 2 } }],
    [{ ...result, data: { message: { name: 'hive_exchange', isError: false } } }],
  ]) assert.equal(toolReceiptsInRound(events, makeRecord().deliveries[0]).count, 0)
  assert.equal(toolReceiptsInRound([call, result, result], makeRecord().deliveries[0]).count, 1)
})

test('a conflicting native source or step cannot suppress a handoff recall', () => {
  const record = makeRecord()
  const [call, result] = toolPair(6, 'hive_exchange')
  call.data.step = 3
  const source = { kind: 'tool', callId: call.data.callId }
  const plan = (message, step = 3) => planHandoffRecall({ record, intake: makeIntake(),
    evidence: { ...QUIET, events: [call, { ...result, data: { ...result.data, step, message } }] } })
  const message = { ...result.data.message, source }
  assert.equal(plan(message).action, 'skip')
  for (const invalid of [{ ...source, callId: 'other' }, { ...source, kind: 'user' }]) {
    assert.equal(plan({ ...message, source: invalid }).action, 'request-requeue')
  }
  assert.equal(plan(message, 4).action, 'request-requeue')
  assert.equal(plan({ ...message, isError: undefined }).action, 'request-requeue')
  const other = { ...result, data: { ...result.data, step: 4, message } }
  assert.deepEqual(toolReceiptsInRound([call, other, { ...result, seq: 8 }], record.deliveries[0]).seqs, [8])
})

test('only a new formal return for this ticket suppresses a missing handoff', () => {
  const record = makeRecord()
  const [call, result] = toolPair(6, 'hive_return_task_result')
  const message = result.data.message
  const header = '正式任务回传已投递并登记。'
  const content = (key, label = header) => [{ type: 'text', text: `${label}\n工单：${key}\n接收方：manager（主管）` }]
  message.content = content(record.issueKey)
  const classify = () => classifyHandoffOmission({ record, intake: makeIntake(), evidence: { ...QUIET, events: [call, result] } })
  for (const reference of ['acme-org/service-alpha#7', record.issueKey, 'https://github.com/acme-org/service-alpha/issues/7']) {
    call.data.arguments = JSON.stringify({ reference })
    assert.equal(classify().category, 'receipt')
  }
  call.data.arguments = { reference: record.issueKey }
  assert.equal(classify().action, 'skip')
  for (const args of ['bad', {}, { reference: REPO + '#8' }]) {
    call.data.arguments = args
    assert.equal(classify().action, 'recall')
  }
  call.data.arguments = { reference: record.issueKey }
  for (const bad of [[], content(REPO + '#70'), content(record.issueKey, '重复回执已去重（未重复计数）。')]) {
    message.content = bad
    assert.equal(classify().action, 'recall')
  }
  message.content = content(record.issueKey)
  message.isError = true
  assert.equal(classify().action, 'recall')
})

test('toolReceiptsInRound counts only successful tool results inside the delivered round', () => {
  const events = [
    { seq: 4, type: 'tool/result', data: { message: { isError: false } } },
    { seq: 6, type: 'tool/result', data: { message: { isError: true } } },
    ...toolPair(7, 'hive_exchange'),
    { seq: 10, type: 'tool/result', data: { message: { isError: false } } },
  ]
  const receipts = toolReceiptsInRound(events, { userSeq: 5, endSeq: 9 })
  assert.equal(receipts.count, 1)
  assert.equal(receipts.seqs[0], 8)
})

test('ordinary read/search/shell/write tool results are not explicit node receipts and do not suppress an omission recall', () => {
  const ordinary = ['read', 'grep', 'glob', 'bash', 'edit', 'write', 'run_code']
  const events = ordinary.map((name, index) => ({ seq: index + 2, type: 'tool/result', data: { message: { isError: false, name } } }))
  events.push({ seq: 20, type: 'tool/result', data: { message: { isError: true, name: 'hive_exchange' } } })
  events.push({ seq: 21, type: 'tool/result', data: { message: { isError: false } } })
  const receipts = toolReceiptsInRound(events, { userSeq: 1, endSeq: 99 })
  assert.equal(receipts.count, 0)
  assert.deepEqual(receipts.names, [])
  const omitted = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } })
  assert.equal(omitted.category, 'omission')
  assert.equal(omitted.action, 'recall')
  const explicit = toolReceiptsInRound([
    ...toolPair(30, 'hive_exchange'), ...toolPair(32, 'hive_register_wait'), ...toolPair(34, 'ask_user_question'),
  ], { userSeq: 1, endSeq: 99 })
  assert.equal(explicit.count, 3)
  assert.deepEqual(explicit.names, ['hive_exchange', 'hive_register_wait', 'ask_user_question'])
  const recorded = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events: toolPair(7, 'hive_exchange') } })
  assert.equal(recorded.category, 'receipt')
  assert.equal(recorded.action, 'skip')
})

test('classifyHandoffOmission: a completed round that only says next step is an omission with remaining acceptance', () => {
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(result.category, 'omission')
  assert.equal(result.state, 'omission')
  assert.equal(result.action, 'recall')
  assert.deepEqual(result.remaining, ['第二项待做', '第三项待做'])
  assert.equal(result.targetSessionId, 'sess-current')
  assert.equal(result.fingerprint, classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET } }).fingerprint)
})

test('ordinary read/query/edit/command tool results are not receipt evidence and do not block omission recall', () => {
  const names = ['read', 'grep', 'glob', 'bash', 'edit', 'write', 'run_code']
  const events = names.map((name, index) => ({ seq: 6 + index, type: 'tool/result', data: { message: { isError: false, name } } }))
  const receipts = toolReceiptsInRound(events, { userSeq: 5, endSeq: 20 })
  assert.equal(receipts.count, 0)
  assert.deepEqual(receipts.names, [])
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } })
  assert.equal(result.category, 'omission')
  assert.equal(result.state, 'omission')
  assert.equal(result.action, 'recall')
  assert.equal(planHandoffRecall({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } }).action, 'request-requeue')
})

test('only explicit Hive workflow receipts and pending-question receipts count as node receipts', () => {
  const names = ['read', 'hive_exchange', 'hive_register_wait', 'hive_deliver_main_delivery', 'hive_submit_review_round', 'ask_user_question']
  const events = names.flatMap((name, index) => toolPair(6 + index * 2, name))
  const receipts = toolReceiptsInRound(events, { userSeq: 5, endSeq: 20 })
  assert.equal(receipts.count, 5)
  assert.deepEqual(receipts.names, ['hive_exchange', 'hive_register_wait', 'hive_deliver_main_delivery', 'hive_submit_review_round', 'ask_user_question'])
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } })
  assert.equal(result.category, 'receipt')
  assert.equal(result.state, 'receipt-recorded')
  assert.equal(result.action, 'skip')
})

test('classifyHandoffOmission: completed issue or fully checked acceptance is never an omission', () => {
  assert.equal(classifyHandoffOmission({ record: makeRecord(), intake: makeIntake({ issueState: 'CLOSED' }), evidence: { ...QUIET, issueState: 'CLOSED' } }).category, 'completed')
  const doneBody = '## 验收标准\n- [x] 全部完成'
  const done = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake({ bodyExcerpt: doneBody }), evidence: { ...QUIET, body: doneBody } })
  assert.equal(done.category, 'completed')
})

test('classifyHandoffOmission: user pause, pending answer, dependency, external wait and active review are real waits, not nudges', () => {
  const paused = classifyHandoffOmission({ record: makeRecord({ manualGate: { active: true, reason: 'stopped', untilSeq: 3 } }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(paused.category, 'real-wait')
  assert.equal(paused.state, 'stopped')
  assert.equal(paused.action, 'skip')
  const held = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake({ hold: { active: true, reason: 'manual-pause' } }), evidence: { ...QUIET } })
  assert.equal(held.category, 'real-wait')
  const pending = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, pendingInput: ['approval'] } })
  assert.equal(pending.category, 'real-wait')
  assert.equal(pending.state, 'waiting-answer')
  const dep = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake({ plan: { items: [{ key: REPO + '#7', included: true, dependencyDetails: [{ repoKey: REPO, number: 9, status: 'waiting', blockers: ['产物未发布'] }] }] } }), evidence: { ...QUIET } })
  assert.equal(dep.category, 'real-wait')
  assert.equal(dep.state, 'waiting-dependency')
  const safe = classifyHandoffOmission({ record: makeRecord({ safeWait: { active: true, kind: 'dependency', blockers: ['上游未发布'] } }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(safe.category, 'real-wait')
  assert.equal(safe.state, 'waiting-dependency')
  const registered = classifyHandoffOmission({ record: makeRecord({ registeredWait: { active: true, kind: 'external', condition: '等待外部 CI', sessionId: 'sess-current' } }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(registered.category, 'real-wait')
  assert.equal(registered.state, 'waiting-external')
  const offline = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, offlineBlocked: true } })
  assert.equal(offline.category, 'real-wait')
  assert.equal(offline.state, 'waiting-remote')
  const review = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), review: { status: 'fix-requested' }, evidence: { ...QUIET } })
  assert.equal(review.category, 'real-wait')
  assert.equal(review.state, 'review-active')
  const passed = { status: 'passed', executionId: 'execution-7', currentCandidate: { commit: BASE } }
  const check = review => classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), review, evidence: { ...QUIET } })
  assert.equal(check(passed).state, 'receipt-recorded')
  assert.equal(check({ ...passed, executionId: 'another' }).category, 'omission')
  assert.equal(check({ ...passed, currentCandidate: { commit: HEAD } }).category, 'omission')
})

test('classifyHandoffOmission: existing successful tool receipts do not require another registration', () => {
  const events = toolPair(6, 'hive_exchange')
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } })
  assert.equal(result.category, 'receipt')
  assert.equal(result.state, 'receipt-recorded')
  assert.equal(result.action, 'skip')
  assert.match(result.reason, /工具回执/)
  assert.equal(planHandoffRecall({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, events } }).action, 'skip')
})

test('classifyHandoffOmission distinguishes real progress, unreadable evidence and unknown waits from omission', () => {
  const advanced = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, headCommit: HEAD, commitProgress: 'advanced' } })
  assert.equal(advanced.category, 'progress')
  assert.equal(advanced.action, 'skip')
  const checked = classifyHandoffOmission({ record: makeRecord({ resume: { fingerprint: 'old', attempts: 0, deliveryId: 'hive-resume-7-1', at: '2026-12-21T10:02:00.000Z', checkedCount: 0, headCommit: BASE } }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(checked.category, 'progress')
  const unreadable = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, eventsReadable: false } })
  assert.notEqual(unreadable.category, 'omission')
  const unknownHead = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, headCommit: null, commitProgress: 'unknown' } })
  assert.notEqual(unknownHead.category, 'omission')
  const noncompleted = classifyHandoffOmission({ record: makeRecord({ deliveries: [{ id: 'd1', sessionId: 'sess-current', userSeq: 5, turn: 1, endSeq: 9, endKind: 'error', status: 'observed' }] }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(noncompleted.category, 'real-wait')
  const running = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, nativeRunning: true } })
  assert.equal(running.category, 'in-progress')
})

test('classifyHandoffOmission never nudges a released task into a direct omission and reports waiting for a seat separately', () => {
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET, waitingForSeat: true } })
  assert.equal(result.category, 'waiting-capacity')
  assert.equal(result.state, 'waiting-capacity')
  assert.equal(result.action, 'wait-for-seat')
  const heldSeat = classifyHandoffOmission({ record: makeRecord({ seats: [{ id: 'seat-1', status: 'held', deliveryId: 'd1' }] }), intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(heldSeat.category, 'in-progress')
  assert.equal(heldSeat.action, 'skip')
})

test('classifyHandoffOmission: a transferred old executor is never the target for a recall', () => {
  const transferred = makeRecord({
    sessionId: 'sess-new', originalSessionId: 'sess-old',
    sessions: [{ sessionId: 'sess-old', reason: 'initial', replaces: null }, { sessionId: 'sess-new', reason: 'user-requested', replaces: 'sess-old' }],
    deliveries: [{ id: 'd1', sessionId: 'sess-old', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed' }],
  })
  const result = classifyHandoffOmission({ record: transferred, intake: makeIntake(), evidence: { ...QUIET, events: [] } })
  assert.equal(result.category, 'transferred')
  assert.equal(result.action, 'skip')
  assert.equal(planHandoffRecall({ record: transferred, intake: makeIntake(), evidence: { ...QUIET, events: [] } }).action, 'skip')
})

test('planHandoffRecall requests one durable requeue with a stable key, then dispatches a scene-carrying recall to the current session', () => {
  const record = makeRecord()
  const first = planHandoffRecall({ record, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(first.action, 'request-requeue')
  assert.equal(first.proposal.status, 'requested')
  assert.equal(first.proposal.deliveryId, 'hive-recall-7-1')
  assert.equal(first.proposal.targetSessionId, 'sess-current')
  assert.equal(first.proposal.fingerprint, first.fingerprint)
  const requested = { ...record, handoffRecall: first.proposal }
  const plan = planHandoffRecall({ record: requested, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(plan.action, 'resume')
  assert.equal(plan.kind, HANDOFF_RECALL_KIND)
  assert.equal(plan.deliveryId, 'hive-recall-7-1')
  assert.match(plan.instruction, /^\[HIVE-RECALL issue=github.com\/acme-org\/service-alpha#7 recall=hive-recall-7-1/)
  assert.match(plan.instruction, /issue\/7/)
  assert.match(plan.instruction, /第二项待做/)
  assert.match(plan.instruction, /查看|核实现场/)
  assert.match(plan.instruction, /继续实际工作/)
  assert.match(plan.instruction, /登记真实等待/)
  assert.match(plan.instruction, /已有工具回执.*不必重复登记/)
  assert.doesNotMatch(plan.instruction, /测试失败/)
  const again = planHandoffRecall({ record: requested, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(again.deliveryId, plan.deliveryId)
})

test('planHandoffRecall suppresses a duplicate wake after the first recall and allows a fresh episode only after real progress', () => {
  const record = makeRecord()
  const proposal = buildHandoffRecallRequest({ record, intake: makeIntake(), classification: classifyHandoffOmission({ record, intake: makeIntake(), evidence: { ...QUIET } }), now: Date.parse('2026-12-21T11:00:00.000Z') })
  const delivered = recallDelivered({ marker: proposal, decision: { deliveryId: proposal.deliveryId, targetSessionId: proposal.targetSessionId }, at: '2026-12-21T11:01:00.000Z' })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.attempts, 1)
  const recalledRecord = makeRecord({ handoffRecall: delivered })
  const suppressed = planHandoffRecall({ record: recalledRecord, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(suppressed.action, 'skip')
  assert.equal(suppressed.state, 'recalled')
  assert.equal(suppressed.suppressed, true)
  assert.match(suppressed.reason, /不重复催促|不再重复/)
  // A later episode with a new trusted fingerprint (e.g. base moved) gets a new stable key, never the old one.
  const progressed = makeRecord({ baseCommit: HEAD, handoffRecall: delivered })
  const next = planHandoffRecall({ record: progressed, intake: makeIntake(), evidence: { ...QUIET, headCommit: HEAD } })
  assert.equal(next.action, 'request-requeue')
  assert.equal(next.proposal.deliveryId, 'hive-recall-7-2')
  assert.equal(next.proposal.attempts, 1)
  assert.equal(recallBlocked({ marker: proposal, reason: 'rejected' }).status, 'blocked')
  assert.equal(recallResolved({ marker: delivered, reason: 'wait-registered' }).status, 'resolved')
  assert.equal(shouldResolveRecallState('waiting-external'), true)
  assert.equal(shouldResolveRecallState('waiting-capacity'), false)
})

test('planHandoffRecall: a requested recall for an old target session is skipped as transferred, never redirected to the old executor', () => {
  const record = makeRecord()
  const proposal = buildHandoffRecallRequest({ record, intake: makeIntake(), classification: classifyHandoffOmission({ record, intake: makeIntake(), evidence: { ...QUIET } }) })
  const transferred = makeRecord({
    sessionId: 'sess-new', originalSessionId: 'sess-old',
    sessions: [{ sessionId: 'sess-old', reason: 'initial', replaces: null }, { sessionId: 'sess-new', reason: 'user-requested', replaces: 'sess-old' }],
    deliveries: [{ id: 'd1', sessionId: 'sess-new', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed' }],
    handoffRecall: proposal,
  })
  const decision = planHandoffRecall({ record: transferred, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(decision.action, 'skip')
  assert.equal(decision.state, 'transferred')
  assert.equal(decision.deliveryId, undefined)
})

test('a resolved historical marker for an old executor does not block a fresh omission recall for the current executor', () => {
  const current = makeRecord({
    sessionId: 'sess-new', originalSessionId: 'sess-old',
    sessions: [{ sessionId: 'sess-old', reason: 'initial', replaces: null }, { sessionId: 'sess-new', reason: 'user-requested', replaces: 'sess-old' }],
    deliveries: [{ id: 'd-new', sessionId: 'sess-new', userSeq: 15, turn: 2, endSeq: 19, endKind: 'completed', status: 'observed', error: null }],
  })
  const classification = classifyHandoffOmission({ record: current, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(classification.category, 'omission')
  assert.equal(classification.targetSessionId, 'sess-new')
  for (const resolvedReason of ['transferred: old executor', 'progress-resumed']) {
    const historical = {
      status: 'resolved', kind: 'omission', fingerprint: classification.fingerprint, targetSessionId: 'sess-old',
      deliveryId: 'hive-recall-7-1', attempts: 1, requestedAt: '2026-12-21T10:02:00.000Z',
      deliveredAt: '2026-12-21T10:02:10.000Z', resolvedAt: '2026-12-21T10:03:00.000Z', resolvedReason,
    }
    const plan = planHandoffRecall({ record: { ...current, handoffRecall: historical }, intake: makeIntake(), evidence: { ...QUIET } })
    assert.equal(plan.action, 'request-requeue', resolvedReason)
    assert.equal(plan.proposal.targetSessionId, 'sess-new', resolvedReason)
    assert.equal(plan.proposal.deliveryId, 'hive-recall-7-2', resolvedReason)
    assert.equal(plan.proposal.attempts, 1, resolvedReason)
  }
  for (const status of ['requested', 'delivered', 'blocked']) {
    const unresolvedOldTarget = {
      status, kind: 'omission', fingerprint: classification.fingerprint, targetSessionId: 'sess-old',
      deliveryId: 'hive-recall-7-1', attempts: 1, requestedAt: '2026-12-21T10:02:00.000Z',
    }
    const plan = planHandoffRecall({ record: { ...current, handoffRecall: unresolvedOldTarget }, intake: makeIntake(), evidence: { ...QUIET } })
    assert.equal(plan.action, 'skip', status)
    assert.equal(plan.state, 'transferred', status)
    assert.equal(plan.suppressed, true, status)
  }
})

test('registerExecutionWait persists a real wait for the current session only and resolves a pending recall', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'executions.json')
  const store = openExecutionStore(file)
  const intake = makeIntake()
  const { record } = store.acquireSeat({ space: { id: intake.spaceId, name: '工作' }, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: REPO + '#7' } })
  store.update(record.id, next => {
    next.sessionId = 'sess-current'; next.originalSessionId = 'sess-current'
    next.sessions = [{ sessionId: 'sess-current', openedAt: '2026-12-21T10:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-1' }]
    next.seats.at(-1).deliveryId = 'hive-recall-7-1'
    next.seats.at(-1).status = 'released'
    next.seats.at(-1).releasedAt = '2026-12-21T10:00:30.000Z'
    next.seats.at(-1).releaseReason = 'settled'
    next.seats.at(-1).releaseCount = 1
    next.status = 'settled'
    next.deliveries.push({ id: 'hive-recall-7-1', sessionId: 'sess-current', requestedAt: '2026-12-21T10:00:10.000Z', acceptedAt: '2026-12-21T10:00:11.000Z', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null })
    next.handoffRecall = { status: 'delivered', kind: 'omission', fingerprint: 'f'.repeat(64), targetSessionId: 'sess-current', deliveryId: 'hive-recall-7-1', attempts: 1, requestedAt: '2026-12-21T10:01:00.000Z', deliveredAt: '2026-12-21T10:01:30.000Z' }
  })
  assert.throws(() => registerExecutionWait({ executionStore: store, sessionId: 'sess-old', condition: '等待外部 CI' }), /当前登记的受管执行会话/)
  assert.throws(() => registerExecutionWait({ executionStore: store, sessionId: 'sess-current', condition: '  ' }), /等待条件/)
  const result = registerExecutionWait({ executionStore: store, sessionId: 'sess-current', condition: '等待外部 CI 结果', at: '2026-12-21T10:02:00.000Z' })
  assert.equal(result.issueKey, REPO + '#7')
  assert.equal(result.wait.active, true)
  assert.equal(result.wait.condition, '等待外部 CI 结果')
  assert.equal(result.handoffRecall.status, 'resolved')
  assert.equal(result.handoffRecall.resolvedReason, 'wait-registered')
  const reread = openExecutionStore(file).getByIssue(REPO, 7)
  assert.equal(reread.registeredWait.active, true)
  assert.equal(reread.registeredWait.sessionId, 'sess-current')
  assert.equal(reread.handoffRecall.attempts, 1)
  const classified = classifyHandoffOmission({ record: reread, intake: makeIntake(), evidence: { ...QUIET, headCommit: null } })
  assert.equal(classified.category, 'real-wait')
  assert.equal(classified.state, 'waiting-external')
})

test('a resolved historical recall marker for an old executor does not suppress the new executor omission episode', () => {
  const first = planHandoffRecall({ record: makeRecord(), intake: makeIntake(), evidence: { ...QUIET } })
  const oldDelivered = recallDelivered({ marker: { ...first.proposal, targetSessionId: 'sess-old', deliveryId: 'hive-recall-7-1' }, decision: { deliveryId: 'hive-recall-7-1', targetSessionId: 'sess-old' } })
  const historical = recallResolved({ marker: oldDelivered, reason: 'transferred' })
  const newExecutor = makeRecord({
    sessionId: 'sess-new', originalSessionId: 'sess-old',
    sessions: [{ sessionId: 'sess-old', reason: 'initial', replaces: null }, { sessionId: 'sess-new', reason: 'user-requested', replaces: 'sess-old' }],
    deliveries: [{ id: 'd2', sessionId: 'sess-new', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed' }],
    handoffRecall: historical,
  })
  const plan = planHandoffRecall({ record: newExecutor, intake: makeIntake(), evidence: { ...QUIET } })
  assert.equal(plan.action, 'request-requeue', JSON.stringify(plan))
  assert.equal(plan.state, 'omission')
  assert.equal(plan.suppressed, false)
  assert.equal(plan.proposal.targetSessionId, 'sess-new')
  assert.equal(plan.proposal.deliveryId, 'hive-recall-7-2')
  assert.equal(plan.proposal.attempts, 1)
})

test('the execution store validates persisted handoff recall and registered wait records', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'executions.json')
  const store = openExecutionStore(file)
  const intake = makeIntake()
  const { record } = store.acquireSeat({ space: { id: intake.spaceId, name: '工作' }, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: REPO + '#7' } })
  assert.throws(() => store.update(record.id, next => { next.handoffRecall = { status: 'unknown', fingerprint: 'x' } }), /invalid handoff recall/)
  assert.throws(() => store.update(record.id, next => { next.registeredWait = { active: 'yes' } }), /invalid registered wait/)
})
