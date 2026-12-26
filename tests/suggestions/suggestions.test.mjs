import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'
import { createClearDataHandler, CONFIRM_CLEAR_LABEL } from '../../plugin/dsh-ghost-hive/lib/clear-data.js'
import { createSuggestionToolSpecs } from '../../plugin/dsh-ghost-hive/lib/suggestions/tools.js'
import { createFixture, OWNER_SESSION, MANAGER_SESSION } from './fixture.mjs'

function inboxEventOf(f, service, id) {
  const snap = buildInboxSnapshot({ intakes: [], executions: [], suggestions: service.list(), decisions: f.decisionService })
  return snap.pending.find(item => item.id === id) ?? null
}

test('基于重复失败真实记录提出资料缺口建议，用户可不采纳且绝不自动改配置或安装 Skill', () => {
  const f = createFixture()
  try {
    f.seedReviewFailure({ number: 12, findingSummary: '缺少交付契约文档导致核对遗漏' })
    f.seedReviewFailure({ number: 13, findingSummary: '缺少交付契约文档导致验收遗漏' })
    const service = f.openService()
    // 只收集、阅读证据不会自动生成建议，也不写台账文件。
    const evidenceView = service.collectEvidence({ spaceId: f.spaceId, repository: f.repoKey, sessionId: OWNER_SESSION })
    assert.ok(evidenceView.evidence.length >= 2)
    assert.deepEqual(service.list(), [])
    assert.equal(fs.existsSync(f.ledgerPath), false, '未提出建议前台账必须懒写')

    const picked = evidenceView.evidence.filter(e => e.source === 'review').slice(0, 2)
    const beforeSpaces = fs.readFileSync(path.join(f.stateDir, 'spaces.json'), 'utf8')
    const proposed = service.propose({
      spaceId: f.spaceId, repository: f.repoKey, category: 'docs',
      title: '补充 Hive 分支交付契约文档', proposal: '在仓库规范中写明交付契约文档位置与验收核对命令。',
      impact: '减少后续同类验收遗漏', rationale: '两张工单的独立审查均因缺少交付契约文档而失败',
      evidenceKeys: picked.map(e => e.key), sessionId: OWNER_SESSION,
    })
    assert.equal(proposed.created, true)
    assert.equal(proposed.suggestion.status, 'pending')
    assert.equal(proposed.suggestion.evidence.length, 2)
    assert.ok(fs.existsSync(f.ledgerPath), '首次提出建议后应懒写入台账')
    assert.equal(fs.readFileSync(path.join(f.stateDir, 'spaces.json'), 'utf8'), beforeSpaces, '提出建议不得改动空间配置台账')

    // 重启后重新打开台账与决定服务，证据链与状态仍完整。
    const reopened = f.openService()
    assert.equal(reopened.list().length, 1)
    const event = inboxEventOf(f, reopened, proposed.suggestion.id)
    assert.ok(event, '建议必须出现在收件箱当前待办行')
    assert.equal(event.type, 'improvement-suggestion')
    assert.equal(event.decisionEligible, true)
    assert.deepEqual(event.options.map(o => o.key), ['adopt', 'decline'])
    assert.ok(Array.isArray(event.major.evidence) && event.major.evidence.length === 2)
    assert.ok(event.major.evidence[0].includes(picked[0].key), 'major.evidence 文本必须带可核实的证据键')
    assert.ok(event.suggestion.evidence[1].key === picked[1].key, '结构化证据链完整')

    // 用户决定不采纳：只写 inbox-decisions，不改配置、不装 Skill。
    f.decisionService.decide(event, { kind: 'choose', option: 'decline', note: '本轮不调整文档结构' })
    const afterDecline = reopened.list()
    assert.equal(afterDecline[0].status, 'declined')
    assert.equal(afterDecline[0].decision.option, 'decline')
    assert.equal(fs.readFileSync(path.join(f.stateDir, 'spaces.json'), 'utf8'), beforeSpaces)
    assert.equal(fs.existsSync(path.join(f.root, 'skills')), false)

    // 同一证据组合再次提出时不重复打扰用户。
    const again = reopened.propose({
      spaceId: f.spaceId, repository: f.repoKey, category: 'docs', title: '补充 Hive 分支交付契约文档',
      proposal: '重复提出同一证据组合', evidenceKeys: picked.map(e => e.key).reverse(), sessionId: OWNER_SESSION,
    })
    assert.equal(again.created, false)
    assert.equal(again.duplicate, true)
    assert.equal(reopened.list().length, 1)

    // 采纳通道与补充意见：agree/adopt 记为 adopted，supplement 不改既有决定。
    const adoptEvent = { ...event, id: 'sg-manual-adopt' }
    f.decisionService.decide(adoptEvent, { kind: 'choose', option: 'adopt' })
    f.decisionService.decide({ ...event, id: 'sg-manual-agree' }, { kind: 'agree' })
    f.decisionService.decide(adoptEvent, { kind: 'supplement', note: '由用户后续手工处理，勿自动改配置' })
    assert.equal(f.decisionService.decisionFor('sg-manual-adopt').option, 'adopt')
    assert.equal(f.decisionService.decisionFor('sg-manual-agree').kind, 'agree')
  } finally { f.cleanup() }
})

