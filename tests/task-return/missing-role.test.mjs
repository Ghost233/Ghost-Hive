import test from 'node:test'
import assert from 'node:assert/strict'
import { missingEvidence, recoverResults } from '../../plugin/dsh-ghost-hive/lib/task-return/recover.js'

const tools = { task: 'hive_return_task_result', review: 'hive_submit_review_round', adjudication: 'hive_submit_adjudication' }
async function setup(kind, returns = []) {
  const common = { issueKey: 'github.com/acme/app#1', spaceId: 's', executionId: 'e' }
  const task = kind === 'task'
  const execution = { ...common, id: 'e', repoKey: 'github.com/acme/app', number: 1, sessionId: 'task',
    status: task ? 'active' : 'settled', seats: [{ status: task ? 'held' : 'released', deliveryId: 'd' }],
    deliveries: [{ id: 'd', sessionId: 'task', status: 'accepted' }] }
  const briefing = { sessionId: kind, deliveryId: 'd', outcome: 'observed', commit: 'abc', round: 1 }
  const review = { ...common, id: 'r', executorSessionId: 'task', reviewer: { sessionId: 'review' },
    status: kind === 'review' ? 'in-review' : 'adjudication-required', currentCandidate: { commit: 'abc', round: 1 },
    briefings: [briefing] }
  const decision = { ...common, id: 'a', reviewId: 'r', status: 'in-progress', trigger: { candidateCommit: 'abc' },
    adjudicator: { sessionId: 'adjudication' }, briefings: [briefing] }
  const events = [
    ['turn/start', { turn: 1 }], ['user/message', { source: { kind: 'user', rpcId: 'd' } }],
    ['assistant/message', { message: { content: '摘要：已核对\n证据：https://example.org/test' } }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ].map(([type, data], n) => ({ type, data, seq: n + 1, sessionId: kind }))
  const notices = []
  const pending = []
  const deps = {
    executionStore: { list: () => [execution], getById: () => execution, update: (_, fn) => fn(execution) },
    reviewStore: { list: () => task ? [] : [review], getLatestByIssue: () => task ? undefined : review, getById: () => review },
    adjudicationStore: { list: () => kind === 'adjudication' ? [decision] : [], getByReview: () => decision, getById: () => decision },
    intakeStore: { getTakeover: () => ({ id: 'intake', spaceId: 's', repoKey: execution.repoKey, number: execution.number }) },
    taskReturn: { listReturns: async () => returns, listPendingDecisions: () => pending },
    canActInSpace: () => true, readEvents: async () => events, selection: {},
    verifyRole: async () => true,
    agent: id => ({ status: 'idle', inject: notice => notices.push({ id, notice }) }),
  }
  const report = await recoverResults(deps)
  assert.equal(report[0].status, 'missing')
  const collect = (eligible = () => true, idle = async id => id === kind) => missingEvidence(deps, report)(execution, eligible, idle)
  return { collect, deps, notices, pending, briefing, review, decision, execution, events, report }
}

function unavailableTool(h, kind) {
  const args = { task: { reference: 'acme/app#1', summary: 'private-summary', evidence: ['proof.log'] },
    review: { reviewId: 'r' }, adjudication: { adjudicationId: 'a' } }[kind]
  const call = { turn: 1, step: 2, callId: 'original', name: tools[kind], arguments: JSON.stringify(args) }
  const message = { role: 'tool', toolCallId: call.callId, source: { kind: 'tool', callId: call.callId }, isError: true,
    content: [{ type: 'text', text: 'UNKNOWN_TOOL' }] }
  const result = { turn: 1, step: 2, message, error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } }
  h.events.splice(2, 0, { type: 'tool/call', data: call }, { type: 'tool/result', data: result })
  h.events.forEach((event, i) => { event.seq = i + 1 })
  return { call, result }
}

test('无标记且原投递内唯一顶层结果工具确实不存在时，只向原角色补问一次', async () => {
  for (const kind of Object.keys(tools)) {
    const h = await setup(kind)
    unavailableTool(h, kind)
    h.deps.taskReturn.returnResult = h.deps.review = h.deps.adjudication = () => assert.fail(kind)
    await h.collect()
    await h.collect()
    assert.deepEqual(h.notices.map(n => n.id), [kind])
    assert.match(JSON.stringify(h.notices), /仅请补充原正式结果/)
    assert.doesNotMatch(JSON.stringify(h.notices), /private-summary|proof.log/)
  }
})

