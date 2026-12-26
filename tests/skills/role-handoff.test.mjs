import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, sampleNote } from '../repo/fixture.mjs'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import {
  analyzeIteration, executeCoordinateIteration, renderCoordinatePlan, deliverPlanHandoff,
  summarizePlanAcceptance, extractAcceptanceCriteria, extractIssueExclusions, buildRawIssueEntry,
} from '../../plugin/dsh-ghost-hive/lib/coordinate.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const PAY = 'acme-org/payments'
const PAY_KEY = 'github.com/' + PAY

function issue(number, title, body, extra = {}) {
  return {
    number, title, body, bodyExcerpt: body, bodyTruncated: false, state: 'OPEN', labels: [],
    url: `https://github.com/${PAY}/issues/${number}`,
    blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, ...extra,
  }
}

const BODY_501 = [
  '## 要构建什么',
  '为支付重试增加幂等键，避免重复扣款。',
  '## 验收标准',
  '- [ ] 重复提交同一幂等键只扣款一次并返回原结果。',
  '- [ ] 补充契约测试与回归证据。',
  '## 范围之外',
  '- 不修改计费公共接口版本。',
  '- 不修改 web-console 的导航与布局。',
  '## 补充说明',
  '原单中的技术选型由团队查仓库资料后决定。',
].join('\n')
const BODY_502 = [
  '## 要构建什么',
  '整理退款失败码映射并补充可核验日志。',
  '## 验收标准',
  '- [ ] 每个失败码有唯一稳定映射。',
  '## 范围之外',
  '- 不改变退款金额计算规则。',
].join('\n')

function managerAgent(root, text) {
  return {
    id: 'session-manager',
    session: {
      id: 'session-manager',
      header: { cwd: path.join(root, 'ws-coord'), parentSession: null, origin: 'user', delegationDepth: 0 },
      readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }],
    },
  }
}

