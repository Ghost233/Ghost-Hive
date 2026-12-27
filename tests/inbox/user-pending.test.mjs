// Ghost-Hive #122 (M7): inbox prioritizes user-pending questions.
// Pure projection tests: original text/options come verbatim from the native
// session; inaccessible originals keep a source entry; technical questions the
// team can resolve never enter user-pending; business choices carry only
// recorded facts/options/recommendation/consequences (nothing synthesized).
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildUserPendingView, classifyHivePendingRow } from '../../plugin/dsh-ghost-hive/lib/inbox/user-pending.js'
import { collectNativePendingQuestions } from '../../plugin/dsh-ghost-hive/lib/inbox/native-questions.js'

const TARGET = {
  sessionId: 'sess-exec-1', spaceId: 'space-a', spaceName: 'Alpha 空间',
  issueKey: 'github.com/acme-org/service#12', repoKey: 'github.com/acme-org/service', number: 12,
  title: '收件箱待决', url: 'https://github.com/acme-org/service/issues/12',
}
const QUESTIONS = [
  {
    id: 'scope', header: '发布范围', question: '本次发布是否包含灰度用户？',
    detail: '已查：灰度用户 320 人，占现有付费用户 4%；回滚脚本已通过演练。',
    options: [
      { label: '包含灰度用户', description: '先向 320 名灰度用户开放，观察 24 小时后全量。' },
      { label: '仅正式用户', description: '灰度用户本轮不开放，无额外观察期。' },
    ],
  },
]
function callEvent(callId, questions, time = 1766500000000) {
  return { seq: 10, type: 'tool/call', time, data: { callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) } }
}
function resultEvent(callId, content) {
  return { seq: 11, type: 'tool/result', time: 1766500001000, data: { message: { toolCallId: callId, isError: false, content } } }
}
function controller({ state = { pendingInput: [], active: true, running: true, queue: null }, active = [], settled = [], events = [], projectionError = null, stateError = null, eventsError = null } = {}) {
  return {
    calls: { state: 0, projections: 0, events: 0, prompt: 0 },
    async state() { this.calls.state += 1; if (stateError) throw stateError; return state },
    async projections() { this.calls.projections += 1; if (projectionError) throw projectionError; return { kind: 'sequenced', values: { userQuestions: { active, settled } } } },
    async events() { this.calls.events += 1; if (eventsError) throw eventsError; return { records: events.map(event => ({ type: 'event', event })), hasMore: false } },
    async prompt() { this.calls.prompt += 1; throw new Error('inbox must never prompt a native session') },
  }
}
function inboxWith(pending = [], timelines = []) {
  return { events: [], pending, timelines, filters: { all: 0, action: pending.length, major: 0, delivery: 0, system: 0 } }
}

test('native timed question is shown verbatim with options and source, matching the tool call in the native session', async () => {
  const ctrl = controller({ active: [{ callId: 'call-1', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] })
  const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [TARGET] })
  const view = buildUserPendingView({ inbox: inboxWith(), nativeSessions: sessions })
  assert.equal(view.userPending.length, 1)
  const item = view.userPending[0]
  assert.equal(item.question, QUESTIONS[0].question)
  assert.equal(item.header, QUESTIONS[0].header)
  assert.equal(item.detail, QUESTIONS[0].detail)
  assert.deepEqual(item.options.map(option => option.label), ['包含灰度用户', '仅正式用户'])
  assert.equal(item.options[0].description, QUESTIONS[0].options[0].description)
  assert.equal(item.original.available, true)
  assert.equal(item.original.verifiedAgainstCall, true)
  assert.equal(item.source.sessionId, 'sess-exec-1')
  assert.equal(item.issueKey, TARGET.issueKey)
  assert.equal(item.answerable, true)
  assert.equal(item.classification, 'user-question')
  assert.match(item.bindingVersion, /^pending-v1:[0-9a-f]{64}$/)
  assert.equal(ctrl.calls.prompt, 0)
})

test('the pending view version is server-computed and changes with option descriptions or source identifiers', async () => {
  const question = structuredClone(QUESTIONS[0])
  const ctrl = controller({ active: [{ callId: 'call-1', questions: [question], state: 'open' }], events: [callEvent('call-1', QUESTIONS)] })
  const collect = async target => {
    const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [target] })
    return buildUserPendingView({ inbox: inboxWith(), nativeSessions: sessions }).userPending[0]
  }
  const initial = await collect(TARGET)
  assert.match(initial.bindingVersion, /^pending-v1:[0-9a-f]{64}$/)
  question.options[1].description = '说明已更新'
  const described = await collect(TARGET)
  assert.notEqual(described.bindingVersion, initial.bindingVersion)
  const moved = await collect({ ...TARGET, title: '来源标题已更新' })
  assert.notEqual(moved.bindingVersion, described.bindingVersion)
  assert.notEqual(initial.bindingVersion, moved.bindingVersion)
})