test('改进建议在收件箱 major 文本中展示方案依据与影响，单独补充意见保持待决且不重复建单', () => {
  const f = createFixture()
  try {
    f.executionRecords.push(
      { id: 'ex-doc-1', spaceId: f.spaceId, repoKey: f.repoKey, number: 81, issueKey: `${f.repoKey}#81`, lastError: '缺少接口契约文档导致解析报错' },
      { id: 'ex-doc-2', spaceId: f.spaceId, repoKey: f.repoKey, number: 82, issueKey: `${f.repoKey}#82`, lastError: '缺少接口契约文档导致字段误读' },
    )
    const service = f.openService()
    const evidence = service.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence
    const input = {
      spaceId: f.spaceId, category: 'docs', title: '补齐接口契约文档',
      proposal: '为 hive 接口补充字段契约说明', rationale: '两次执行因同一契约不明失败', impact: '减少解析返工',
      evidenceKeys: evidence.map(e => e.key), sessionId: OWNER_SESSION,
    }
    const first = service.propose(input)
    assert.equal(first.created, true)
    const again = service.propose(input)
    assert.equal(again.duplicate, true, '同一证据集重复提出不得重复建单')
    const rows = buildInboxSnapshot({ suggestions: service.list(), decisions: f.decisionService }).pending
    assert.equal(rows.filter(r => r.id === first.suggestion.id).length, 1)
    const row = rows.find(r => r.id === first.suggestion.id)
    assert.ok(row.major.action.includes(input.proposal) && row.major.action.includes(input.rationale) && row.major.action.includes(input.impact))
    assert.equal(row.options.some(o => o.key === 'adopt') && row.options.some(o => o.key === 'decline'), true)

    f.decisionService.decide(row, { kind: 'supplement', note: '补充一条背景说明' })
    assert.equal(service.list().find(s => s.id === first.suggestion.id).status, 'pending', '单独补充意见不得被当成采纳')

    f.decisionService.decide(row, { kind: 'choose', option: 'adopt' })
    assert.equal(service.list().find(s => s.id === first.suggestion.id).status, 'adopted')
  } finally { f.cleanup() }
})

test('主管权威合并 space.managerSessionId 与 intake.mainSessionId：唯一认可、冲突声明 fail-closed', () => {
  const f = createFixture()
  try {
    // space.managerSessionId 留空，主管仅由真实 takeOver 登记到 intake.mainSessionId。
    const ref = { repoKey: 'github.com/acme-org/service', number: 95, key: 'github.com/acme-org/service#95' }
    f.intakeStore.takeOver({
      space: { ...f.store.getSpace(f.spaceId), managerSessionId: null }, ref,
      issue: { title: 'M', body: 'b', url: 'https://github.com/acme-org/service/issues/95' },
      sessionId: 'intake-only-mgr',
    })
   const noSpaceMgrStore = { ...f.store, getSpace: id => ({ ...f.store.getSpace(id), managerSessionId: null }) }
    assert.equal(noSpaceMgrStore.getSpace(f.spaceId).managerSessionId, null)
    assert.equal(f.intakeStore.getTakeover(ref).mainSessionId, 'intake-only-mgr')
    f.executionRecords.push({ id: 'ex-m', spaceId: f.spaceId, repoKey: f.repoKey, number: 95, issueKey: `${f.repoKey}#95`, lastError: 'hive_review 工具 schema 错误' })
    const service = f.openService({ store: noSpaceMgrStore })
    const found = service.collectEvidence({ spaceId: f.spaceId, sessionId: 'intake-only-mgr' })
    assert.ok(found.evidence.length >= 1, '唯一 intake.mainSessionId 主管可读取证据')
    const proposed = service.propose({ spaceId: f.spaceId, category: 'tool', title: '补工具契约', proposal: '修 schema', evidenceKeys: [found.evidence[0].key], sessionId: 'intake-only-mgr' })
    assert.equal(proposed.created, true, '唯一 intake.mainSessionId 主管可提出改进建议')
    assert.throws(() => service.collectEvidence({ spaceId: f.spaceId, sessionId: 'intruder' }), err => err.code === 'SUGGESTION_FORBIDDEN')

    // 冲突声明（space.managerSessionId 与 intake 不一致 / 多条不同 mainSessionId）：任何 manager 声明均拒绝。
    const conflictingIntakes = { ...f.intakeStore, listTakeovers: () => [
      { spaceId: f.spaceId, mainSessionId: 'mgr-a' },
      { spaceId: f.spaceId, mainSessionId: 'mgr-b' },
    ] }
    const conflictingService = f.openService({ intakeStore: conflictingIntakes })
    for (const claim of [MANAGER_SESSION, 'mgr-a', 'mgr-b']) {
      assert.throws(() => conflictingService.collectEvidence({ spaceId: f.spaceId, sessionId: claim }), err => err.code === 'SUGGESTION_FORBIDDEN', `冲突主管声明必须拒绝：${claim}`)
    }
    assert.ok(conflictingService.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence.length >= 1, '负责人显式绑定不受 manager 冲突声明影响')
  } finally { f.cleanup() }
})

