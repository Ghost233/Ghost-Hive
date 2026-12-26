import test from 'node:test'
import assert from 'node:assert/strict'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { analyzeIteration, deliverPlanHandoff, summarizePlanAcceptance, renderHandoffAcceptance } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

const COORD = 'acme-org/hive-coord'
const SERVICE = 'acme-org/service-alpha'
const COORD_KEY = 'github.com/' + COORD
const SERVICE_KEY = 'github.com/' + SERVICE
const S201 = 'github.com/' + SERVICE + '#201'
const S202 = 'github.com/' + SERVICE + '#202'
const C301 = 'github.com/' + COORD + '#301'

function repo(workspaceId, path, fullName, ownerId) {
  const [owner, name] = fullName.split('/')
  return {
    workspaceId, workspacePath: path, repoName: name, displayName: name,
    remote: { name: 'origin', url: `https://github.com/${fullName}.git`, host: 'github.com', owner, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${name} 仓库负责人`, sessionId: null },
  }
}
function space() {
  return {
    id: 'space-172', name: '按仓交办空间', multiRepoMode: true,
    coordinationRepo: repo('ws-coord', '/repo/coord', COORD, 'owner-coord'),
    businessRepos: [repo('ws-service', '/repo/service', SERVICE, 'owner-service')],
  }
}
function issue(number, url, overrides = {}) {
  return {
    number, title: '工单 ' + number, bodyExcerpt: '', bodyTruncated: false, state: 'OPEN',
    labels: [], url, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, ...overrides,
  }
}
function planOf() {
  const bound = space()
  const entries = [
    { ref: parseIssueReference(SERVICE + '#201'), repo: bound.businessRepos[0], issue: issue(201, 'https://github.com/' + SERVICE + '/issues/201') },
    { ref: parseIssueReference(SERVICE + '#202'), repo: bound.businessRepos[0], issue: issue(202, 'https://github.com/' + SERVICE + '/issues/202') },
    { ref: parseIssueReference(COORD + '#301'), repo: bound.coordinationRepo, issue: issue(301, 'https://github.com/' + COORD + '/issues/301') },
  ]
  return analyzeIteration({
    space: bound,
    entries,
    userReferenceKeys: entries.map(entry => entry.ref.key),
    currentSessionId: 'session-main',
    now: () => '2026-12-25T00:00:00.000Z',
  })
}
const envelopeOf = (plan, repoKey) => plan.handoff.ownerEnvelopes.find(envelope => envelope.repoKey === repoKey)
const ownerSession = envelope => `owner-session:${envelope.repoKey}`
function ledgerFor(plan, receipts = {}) {
  const consults = {}
  const replies = {}
  for (const envelope of plan.handoff.ownerEnvelopes) {
    consults[envelope.consultId] = { ownerId: envelope.ownerId, ownerSessionId: ownerSession(envelope), delivered: true }
    const reply = { routed: true, fromSessionId: ownerSession(envelope), toSessionId: 'session-main', answer: '答复' }
    if (Object.hasOwn(receipts, envelope.repoKey)) reply.planReceipt = receipts[envelope.repoKey]
    replies['reply:' + envelope.consultId] = reply
  }
  return { consults, replies }
}
function receiptFor(envelope, items) {
  return { repoKey: envelope.repoKey, ownerId: envelope.ownerId, issueKeys: [...envelope.issueKeys], items }
}
function serviceItems(results = ['accepted', 'accepted'], summaries = ['拆出接口实现与集成验证两个步骤', '独立完成回归测试并交付证据']) {
  return envelopeOf(planOf(), SERVICE_KEY).issueKeys.map((issueKey, index) => ({
    issueKey, ownerId: 'owner-service', result: results[index], splitSummary: summaries[index],
  })).sort((a, b) => a.issueKey.localeCompare(b.issueKey))
}
const summarize = (plan, receipts, extra = {}) => summarizePlanAcceptance({
  plan, consultStatus: ledgerFor(plan, receipts), mainSessionId: 'session-main', ...extra,
})

test('#172 handoff: one same-repo batch carries the target owner and per-issue scope; delivery asks for structured acceptance and split summary', async () => {
  const plan = planOf()
  assert.equal(plan.handoff.ownerEnvelopes.length, 2, 'one handoff per repository, not per ticket')
  const serviceEnvelope = envelopeOf(plan, SERVICE_KEY)
  assert.deepEqual(serviceEnvelope.issueKeys, [S201, S202].sort())
  assert.equal(serviceEnvelope.ownerId, 'owner-service')
  assert.deepEqual(serviceEnvelope.issueScopes.map(scope => [scope.issueKey, scope.ownerId, scope.title]), [
    [S201, 'owner-service', '工单 201'], [S202, 'owner-service', '工单 202'],
  ])
  assert.deepEqual(plan.participants.find(item => item.repoKey === SERVICE_KEY).issueScopes.map(scope => scope.issueKey), [S201, S202].sort())
  const calls = []
  const fakeConsult = { submitConsultation: async input => { calls.push(input); return { accepted: true, delivered: true, duplicate: false, consultId: input.consultId } } }
  await deliverPlanHandoff({ plan, consult: fakeConsult, fromSessionId: 'session-main' })
  const serviceQuestion = calls.find(input => input.repository === SERVICE_KEY).question
  assert.ok(serviceQuestion.includes('[HIVE-PLAN-HANDOFF]'))
  assert.ok(serviceQuestion.includes(S201) && serviceQuestion.includes(S202), 'owner receives both same-repo issues in one message')
  assert.ok(serviceQuestion.includes('工单 201') && serviceQuestion.includes('工单 202'), 'owner receives each issue scope')
  assert.ok(serviceQuestion.includes('planReceipt') && serviceQuestion.includes('splitSummary') && serviceQuestion.includes('accepted'), 'owner receives the structured receipt contract')
  assert.ok(serviceQuestion.includes('消息送达不等于派单确认'), 'message delivery is explicitly not acceptance')
  assert.ok(!calls.find(input => input.repository === SERVICE_KEY).question.includes(C301), 'other repository scope is not leaked into this owner handoff')
})

test('#172 acceptance: delivered message or a routed ordinary reply is never confirmation; missing ledger stays pending', () => {
  const plan = planOf()
  const deliveredOnly = summarizePlanAcceptance({ plan, consultStatus: { consults: ledgerFor(plan).consults, replies: {} }, mainSessionId: 'session-main' })
  assert.equal(deliveredOnly.complete, false)
  assert.equal(deliveredOnly.status, 'pending')
  assert.ok(deliveredOnly.repos.every(repo => repo.accepted === false && repo.status === 'pending-reply'))
  assert.ok(deliveredOnly.items.every(item => item.result === 'pending' && item.accepted === false))
  const plainReply = summarize(plan, {})
  const service = plainReply.repos.find(repo => repo.repoKey === SERVICE_KEY)
  assert.equal(service.accepted, false)
  assert.equal(service.status, 'pending-acceptance')
  assert.match(service.reason, /送达|答复|planReceipt/)
  assert.equal(plainReply.complete, false)
  const noLedger = summarizePlanAcceptance({ plan, consultStatus: null, mainSessionId: 'session-main' })
  assert.equal(noLedger.repos.find(repo => repo.repoKey === SERVICE_KEY).status, 'pending-verification')
  const wrongTarget = ledgerFor(plan, { [SERVICE_KEY]: receiptFor(envelopeOf(plan, SERVICE_KEY), serviceItems()) })
  wrongTarget.replies['reply:' + envelopeOf(plan, SERVICE_KEY).consultId].toSessionId = 'session-intruder'
  const intruder = summarizePlanAcceptance({ plan, consultStatus: wrongTarget, mainSessionId: 'session-main' }).repos.find(repo => repo.repoKey === SERVICE_KEY)
  assert.equal(intruder.accepted, false)
  assert.equal(intruder.status, 'pending-verification')
})

test('#172 acceptance: same-repo multiple tickets keep their own owner, result and split summary; only all accepted closes the coordinator summary', () => {
  const plan = planOf()
  const serviceEnvelope = envelopeOf(plan, SERVICE_KEY)
  const coordEnvelope = envelopeOf(plan, COORD_KEY)
  const serviceReceipt = {
    repoKey: serviceEnvelope.repoKey, ownerId: serviceEnvelope.ownerId, issueKeys: serviceEnvelope.issueKeys, items: [
      { issueKey: S201, ownerId: 'owner-service', result: 'accepted', splitSummary: '拆出接口实现与集成验证两个步骤' },
      { issueKey: S202, ownerId: 'owner-service', result: 'accepted', splitSummary: '独立完成回归测试并交付证据' },
    ],
  }
  const coordReceipt = { repoKey: coordEnvelope.repoKey, ownerId: coordEnvelope.ownerId, issueKeys: coordEnvelope.issueKeys, items: [
    { issueKey: C301, ownerId: 'owner-coord', result: 'accepted', splitSummary: '主管仓单独立整理并保留归属' },
  ] }
  const oneRepo = summarize(plan, { [SERVICE_KEY]: serviceReceipt })
  const service = oneRepo.repos.find(repo => repo.repoKey === SERVICE_KEY)
  assert.equal(service.accepted, true)
  assert.equal(service.status, 'accepted')
  assert.deepEqual(service.items.map(item => [item.issueKey, item.ownerId, item.result, item.splitSummary, item.accepted]), [
    [S201, 'owner-service', 'accepted', '拆出接口实现与集成验证两个步骤', true],
    [S202, 'owner-service', 'accepted', '独立完成回归测试并交付证据', true],
  ])
  assert.deepEqual(service.splitSummary, service.items.map(item => ({ issueKey: item.issueKey, ownerId: item.ownerId, result: item.result, summary: item.splitSummary })))
  assert.equal(oneRepo.status, 'partial')
  assert.equal(oneRepo.acceptedRepoCount, 1)
  assert.equal(oneRepo.complete, false, 'other repository still unaccepted')
  assert.equal(oneRepo.items.find(item => item.issueKey === C301).result, 'pending')
  const complete = summarize(plan, { [SERVICE_KEY]: serviceReceipt, [COORD_KEY]: coordReceipt })
  assert.equal(complete.complete, true)
  assert.equal(complete.status, 'complete')
  assert.equal(complete.acceptedRepoCount, 2)
  assert.equal(complete.items.length, 3, 'each ticket keeps its own entry, never collapsed by repo')
  assert.deepEqual(new Set(complete.items.map(item => item.issueKey)), new Set([S201, S202, C301]))
})

test('#172 acceptance: per-ticket deferred or returned results stay separate and never become repo acceptance', () => {
  const plan = planOf()
  const envelope = envelopeOf(plan, SERVICE_KEY)
  const receipt = receiptFor(envelope, [
    { issueKey: S201, ownerId: 'owner-service', result: 'accepted', splitSummary: '本仓直接安排 201' },
    { issueKey: S202, ownerId: 'owner-service', result: 'returned', splitSummary: '202 属其他仓库，随单退回理由' },
  ])
  const summary = summarize(plan, { [SERVICE_KEY]: receipt })
  const repo = summary.repos.find(item => item.repoKey === SERVICE_KEY)
  assert.equal(repo.accepted, false)
  assert.equal(repo.status, 'partially-accepted')
  assert.deepEqual(repo.acceptedIssueKeys, [S201])
  assert.deepEqual(repo.returnedIssueKeys, [S202])
  assert.deepEqual(repo.items.map(item => [item.issueKey, item.result, item.accepted]), [[S201, 'accepted', true], [S202, 'returned', false]])
  const none = receiptFor(envelope, [
    { issueKey: S201, ownerId: 'owner-service', result: 'deferred', splitSummary: '等待依赖核实' },
    { issueKey: S202, ownerId: 'owner-service', result: 'returned', splitSummary: '整单不属本仓' },
  ])
  const declined = summarize(plan, { [SERVICE_KEY]: none }).repos.find(item => item.repoKey === SERVICE_KEY)
  assert.equal(declined.accepted, false)
  assert.equal(declined.status, 'declined')
  assert.deepEqual(declined.deferredIssueKeys, [S201])
})

test('#172 acceptance: wrong repo, owner, ticket set, duplicate/missing item or empty split is invalid and never accepted', () => {
  const plan = planOf()
  const envelope = envelopeOf(plan, SERVICE_KEY)
  const valid = receiptFor(envelope, [
    { issueKey: S201, ownerId: 'owner-service', result: 'accepted', splitSummary: '201 安排 A' },
    { issueKey: S202, ownerId: 'owner-service', result: 'accepted', splitSummary: '202 安排 B' },
  ])
  const cases = {
    wrongRepo: { ...valid, repoKey: COORD_KEY },
    wrongOwner: { ...valid, ownerId: 'owner-coord' },
    missingIssue: { ...valid, issueKeys: [S201], items: [valid.items[0]] },
    extraIssue: { ...valid, issueKeys: [...valid.issueKeys, C301] },
    duplicateIssueKey: { ...valid, issueKeys: [S201, S201, S202] },
    missingItem: { ...valid, items: [valid.items[0]] },
    extraItem: { ...valid, items: [...valid.items, { issueKey: C301, ownerId: 'owner-service', result: 'accepted', splitSummary: '越界' }] },
    duplicateItem: { ...valid, items: [valid.items[0], valid.items[0], valid.items[1]] },
    itemWrongOwner: { ...valid, items: [valid.items[0], { ...valid.items[1], ownerId: 'owner-coord' }] },
    itemOtherRepo: { ...valid, items: [valid.items[0], { ...valid.items[1], issueKey: C301 }] },
    emptySplit: { ...valid, items: [valid.items[0], { ...valid.items[1], splitSummary: '   ' }] },
    unknownResult: { ...valid, items: [valid.items[0], { ...valid.items[1], result: 'done' }] },
  }
  for (const [name, receipt] of Object.entries(cases)) {
    const repo = summarize(plan, { [SERVICE_KEY]: receipt }).repos.find(item => item.repoKey === SERVICE_KEY)
    assert.equal(repo.accepted, false, `${name} must not be accepted`)
    assert.equal(repo.status, 'invalid', `${name} is invalid`)
    assert.ok(repo.items.every(item => item.result === 'pending' && item.accepted === false), `${name} claims are not trusted`)
  }
  for (const malformed of [null, 'text', [], { repoKey: SERVICE_KEY }]) {
    const repo = summarize(plan, { [SERVICE_KEY]: malformed }).repos.find(item => item.repoKey === SERVICE_KEY)
    assert.equal(repo.accepted, false)
    assert.equal(repo.status, 'invalid')
  }
})

test('#172 rendering: coordinator sees per-repo acceptance, per-issue owner/result and split summary without treating delivery as acceptance', () => {
  const plan = planOf()
  const serviceEnvelope = envelopeOf(plan, SERVICE_KEY)
  const receipt = receiptFor(serviceEnvelope, [
    { issueKey: S201, ownerId: 'owner-service', result: 'accepted', splitSummary: '拆出接口实现与集成验证两个步骤' },
    { issueKey: S202, ownerId: 'owner-service', result: 'accepted', splitSummary: '独立完成回归测试并交付证据' },
  ])
  const pending = renderHandoffAcceptance(summarize(plan, {}))
  assert.ok(pending.includes('按仓接单与拆分摘要'))
  assert.ok(pending.includes('pending-acceptance'))
  assert.ok(pending.includes('消息送达') && pending.includes('不等于'))
  const partial = renderHandoffAcceptance(summarize(plan, { [SERVICE_KEY]: receipt }))
  assert.ok(partial.includes(SERVICE_KEY))
  assert.ok(partial.includes('owner-service'))
  assert.ok(partial.includes(S201) && partial.includes('拆出接口实现与集成验证两个步骤'))
  assert.ok(partial.includes(S202) && partial.includes('独立完成回归测试并交付证据'))
  assert.ok(partial.includes('1/2'))
})