test('业务拒绝、未知、重复、其他交办及无法关联的错误不能授权补问', async () => {
  for (const change of [
    ({ result }) => { result.error.code = 'DENIED' }, ({ result }) => { result.error.name = 'TimeoutError' },
    ({ result }) => { delete result.error }, ({ result }) => { result.message.isError = false },
    ({ result }) => { result.message.source.callId = 'other' }, ({ result }) => { result.message.toolCallId = 'other' },
    ({ result }) => { result.step++ }, ({ call }) => { call.turn++ },
    ({ call }) => { call.arguments = 'invalid' }, ({ call }) => { call.arguments = JSON.stringify({ reference: 'acme/app#2' }) },
    (_, events) => { events[2].type = 'tool/ptc-dispatch-start' },
    (_, events) => { events.splice(2, 1) },
    (_, events) => { events.splice(3, 1) }, (_, events) => { events.splice(2, 0, structuredClone(events[2])) },
    (_, events) => { events.splice(4, 0, structuredClone(events[3])) },
  ]) {
    const h = await setup('task')
    change(unavailableTool(h, 'task'), h.events)
    h.events.forEach((event, i) => { event.seq = i + 1 })
    await h.collect()
    assert.equal(h.notices.length, 0, String(change))
  }
})

const previous = { issueKey: 'github.com/acme/app#1', spaceId: 's', sourceSessionId: 'task',
  intakeId: 'intake', executionId: 'e', deliveryId: 'old' }

test('同单同会话旧交办回执不压制新交办的正式补问', async () => {
  const h = await setup('task', [previous])
  await h.collect()
  await h.collect()
  assert.deepEqual(h.notices.map(n => n.id), ['task'])
})

test('通知前出现归属未知的历史、当前回执或冲突回执时保留补问机会', async () => {
  for (const receipt of [{ ...previous, deliveryId: undefined }, { ...previous, deliveryId: 'd' },
    { ...previous, deliveryId: 'd', executionId: 'other' }]) {
    const returns = [previous]
    const h = await setup('task', returns)
    await h.collect(() => true, async () => {
      if (returns.length === 1) returns.push(receipt)
      return true
    })
    assert.equal(returns.length, 2)
    assert.deepEqual(h.notices, [])
    assert.equal(h.execution.deliveries[0].evidenceCheck, undefined)
  }
})

for (const [kind, tool] of Object.entries(tools)) {
  test(`${kind} 摘要和证据齐全时仅补问正式结果，重复恢复不再询问`, async () => {
    const h = await setup(kind)
    await h.collect()
    await h.collect()
    assert.deepEqual(h.notices.map(n => n.id), [kind])
    const text = JSON.stringify(h.notices[0].notice)
    assert.ok(text.includes(tool))
    assert.doesNotMatch(text, /已有成果摘要|已有证据位置/)
    assert.deepEqual(h.pending, [])
  })
  test(`${kind} 暂停、排队或失去资格不发送也不消耗补问机会`, async () => {
    const h = await setup(kind)
    await h.collect(() => false)
    await h.collect(() => true, async () => false)
    h.deps.canActInSpace = () => false
    await h.collect()
    assert.deepEqual(h.notices, [])
    h.deps.canActInSpace = () => true
    await h.collect()
    assert.deepEqual(h.notices.map(n => n.id), [kind])
  })
  if (kind === 'task') continue
  test(`${kind} 候选、角色、回执或管理状态变化时不补问`, async () => {
    for (const mode of ['candidate', 'session', 'receipt', 'pause', 'dirty', 'briefing']) {
      const h = await setup(kind)
      h.deps.verifyRole = async () => {
        if (mode === 'candidate') h.review.currentCandidate.commit = 'changed'
        if (mode === 'session') (kind === 'review' ? h.review.reviewer : h.decision.adjudicator).sessionId = 'other'
        if (mode === 'receipt') h.pending.push({ kind, id: kind === 'review' ? 'r' : 'a', round: 1 })
        if (mode === 'pause') h.deps.canActInSpace = () => false
        if (mode === 'briefing') h.briefing.deliveryId = 'new'
        return mode !== 'dirty'
      }
      await h.collect()
      assert.deepEqual(h.notices, [], mode)
    }
  })
}

