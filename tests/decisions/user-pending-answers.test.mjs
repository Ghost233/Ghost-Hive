// Ghost-Hive #122 (M7): service-level isolation for user-pending inbox answers.
// Each answer binds to the exact question/options/source the user saw; native
// approvals and session prompts are never touched; answers never cross issues.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { createDecisionService } from '../../plugin/dsh-ghost-hive/lib/decisions.js'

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

const ISSUE_A = 'github.com/acme-org/service#12'
const ISSUE_B = 'github.com/acme-org/service#13'
const QUESTIONS = [{ id: 'scope', header: '发布范围', question: '本次发布是否包含灰度用户？', options: [{ label: '包含灰度用户', description: '观察 24 小时' }, { label: '仅正式用户', description: '无额外观察期' }] }]
const APPROVAL_QUESTION = { id: 'approve', header: '权限', question: '允许执行该命令？', options: [{ label: '允许', description: '本次允许' }], intent: { kind: 'approval', approve: '允许', reject: '拒绝' } }

function callEvent(callId, questions) {
  return { seq: 10, type: 'tool/call', time: 1766500000000, data: { callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) } }
}
function controller(configs) {
  const calls = { state: 0, projections: 0, events: 0, prompt: 0, answer: 0 }
  const configOf = (args) => configs[args?.address?.sessionId ?? args?.sessionId] ?? { active: [], events: [], state: { pendingInput: [] } }
  return {
    calls,
    async state(args) { calls.state += 1; return configOf(args).state ?? { pendingInput: [], active: true, running: true, queue: null } },
    async projections(args) { calls.projections += 1; const c = configOf(args); return { kind: 'sequenced', values: { userQuestions: { active: c.active ?? [], settled: [] } } } },
    async events(args) { calls.events += 1; return { records: (configOf(args).events ?? []).map(event => ({ type: 'event', event })), hasMore: false } },
    async prompt() { calls.prompt += 1; throw new Error('inbox must never prompt a native session') },
    async answer() { calls.answer += 1; throw new Error('inbox must never answer a native question') },
  }
}
function intake(issueKey, number, title) {
  return { id: 'intake-' + number, spaceId: 'space-a', spaceName: 'Alpha 空间', mainSessionId: 'manager-shared', repoKey: 'github.com/acme-org/service', number, issueKey, title, url: 'https://github.com/acme-org/service/issues/' + number, issueState: 'OPEN', takeover: { state: 'taken-over' }, startIntent: { requested: true }, activity: [] }
}
function harness(t, { active = [], events = [], state, sessions, executions } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-user-pending-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const decisions = createDecisionService({ stateDir: root })
  const configs = sessions ?? { 'sess-exec-1': { active, events, state } }
  const ctrl = controller(configs)
  const intakeRecords = [intake(ISSUE_A, 12, '收件箱待决'), intake(ISSUE_B, 13, '另一张工单')]
  const executionRecords = executions ?? [{ sessionId: 'sess-exec-1', spaceId: 'space-a', issueKey: ISSUE_A, repoKey: 'github.com/acme-org/service', number: 12, title: '收件箱待决', url: 'https://github.com/acme-org/service/issues/12' }]
  const ctx = {
    store: { listSpaces: () => [{ id: 'space-a', name: 'Alpha 空间' }] },
    intakeStore: { listTakeovers: () => intakeRecords },
    executionStore: { list: () => executionRecords },
    registry: { list: () => [] },
    decisions,
    ctx: { get: name => (name === 'sessionController' ? ctrl : undefined) },
  }
  return { ctx, ctrl, decisions, configs, executionRecords, call: (method, ...args) => HiveRemoteService.prototype[method].call(ctx, ...args) }
}