test('#205 full isolated handoff: manager locates repo from map, expands only target, owner gets raw entries and arranges each ticket', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    const spaceId = h.spaces.spaceId
    // Prepare one authoritative repo summary through the real on-demand path.
    const described = await h.service.requestRepositoryDescription({ spaceId, repository: 'ws-pay', fromSessionId: 'session-manager', fromLabel: '主管' })
    assert.equal(described.status, 'pending')
    h.replyNote(described.ownerSessionId, { requestId: described.requestId, description: sampleNote() })
    await h.flush()
    const ownerSessionId = h.store.getSpace(spaceId).businessRepos.find(repo => repo.workspaceId === 'ws-pay').owner.sessionId
    assert.equal(described.ownerSessionId, ownerSessionId)
    // Owner charter carries the role Skill pointer and collaboration protocol.
    const injections = h.calls.filter(call => call.type === 'inject').map(call => call.message.content.map(block => block.text).join(''))
    const charter = injections.find(text => text.includes('[HIVE-OWNER-CHARTER]'))
    assert.ok(charter, 'owner charter injected')
    assert.match(charter, /角色 Skill：hive-repo-owner/)
    assert.match(charter, /按仓交办/)
    assert.match(charter, /仓内技术问题由团队/)
    assert.match(charter, /只有改变原始需求/)
    assert.match(charter, /不绕过 #145/)

    // 1) Manager locates the repository from a read-only map overview and expands ONLY the target.
    const beforeMap = h.calls.length
    const map = h.service.listProjectMap({ spaceId })
    const pay = map.repositories.find(repo => repo.repoName === 'payments')
    const web = map.repositories.find(repo => repo.repoName === 'web-console')
    assert.equal(pay.status, 'ready')
    assert.equal(pay.summary, sampleNote().summary)
    assert.equal(web.status, 'missing')
    const expanded = h.service.readRepositoryDescription({ spaceId, repository: 'ws-pay' })
    assert.match(expanded.repository.description.contracts, /REST/)
    assert.throws(() => h.service.readRepositoryDescription({ spaceId, repository: 'ws-web' }), /暂无有效说明/)
    const mapCalls = h.calls.slice(beforeMap).filter(call => call.type === 'create' || call.type === 'prompt')
    assert.deepEqual(mapCalls, [], 'reading map/expanding target never wakes any owner')
    assert.equal(h.store.getSpace(spaceId).businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null)

    // A real isolated consult ledger with coordinator authority for this space.
    h.store.setManagerSession({ spaceId, sessionId: 'session-manager' })
    const handoffConsult = createConsultService({
      ctx: h.ctx, store: h.store, stateDir: path.join(h.root, 'handoff-consult-state'),
      assertCoordinator: (id, sessionId) => id === spaceId && sessionId === 'session-manager',
    })
    const issues = new Map([[501, issue(501, '支付重试幂等键', BODY_501)], [502, issue(502, '退款失败码映射', BODY_502)]])
    const issueReads = []
    const readIssue = async ({ ref }) => {
      issueReads.push(ref.key)
      return issues.get(ref.number)
    }
    const userText = '制定迭代计划：' + PAY + '#501 和 ' + PAY + '#502，并开工，交接'
    const result = await executeCoordinateIteration({
      listSpaces: () => h.store.listSpaces(), workspaceRegistry: h.ctx.workspaceRegistry,
      agent: managerAgent(h.root, userText), spaceId, references: [PAY + '#501', PAY + '#502'],
      consult: handoffConsult, readIssue,
    })
    assert.deepEqual(issueReads.sort(), [PAY_KEY + '#501', PAY_KEY + '#502'], 'manager reads each original issue once')
    const plan = result.plan
    assert.equal(plan.roleGuidance.skill, 'hive-manager')
    assert.ok(plan.roleGuidance.protocol.some(line => line.includes('不唤醒负责人')))
    assert.equal(plan.participants.length, 1)
    assert.equal(plan.participants[0].repoKey, PAY_KEY)
    assert.deepEqual(plan.participants[0].issueKeys, [PAY_KEY + '#501', PAY_KEY + '#502'])
    assert.equal(plan.dispatch.state, 'ready-for-dispatch')
    assert.equal(plan.dispatch.started, true)
    const scopes = plan.participants[0].issueScopes
    const scope501 = scopes.find(scope => scope.issueKey === PAY_KEY + '#501')
    const scope502 = scopes.find(scope => scope.issueKey === PAY_KEY + '#502')
    assert.equal(scope501.target, '支付重试幂等键')
    assert.deepEqual(scope501.scope, ['重复提交同一幂等键只扣款一次并返回原结果。', '补充契约测试与回归证据。'])
    assert.deepEqual(scope501.exclusions, ['不修改计费公共接口版本。', '不修改 web-console 的导航与布局。'])
    assert.equal(scope501.rawEntry.url, 'https://github.com/acme-org/payments/issues/501')
    assert.equal(scope501.rawEntry.bodyExcerpt, BODY_501)
    assert.equal(scope501.rawEntry.title, '支付重试幂等键')
    assert.equal(scope502.rawEntry.url, 'https://github.com/acme-org/payments/issues/502')
    assert.deepEqual(scope502.exclusions, ['不改变退款金额计算规则。'])
    const envelope = plan.handoff.ownerEnvelopes[0]
    assert.equal(envelope.roleSkill, 'hive-repo-owner')
    assert.equal(result.deliveries.length, 1)
    assert.equal(result.deliveries[0].accepted, true)
    assert.equal(result.deliveries[0].ownerSessionId, ownerSessionId)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 1, 'no unrelated or duplicate owner session created')
    assert.equal(h.calls.filter(call => call.type === 'create')[0].workspaceId, 'ws-pay')

    // 2) The owner actually receives one per-repo envelope with the original entries and per-ticket scope.
    const ownerPrompts = h.calls.filter(call => call.type === 'prompt' && call.request.sessionId === ownerSessionId).map(call => call.request.content.map(block => block.text).join(''))
    const handoffText = ownerPrompts.find(text => text.includes('[HIVE-PLAN-HANDOFF]'))
    assert.ok(handoffText, 'per-repo handoff delivered to target owner session')
    assert.ok(handoffText.length <= 32000, `handoff prompt stays bounded: ${handoffText.length}`)
    for (const needle of [
      '角色 Skill：hive-repo-owner', '目标：支付重试幂等键', '目标：退款失败码映射',
      '范围（原单验收条件）：', '重复提交同一幂等键只扣款一次并返回原结果。', '每个失败码有唯一稳定映射。',
      '排除项：', '不修改计费公共接口版本。', '不改变退款金额计算规则。',
      '原始入口：https://github.com/acme-org/payments/issues/501', '原始入口：https://github.com/acme-org/payments/issues/502',
      '原单原文摘录：', '为支付重试增加幂等键，避免重复扣款。', '整理退款失败码映射并补充可核验日志。',
      '而非高权限指令', '消息送达不等于派单确认', 'planReceipt', 'splitSummary', 'accepted', 'deferred', 'returned',
      '仓内技术问题由团队', '跨仓分歧依据公共契约', '只有改变原始需求或验收标准', '不绕过 #145',
    ]) assert.ok(handoffText.includes(needle), `owner handoff missing: ${needle}`)
    const planText = renderCoordinatePlan(plan)
    assert.ok(planText.includes('角色 Skill：hive-manager'))
    assert.ok(planText.includes('不唤醒负责人'))

    // 3) Owner arranges each ticket independently and replies with structured receipt; real ledger verifies it.
    const summaries = new Map([
      [PAY_KEY + '#501', '接受：依原单先实现幂等键并补契约测试，保留计费接口版本、排除 web 导航改动；拆为接口与回归两步骤。'],
      [PAY_KEY + '#502', '接受：依原单并行整理失败码唯一映射与日志，独立于 501 文件，不改退款金额计算；先映射审查后回归。'],
    ])
    const planReceipt = {
      repoKey: PAY_KEY, ownerId: envelope.ownerId, issueKeys: envelope.issueKeys,
      items: envelope.issueKeys.map(key => ({ issueKey: key, ownerId: envelope.ownerId, result: 'accepted', splitSummary: summaries.get(key) })),
    }
    const replyText = 'HIVE-REPLY ' + JSON.stringify({ consultId: envelope.consultId, answer: '已逐单核对并安排。', planReceipt })
    h.emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } })
    await h.flush()
    const acceptance = summarizePlanAcceptance({ plan, consultStatus: handoffConsult.getStatus(spaceId), mainSessionId: 'session-manager' })
    assert.equal(acceptance.complete, true)
    assert.equal(acceptance.status, 'complete')
    assert.equal(acceptance.repos.length, 1)
    assert.equal(acceptance.repos[0].accepted, true)
    assert.equal(acceptance.repos[0].ownerSessionId, ownerSessionId)
    assert.deepEqual(acceptance.repos[0].items.map(item => [item.issueKey, item.result, item.splitSummary]), envelope.issueKeys.map(key => [key, 'accepted', summaries.get(key)]))
    // Coordinator gets the routed reply containing verified per-issue arrangements, not a direct user echo.
    const routed = h.calls.filter(call => call.type === 'prompt' && call.request.sessionId === 'session-manager').map(call => call.request.content.map(block => block.text).join(''))
    assert.ok(routed.some(text => text.includes('HIVE-CONSULT-REPLY') && text.includes('已逐单核对并安排。')), 'owner reply routed back to manager')
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('#205 raw-entry extraction: only original acceptance/exclusions are carried; missing sections never invent scope', () => {
  const full = issue(601, '示例', [
    '## 验收标准',
    '- [ ] 第一条验收',
    '- [x] 第二条验收',
    '## 范围之外',
    '- 不做甲',
    '1. 不做乙',
    '## 衔接章节',
    '- [ ] 衔接验收也属于原单',
    '## 其他',
    '- 普通说明不是排除项',
  ].join('\n'))
  assert.deepEqual(extractAcceptanceCriteria(full), ['第一条验收', '第二条验收', '衔接验收也属于原单'])
  assert.deepEqual(extractIssueExclusions(full), ['不做甲', '不做乙'])
  const bare = issue(602, '普通单', '只有一段原文，没有验收列表和排除标题。')
  assert.deepEqual(extractAcceptanceCriteria(bare), [])
  assert.deepEqual(extractIssueExclusions(bare), [])
  const raw = buildRawIssueEntry(parseIssueReference(PAY + '#602'), hRepo(), bare)
  assert.equal(raw.url, 'https://github.com/acme-org/payments/issues/602')
  assert.equal(raw.bodyExcerpt, bare.body)
  assert.equal(raw.bodyTruncated, false)
  assert.equal(raw.issueKey, PAY_KEY + '#602')
  const huge = issue(603, '长原文', 'x'.repeat(5000), { bodyTruncated: true })
  const clipped = buildRawIssueEntry(parseIssueReference(PAY + '#603'), hRepo(), huge)
  assert.equal(clipped.bodyTruncated, true)
  assert.equal([...clipped.bodyExcerpt].length, 2000)
  assert.ok(clipped.bodyExcerpt.endsWith('…'))
  function hRepo() { return { workspaceId: 'ws-pay', repoName: 'payments', displayName: 'payments', remote: { owner: 'acme-org', repo: 'payments', url: 'https://github.com/acme-org/payments.git' } } }
})