test('两个工具显式拒绝子代理与侧会话（origin/parentSession/delegationDepth），失败零写入', async () => {
  const f = createFixture()
  try {
    f.executionRecords.push({ id: 'ex-sub', spaceId: f.spaceId, repoKey: f.repoKey, number: 96, issueKey: `${f.repoKey}#96`, lastError: '工具超时' })
    const service = f.openService()
    const [evidenceSpec, proposeSpec] = createSuggestionToolSpecs({ suggestions: service })
    const evidenceKeys = service.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence.map(e => e.key)
    const agents = [
      { id: 'sub-1', session: { id: 'sub-1', header: { origin: 'subagent', parentSession: 'root-s', delegationDepth: 1 } } },
      { id: 'side-1', session: { id: 'side-1', header: { delegationDepth: 1 } } },
      { id: 'side-2', session: { id: 'side-2', header: { parentSession: 'root-s' } } },
      { id: OWNER_SESSION, session: { id: OWNER_SESSION, header: { origin: 'subagent' } } },
    ]
    for (const agent of agents) {
      await assert.rejects(evidenceSpec.execute({ spaceId: f.spaceId }, { agent }), err => err.code === 'SUGGESTION_FORBIDDEN', `evidence 工具应拒绝 ${JSON.stringify(agent.session.header)}`)
      await assert.rejects(proposeSpec.execute({ spaceId: f.spaceId, category: 'tool', title: 'x', proposal: 'y', evidenceKeys }, { agent }), err => err.code === 'SUGGESTION_FORBIDDEN')
    }
    assert.equal(fs.existsSync(f.ledgerPath), false, '子代理/侧会话被拒绝后不得产生建议台账文件')
    // 普通主会话 header（cwd，无子代理标记）仍可正常提出。
    const ok = await proposeSpec.execute({ spaceId: f.spaceId, category: 'tool', title: '正常建议', proposal: '修工具', evidenceKeys }, { agent: { id: OWNER_SESSION, session: { id: OWNER_SESSION, header: { cwd: f.repoDir, delegationDepth: 0 } } } })
    assert.equal(ok.created, true)
  } finally { f.cleanup() }
})

