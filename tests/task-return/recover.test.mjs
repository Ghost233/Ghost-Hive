import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootPlugin, waitFor } from '../automation/helpers.mjs'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import assert from 'node:assert/strict'
import { recoverResults, recoveryGuard } from '../../plugin/dsh-ghost-hive/lib/task-return/recover.js'

const issueKey = 'github.com/acme/app#1'
const args = { reference: 'acme/app#1', summary: 'finished', evidence: ['proof.log'] }
const result = { tool: 'hive_return_task_result', args }
function turn(turn, rpcId, payload, start = 1) {
  return [
    ['turn/start', { turn }], ['user/message', { source: { kind: 'user', rpcId } }],
    ['assistant/message', { message: { content: [{ type: 'text', text: '完成\nHIVE-RESULT ' + JSON.stringify(payload) }] } }],
    ['turn/end', { turn, reason: { kind: 'completed' } }],
  ].map(([type, data], i) => ({ type, data, seq: start + i }))
}
function fixture() {
  const execution = { issueKey, id: 'e', spaceId: 's', sessionId: 'worker', seats: [{ deliveryId: 'd' }],
    deliveries: [{ id: 'd', sessionId: 'worker', status: 'accepted' }] }
  const saved = []
  return { executionStore: { list: () => [execution] }, reviewStore: { list: () => [] }, adjudicationStore: { list: () => [] },
    canActInSpace: () => true, readEvents: async () => turn(1, 'd', result), saved, execution,
    taskReturn: { listReturns: async () => saved, listPendingDecisions: () => [],
      returnResult: async input => saved.push({ ...input, spaceId: 's', issueKey, sourceSessionId: input.sessionId }) } }
}
test('原生重启回放只忽略无投递标识的可信上下文', async () => {
  const contexts = ['runtime-context', 'skill-catalog', 'time-context'].map(kind => ({ kind }))
  for (const extra of [null, { kind: 'user' }, { kind: 'user', rpcId: 'other' }, { kind: 'user', rpcId: 'd' },
    { kind: 'runtime-context', rpcId: 'other' }, { kind: 'unknown' }, {}]) {
    const f = fixture()
    const sources = extra ? [...contexts, extra] : contexts
    const events = turn(1, 'd', result).toSpliced(2, 0, ...sources.map(source => ({ type: 'user/message', data: { source } })))
    f.readEvents = async () => events.map((event, i) => ({ ...event, seq: 7 + i }))
    assert.equal((await recoverResults(f))[0].status, extra ? 'unverified' : 'found')
    assert.equal(f.saved.length, 0)
    await recoverResults(f, true)
    assert.equal(f.saved.length, extra ? 0 : 1, JSON.stringify(extra))
  }
  for (const kind of ['unknown', 'skill-catalog', undefined]) {
    const f = fixture()
    const events = turn(1, 'd', result)
    events[1].data.source.kind = kind
    f.readEvents = async () => events
    assert.equal((await recoverResults(f, true))[0].status, 'unverified')
    assert.equal(f.saved.length, 0)
  }
})

test('只读核对后只收原交办的最终回复，在线回执和重复补读不重计', async () => {
  const f = fixture()
  f.readEvents = async () => [...turn(1, 'd', result), ...turn(2, 'other', { ...result, args: { ...args, summary: 'other' } }, 5)]
  assert.equal((await recoverResults(f))[0].status, 'found')
  assert.equal(f.saved.length, 0)
  await recoverResults(f, true)
  f.readEvents = () => assert.fail('已有收件不应读历史')
  assert.equal((await recoverResults(f, true))[0].status, 'received')
  assert.deepEqual(f.saved.map(x => x.summary), ['finished'])
})

test('错误工单、伪造身份、任意工具、缺页、明确拒绝、旧交办均不收件', async () => {
  for (const events of [
    turn(1, 'd', { ...result, args: { ...args, reference: 'acme/app#2' } }),
    turn(1, 'd', { ...result, args: { ...args, sessionId: 'worker' } }),
    turn(1, 'd', { ...result, tool: 'hive_merge_execution_pr' }),
    turn(1, 'd', result).slice(1),
    turn(1, 'd', result).slice(0, -1).concat(turn(2, 'other', result, 4)),
    turn(1, 'd', result).toSpliced(2, 0, { type: 'tool/call', data: { name: result.tool, callId: 'c' } },
      { type: 'tool/result', data: { message: { toolCallId: 'c', isError: true } } }).map((e, i) => ({ ...e, seq: i + 1 })),
    turn(1, 'old', result),
  ]) {
    const f = fixture()
    f.readEvents = async () => events
    await recoverResults(f, true)
    assert.equal(f.saved.length, 0, JSON.stringify(events))
  }
})