test('timed pending result keeps the native continued question until a matching reply', async () => {
  const active = [{ callId: 'call-1', questions: QUESTIONS, state: 'continued' }]
  const events = [callEvent('call-1', QUESTIONS), resultEvent('call-1', [{ type: 'text', text: JSON.stringify({ pending: true }) }])]
  const view = async () => buildUserPendingView({ inbox: inboxWith(), nativeSessions: await collectNativePendingQuestions({ sessionController: controller({ active, events }), sessions: [TARGET] }) })
  assert.equal((await view()).userPending[0]?.sourceState, 'continued')
  events.push({ seq: 12, type: 'user/message', time: 1766500002000, data: { role: 'user', source: { kind: 'user-question-reply', callId: 'call-1' } } })
  assert.equal((await view()).userPending.length, 0)
})

test('blocking ask_user_question without a result is pending only while native state says a question is waiting', async () => {
  const events = [callEvent('call-block', QUESTIONS)]
  const waiting = controller({ state: { pendingInput: ['question'], active: true, running: true, queue: null }, active: [], events })
  const pending = await collectNativePendingQuestions({ sessionController: waiting, sessions: [TARGET] })
  const view = buildUserPendingView({ inbox: inboxWith(), nativeSessions: pending })
  assert.equal(view.userPending.length, 1)
  assert.equal(view.userPending[0].question, QUESTIONS[0].question)
  assert.equal(view.userPending[0].sourceState, 'blocking')
  assert.equal(view.userPending[0].answerable, false)
  // A settled result means it is no longer pending; never invent a question from history.
  const settled = controller({ state: { pendingInput: [], active: true, running: true, queue: null }, active: [], events: [...events, resultEvent('call-block', 'answers')] })
  const after = await collectNativePendingQuestions({ sessionController: settled, sessions: [TARGET] })
  assert.equal(buildUserPendingView({ inbox: inboxWith(), nativeSessions: after }).userPending.length, 0)
})

test('native approval stays on the DSH path: question/options are displayed but no inbox decision is offered', async () => {
  const approvalQuestions = [{
    id: 'approve-write', header: '写入权限', question: '是否允许执行者写入发布分支？',
    detail: '命令：git push origin release',
    intent: { kind: 'approval', approve: '允许写入', reject: '拒绝写入' },
    options: [{ label: '允许写入' }, { label: '拒绝写入' }],
  }]
  const ctrl = controller({ active: [{ callId: 'call-approval', questions: approvalQuestions, state: 'open' }], events: [callEvent('call-approval', approvalQuestions)] })
  const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [TARGET] })
  const view = buildUserPendingView({ inbox: inboxWith(), nativeSessions: sessions })
  const item = view.userPending[0]
  assert.equal(item.nativeApproval, true)
  assert.equal(item.requiresAuthorization, true)
  assert.equal(item.answerable, false)
  assert.equal(item.question, approvalQuestions[0].question)
  assert.deepEqual(item.options.map(option => option.label), ['允许写入', '拒绝写入'])
  assert.deepEqual(item.missingBasis, [])
})