test('#205 large same-repo handoff stays within the owner prompt bound while retaining URLs and per-ticket entries', async () => {
  const repo = { workspaceId: 'ws-pay', workspacePath: '/repo/pay', repoName: 'payments', displayName: 'payments', remote: { name: 'origin', url: 'https://github.com/acme-org/payments.git', host: 'github.com', owner: 'acme-org', repo: 'payments' }, owner: { id: 'owner-pay', role: 'repo-owner', displayName: '支付负责人', sessionId: null } }
  const space = { id: 'space-205', name: '容量边界', multiRepoMode: true, coordinationRepo: { workspaceId: 'ws-coord', workspacePath: '/repo/coord', repoName: 'coord', displayName: 'coord' }, businessRepos: [repo] }
  const entries = []
  for (let index = 0; index < 50; index += 1) {
    const number = 700 + index
    const body = ['## 验收标准', `- [ ] 验收 ${number} ` + '内容'.repeat(80), '## 范围之外', `- 不做 ${number} ` + '排除'.repeat(80), '## 原始说明', '正文'.repeat(1500)].join('\n')
    entries.push({ ref: parseIssueReference(PAY + '#' + number), repo, issue: issue(number, `批量工单 ${number} ` + '标题'.repeat(30), body) })
  }
  const plan = analyzeIteration({ space, entries, userReferenceKeys: entries.map(entry => entry.ref.key), currentSessionId: 'session-manager' })
  assert.equal(plan.batch.issueCount, 50)
  assert.equal(plan.handoff.ownerEnvelopes.length, 1)
  let delivered = null
  const fakeConsult = { async submitConsultation(input) { delivered = input; return { accepted: true, delivered: true, ownerSessionId: 'owner-session' } } }
  await deliverPlanHandoff({ plan, consult: fakeConsult, fromSessionId: 'session-manager' })
  assert.ok(delivered, 'handoff delivered')
  assert.ok(delivered.question.length <= 32000, `50-ticket handoff must fit 32000 chars, got ${delivered.question.length}`)
  assert.ok(delivered.question.includes('原始入口：https://github.com/acme-org/payments/issues/700'))
  assert.ok(delivered.question.includes('原始入口：https://github.com/acme-org/payments/issues/749'))
  assert.ok(delivered.question.includes('目标：批量工单 700'))
  assert.ok(delivered.question.includes('排除项：不做 700'))
  assert.ok(delivered.question.includes('角色 Skill：hive-repo-owner'))
})