test('审查与裁定按交办路由，换候选、换人或已有冲突回执均不重复提交', async () => {
  const f = fixture()
  const review = { id: 'r', status: 'in-review', issueKey, spaceId: 's', executionId: 'e', executorSessionId: 'worker',
    reviewer: { sessionId: 'reader' }, currentCandidate: { commit: 'abc', round: 1 },
    briefings: [{ sessionId: 'reader', deliveryId: 'b', commit: 'abc', round: 1, outcome: 'accepted' }] }
  f.reviewStore.list = () => [review]
  const calls = []
  f.review = (args, id) => calls.push([args.reviewId, id])
  f.adjudication = (args, id) => calls.push([args.adjudicationId, id])
  const events = turn(1, 'b', { tool: 'hive_submit_review_round', args: { reviewId: 'r', axes: {}, tests: [], findings: [] } })
  f.readEvents = async () => events
  await recoverResults(f, true)
  review.currentCandidate.commit = 'def'
  await recoverResults(f, true)
  review.currentCandidate.commit = 'abc'
  f.taskReturn.listPendingDecisions = () => [{ kind: 'review', id: 'r', round: 1, candidate: 'other' }]
  assert.equal((await recoverResults(f, true)).at(-1).status, 'conflict')
  f.taskReturn.listPendingDecisions = () => []
  f.readEvents = async () => { review.reviewer.sessionId = 'new'; return events }
  await recoverResults(f, true)
  review.status = 'adjudication-required'
  f.adjudicationStore.list = () => [{ id: 'a', reviewId: 'r', status: 'in-progress', executionId: 'e', issueKey, spaceId: 's',
    adjudicator: { sessionId: 'judge' }, trigger: { candidateCommit: 'abc' }, briefings: [{ sessionId: 'judge', deliveryId: 'j', outcome: 'observed' }] }]
  f.readEvents = async () => turn(2, 'j', { tool: 'hive_submit_adjudication', args: { adjudicationId: 'a', conclusion: 'undecidable', items: [], evidence: 'proof' } })
  await recoverResults(f, true)
  assert.deepEqual(calls, [['r', 'reader'], ['a', 'judge']])
})

test('登记回合与原生历史冲突时隔离该交办，后续工单仍可收件', async () => {
  const f = fixture()
  const stale = structuredClone(f.execution)
  stale.id = 'stale'
  stale.issueKey = 'github.com/acme/app#2'
  stale.sessionId = stale.deliveries[0].sessionId = 'old'
  stale.deliveries[0].turn = 3
  f.executionStore.list = () => [stale, f.execution]
  f.readEvents = async id => turn(1, 'd', id === 'old' ? { ...result, args: { ...args, reference: 'acme/app#2' } } : result)
  assert.deepEqual((await recoverResults(f, true)).map(row => row.status), ['conflict', 'received'])
  assert.equal(f.saved.length, 1)
})

// Native shape from the isolated uninstall run, substituting the formal result tool.
function missingTool() {
  const call = { turn: 1, step: 1, callId: 'example-call', name: result.tool, arguments: JSON.stringify(args) }
  const message = { role: 'tool', source: { kind: 'tool', callId: call.callId }, toolCallId: call.callId,
    content: [{ type: 'text', text: 'Error: unknown tool "hive_return_task_result"' }], isError: true, id: 'sample-id' }
  const error = { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }
  return turn(1, 'd', result).toSpliced(2, 0, { type: 'tool/call', data: call },
    { type: 'tool/result', data: { turn: 1, step: 1, message, error } }).map((e, i) => ({ ...e, seq: i + 1 }))
}
test('卸载后原生 UNKNOWN_TOOL 允许原参数补收，错误文本不能覆盖拒绝或冲突', async () => {
  for (const change of [null, e => { e[3].data.error.code = 'DENIED' }, e => { e[3].data.error.name = 'TimeoutError' },
    e => { e[3].data.message.toolCallId = 'other' }, e => { e[2].data.arguments = '{}' },
    e => { e[3].data.step++ }, e => { e[3].data.message.isError = false },
    e => { e[3].sessionId = 'other' }, e => { e[3].data.message.source.callId = 'other' },
    e => { e[2].type = 'tool/ptc-dispatch-start'; e[3].type = 'tool/ptc-dispatch'; e[3].data.name = result.tool },
    e => { e.at(-1).data.reason.kind = 'aborted' }, e => { e.at(-1).data.reason.kind = 'interrupted' }]) {
    const f = fixture()
    const events = missingTool()
    change?.(events)
    f.readEvents = async () => events
    const [row] = await recoverResults(f, true)
    const end = events.at(-1).data.reason.kind
    if (end !== 'completed') assert.equal(row.status, end)
    assert.equal(f.saved.length, change ? 0 : 1, String(change))
  }
})
test('历史已结算交办不产生补问，单项读取失败不污染独立工单', async () => {
  const f = fixture()
  const ended = { ...f.execution, id: 'past', status: 'settled' }
  const unreadable = { ...f.execution, id: 'bad', issueKey: 'github.com/acme/app#2', sessionId: 'other',
    deliveries: [{ id: 'd', sessionId: 'other', status: 'accepted' }] }
  f.executionStore.list = () => [ended, unreadable, f.execution]
  f.readEvents = async id => { if (id === 'other') throw new Error('offline'); return turn(1, 'd', result) }
  assert.deepEqual((await recoverResults(f, true)).map(x => x.status), ['unverified', 'received'])
  assert.equal(f.saved.length, 1)
})
test('恢复阶段全局回执读取失败时关闭管理门禁，不启动后续审查', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-recovery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const plugin = bootPlugin(dir)
  t.after(() => plugin.gracefulDispose())
  const host = getHostEntry('dsh-ghost-hive')
  await waitFor(() => host.lifecycle.phase() === 'awaiting-manual-resume')
  const remote = plugin.app.hiveRemote
  const expected = await remote.schedulingStatus()
  host.taskReturn.listReturns = async () => { throw new Error('ledger unavailable') }
  await assert.rejects(remote.changeScheduling('resume', expected, true), /ledger unavailable/)
  assert.equal(host.lifecycle.canAct(), false)
  assert.deepEqual(plugin.nativeHost.prompts, [])
})

test('核对故障跨越多次自动调度，仅限制同一有效交办', async () => {
  const f = fixture()
  f.readEvents = async () => { throw new Error('offline') }
  const held = recoveryGuard(f, await recoverResults(f, true))
  assert.equal(held('review:' + issueKey), true)
  assert.equal(held('adjudication:' + issueKey), true)
  assert.equal(held('review:github.com/acme/app#2'), false)
  f.execution.seats[0].deliveryId = f.execution.deliveries[0].id = 'new'
  assert.equal(held('review:' + issueKey), false)
})
