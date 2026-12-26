import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRepoNotePrompt, parseRepoNotes, REPO_NOTE_MARKER } from '../../plugin/dsh-ghost-hive/lib/owner/repo-note.js'
import { validateRepositoryDescription, normalizeRepositoryDescription, REPO_DESCRIPTION_LIMITS } from '../../plugin/dsh-ghost-hive/lib/repo/description.js'

const valid = {
  summary: '统一支付网关与对账服务，支撑多业务线收款、退款和日终资金核对。',
  responsibilities: '负责支付下单、渠道适配、退款、对账与结算单生成。',
  boundaries: '不管理用户账户余额，不承载前端页面与风控决策。',
  contracts: '对外提供 REST 支付与退款接口；渠道回调需验签并幂等。',
  keyBusiness: '收款、退款、分账与日终对账是核心业务链路。',
  resources: ['README.md：架构与启动说明'],
}

test('负责人提示明确只读、30至50字简介、四类内容合计不超过500字、只输出单行协议信封', () => {
  const prompt = buildRepoNotePrompt({ requestId: 'req-1', spaceId: 'space-1', repoName: 'payments', workspaceId: 'ws-pay', workspacePath: '/tmp/payments', devBranch: 'origin/dev' })
  assert.match(prompt, /只读/)
  assert.match(prompt, /HIVE-REPO-NOTE/)
  assert.match(prompt, /req-1/)
  assert.match(prompt, /payments/)
  assert.match(prompt, /30/)
  assert.match(prompt, /50/)
  assert.match(prompt, /500/)
  assert.match(prompt, /30～50|30-50|30至50/)
  assert.doesNotMatch(prompt, /20～60|20-60/)
  assert.match(prompt, /不要输出 HIVE-REPLY|不要输出.*HIVE-REPLY/)
  for (const key of ['summary', 'responsibilities', 'boundaries', 'contracts', 'keyBusiness', 'resources']) assert.ok(prompt.includes(key), key)
})

test('显式刷新提示要求按仓库当前文件重新核对职责、边界、公共契约与关键业务，仍只读且单行协议；普通生成不要求重写介绍', () => {
  const args = { requestId: 'req-refresh', spaceId: 'space-1', repoName: 'payments', workspaceId: 'ws-pay', workspacePath: '/tmp/payments', devBranch: 'origin/dev' }
  const ordinary = buildRepoNotePrompt(args)
  const refresh = buildRepoNotePrompt({ ...args, refresh: true })
  assert.doesNotMatch(ordinary, /显式刷新|重新核对职责/)
  assert.match(refresh, /显式刷新/)
  assert.match(refresh, /当前文件|当前仓库/)
  assert.match(refresh, /重新核对职责/)
  assert.match(refresh, /边界/)
  assert.match(refresh, /公共契约/)
  assert.match(refresh, /关键业务/)
  assert.match(refresh, /更新后的完整说明/)
  assert.match(refresh, /没有变化可沿用原文|没有变化可沿用/)
  assert.match(refresh, /只读/)
  assert.match(refresh, /不要修改任何文件/)
  assert.match(refresh, /只输出一行/)
  assert.match(refresh, /不要输出 HIVE-REPLY/)
  assert.ok(refresh.includes('req-refresh'))
  assert.match(refresh, /HIVE-REPO-NOTE/)
})

test('协议信封解析只接受 HIVE-REPO-NOTE 行中的对象，并能区分损坏格式', () => {
  const good = '说明如下\n' + REPO_NOTE_MARKER + ' {"requestId":"req-1","description":{"summary":"x"}}'
  assert.deepEqual(parseRepoNotes(good).notes, [{ requestId: 'req-1', description: { summary: 'x' } }])
  assert.equal(parseRepoNotes(good).malformed.length, 0)
  const bad = REPO_NOTE_MARKER + ' {"requestId":"req-1", broken'
  assert.equal(parseRepoNotes(bad).notes.length, 0)
  assert.equal(parseRepoNotes(bad).malformed.length, 1)
  assert.equal(parseRepoNotes('普通回复 HIVE-REPLY {}').notes.length, 0)
})