test('native approvals are listed first but cannot be locally answered or recorded', async t => {
  const active = [{ callId: 'call-approve', questions: [APPROVAL_QUESTION], state: 'open' }, { callId: 'call-1', questions: QUESTIONS, state: 'continued' }]
  const h = harness(t, { active, events: [callEvent('call-approve', [APPROVAL_QUESTION]), callEvent('call-1', QUESTIONS)] })
  const view = await h.call('inboxPriority')
  assert.deepEqual(view.userPending.map(item => item.id), ['user-pending/native/space-a/' + ISSUE_A + '/sess-exec-1/call-approve/approve', 'user-pending/native/space-a/' + ISSUE_A + '/sess-exec-1/call-1/scope'])
  const approval = view.userPending[0]
  assert.equal(approval.nativeApproval, true)
  assert.equal(approval.classification, 'native-approval')
  assert.equal(approval.answerable, false)
  assert.equal(view.userPending[1].answerable, true)
  assert.match(view.userPending[1].bindingVersion, /^pending-v1:[0-9a-f]{64}$/)
  await assert.rejects(h.call('inboxAnswerPending', approval.id, { kind: 'agree' }), /原生审批/)
  assert.equal(h.decisions.summary().total, 0)
  assert.equal(h.ctrl.calls.prompt, 0)
  assert.equal(h.ctrl.calls.answer, 0)
})