test('unavailable original keeps the correct source entry and never fabricates question text', async () => {
  // 1) Native state reports a pending approval that has no ask_user_question log entry.
  const ctrl = controller({ state: { pendingInput: ['approval'], active: true, running: true, queue: null }, active: [], events: [] })
  const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [TARGET] })
  const nativeView = buildUserPendingView({ inbox: inboxWith(), nativeSessions: sessions })
  assert.equal(nativeView.userPending.length, 1)
  const approval = nativeView.userPending[0]
  assert.equal(approval.nativeApproval, true)
  assert.equal(approval.question, null)
  assert.equal(approval.original.available, false)
  assert.equal(approval.source.sessionId, TARGET.sessionId)
  assert.equal(approval.source.url, TARGET.url)
  assert.equal(approval.source.issueKey, TARGET.issueKey)
  assert.equal(approval.answerable, false)
  // 2) A Hive pending business row recorded without a verbatim question.
  const row = {
    id: 'exchange/space-a/ex-referral/user-decision', at: '2026-12-25T10:00:00.000Z', lane: 'action', current: true,
    type: 'contract-dispute-awaiting-user', issueKey: TARGET.issueKey, repoKey: TARGET.repoKey, number: 12,
    spaceId: TARGET.spaceId, spaceName: TARGET.spaceName, title: TARGET.title, url: TARGET.url,
    sessionId: 'sess-exec-1', decisionEligible: false, options: [],
    major: { change: '请求改变公共契约：响应字段 orderId→id', action: '由用户决定', evidence: ['提案方：负责人 session-9', '越权原因：改变原需求'] },
  }
  const view = buildUserPendingView({ inbox: inboxWith([row]) })
  const item = view.userPending[0]
  assert.equal(item.id, row.id)
  assert.equal(item.classification, 'business-choice')
  assert.equal(item.question, null)
  assert.equal(item.original.available, false)
  assert.equal(item.original.reason, 'question-text-not-recorded')
  assert.deepEqual(item.source, { kind: 'hive-pending', sessionId: 'sess-exec-1', issueKey: TARGET.issueKey, url: TARGET.url, spaceId: TARGET.spaceId, spaceName: TARGET.spaceName, title: TARGET.title })
  assert.deepEqual(item.facts, ['提案方：负责人 session-9', '越权原因：改变原需求'])
  assert.equal(item.situation, '请求改变公共契约：响应字段 orderId→id')
  assert.equal(item.answerable, false)
  assert.ok(item.missingBasis.includes('options'))
  // major.action is never copied in as a question or recommendation.
  assert.equal(item.recommendation, null)
})

test('technical questions stay with the team; business choices carry evidenced facts, options, recommendation and consequences', () => {
  const technicalRow = {
    id: TARGET.repoKey + '#12/delivery/hive-1', at: '2026-12-25T09:00:00.000Z', lane: 'action', current: true,
    type: 'delivery-unknown', issueKey: TARGET.issueKey, repoKey: TARGET.repoKey, number: 12,
    spaceId: TARGET.spaceId, spaceName: TARGET.spaceName, title: TARGET.title, url: TARGET.url,
    sessionId: 'sess-exec-1', decisionEligible: true, options: [{ key: 'retry', label: '显式重试' }, { key: 'hold', label: '暂缓等待' }],
  }
  const businessRow = {
    id: TARGET.repoKey + '#12/user-decision/scope', at: '2026-12-25T11:00:00.000Z', lane: 'action', current: true,
    type: 'contract-dispute-awaiting-user', issueKey: TARGET.issueKey, repoKey: TARGET.repoKey, number: 12,
    spaceId: TARGET.spaceId, spaceName: TARGET.spaceName, title: TARGET.title, url: TARGET.url,
    sessionId: 'sess-exec-1', decisionEligible: false, options: [],
    pendingDecision: {
      classification: 'business', requiresAuthorization: true,
      question: '是否允许把正式发布范围扩大到灰度用户？',
      facts: ['灰度用户 320 人（占付费用户 4%）', '现有回滚脚本已通过演练'],
      options: [
        { key: 'gray', label: '包含灰度用户', consequence: '先开放 320 人，观察 24 小时后全量' },
        { key: 'paid-only', label: '仅正式用户', consequence: '灰度用户本轮不开放' },
      ],
      recommendation: '建议包含灰度用户：演练已覆盖回滚，影响范围有界。',
      impact: '仅影响 320 名灰度用户；正式用户不受影响。',
      consequences: '选择后按该范围发布，后续扩大范围需另行取得授权。',
    },
  }
  const inbox = inboxWith([technicalRow, businessRow], [
    { issueKey: 'github.com/acme-org/other#7', resolution: { outcome: 'delivered' } },
    { issueKey: TARGET.issueKey, resolution: null },
  ])
  const view = buildUserPendingView({ inbox })
  assert.equal(view.userPending.some(item => item.id === technicalRow.id), false)
  assert.equal(view.teamHandled.some(item => item.id === technicalRow.id), true)
  const choice = view.userPending.find(item => item.id === businessRow.id)
  assert.ok(choice)
  assert.equal(choice.classification, 'business-choice')
  assert.equal(choice.question, '是否允许把正式发布范围扩大到灰度用户？')
  assert.equal(choice.original.available, true)
  assert.deepEqual(choice.facts, ['灰度用户 320 人（占付费用户 4%）', '现有回滚脚本已通过演练'])
  assert.deepEqual(choice.options.map(option => option.label), ['包含灰度用户', '仅正式用户'])
  assert.equal(choice.recommendation, '建议包含灰度用户：演练已覆盖回滚，影响范围有界。')
  assert.equal(choice.impact, '仅影响 320 名灰度用户；正式用户不受影响。')
  assert.equal(choice.consequences, '选择后按该范围发布，后续扩大范围需另行取得授权。')
  assert.deepEqual(choice.missingBasis, [])
  assert.equal(choice.answerable, true)
  assert.equal(choice.requiresAuthorization, true)
  // Ordinary progress and completed items are counted separately and are not user-pending.
  assert.equal(view.counts.userPending, 1)
  assert.equal(view.counts.teamHandled, 1)
  assert.equal(view.counts.progress, 1)
  assert.equal(view.counts.completed, 1)
  assert.deepEqual(view.sections.completed, ['github.com/acme-org/other#7'])
  assert.deepEqual(view.sections.progress, [TARGET.issueKey])
})

