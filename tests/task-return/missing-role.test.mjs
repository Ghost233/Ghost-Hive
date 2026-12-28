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
  return { collect, deps, notices, pending, briefing, review, decision, execution }
}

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