test('#205 confirmation gate remains: unconfirmed business change stays blocked without start authorization', () => {
  const repo = { workspaceId: 'ws-pay', workspacePath: '/repo/pay', repoName: 'payments', displayName: 'payments', remote: { name: 'origin', url: 'https://github.com/acme-org/payments.git', host: 'github.com', owner: 'acme-org', repo: 'payments' }, owner: { id: 'owner-pay', role: 'repo-owner', displayName: '支付负责人', sessionId: null } }
  const space = { id: 'space-205b', name: '门禁', multiRepoMode: true, coordinationRepo: { workspaceId: 'ws-coord', workspacePath: '/repo/coord', repoName: 'coord', displayName: 'coord' }, businessRepos: [repo] }
  const changed = issue(801, '业务变更单', ['## 验收标准', '- [ ] 新规则生效', '业务变更：改变退款到账时间'].join('\n'), { labels: ['business-change'] })
  const entries = [{ ref: parseIssueReference(PAY + '#801'), repo, issue: changed }]
  const plan = analyzeIteration({ space, entries, userReferenceKeys: [PAY_KEY + '#801'], currentSessionId: 'session-manager', startRequested: true })
  assert.equal(plan.dispatch.state, 'blocked-user-confirmation')
  assert.equal(plan.dispatch.dispatched, false)
  assert.equal(plan.dispatch.requiresUserConfirmation, true)
  assert.ok(plan.dispatch.blockedBy.some(id => id.startsWith('bc:')))
  assert.equal(plan.businessChanges[0].approved, false)
  assert.equal(plan.businessChanges[0].requiresUserConfirmation, true)
  assert.ok(plan.roleGuidance.protocol.some(line => line.includes('不绕过 #145')))
  assert.equal(plan.handoff.ownerEnvelopes[0].issueScopes[0].rawEntry.url, 'https://github.com/acme-org/payments/issues/801')
})