test('说明校验：简介以30至50字为目标但允许轻微偏差，正文与资料入口合计不超过500字，必填项齐全', () => {
  const ok = validateRepositoryDescription(valid)
  assert.equal(ok.ok, true)
  assert.equal(ok.value.summary, valid.summary)
  assert.equal(REPO_DESCRIPTION_LIMITS.summary.target[0], 30)
  assert.equal(REPO_DESCRIPTION_LIMITS.summary.target[1], 50)
  assert.equal(REPO_DESCRIPTION_LIMITS.detailMax, 500)
  for (const length of [29, 30, 50, 51]) assert.equal(validateRepositoryDescription({ ...valid, summary: '太'.repeat(length) }).ok, true, `简介 ${length} 字不应硬拒`)
  assert.equal(validateRepositoryDescription({ ...valid, summary: '太'.repeat(100) }).ok, true)
  assert.equal(validateRepositoryDescription({ ...valid, summary: '太'.repeat(101) }).ok, false, '明显超长的简介仍须拒绝')
  assert.equal(validateRepositoryDescription({ ...valid, summary: '   ' }).ok, false)
  const fiveHundred = { responsibilities: '甲'.repeat(125), boundaries: '乙'.repeat(125), contracts: '丙'.repeat(125), keyBusiness: '丁'.repeat(125), resources: [] }
  assert.equal(validateRepositoryDescription({ ...valid, ...fiveHundred }).ok, true)
  assert.equal(validateRepositoryDescription({ ...valid, ...fiveHundred, keyBusiness: '丁'.repeat(126) }).ok, false)
  // 资料入口内容计入 500 字合计：491 字正文 + README.md(9) = 500 通过，多 1 字拒绝。
  const withResource = bodyLength => ({ ...valid, responsibilities: '乙'.repeat(bodyLength - 3), boundaries: '丙', contracts: '丁', keyBusiness: '戊', resources: ['README.md'] })
  assert.equal(validateRepositoryDescription(withResource(491)).ok, true)
  assert.equal(validateRepositoryDescription(withResource(492)).ok, false)
  const twoResources = { ...valid, responsibilities: '乙'.repeat(480), boundaries: '丙', contracts: '丁', keyBusiness: '戊', resources: ['README.md', 'a.md'] }
  assert.equal(validateRepositoryDescription(twoResources).ok, true, '480+3+9+4=496')
  assert.equal(validateRepositoryDescription({ ...twoResources, keyBusiness: '戊'.repeat(9) }).ok, false, '超出 500')
  assert.equal(validateRepositoryDescription({ ...withResource(491), resources: 'README.md' }).ok, true, '分号/字符串资料入口同样计入')
  assert.equal(validateRepositoryDescription({ ...valid, contracts: '   ' }).ok, false)
  assert.equal(validateRepositoryDescription({ ...valid, resources: 'README；docs/ARCH.md' }).ok, true)
  assert.deepEqual(validateRepositoryDescription({ ...valid, resources: 'README；docs/ARCH.md' }).value.resources, ['README', 'docs/ARCH.md'])
  assert.equal(validateRepositoryDescription({ ...valid, resources: { path: 'README' } }).ok, false)
  assert.equal(validateRepositoryDescription({ ...valid, resources: new Array(10).fill(0).map((_, index) => `入口-${index}`) }).ok, false)
})

test('规范化接受中文别名并折叠多余空白与资源条目', () => {
  const normalized = normalizeRepositoryDescription({
    '简介': '  统一支付网关与对账服务，支撑多业务线收款、退款和日终资金核对。 ',
    '职责': '负责支付下单、渠道适配、退款、对账与结算单生成。',
    '边界': '不管理用户账户余额，不承载前端页面与风控决策。',
    '公共契约': '对外提供 REST 支付与退款接口；渠道回调需验签并幂等。',
    '关键业务': '收款、退款、分账与日终对账是核心业务链路。',
  })
  assert.equal(normalized.summary, valid.summary)
  assert.equal(normalized.responsibilities, valid.responsibilities)
  assert.deepEqual(normalized.resources, [])
  assert.equal(validateRepositoryDescription(normalized).ok, true)
})