test('单次真实失败也可提出建议（无机械次数阈值）；证据不足或虚构证据失败零落盘', () => {
  const f = createFixture()
  try {
    const lifecycle = { canAct: () => true }
    const service = f.openService({ lifecycle })
    f.executionRecords.push({ id: 'only-once', spaceId: f.spaceId, repoKey: f.repoKey, number: 41, issueKey: `${f.repoKey}#41`, lastError: 'hive_bind 工具返回 schema 字段缺失报错' })
    const one = service.collectEvidence({ spaceId: f.spaceId, repository: f.repoKey, sessionId: OWNER_SESSION })
    assert.equal(one.evidence.length, 1)
    // 虚构或不存在的证据键拒绝，且不创建台账文件
    assert.throws(() => service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'tool', title: '虚构证据', proposal: 'x', evidenceKeys: ['execution/nope/last-error'], sessionId: OWNER_SESSION }))
    assert.throws(() => service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'tool', title: '空证据', proposal: 'x', evidenceKeys: [], sessionId: OWNER_SESSION }))
    assert.throws(() => service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'invalid-cat', title: '非法类别', proposal: 'x', evidenceKeys: one.evidence.map(e => e.key), sessionId: OWNER_SESSION }))
    assert.equal(fs.existsSync(f.ledgerPath), false)

    // 单次证据即可生成建议
    const ok = service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'tool', title: '修复 hive_bind 工具 schema 校验缺口', proposal: '在工具参数契约中补齐字段校验并给出错误提示。', evidenceKeys: [one.evidence[0].key], sessionId: OWNER_SESSION })
    assert.equal(ok.created, true)

    // 空间主管也可基于真实记录提出 Skill 缺口建议；跨空间/未登记会话不可。
    f.seedReviewFailure({ number: 42, findingSummary: '角色 Skill 未说明审查独立性的具体核对点' })
    const reviewEv = service.collectEvidence({ spaceId: f.spaceId, sessionId: MANAGER_SESSION }).evidence.find(e => e.source === 'review' && e.issueKey.endsWith('#42'))
    assert.throws(() => service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'skill', title: '越权建议', proposal: 'x', evidenceKeys: [reviewEv.key], sessionId: 'unregistered-agent' }))
    const byManager = service.propose({ spaceId: f.spaceId, repository: f.repoKey, category: 'skill', title: '补充负责人 Skill 审查契约核对步骤', proposal: '在角色 Skill 中列出独立性核对点。', evidenceKeys: [reviewEv.key], sessionId: MANAGER_SESSION })
    assert.equal(byManager.created, true)

    // 其他空间的真实证据不能挂到本空间建议下。
    const otherSpace = f.store.createSpace({ name: 'Other' })
    assert.ok(otherSpace.id !== f.spaceId)
    assert.throws(() => service.propose({ spaceId: otherSpace.id, repository: null, category: 'tool', title: '跨空间冒充', proposal: 'x', evidenceKeys: [one.evidence[0].key], sessionId: OWNER_SESSION }))
  } finally { f.cleanup() }
})

test('空间暂停或 Hive 停用门禁关闭时禁止提出新建议，且不写建议文件', () => {
  const f = createFixture()
  try {
    f.executionRecords.push({ id: 'ex-pause', spaceId: f.spaceId, repoKey: f.repoKey, number: 51, issueKey: `${f.repoKey}#51`, lastError: '环境网络 ECONNRESET 工具调用失败' })
    const openService = lifecycle => f.openService({ lifecycle })
    let service = openService({ canAct: () => true })
    const ev = service.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence[0]
    f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'paused', reason: '用户暂停空间' })
    assert.throws(() => service.propose({ spaceId: f.spaceId, category: 'environment', title: '暂停空间建议', proposal: 'x', evidenceKeys: [ev.key], sessionId: OWNER_SESSION }))
    f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'active', reason: '恢复' })
    service = openService({ canAct: () => false })
    assert.throws(() => service.propose({ spaceId: f.spaceId, category: 'environment', title: '停用门禁建议', proposal: 'x', evidenceKeys: [ev.key], sessionId: OWNER_SESSION }))
    assert.equal(fs.existsSync(f.ledgerPath), false, '门禁拦截时不产生任何台账文件')
  } finally { f.cleanup() }
})

test('suggestion 台账接入 clear-data，清除后内存与磁盘同时清空且保持懒写', async () => {
  const f = createFixture()
  try {
    f.executionRecords.push({ id: 'ex-clear', spaceId: f.spaceId, repoKey: f.repoKey, number: 61, issueKey: `${f.repoKey}#61`, lastError: 'hive_review 工具超时' })
    const ledger = f.openLedger()
    const service = f.openService({ ledger })
    const ev = service.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence[0]
    service.propose({ spaceId: f.spaceId, category: 'tool', title: '待清除建议', proposal: '修复工具超时重试说明', evidenceKeys: [ev.key], sessionId: OWNER_SESSION })
    assert.equal(fs.existsSync(f.ledgerPath), true)
    const handler = createClearDataHandler({
      store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore,
      lifecycle: { clearHistory() {} }, stateDir: f.stateDir, suggestions: ledger,
      userQuestions: { ask: async () => ({ answers: [{ id: 'confirm-hive-clear', selected: [CONFIRM_CLEAR_LABEL] }] }) },
    })
    const result = await handler({ agent: { id: OWNER_SESSION }, rawInput: '' })
    assert.equal(result.kind, 'success', result.text)
    assert.equal(ledger.list().length, 0)
    assert.equal(service.list().length, 0)
    assert.equal(fs.existsSync(f.ledgerPath), false, 'clear-data 清除后不得残留或重建建议台账文件')
    assert.deepEqual(f.store.listSpaces(), [])
  } finally { f.cleanup() }
})