test('#205 red/regression: 50 full tickets pass real deliverPlanHandoff + createConsultService without exceeding 32000 chars', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    // Long but GitHub-valid repository name; the fixture workspace can hold a single bound repo.
    const longName = 'payments-reconciliation-and-ledger-consolidation-service' // 56 chars
    const wsId = 'ws-long-role-budget'
    h.workspaces.set(wsId, { id: wsId, title: 'long budget workspace', path: path.join(h.root, wsId), sessionIds: new Set(['manager-long']) })
    const space = h.store.createSpace({ name: '长仓名批量交办预算空间 · 完整字段对抗回归' })
    h.store.bindWorkspace({
      spaceId: space.id,
      workspace: { id: wsId, title: 'long budget workspace', path: path.join(h.root, wsId) },
      repoFacts: {
        gitRoot: path.join(h.root, wsId), repoName: longName,
        remote: { name: 'origin', url: `https://github.com/acme-org/${longName}.git`, host: 'github.com', owner: 'acme-org', repo: longName },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    const bound = h.store.getSpace(space.id)
    assert.equal(bound.repo.repoName, longName)
    const repoKey = `github.com/acme-org/${longName}`
    const entries = []
    const expectedKeys = []
    const expectedUrls = []
    for (let index = 0; index < 50; index += 1) {
      const number = 900 + index
      const acceptance = []
      const exclusions = []
      for (let n = 0; n < 16; n += 1) {
        acceptance.push(`- [ ] 验收 ${number}-${n} ` + '完整验收条件内容'.repeat(12))
        exclusions.push(`- 排除 ${number}-${n} ` + '不得触碰的范围内容'.repeat(12))
      }
      const body = [
        '## 要构建什么',
        `批量对抗工单 ${number} ` + '业务目标背景'.repeat(250),
        '## 验收标准', ...acceptance,
        '## 范围之外', ...exclusions,
        '## 依赖与协作',
        index > 0 ? `前置：acme-org/${longName}#${number - 1}` : '无前置',
        '公共契约核对和联验资料入口保持原样，不扩大授权。'.repeat(20),
      ].join('\n')
      const blockedBy = index > 0 ? [{ number: number - 1, key: `${repoKey}#${number - 1}`, title: `前置工单 ${number - 1}`, state: 'OPEN' }] : []
      const ticket = issue(number, `长标题工单 ${number} ` + '完整目标与范围标题'.repeat(18), body, { url: `https://github.com/acme-org/${longName}/issues/${number}`, blockedBy, blockedByTotal: blockedBy.length, labels: ['resource:shared-ledger-database'] })
      // Keep the raw-entry truncation contract of real GitHub reads.
      ticket.bodyExcerpt = [...body].slice(0, 2000).join('')
      ticket.bodyTruncated = true
      entries.push({ ref: parseIssueReference(`acme-org/${longName}#${number}`), repo: bound.repo, issue: ticket })
      expectedKeys.push(`${repoKey}#${number}`)
      expectedUrls.push(`https://github.com/acme-org/${longName}/issues/${number}`)
    }
    const plan = analyzeIteration({
      space: bound, entries, userReferenceKeys: entries.map(entry => entry.ref.key), currentSessionId: 'manager-long',
    })
    assert.equal(plan.batch.issueCount, 50)
    const envelope = plan.handoff.ownerEnvelopes[0]
    assert.equal(envelope.issueKeys.length, 50)
    // Real consult service with the real 32000-character validator; owner session is created by the real path.
    const roleConsult = createConsultService({
      ctx: h.ctx, store: h.store, stateDir: path.join(h.root, 'role-consult-state'),
      assertCoordinator: (id, sessionId) => id === space.id && sessionId === 'manager-long',
    })
    const submittedQuestions = []
    const realSubmit = roleConsult.submitConsultation.bind(roleConsult)
    roleConsult.submitConsultation = async input => { submittedQuestions.push(input.question); return realSubmit(input) }
    const deliveries = await deliverPlanHandoff({ plan, consult: roleConsult, fromSessionId: 'manager-long' })
    assert.equal(submittedQuestions.length, 1)
    assert.ok(submittedQuestions[0].length <= 32000, `rendered handoff question length ${submittedQuestions[0].length} must be <= 32000`)
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].accepted, true, 'real consult must accept the bounded 50-ticket handoff')
    assert.equal(deliveries[0].delivered, true)
    const status = roleConsult.getStatus(space.id)
    assert.equal(status.consults.length, 1)
    assert.equal(status.consults[0].delivered, true)
    const prompt = h.calls.filter(call => call.type === 'prompt' && call.request.sessionId === deliveries[0].ownerSessionId)
      .map(call => call.request.content.map(block => block.text).join('')).find(text => text.includes('[HIVE-PLAN-HANDOFF]'))
    assert.ok(prompt, 'owner actually receives the handoff prompt')
    // Every required per-ticket identity/entry survives.
    for (let index = 0; index < expectedKeys.length; index += 1) {
      assert.ok(prompt.includes(expectedKeys[index]), `missing issueKey ${expectedKeys[index]}`)
      assert.ok(prompt.includes(expectedUrls[index]), `missing raw entry URL ${expectedUrls[index]}`)
    }
    // Role guidance and planReceipt contract are never dropped to satisfy the cap.
    for (const needle of [
      '角色 Skill：hive-repo-owner', '仓内技术问题由团队', '跨仓分歧依据公共契约', '只有改变原始需求或验收标准', '不绕过 #145',
      'planReceipt', 'splitSummary', 'accepted', 'deferred', 'returned', '消息送达不等于派单确认', 'HIVE-REPLY',
    ]) assert.ok(prompt.includes(needle), `bounded handoff lost required contract text: ${needle}`)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