test('classifier handles explicit classification, technical hints, and defaults operational rows to team handling', () => {
  assert.equal(classifyHivePendingRow({ type: 'delivery-rejected' }), 'technical')
  assert.equal(classifyHivePendingRow({ type: 'anything', classification: 'technical' }), 'technical')
  assert.equal(classifyHivePendingRow({ type: 'anything', handledBy: 'team' }), 'technical')
  assert.equal(classifyHivePendingRow({ type: 'contract-dispute-awaiting-user' }), 'business-choice')
  assert.equal(classifyHivePendingRow({ type: 'anything', pendingDecision: { classification: 'business' } }), 'business-choice')
  assert.equal(classifyHivePendingRow({ type: 'anything', requiresAuthorization: true }), 'business-choice')
  assert.equal(classifyHivePendingRow({ type: 'native-approval', nativeApproval: true }), 'native-approval')
})

test('unreadable native sources are reported without throwing or fabricating pending questions', async () => {
  const ctrl = controller({ stateError: new Error('session not found'), projectionError: new Error('session not found'), eventsError: new Error('session not found') })
  const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [TARGET] })
  assert.equal(sessions[0].readable, false)
  assert.equal(sessions[0].items.length, 0)
  assert.match(sessions[0].reason, /session not found|unreadable/)
  const view = buildUserPendingView({ inbox: inboxWith(), nativeSessions: sessions })
  assert.equal(view.userPending.length, 0)
  assert.equal(view.sources.unavailable.length, 1)
  assert.equal(view.sources.unavailable[0].sessionId, TARGET.sessionId)
  assert.equal(view.sources.unavailable[0].issueKey, TARGET.issueKey)
  assert.equal(view.sources.unavailable[0].url, TARGET.url)
})

test('pending questions are ordered deterministically with business choices and approvals ahead of ordinary progress', async () => {
  const questions = [
    { id: 'q-approval', question: '是否允许运行发布脚本？', intent: { kind: 'approval', approve: '允许', reject: '拒绝' }, options: [{ label: '允许' }, { label: '拒绝' }] },
    { id: 'q-info', question: '发布说明使用哪种语言？', options: [{ label: '中文' }, { label: 'English' }] },
  ]
  const ctrl = controller({ active: [{ callId: 'call-2', questions, state: 'open' }], events: [callEvent('call-2', questions)] })
  const sessions = await collectNativePendingQuestions({ sessionController: ctrl, sessions: [TARGET] })
  const businessRow = { id: 'biz-1', at: '2026-12-25T08:00:00.000Z', type: 'contract-dispute-awaiting-user', issueKey: TARGET.issueKey, repoKey: TARGET.repoKey, number: 12, spaceId: TARGET.spaceId, title: TARGET.title, url: TARGET.url, pendingDecision: { question: '是否接受契约变更？', options: [{ label: '接受' }, { label: '拒绝' }], recommendation: '建议接受' } }
  const view = buildUserPendingView({ inbox: inboxWith([businessRow]), nativeSessions: sessions })
  assert.deepEqual(view.userPending.map(item => item.classification), ['business-choice', 'native-approval', 'user-question'])
  assert.equal(view.userPending.filter(item => item.classification === 'business-choice').length, 1)
  assert.equal(view.userPending[1].answerable, false)
  assert.equal(view.userPending[2].answerable, false)
  assert.equal(view.userPending[2].question, '发布说明使用哪种语言？')
})
