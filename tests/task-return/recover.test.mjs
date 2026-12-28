import test from 'node:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootPlugin, waitFor } from '../automation/helpers.mjs'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import assert from 'node:assert/strict'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { missingEvidence, recoverResults, recoveryGuard } from '../../plugin/dsh-ghost-hive/lib/task-return/recover.js'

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

test('恢复后只提取原文证据，缺口只向原会话非唤醒补问一次', async () => {
  const f = fixture()
  f.execution.seats[0].status = 'held'
  const events = turn(1, 'd', result)
  events[2].data.message.content = '已经测试'
  f.readEvents = async () => events
  const notices = []
  let calls = 0
  f.selection = { enabled: true, provider: 'local', model: 'small' }
  f.llm = { async *stream() { calls++
    yield { type: 'text-delta', text: '{"summary":"已经测试","evidence":"fake","pass":true}' }
  } }
  f.agent = id => id === 'worker' && { status: 'idle', inject: n => notices.push(n) }
  const report = await recoverResults(f)
  assert.equal(calls, 0)
  const ask = missingEvidence(f, report)
  await ask(f.execution, () => false)
  assert.equal(calls, 0)
  await ask(f.execution, () => true, async () => true)
  await ask(f.execution, () => true, async () => true)
  assert.equal(calls, 1)
  assert.equal(notices.length, 1)
  assert.doesNotMatch(JSON.stringify(notices), /fake|pass/)
  assert.equal(report[0].status, 'missing')
  assert.deepEqual(f.saved, [])
})

test('完整原文先于模型，迟到的回执、后续用户回合和历史交办不补问', async () => {
  for (const mode of ['complete', 'late', 'later', 'released', 'interrupted', 'conflict', 'review', 'stopped']) {
    const f = fixture()
    f.execution.seats[0].status = 'held'
    const events = turn(1, 'd', result)
    events[2].data.message.content = mode === 'complete' ? '摘要：已测试\n证据：https://example.org/test' : '已测试'
    f.readEvents = async () => events
    const report = await recoverResults(f)
    if (mode === 'later') events.push(...turn(2, 'manual', result, 5))
    if (mode === 'released') f.execution.seats[0].status = 'released'
    if (mode === 'interrupted') f.execution.deliveries[0].endKind = 'interrupted'
    if (mode === 'conflict') report[0].status = 'conflict'
    if (mode === 'review') report[0].kind = 'review'
    f.selection = { enabled: true, provider: 'local', model: 'small' }
    let calls = 0
    f.llm = { async *stream() {
      calls++
      if (mode === 'late') f.saved.push({ issueKey })
      yield { type: 'text-delta', text: '{}' }
    } }
    const notices = []
    f.agent = () => mode === 'complete' ? { status: 'idle', inject: notice => notices.push(notice) } : assert.fail(mode)
    await missingEvidence(f, report)(f.execution, () => mode !== 'stopped', async () => true)
    if (mode === 'complete') {
      assert.equal(notices.length, 1)
      assert.match(JSON.stringify(notices), /仅请补充原正式结果（hive_return_task_result）/)
      assert.doesNotMatch(JSON.stringify(notices), /已有成果摘要|已有证据位置/)
    }
    assert.equal(calls, mode === 'late' ? 1 : 0, mode)
    const check = f.execution.deliveries[0].evidenceCheck
    if (mode !== 'complete') assert.equal(check, undefined)
    else {
      assert.equal(check.reason, 'missing-formal-return')
      assert.equal(check.seq, 3)
      assert.deepEqual(check.summary, [3, 6])
      assert.ok(check.evidence)
      assert.doesNotMatch(JSON.stringify(check), /已测试|example/)
    }
  }
})

test('模型异常、无效 JSON 和超时仍只补问缺口，停止后不写入', async () => {
  for (const mode of ['error', 'invalid', 'timeout', 'stop']) {
    const f = fixture()
    f.execution.seats[0].status = 'held'
    const events = turn(1, 'd', result)
    events[2].data.message.content = '摘要：保留成果'
    f.readEvents = async () => events
    f.selection = { enabled: true, provider: 'local', model: 'small', timeoutMs: 10 }
    let active = true, request
    f.llm = { async *stream(input) {
      request = input
      if (mode === 'stop') active = false
      if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 80))
      if (mode === 'invalid') yield { type: 'text-delta', text: 'invalid' }
      else throw new Error('private')
    } }
    const notices = []
    f.agent = () => ({ status: 'idle', inject: n => notices.push(n) })
    await missingEvidence(f, await recoverResults(f))(f.execution, () => active, async () => true)
    assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: '摘要：保留成果' }] }])
    const check = f.execution.deliveries[0].evidenceCheck
    if (!active) { assert.equal(check, undefined); assert.equal(notices.length, 0); continue }
    assert.equal(check.reason, 'missing-evidence')
    assert.equal(check.model, mode)
    assert.doesNotMatch(JSON.stringify(check), /private|保留成果/)
    assert.equal(notices.length, 1)
    assert.match(JSON.stringify(notices), /已有证据位置/)
    assert.doesNotMatch(JSON.stringify(notices), /已有成果摘要/)
    assert.deepEqual(f.saved, [])
  }
})

