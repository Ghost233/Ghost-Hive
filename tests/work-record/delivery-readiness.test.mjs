import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluatePreMergeReadiness, evaluateReceiptReadiness, buildDeliveryReadiness, renderDeliveryReadiness } from '../../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'

const REF = 'github.com/acme/example#1'
function store(records = []) { return { list: filter => records.filter(item => !filter.issueKey || item.issueKey === filter.issueKey) } }
function work(node, status, issueKey = REF, extra = {}) { return { issueKey, node, status, workKey: 'wr-' + String(Math.random()).slice(2, 10), gap: status === 'verified' ? null : { code: 'unavailable', message: '评论写入失败，待补写。' }, ...extra } }
function receipt(action, receiptId, status, issueKey = REF, extra = {}) { return work('delivery', status, issueKey, { action, receiptId, source: { hostAction: { success: true, action, receiptId } }, ...extra }) }

test('合入前必要执行与审查记录缺失、待写或未核实时不就绪，核实后接续', () => {
  const refs = [{ reference: REF, role: 'execution' }, { reference: REF, role: 'reviewer' }]
  let result = evaluatePreMergeReadiness({ workStore: store([]), references: refs })
  assert.equal(result.ready, false); assert.deepEqual(result.pending.map(item => item.node), ['execution', 'review'])
  result = evaluatePreMergeReadiness({ workStore: store([work('execution', 'deferred'), work('review', 'deferred')]), references: refs })
  assert.equal(result.ready, false); assert.equal(result.pending[0].status, 'deferred'); assert.match(renderDeliveryReadiness({ scope: 'single', reference: REF, preMerge: result }), /待补/)
  result = evaluatePreMergeReadiness({ workStore: store([work('execution', 'unverified'), work('review', 'verified')]), references: refs })
  assert.equal(result.ready, false); assert.equal(result.pending.length, 1); assert.equal(result.targets[0].nodes.execution.state, 'unverified')
  result = evaluatePreMergeReadiness({ workStore: store([work('execution', 'verified'), work('review', 'verified')]), references: refs })
  assert.equal(result.ready, true); assert.deepEqual(result.pending, [])
})

test('动作回执只认可同候选、同动作的已核实记录，不把待写或他动作算完成', () => {
  const expected = [{ reference: REF, action: 'merge', receiptId: 'record-1:' + 'a'.repeat(40) }]
  assert.equal(evaluateReceiptReadiness({ workStore: store([]), receipts: expected }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', expected[0].receiptId, 'deferred')]), receipts: expected }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('release', expected[0].receiptId, 'verified')]), receipts: expected }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', expected[0].receiptId + ':other', 'verified')]), receipts: expected }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', expected[0].receiptId, 'verified')]), receipts: expected }).ready, true)
})

test('真实合入成功事实与缺失回执分别展示；核档不需要已关单', () => {
  const sha = 'b'.repeat(40)
  const pre = evaluatePreMergeReadiness({ workStore: store([work('execution', 'verified'), work('review', 'verified')]), references: [{ reference: REF }, { reference: REF }] })
  const receipts = [{ reference: REF, action: 'merge', receiptId: 'delivery-1:' + sha, repoKey: 'github.com/acme/example' }]
  const deliveries = [{ reference: REF, repoKey: 'github.com/acme/example', action: 'merge', status: 'merged', recordId: 'delivery-1', commit: sha, prNumber: 7, url: 'https://github.com/acme/example/pull/7' }]
  const report = buildDeliveryReadiness({ scope: 'single', reference: REF, preMerge: pre, receipts: evaluateReceiptReadiness({ workStore: store([]), receipts }), deliveries, closed: false })
  assert.equal(report.ready, false); assert.equal(report.delivery.completed, 1); assert.equal(report.completed.length, 1); assert.equal(report.completed[0].commit, sha)
  assert.equal(report.archive.ready, false); assert.equal(report.pending.some(item => item.kind === 'action-receipt'), true)
  const text = renderDeliveryReadiness(report)
  assert.match(text, /真实交付|成功事实/); assert.match(text, /回执.*缺失|待补写|待核实/); assert.match(text, /核档不依赖工单关闭/)
  const done = buildDeliveryReadiness({ scope: 'single', reference: REF, preMerge: pre, receipts: evaluateReceiptReadiness({ workStore: store([receipt('merge', receipts[0].receiptId, 'verified')]), receipts }), deliveries, closed: false })
  assert.equal(done.ready, true); assert.equal(done.archive.ready, true); assert.equal(done.closed, false)
})
test('#216 必要记录按空间隔离：他空间旧已核实记录不能补足本空间缺口', () => {
  const refs = [{ reference: REF, node: 'execution' }, { reference: REF, node: 'review' }]
  const records = [work('execution', 'verified', REF, { spaceId: 'space-old' }), work('review', 'verified', REF, { spaceId: 'space-old' }), work('execution', 'deferred', REF, { spaceId: 'space-current' }), work('review', 'verified', REF, { spaceId: 'space-current' })]
  const result = evaluatePreMergeReadiness({ workStore: store(records), references: refs, spaceId: 'space-current' })
  const nodes = Object.assign({}, ...result.targets.map(item => item.nodes))
  assert.equal(result.ready, false); assert.equal(nodes.execution.state, 'deferred'); assert.equal(nodes.review.state, 'verified')
  const receiptId = 'delivery-1:' + 'd'.repeat(40)
  const receipts = [{ reference: REF, action: 'merge', receiptId }]
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', receiptId, 'verified', REF, { spaceId: 'space-old' })]), receipts, spaceId: 'space-current' }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', receiptId, 'deferred', REF, { spaceId: 'space-current' })]), receipts, spaceId: 'space-current' }).ready, false)
  assert.equal(evaluateReceiptReadiness({ workStore: store([receipt('merge', receiptId, 'verified', REF, { spaceId: 'space-current' })]), receipts, spaceId: 'space-current' }).ready, true)
})

test('#216 旧已核实记录不能掩盖当前必要待补记录', () => {
  const refs = [{ reference: REF, node: 'execution' }, { reference: REF, node: 'review' }]
  const records = [work('execution', 'verified', REF, { spaceId: 'space-1', workKey: 'wr-1111111111111111' }), work('execution', 'deferred', REF, { spaceId: 'space-1', workKey: 'wr-2222222222222222' }), work('review', 'verified', REF, { spaceId: 'space-1', workKey: 'wr-3333333333333333' })]
  const result = evaluatePreMergeReadiness({ workStore: store(records), references: refs, spaceId: 'space-1' })
  const nodes = Object.assign({}, ...result.targets.map(item => item.nodes))
  assert.equal(result.ready, false); assert.equal(nodes.execution.state, 'deferred'); assert.equal(nodes.execution.recordKey, 'wr-2222222222222222')
  const receiptId = 'delivery-1:' + 'e'.repeat(40)
  const receipts = [{ reference: REF, action: 'merge', receiptId }]
  const receiptRecords = [receipt('merge', receiptId, 'verified', REF, { spaceId: 'space-1', workKey: 'wr-4444444444444444' }), receipt('merge', receiptId, 'unverified', REF, { spaceId: 'space-1', workKey: 'wr-5555555555555555' })]
  const checked = evaluateReceiptReadiness({ workStore: store(receiptRecords), receipts, spaceId: 'space-1' })
  assert.equal(checked.ready, false); assert.equal(checked.receipts[0].state, 'unverified'); assert.equal(checked.receipts[0].recordKey, 'wr-5555555555555555')
})
