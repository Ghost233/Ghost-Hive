import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildInboxSnapshot, projectWorkRecordGaps } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

const REPO = 'github.com/acme/example'
const intake = (number, title) => ({ spaceId: 'space-1', spaceName: '演示空间', repoKey: REPO, repoName: 'example', number, issueKey: REPO + '#' + number, title, url: 'https://github.com/acme/example/issues/' + number, host: 'github.com', owner: 'acme', repo: 'example' })
const record = (number, workKey, status, gap, extra = {}) => ({
  workKey, issueKey: REPO + '#' + number, spaceId: 'space-1',
  ref: { repoKey: REPO, number, url: 'https://github.com/acme/example/issues/' + number },
  title: '成果 ' + workKey, summary: '已完成事实摘要 ' + workKey,
  tradeoffs: ['关键取舍 ' + workKey], version: { branch: 'issue/211', commit: 'b'.repeat(40) },
  verification: [{ command: 'node --test', result: '全部通过' }],
  evidence: [{ label: '证据', url: 'https://github.com/acme/example/actions/runs/1' }],
  status, gap, createdAt: '2026-12-25T01:00:00Z', updatedAt: '2026-12-25T02:00:00Z', ...extra,
})

test('工作记录用户待决接入现有收件箱投影：仅展示禁止与需要决定的缺口，保留已完成事实和稳定身份', () => {
  const intakes = [intake(1, '工单一'), intake(2, '工单二'), intake(3, '工单三') ]
  const workRecords = [
    record(1, 'wr-0000000000000001', 'prohibited', { code: 'explicit-prohibition', message: '明确禁止本单评论。' }),
    record(2, 'wr-0000000000000002', 'needs-decision', { code: 'github-unavailable-long', message: '长期不可用，等待人工决定。' }),
    record(3, 'wr-0000000000000003', 'deferred', { code: 'github-unavailable', message: '暂存待写，不是用户待决。' }),
    record(1, 'wr-0000000000000004', 'unverified', { code: 'candidate-unconfirmed', message: '未知回执保持待核实。' }),
    record(2, 'wr-0000000000000005', 'verified', null),
  ]
  const snapshot = buildInboxSnapshot({ intakes, executions: [], workRecords, reminderLedger: null })
  assert.equal(snapshot.pending.length, 2, '暂存、待核实和已核实不混入用户待决')
  assert.equal(snapshot.filters.action, 2)
  assert.deepEqual(snapshot.events, [], '待绝不伪造为历史事件或新时间线')
  const prohibited = snapshot.pending.find(item => item.issueKey === REPO + '#1')
  assert.equal(prohibited.id, REPO + '#1/work-record/wr-0000000000000001')
  assert.equal(prohibited.type, 'work-record-gap')
  assert.equal(prohibited.spaceId, 'space-1')
  assert.equal(prohibited.spaceName, '演示空间')
  assert.equal(prohibited.current, true)
  assert.equal(prohibited.workRecord.status, 'prohibited')
  assert.equal(prohibited.workRecord.gap.code, 'explicit-prohibition')
  assert.equal(prohibited.workRecord.completed.summary, '已完成事实摘要 wr-0000000000000001')
  assert.deepEqual(prohibited.workRecord.completed.tradeoffs, ['关键取舍 wr-0000000000000001'])
  assert.equal(prohibited.workRecord.completed.version.commit, 'b'.repeat(40))
  assert.equal(prohibited.workRecord.completed.verification[0].result, '全部通过')
  assert.equal(prohibited.workRecord.completed.evidence[0].url, 'https://github.com/acme/example/actions/runs/1')
  assert.match(prohibited.major.change, /明确禁止本单评论/)
  assert.ok(prohibited.major.evidence.some(line => line.includes('已完成事实摘要 wr-0000000000000001')))
  assert.equal(prohibited.decisionEligible, true)
  assert.ok(prohibited.options.some(option => option.key === 'retry'))
  const longGap = snapshot.pending.find(item => item.issueKey === REPO + '#2')
  assert.equal(longGap.workRecord.gap.code, 'github-unavailable-long')
  assert.match(longGap.major.change, /长期不可用/)
})

test('收件箱工作记录待决保留既有业务决定装饰且不改变底层缺口状态', () => {
  const intakes = [intake(1, '工单一')]
  const workRecords = [record(1, 'wr-0000000000000001', 'prohibited', { code: 'explicit-prohibition', message: '明确禁止。' })]
  const rowId = REPO + '#1/work-record/wr-0000000000000001'
  const decisions = { decisionFor: id => id === rowId ? { kind: 'choose', option: 'retry' } : null, readFor: () => null }
  const snapshot = buildInboxSnapshot({ intakes, executions: [], workRecords, decisions, reminderLedger: null })
  assert.equal(snapshot.pending[0].decision.option, 'retry')
  assert.equal(snapshot.pending[0].workRecord.status, 'prohibited', '决定只是收件箱记录，不越过禁止或自动执行')
  assert.equal(snapshot.decisionSummary.total, 1)
  assert.equal(snapshot.decisionSummary.decided, 1)
  assert.equal(projectWorkRecordGaps({ workRecords, intakes })[0].workRecord.status, 'prohibited')
})