test('a local answer binds to one item and never propagates to another issue or the native session', async t => {
  const sessions = {
    'sess-exec-a': { active: [{ callId: 'call-1', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] },
    'sess-exec-b': { active: [{ callId: 'call-1', questions: QUESTIONS, state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] },
  }
  const executions = [
    { sessionId: 'sess-exec-a', spaceId: 'space-a', issueKey: ISSUE_A, repoKey: 'github.com/acme-org/service', number: 12, title: '收件箱待决', url: 'https://github.com/acme-org/service/issues/12' },
    { sessionId: 'sess-exec-b', spaceId: 'space-a', issueKey: ISSUE_B, repoKey: 'github.com/acme-org/service', number: 13, title: '另一张工单', url: 'https://github.com/acme-org/service/issues/13' },
  ]
  const h = harness(t, { sessions, executions })
  const before = await h.call('inboxPriority')
  assert.equal(before.userPending.length, 2)
  const a = before.userPending.find(item => item.issueKey === ISSUE_A)
  const b = before.userPending.find(item => item.issueKey === ISSUE_B)
  const result = await h.call('inboxAnswerPending', a.id, { bindingVersion: a.bindingVersion, kind: 'choose', option: 'option-1', note: '按建议执行' })
  assert.equal(result.ok, true)
  assert.equal(result.deliveredToSession, false)
  assert.equal(result.nativeApproval, false)
  assert.equal(result.decision.pendingSource.kind, 'native-session')
  assert.equal(result.decision.pendingSource.issueKey, ISSUE_A)
  assert.equal(result.decision.pendingSource.sessionId, 'sess-exec-a')
  assert.equal(result.decision.pendingBinding.question, QUESTIONS[0].question)
  assert.equal(result.decision.pendingBinding.options.length, 2)
  assert.equal(result.decision.pendingBinding.options[0].description, '观察 24 小时')
  const after = await h.call('inboxPriority')
  assert.equal(after.userPending.find(item => item.issueKey === ISSUE_A).decision.option, 'option-1')
  assert.equal(after.userPending.find(item => item.issueKey === ISSUE_B).decision, null)
  assert.equal(Object.keys(h.decisions.view().decisions).length, 1)
  assert.equal(h.ctrl.calls.prompt, 0)
  assert.equal(h.ctrl.calls.answer, 0)
})

test('changed options or source never carry the old answer; the new binding starts clean', async t => {
  const question = structuredClone(QUESTIONS[0])
  const h = harness(t, { active: [{ callId: 'call-1', questions: [question], state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] })
  const first = await h.call('inboxPriority')
  const original = await h.call('inboxAnswerPending', first.userPending[0].id, { bindingVersion: first.userPending[0].bindingVersion, kind: 'choose', option: 'option-1', note: '旧备注' })
  assert.equal(original.decision.option, 'option-1')
  // Same question id and source, but the offered options changed.
  question.options = [{ label: '仅正式用户', description: '无额外观察期' }]
  let view = await h.call('inboxPriority')
  assert.notEqual(view.userPending[0].bindingVersion, first.userPending[0].bindingVersion)
  assert.equal(view.userPending[0].decision, null)
  const afterOriginal = JSON.stringify(h.decisions.view())
  await assert.rejects(h.call('inboxAnswerPending', view.userPending[0].id, { bindingVersion: first.userPending[0].bindingVersion, kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
  assert.equal(JSON.stringify(h.decisions.view()), afterOriginal)
  await assert.rejects(h.call('inboxAnswerPending', view.userPending[0].id, { bindingVersion: view.userPending[0].bindingVersion, kind: 'choose', option: 'option-1' }), /提供的方案之一/)
  const fresh = await h.call('inboxAnswerPending', view.userPending[0].id, { bindingVersion: view.userPending[0].bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(fresh.duplicate, false)
  assert.equal(fresh.decision.history.length, 1)
  assert.equal(fresh.decision.note, '')
  assert.equal(fresh.decision.pendingBinding.options.length, 1)
  // Same question/options, but the recorded source (title/url identity) changed.
  const secondToken = view.userPending[0].bindingVersion
  h.executionRecords[0].title = '收件箱待决（来源更新）'
  view = await h.call('inboxPriority')
  assert.notEqual(view.userPending[0].bindingVersion, secondToken)
  assert.equal(view.userPending[0].title, '收件箱待决（来源更新）')
  assert.equal(view.userPending[0].decision, null)
  const beforeMoved = JSON.stringify(h.decisions.view())
  await assert.rejects(h.call('inboxAnswerPending', view.userPending[0].id, { bindingVersion: secondToken, kind: 'agree' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
  assert.equal(JSON.stringify(h.decisions.view()), beforeMoved)
  const moved = await h.call('inboxAnswerPending', view.userPending[0].id, { bindingVersion: view.userPending[0].bindingVersion, kind: 'agree' })
  assert.equal(moved.decision.history.length, 1)
  assert.equal(moved.decision.kind, 'agree')
  assert.equal(moved.decision.option, null)
  assert.equal(moved.decision.pendingSource.title, '收件箱待决（来源更新）')
})

test('a choice made from a stale view is refused with zero writes; missing version is also refused', async t => {
  const question = structuredClone(QUESTIONS[0])
  const h = harness(t, { active: [{ callId: 'call-1', questions: [question], state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] })
  const before = (await h.call('inboxPriority')).userPending[0]
  h.executionRecords[0].title = '来源更新'
  const ledgerBefore = JSON.stringify(h.decisions.view())
  await assert.rejects(h.call('inboxAnswerPending', before.id, { bindingVersion: before.bindingVersion, kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
  assert.equal(JSON.stringify(h.decisions.view()), ledgerBefore)
  assert.equal(h.decisions.summary().total, 0)
  const fresh = (await h.call('inboxPriority')).userPending[0]
  assert.notEqual(fresh.bindingVersion, before.bindingVersion)
  assert.equal(fresh.title, '来源更新')
  await assert.rejects(h.call('inboxAnswerPending', fresh.id, { kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /缺少所见版本/.test(error.message))
  await assert.rejects(h.call('inboxAnswerPending', fresh.id, { bindingVersion: 'pending-v1:' + '0'.repeat(64), kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
  await assert.rejects(h.call('inboxAnswerPending', fresh.id, { bindingVersion: fresh.bindingVersion, kind: 'choose', option: 'not-offered' }), /提供的方案之一/)
  assert.equal(JSON.stringify(h.decisions.view()), ledgerBefore)
  h.executionRecords.length = 0
  await assert.rejects(h.call('inboxAnswerPending', fresh.id, { bindingVersion: fresh.bindingVersion, kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /没有该待决事项/.test(error.message))
  assert.equal(JSON.stringify(h.decisions.view()), ledgerBefore)
  assert.equal(h.ctrl.calls.prompt, 0)
  assert.equal(h.ctrl.calls.answer, 0)
})

test('a pending item that stops being answerable after it was shown is refused as stale with zero writes', async t => {
  const question = structuredClone(QUESTIONS[0])
  const h = harness(t, { active: [{ callId: 'call-1', questions: [question], state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] })
  const seen = (await h.call('inboxPriority')).userPending[0]
  question.question = ''
  const fresh = (await h.call('inboxPriority')).userPending[0]
  assert.equal(fresh.id, seen.id)
  assert.equal(fresh.answerable, false)
  assert.notEqual(fresh.bindingVersion, seen.bindingVersion)
  await assert.rejects(h.call('inboxAnswerPending', seen.id, { bindingVersion: seen.bindingVersion, kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
  assert.equal(h.decisions.summary().total, 0)
  assert.equal(h.ctrl.calls.prompt, 0)
  assert.equal(h.ctrl.calls.answer, 0)
})

test('option descriptions plus original and source identifiers invalidate the seen version even when labels stay equal', async t => {
  const question = structuredClone(QUESTIONS[0])
  const h = harness(t, { active: [{ callId: 'call-1', questions: [question], state: 'continued' }], events: [callEvent('call-1', QUESTIONS)] })
  let seen = (await h.call('inboxPriority')).userPending[0]
  const mutations = [
    () => { question.options[0].description = '观察 48 小时' },
    () => { question.header = '发布范围（更新）' },
    () => { question.detail = '附注已更新' },
    () => { h.executionRecords[0].title = '收件箱待决（来源更新）' },
    () => { h.executionRecords[0].url = 'https://github.com/acme-org/service/issues/12?updated=1' },
  ]
  for (let index = 0; index < mutations.length; index += 1) {
    mutations[index]()
    const next = (await h.call('inboxPriority')).userPending[0]
    assert.notEqual(next.bindingVersion, seen.bindingVersion, 'mutation ' + index + ' must change the seen version')
    const ledgerBefore = JSON.stringify(h.decisions.view())
    await assert.rejects(h.call('inboxAnswerPending', next.id, { bindingVersion: seen.bindingVersion, kind: 'choose', option: 'option-1' }), error => error.code === 'hive/pending_stale' && /来源、原文或选项已变化/.test(error.message))
    assert.equal(JSON.stringify(h.decisions.view()), ledgerBefore, 'mutation ' + index + ' must write nothing')
    seen = next
  }
  assert.equal(h.decisions.summary().total, 0)
  const recorded = await h.call('inboxAnswerPending', seen.id, { bindingVersion: seen.bindingVersion, kind: 'choose', option: 'option-1' })
  assert.equal(recorded.decision.pendingBinding.options[0].description, '观察 48 小时')
})

test('foreground question stays in the native session without recording a spurious answer', async t => {
  const h = harness(t, { active: [{ callId: 'front', questions: QUESTIONS, state: 'open' }], events: [callEvent('front', QUESTIONS)] })
  const [item] = (await h.call('inboxPriority')).userPending
  assert.equal(item.answerable, false)
  await assert.rejects(h.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-1' }), /来源/)
  assert.equal(h.decisions.summary().total, 0)
})

test('verified native question records a local choice only; unknown item and empty supplement are refused', async t => {
  const events = [callEvent('call-1', QUESTIONS)]
  const active = [{ callId: 'call-1', questions: QUESTIONS, state: 'continued' }]
  const h = harness(t, { active, events })
  const view = await h.call('inboxPriority')
  const item = view.userPending[0]
  assert.equal(item.original.verifiedAgainstCall, true)
  assert.equal(item.answerable, true)
  await assert.rejects(h.call('inboxAnswerPending', item.id, { kind: 'choose', option: 'option-2' }), error => error.code === 'hive/pending_stale' && /缺少所见版本/.test(error.message))
  assert.equal(h.decisions.summary().total, 0)
  const result = await h.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'choose', option: 'option-2' })
  assert.equal(result.decision.pendingSource.callId, 'call-1')
  assert.equal(result.decision.pendingSource.questionId, 'scope')
  assert.equal(result.deliveredToSession, false)
  assert.equal(h.ctrl.calls.prompt, 0)
  assert.equal(h.ctrl.calls.answer, 0)
  await assert.rejects(h.call('inboxAnswerPending', 'no-such-item', { kind: 'choose', option: 'option-2' }), /没有该待决事项/)
  await assert.rejects(h.call('inboxAnswerPending', item.id, { bindingVersion: item.bindingVersion, kind: 'supplement', note: '  ' }), /补充意见不能为空/)
})

test('missing original cannot be answered and approval-only state keeps a source entry', async t => {
  const h = harness(t, { state: { pendingInput: ['approval'], active: true, running: true, queue: null } })
  const view = await h.call('inboxPriority')
  assert.equal(view.userPending.length, 1)
  assert.equal(view.userPending[0].nativeApproval, true)
  assert.equal(view.userPending[0].original.available, false)
  assert.equal(view.userPending[0].source.sessionId, 'sess-exec-1')
  assert.equal(view.userPending[0].answerable, false)
  await assert.rejects(h.call('inboxAnswerPending', view.userPending[0].id, { kind: 'agree' }), /原生审批/)
  assert.equal(h.decisions.summary().total, 0)
})