test('等待注入回执，明确拒绝才按同一身份重试，准备中不重发', async () => {
  for (const kind of Object.keys(tools)) {
    const h = await setup(kind)
    const ids = []
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    h.deps.agent = () => ({ status: 'idle', inject(message) {
      ids.push(message.id)
      started.resolve()
      return ids.length === 1 ? pending.promise : { accepted: true }
    } })
    const first = h.collect()
    await started.promise
    assert.equal(h.execution.resultQuestions[kind].status, 'preparing')
    await h.collect()
    assert.equal(ids.length, 1)
    pending.resolve({ accepted: false })
    await first
    assert.equal(h.execution.resultQuestions[kind].status, 'rejected')
    await h.collect()
    await h.collect()
    assert.deepEqual(ids, [ids[0], ids[0]])
    assert.equal(h.execution.resultQuestions[kind].status, 'confirmed')
  }
})

test('注入回执丢失不重发，按原消息身份核实原生队列或历史', async () => {
  for (const source of ['queue', 'events']) {
    const h = await setup('task')
    const messages = []
    h.deps.agent = () => ({ status: 'idle', async inject(message) { messages.push(message); throw new Error('lost') } })
    await h.collect()
    assert.equal(h.execution.resultQuestions.task.status, 'unknown')
    await h.collect()
    if (source === 'queue') h.deps.readQueue = async () => [{ id: messages[0].id, placement: 'context' }]
    else h.events.push({ seq: 5, type: 'agent/inbox/spliced', data: { inserted: messages } })
    await h.collect(() => true, async () => false)
    assert.equal(h.execution.resultQuestions.task.status, 'confirmed')
    assert.equal(messages.length, 1)
  }
})

test('先从原生队列确认后，迟到拒绝不能覆盖收件或触发重发', async () => {
  const h = await setup('task')
  const response = Promise.withResolvers()
  const started = Promise.withResolvers()
  let count = 0
  h.deps.agent = () => ({ status: 'idle', inject(message) {
    count++
    started.resolve(message.id)
    return response.promise
  } })
  const first = h.collect()
  const id = await started.promise
  h.deps.readQueue = async () => [{ id, placement: 'context' }]
  await h.collect()
  response.resolve({ accepted: false })
  await first
  await h.collect()
  assert.equal(h.execution.resultQuestions.task.status, 'confirmed')
  assert.equal(count, 1)
})

test('旧版已询问标记继续阻止重复补问', async () => {
  for (const kind of Object.keys(tools)) {
    const h = await setup(kind)
    if (kind === 'task') h.execution.deliveries[0].evidenceCheck = { asked: true }
    else h.execution.resultQuestions = { [kind]: 'd' }
    await h.collect()
    assert.equal(h.notices.length, 0)
  }
})

test('仅合法执行结果的 missing-proof 向原执行者索取既有证据', async () => {
  for (const mode of ['missing-proof', 'unverified', 'invalid', 'review', 'adjudication']) {
    const kind = mode in tools ? mode : 'task'
    const h = await setup(kind)
    Object.assign(h.report[0], { status: 'unverified', reason: mode === 'unverified' ? 'unverified' : 'missing-proof' })
    const args = { reference: mode === 'invalid' ? 'acme/app#2' : 'acme/app#1', summary: 'done', evidence: ['proof.log'] }
    h.events[2].data.message.content = 'HIVE-RESULT ' + JSON.stringify({ tool: tools.task, args })
    await h.collect()
    if (mode !== 'missing-proof') { assert.equal(h.notices.length, 0); continue }
    assert.deepEqual(h.notices.map(n => n.id), ['task'])
    const text = JSON.stringify(h.notices[0].notice)
    assert.match(text, /已有证据/)
    assert.doesNotMatch(text, /正式结果|已有成果摘要|hive_return_task_result/)
  }
})
