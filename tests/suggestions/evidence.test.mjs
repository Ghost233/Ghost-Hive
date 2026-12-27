import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectFailureEvidence, analyzeFailureEvidence, SUGGESTION_CATEGORIES, normalizeSuggestionCategory } from '../../plugin/dsh-ghost-hive/lib/suggestions/evidence.js'
import { createFixture } from './fixture.mjs'

test('从执行、审查、外部核实/恢复、离线回执四类真实记录收集可核实失败证据', () => {
  const f = createFixture()
  try {
    f.seedReviewFailure({ number: 12, findingSummary: '缺少交付契约文档与验收说明' })
    f.seedExternalHold({ number: 12, reason: '外部新增子单改变范围' })
    f.seedRecoveryActivity({ number: 12, type: 'recovery-failed', detail: '恢复重连后工具回执核对脚本失败' })
    f.seedOfflineFailure({ number: 13, reason: '离线外部回执失败：ECONNRESET 网络超时' })
    f.executionRecords.push(
      { id: 'ex-1', spaceId: f.spaceId, repoKey: f.repoKey, number: 12, issueKey: `${f.repoKey}#12`, lastError: 'hive_review 工具调用超时 token=mock_secret_71', compaction: { lastError: '压缩失败' }, autoResendBlocked: true, deliveries: [{ id: 'd-1', status: 'rejected', error: '目标会话不在线' }] },
      { id: 'ex-other-space', spaceId: 'space-other', repoKey: f.repoKey, number: 99, issueKey: `${f.repoKey}#99`, lastError: '不应混入本空间' },
    )
    const items = collectFailureEvidence({ spaceId: f.spaceId, ...f.sources() })
    const keys = items.map(i => i.key)
    assert.doesNotMatch(JSON.stringify(items), /mock_secret_71/)
    assert.equal(new Set(keys).size, keys.length, '证据 key 必须唯一')
    assert.deepEqual(collectFailureEvidence({ spaceId: f.spaceId, ...f.sources() }).map(i => i.key), keys, '同一真实记录应生成稳定 key')
    const sources = new Set(items.map(i => i.source))
    for (const s of ['execution', 'review', 'intake', 'offline']) assert.ok(sources.has(s), `缺少来源 ${s}`)
    for (const item of items) {
      assert.ok(item.summary.length > 0)
      assert.equal(item.repoKey, f.repoKey)
      assert.ok(item.issueKey.startsWith(f.repoKey + '#'))
      assert.ok(SUGGESTION_CATEGORIES.includes(item.categoryHint))
    }
    assert.ok(keys.includes('execution/ex-1/last-error'))
    assert.ok(keys.includes('execution/ex-1/compaction-error'))
    assert.ok(keys.includes('execution/ex-1/auto-resend-blocked'))
    assert.ok(keys.some(k => k.includes('review/') && k.includes('round-1')))
    assert.ok(items.some(i => i.source === 'intake' && i.summary.includes('外部新增子单')))
    assert.ok(items.some(i => i.source === 'intake' && i.summary.includes('工具回执核对脚本')))
    assert.ok(items.some(i => i.source === 'offline' && i.summary.includes('ECONNRESET')))
    assert.ok(!items.some(i => i.issueKey.endsWith('#99')), '不得混入其他空间的记录')
    const repoFiltered = collectFailureEvidence({ spaceId: f.spaceId, repoKey: 'github.com/acme-org/other', ...f.sources() })
    assert.deepEqual(repoFiltered, [], '按其他仓库过滤时本仓库证据不得混入')
  } finally { f.cleanup() }
})