test('丢弃恢复报告重开交办存储后仍可按事件复查模型摘录，无原文、凭据或验收回执', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-evidence-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'executions.json')
  const f = fixture()
  f.executionStore = openExecutionStore(file)
  const { record } = f.executionStore.acquireSeat({
    space: { id: 's', name: 'test' }, intake: { repoKey: 'github.com/acme/app', number: 1 },
    slot: { status: 'granted', slotId: 'slot', spaceId: 's', issueKey },
  })
  const live = f.executionStore.update(record.id, next => {
    next.sessionId = next.originalSessionId = 'worker'
    next.sessions.push({ sessionId: 'worker', reason: 'initial', replaces: null })
    next.seats[0].deliveryId = 'd'
    next.deliveries.push(f.execution.deliveries[0])
  })
  const events = turn(1, 'd', result)
  const text = '完成修复 proof.log password=secret-value'
  events[2].data.message.content = text
  f.readEvents = async () => events
  f.selection = { enabled: true, provider: 'local', model: 'small' }
  f.llm = { async *stream() {
    yield { type: 'text-delta', text: '{"summary":"完成修复","evidence":"proof.log"}' }
  } }
  await missingEvidence(f, await recoverResults(f))(live, () => true, async () => true)
  const check = openExecutionStore(file).list()[0].deliveries[0].evidenceCheck
  assert.equal(check.reason, 'missing-formal-return')
  assert.equal(text.slice(...check.summary), '完成修复')
  assert.equal(text.slice(...check.evidence), 'proof.log')
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /完成修复|proof.log|secret-value/)
  assert.deepEqual(f.saved, [])
})

test('补证流式增量只读本次交办，席位释放立即停止提取', async () => {
  const f = fixture()
  f.execution.seats[0].status = 'held'
  const events = turn(1, 'd', result)
  events[2].data.message.content = '已测试'
  f.readEvents = async () => events
  const report = await recoverResults(f)
  f.executionStore.list = () => assert.fail('补证不应读取全部交办')
  f.selection = { enabled: true, provider: 'local', model: 'small' }
  let chunks = 0
  f.llm = { async *stream() {
    for (const text of ['{', '}', 'stale']) {
      if (++chunks === 2) f.execution.seats[0].status = 'released'
      yield { type: 'text-delta', text }
    }
  } }
  await missingEvidence(f, report)(structuredClone(f.execution), () => true, async () => true)
  assert.equal(chunks, 2)
  assert.equal(f.execution.deliveries[0].evidenceCheck, undefined)
})

let repo
test.before(() => {
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-result-git-'))
  const git = (...args) => execFileSync('git', ['-C', worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'task')
  git('commit', '--allow-empty', '-qm', 'base')
  const baseCommit = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(worktreePath, 'proof.log'), 'finished')
  git('add', 'proof.log')
  git('commit', '-qm', 'candidate')
  repo = { worktreePath, baseCommit, branch: 'task', head: git('rev-parse', 'HEAD') }
})
test.after(() => { if (repo) fs.rmSync(repo.worktreePath, { recursive: true, force: true }) })

function withCandidate(events) {
  const first = events.findIndex(e => e.type === 'assistant/message')
  const callId = 'candidate'
  const input = { workdir: repo.worktreePath, command: 'git rev-parse HEAD' }
  const call = { type: 'tool/call', data: { callId, name: 'bash', turn: 1, step: 2, arguments: JSON.stringify(input) } }
  const message = { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false, content: [{ type: 'text', text: repo.head + '\n' }] }
  const output = { type: 'tool/result', sourceEventSeqs: [events[first].seq], data: { message, turn: 1, step: 2, meta: { cwd: repo.worktreePath } } }
  return events.toSpliced(first, 0, call, output).map((event, i) => ({ ...event, seq: events[0].seq + i }))
}

function fixture() {
  const intake = { id: 'intake', repoKey: 'github.com/acme/app', number: 1, spaceId: 's' }
  const execution = { ...intake, ...repo, issueKey, id: 'e', sessionId: 'worker', seats: [{ deliveryId: 'd', status: 'held' }],
    deliveries: [{ id: 'd', sessionId: 'worker', status: 'accepted' }] }
  const saved = []
  const executionStore = {
    list: () => [execution],
    getById: id => id === execution.id ? structuredClone(execution) : null,
    update: (_, mutate) => mutate(execution),
  }
  return { executionStore, intakeStore: { getTakeover: () => intake }, reviewStore: { list: () => [] }, adjudicationStore: { list: () => [] },
    canActInSpace: () => true, readEvents: async () => turn(1, 'd', result), saved, execution,
    taskReturn: { listReturns: async () => saved, listPendingDecisions: () => [],
      returnResult: async input => saved.push({ ...input, ...input.assignment, spaceId: 's', issueKey, sourceSessionId: input.sessionId }) } }
}
test('原生重启回放只忽略无投递标识的可信上下文', async () => {
  const contexts = ['runtime-context', 'skill-catalog', 'time-context'].map(kind => ({ kind }))
  for (const extra of [null, { kind: 'user' }, { kind: 'user', rpcId: 'other' }, { kind: 'user', rpcId: 'd' },
    { kind: 'runtime-context', rpcId: 'other' }, { kind: 'unknown' }, {}]) {
    const f = fixture()
    const sources = extra ? [...contexts, extra] : contexts
    const events = turn(1, 'd', result).toSpliced(2, 0, ...sources.map(source => ({ type: 'user/message', data: { source } })))
    f.readEvents = async () => withCandidate(events.map((event, i) => ({ ...event, seq: 7 + i })))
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
  f.readEvents = async () => withCandidate([...turn(1, 'd', result), ...turn(2, 'other', { ...result, args: { ...args, summary: 'other' } }, 5)])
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
  f.readEvents = async id => withCandidate(turn(1, 'd', id === 'old' ? { ...result, args: { ...args, reference: 'acme/app#2' } } : result))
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
    f.readEvents = async () => withCandidate(events)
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
  f.readEvents = async id => { if (id === 'other') throw new Error('offline'); return withCandidate(turn(1, 'd', result)) }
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
