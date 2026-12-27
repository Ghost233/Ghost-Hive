import test from 'node:test'
import assert from 'node:assert/strict'
import { archiveActionResult } from '../plugin/dsh-ghost-hive/lib/delivery-archive.js'
import { evaluateReceiptReadiness } from '../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'

const sha = 'c'.repeat(40)
const result = { merged: true, closed: false, held: true, record: { id: 'final-1', repoKey: 'github.com/acme/example', number: 1, merge: { headAfter: sha } } }
function memoryStore() { const records = []; return { records, list: filter => records.filter(item => !filter.issueKey || item.issueKey === filter.issueKey), save: record => { records.push(record); return record } } }

test('回执写入抛错时保留真实合入成功，标出未存档和待补事项', async () => {
  const check = await archiveActionResult({ action: 'merge', result, writer: async () => { const error = new Error('评论写入失败'); error.code = 'GH_UNAVAILABLE'; throw error } })
  assert.equal(check.result.merged, true); assert.equal(check.result.record.merge.headAfter, sha)
  assert.equal(check.archive.ready, false); assert.equal(check.archive.status, 'failed'); assert.equal(check.archive.errorCode, 'GH_UNAVAILABLE')
  assert.equal(check.result.complete, false); assert.equal(check.result.archivePending, true)
})

test('暂存或回执未核实不算完成，不重放已成功动作', async () => {
  const deferred = await archiveActionResult({ action: 'merge', result, writer: async derived => ({ workKey: 'wr-1234567890abcdef', status: 'deferred', receiptId: derived.receiptId, gap: { message: 'GitHub 暂不可用，已暂存。' } }) })
  assert.equal(deferred.archive.ready, false); assert.equal(deferred.archive.status, 'deferred'); assert.equal(deferred.result.merged, true)
  assert.equal(deferred.archive.receiptId.startsWith('final-1:' + sha), true)
})

test('补齐后只补写回执，已核实同候选回执不重复写', async () => {
  const store = memoryStore(); let writes = 0
  const writer = async derived => { writes += 1; const record = { issueKey: derived.reference, workKey: writes === 1 ? 'wr-1234567890abcdef' : 'wr-fedcba0987654321', action: derived.action, receiptId: derived.receiptId, status: writes === 1 ? 'deferred' : 'verified', source: { hostAction: { success: true, action: derived.action, receiptId: derived.receiptId } } }; return store.save(record) }
  const first = await archiveActionResult({ action: 'merge', result, workStore: store, writer })
  assert.equal(first.archive.ready, false); assert.equal(writes, 1)
  const second = await archiveActionResult({ action: 'merge', result, workStore: store, writer })
  assert.equal(second.archive.ready, true); assert.equal(second.archive.recovered, true); assert.equal(second.result.merged, true); assert.equal(writes, 2)
  assert.equal(evaluateReceiptReadiness({ workStore: store, receipts: [{ reference: 'github.com/acme/example#1', action: 'merge', receiptId: second.archive.receiptId }] }).ready, true)
  const third = await archiveActionResult({ action: 'merge', result, workStore: store, writer })
  assert.equal(third.archive.ready, true); assert.equal(third.archive.alreadyArchived, true); assert.equal(writes, 2)
})