test('缺口类别提示覆盖资料/环境/工具/Skill 且规范化用户输入', () => {
  assert.equal(normalizeSuggestionCategory('docs'), 'docs')
  assert.equal(normalizeSuggestionCategory('资料'), 'docs')
  assert.equal(normalizeSuggestionCategory('environment'), 'environment')
  assert.equal(normalizeSuggestionCategory('环境'), 'environment')
  assert.equal(normalizeSuggestionCategory('tool'), 'tool')
  assert.equal(normalizeSuggestionCategory('工具'), 'tool')
  assert.equal(normalizeSuggestionCategory('Skill'), 'skill')
  assert.equal(normalizeSuggestionCategory('magic-category'), null)
  const f = createFixture()
  try {
    f.executionRecords.push(
      { id: 'e-doc', spaceId: f.spaceId, repoKey: f.repoKey, number: 21, issueKey: `${f.repoKey}#21`, lastError: '验收文档与契约说明缺失导致核对失败' },
      { id: 'e-env', spaceId: f.spaceId, repoKey: f.repoKey, number: 22, issueKey: `${f.repoKey}#22`, lastError: '环境网络 ECONNREFUSED 凭据不可达' },
      { id: 'e-skill', spaceId: f.spaceId, repoKey: f.repoKey, number: 23, issueKey: `${f.repoKey}#23`, lastError: '角色 Skill 指引未覆盖交接检查' },
      { id: 'e-tool', spaceId: f.spaceId, repoKey: f.repoKey, number: 24, issueKey: `${f.repoKey}#24`, lastError: 'hive_review 工具 schema 参数解析报错' },
    )
    const byId = Object.fromEntries(collectFailureEvidence({ spaceId: f.spaceId, executionStore: f.executionStore }).map(i => [i.recordId, i]))
    assert.equal(byId['e-doc'].categoryHint, 'docs')
    assert.equal(byId['e-env'].categoryHint, 'environment')
    assert.equal(byId['e-skill'].categoryHint, 'skill')
    assert.equal(byId['e-tool'].categoryHint, 'tool')
  } finally { f.cleanup() }
})

test('失败模式分析保留单次记录（不设机械次数阈值）并标出重复模式', () => {
  const f = createFixture()
  try {
    for (const number of [31, 32, 33]) {
      f.executionRecords.push({ id: `r-${number}`, spaceId: f.spaceId, repoKey: f.repoKey, number, issueKey: `${f.repoKey}#${number}`, lastError: 'hive_review 工具返回 schema 校验失败' })
    }
    f.executionRecords.push({ id: 'single', spaceId: f.spaceId, repoKey: f.repoKey, number: 34, issueKey: `${f.repoKey}#34`, lastError: '一次性的偶发磁盘写入中断' })
    const items = collectFailureEvidence({ spaceId: f.spaceId, executionStore: f.executionStore })
    assert.equal(items.length, 4)
    const groups = analyzeFailureEvidence(items)
    const repeated = groups.find(g => g.count === 3)
    const singleton = groups.find(g => g.count === 1)
    assert.ok(repeated && repeated.recurring === true, '重复 3 次的同类失败应归为重复组')
    assert.ok(singleton && singleton.recurring === false, '单次失败仍出现在分析结果中，不被阈值吞掉')
    assert.deepEqual(groups.flatMap(g => g.evidenceKeys).sort(), items.map(i => i.key).sort())
  } finally { f.cleanup() }
})

test('真实 offlineStore.recordReconnect 扁平 notes 文本与数组摘要回退到证据 summary', () => {
  const f = createFixture()
  try {
    const episode = f.offlineStore.begin({
      spaceId: f.spaceId, repoKey: f.repoKey, number: 77, issueKey: `${f.repoKey}#77`,
      authorization: { fingerprint: 'fp' }, requirement: { digest: 'dg' },
      worktree: { path: f.repoDir, branch: 'issue/77', head: 'b'.repeat(40) },
      receipts: [], reason: '宿主离线',
    })
    f.offlineStore.recordReconnect(episode.id, { state: 'wait', notes: '远端网络环境受限需补说明' })
    f.offlineStore.recordReconnect(episode.id, { state: 'user-decision', notes: ['缺少环境凭据说明', '需用户选定重连方式'] })
    const items = collectFailureEvidence({ spaceId: f.spaceId, offlineStore: f.offlineStore })
      .filter(item => item.type === 'reconnect-not-ready')
    assert.equal(items.length, 2)
    assert.ok(items.some(i => i.summary.includes('远端网络环境受限需补说明')), `字符串 notes 应进入摘要，实际：${items.map(i => i.summary).join(' | ')}`)
    assert.ok(items.some(i => i.summary.includes('缺少环境凭据说明') && i.summary.includes('需用户选定重连方式')), `数组 notes 应拼接进入摘要，实际：${items.map(i => i.summary).join(' | ')}`)
  } finally { f.cleanup() }
})
