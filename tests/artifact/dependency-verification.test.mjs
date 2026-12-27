import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyVerificationNeeds,
  parseVerificationAnswer,
  validateVerificationPayload,
  verifyOwnerReply,
  conditionFingerprint,
  closureFingerprint,
  inventoryFingerprint,
} from '../../plugin/dsh-ghost-hive/lib/artifact/dependency-verification.js'
import { evaluateArtifactSet, dependencyBlockersOf } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'

const REPO_A = 'github.com/acme-org/service-alpha'
const REPO_B = 'github.com/acme-org/service-beta'
const KEY = (repoKey, number) => `${repoKey}#${number}`

function repo(workspaceId, name, ownerId, sessionId = null) {
  const [owner, repoName] = name.split('/')
  return {
    workspaceId, workspacePath: `/repo/${repoName}`, repoName, displayName: repoName,
    remote: { name: 'origin', url: `https://github.com/${name}.git`, host: 'github.com', owner, repo: repoName },
    account: { status: 'verified', login: 'ghost233', host: 'github.com' },
    devBranch: { name: 'origin/dev' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${repoName} 负责人`, sessionId },
  }
}

function singleSpace() {
  return { id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false, repo: repo('ws-alpha', 'acme-org/service-alpha', 'owner-alpha') }
}

function multiSpace() {
  return {
    id: 'space-2', name: '协同空间', multiRepoMode: true,
    coordinationRepo: repo('ws-alpha', 'acme-org/service-alpha', 'owner-alpha'),
    businessRepos: [repo('ws-beta', 'acme-org/service-beta', 'owner-beta')],
  }
}

function unknownItem(repoKey, number, dependencyKey, overrides = {}) {
  const key = KEY(repoKey, number)
  return {
    key, repoKey, included: true, role: 'child', dependencies: [dependencyKey], dependenciesMissing: [], dependencyDetails: [],
    ...overrides,
    dependencyDetails: overrides.dependencyDetails ?? [{
      key: dependencyKey, repoKey: dependencyKey.slice(0, dependencyKey.lastIndexOf('#')), title: '前置', state: 'OPEN', status: 'unknown',
      conditions: [{
        dependencyKey, kind: 'unknown', basis: `等待 ${dependencyKey} 评审通过后继续。`,
        reason: '无法从原文核实该交付条件，需由本仓负责人确认', status: 'unknown',
      }], blockers: ['需由本仓负责人确认'],
    }],
  }
}

test('an unclear same-repo dependency is routed to the independent issue owner, with only affected items and a stable id', () => {
  const dep = KEY(REPO_A, 99)
  const item = unknownItem(REPO_A, 102, dep)
  const downstream = {
    key: KEY(REPO_A, 103), repoKey: REPO_A, included: true, role: 'child',
    dependencies: [item.key], dependenciesMissing: [],
    dependencyDetails: [{ key: item.key, repoKey: REPO_A, state: 'OPEN', status: 'waiting', conditions: [], blockers: ['等待 102'] }],
  }
  const independent = { key: KEY(REPO_A, 101), repoKey: REPO_A, included: true, role: 'child', dependencies: [], dependenciesMissing: [], dependencyDetails: [] }
  const plan = { items: [{ key: KEY(REPO_A, 100), repoKey: REPO_A, role: 'root', included: true }, independent, item, downstream] }
  const first = classifyVerificationNeeds({ plan, space: singleSpace() })
  const second = classifyVerificationNeeds({ plan: structuredClone(plan), space: singleSpace() })
  assert.equal(first.length, 1)
  const need = first[0]
  assert.equal(need.kind, 'condition')
  assert.equal(need.dependentKey, item.key)
  assert.equal(need.dependencyKey, dep)
  assert.equal(need.target.role, 'repo-owner')
  assert.equal(need.target.repoKey, REPO_A)
  assert.equal(need.target.ownerId, 'owner-alpha')
  assert.ok(need.affected.includes(item.key))
  assert.ok(need.affected.includes(downstream.key))
  assert.equal(need.affected.includes(independent.key), false)
  assert.equal(need.fingerprint, conditionFingerprint({ itemKey: item.key, dependencyKey: dep, condition: item.dependencyDetails[0].conditions[0] }))
  assert.equal(need.requestId, second[0].requestId)
})

test('mixed-case GitHub owner/repo is matched by canonical repositoryKey and a different host never matches', () => {
  const canonical = 'github.com/acme-org/api-doc'
  const dep = KEY(canonical, 99)
  const mixed = repo('ws-api', 'Acme-Org/API-Doc', 'owner-api')
  const item = unknownItem(canonical, 102, dep, { repoKey: canonical })
  const single = { id: 'space-mixed', name: 'Mixed', multiRepoMode: false, repo: mixed }
  const [sameRepo] = classifyVerificationNeeds({ plan: { items: [item] }, space: single })
  assert.equal(sameRepo.target.role, 'repo-owner')
  assert.equal(sameRepo.target.repoKey, canonical)
  assert.equal(sameRepo.target.ownerId, 'owner-api')
  assert.equal(sameRepo.target.workspaceId, 'ws-api')

  const foreign = repo('ws-foreign', 'acme-org/api-doc', 'owner-foreign')
  foreign.remote = { ...foreign.remote, host: 'gitlab.example', url: 'https://gitlab.example/acme-org/api-doc.git' }
  const [crossHost] = classifyVerificationNeeds({ plan: { items: [item] }, space: { id: 'space-foreign', name: 'Foreign', multiRepoMode: false, repo: foreign } })
  assert.equal(crossHost.target.role, 'space-manager', 'same owner/repo on another host is not the GitHub prerequisite')
  assert.equal(crossHost.target.ownerId ?? null, null)
})

test('an unclear cross-repo dependency is handed to the space manager, not directly to another repository owner', () => {
  const dep = KEY(REPO_B, 99)
  const item = unknownItem(REPO_A, 102, dep, {
    dependencyDetails: [{
      key: dep, repoKey: REPO_B, title: '跨仓前置', state: 'OPEN', status: 'unknown',
      conditions: [{ dependencyKey: dep, kind: 'unknown', basis: `等待 ${dep} 答复后继续。`, reason: '需核实', status: 'unknown' }],
      blockers: ['需核实'],
    }],
  })
  const plan = { items: [{ key: KEY(REPO_A, 100), repoKey: REPO_A, role: 'root', included: true }, item] }
  const [need] = classifyVerificationNeeds({ plan, space: multiSpace() })
  assert.equal(need.kind, 'condition')
  assert.equal(need.target.role, 'space-manager')
  assert.equal(need.target.ownerId ?? null, null)
  assert.equal(need.dependencyKey, dep)
})

test('cancelled and abnormally closed prerequisites request a closure investigation and retain observed facts', () => {
  const dep = KEY(REPO_B, 98)
  const closure = (stateReason, extra = {}) => ({
    state: 'CLOSED', stateReason, closedAt: '2026-12-24T08:00:00Z', contentDigest: 'd'.repeat(64),
    existingResults: ['PR #501 state OPEN base main', '产物 contracts/api.json'],
    pullRequests: [{ number: 501, state: 'OPEN', baseRefName: 'main', verified: true, merged: false }],
    artifacts: [{ name: 'api', path: 'contracts/api.json', digest: 'e'.repeat(64) }],
    uncheckedAcceptance: ['集成联调'],
    ...extra,
  })
  const item = unknownItem(REPO_A, 102, dep, {
    dependencyDetails: [{
      key: dep, repoKey: REPO_B, title: '被取消的前置', state: 'CLOSED', stateReason: 'NOT_PLANNED',
      closure: closure('NOT_PLANNED'), status: 'waiting',
      conditions: [{ dependencyKey: dep, kind: 'completion', basis: 'GitHub 原生阻塞（原单未明示其他交付条件）', status: 'waiting' }],
      blockers: ['前置 被视为取消，不解除阻塞'],
    }],
  })
  const plan = { items: [{ key: KEY(REPO_A, 100), repoKey: REPO_A, role: 'root', included: true }, item] }
  const needs = classifyVerificationNeeds({ plan, space: multiSpace() })
  const closureNeed = needs.find(need => need.kind === 'closure')
  assert.ok(closureNeed, JSON.stringify(needs))
  assert.equal(closureNeed.dependencyKey, dep)
  assert.equal(closureNeed.target.role, 'space-manager')
  assert.equal(closureNeed.fingerprint, closureFingerprint({ dependencyKey: dep, closure: item.dependencyDetails[0].closure }))
  assert.match(closureNeed.basis, /关闭|取消|异常/)
  assert.equal(closureNeed.observed.stateReason, 'NOT_PLANNED')
  assert.deepEqual(closureNeed.observed.existingResults, closure('NOT_PLANNED').existingResults)
  assert.equal(needs.filter(need => need.kind === 'condition').length, 0, 'native completion closure is covered by the closure request')

  // Same-repo cancellation stays with the corresponding independent issue owner; unknown close reason is also abnormal.
  const sameDep = KEY(REPO_A, 97)
  const sameItem = unknownItem(REPO_A, 102, sameDep, {
    dependencyDetails: [{
      key: sameDep, repoKey: REPO_A, state: 'CLOSED', stateReason: null, closure: closure(null), status: 'unknown',
      conditions: [{ dependencyKey: sameDep, kind: 'completion', basis: 'GitHub 原生阻塞（原单未明示其他交付条件）', status: 'unknown' }],
      blockers: ['关闭原因不明'],
    }],
  })
  const samePlan = { items: [{ key: KEY(REPO_A, 100), repoKey: REPO_A, role: 'root', included: true }, sameItem] }
  const sameNeeds = classifyVerificationNeeds({ plan: samePlan, space: singleSpace() })
  assert.equal(sameNeeds.length, 1)
  assert.equal(sameNeeds[0].kind, 'closure')
  assert.equal(sameNeeds[0].target.role, 'repo-owner')
  assert.equal(sameNeeds[0].target.ownerId, 'owner-alpha')
  assert.equal(sameNeeds[0].observed.stateReason, null)
})

test('missing dependency inventory is verified by the owner in a single repo and coordinated by the manager in multi-repo space', () => {
  const missing = ['前置工单列表不完整（只返回 2/5），其余不可见，需核实']
  const item = { key: KEY(REPO_A, 102), repoKey: REPO_A, included: true, role: 'child', dependencies: [], dependenciesMissing: missing, dependencyDetails: [], dependencyUnresolved: [] }
  const singlePlan = { items: [{ key: KEY(REPO_A, 100), repoKey: REPO_A, role: 'root', included: true }, item] }
  const [singleNeed] = classifyVerificationNeeds({ plan: singlePlan, space: singleSpace() })
  assert.equal(singleNeed.kind, 'inventory')
  assert.equal(singleNeed.target.role, 'repo-owner')
  assert.equal(singleNeed.target.ownerId, 'owner-alpha')
  assert.equal(singleNeed.fingerprint, inventoryFingerprint(item.key, missing))
  const changed = classifyVerificationNeeds({ plan: { items: [{ ...item, dependenciesMissing: [...missing, '新增缺口'] }] }, space: singleSpace() })
  assert.notEqual(changed[0].fingerprint, singleNeed.fingerprint)
  assert.notEqual(changed[0].requestId, singleNeed.requestId)
  const [multiNeed] = classifyVerificationNeeds({ plan: singlePlan, space: multiSpace() })
  assert.equal(multiNeed.target.role, 'space-manager')
})

test('unresolved artifact declarations produce condition verification requests tied to their own fingerprint', () => {
  const item = {
    key: KEY(REPO_A, 102), repoKey: REPO_A, included: true, role: 'child', dependencies: [], dependenciesMissing: [], dependencyDetails: [],
    dependencyUnresolved: [{
      dependencyKey: KEY(REPO_A, 99), kind: 'requirement', basis: 'Hive-Requires', name: 'api', version: '1.0.0', export: null,
      error: '所需产物声明无效', blocker: '所需产物声明无效：所需产物声明无效',
    }],
  }
  const [need] = classifyVerificationNeeds({ plan: { items: [{ ...item, dependencies: [KEY(REPO_A, 99)] }] }, space: singleSpace() })
  assert.equal(need.kind, 'condition')
  assert.equal(need.dependencyKey, KEY(REPO_A, 99))
  assert.equal(need.target.role, 'repo-owner')
  assert.match(need.basis, /产物声明无效/)
})

test('verification answers require an explicit matching request and outcome-specific evidence', () => {
  const parsed = parseVerificationAnswer([
    'HIVE-REPLY {"consultId":"c1","answer":"已核对"}',
    'HIVE-DEPENDENCY-VERIFY {"requestId":"req-1","outcome":"satisfied","reason":"接口已就绪","existingResults":["产物 v1.2"]}',
    '[HIVE-DEPENDENCY-VERIFY] {"requestId":"req-2","outcome":"not-required","reason":"普通协作不阻塞"}',
    'HIVE-DEPENDENCY-VERIFY {not-json}',
  ].join('\n'))
  assert.deepEqual(parsed.map(item => item.requestId), ['req-1', 'req-2'])
  assert.deepEqual(validateVerificationPayload({ kind: 'condition', requestId: 'req-1', payload: parsed[0] }), {
    valid: true, value: { outcome: 'satisfied', reason: '接口已就绪', existingResults: ['产物 v1.2'] },
  })
  assert.equal(validateVerificationPayload({ kind: 'condition', requestId: 'other', payload: parsed[0] }).valid, false)
  assert.equal(validateVerificationPayload({ kind: 'condition', requestId: 'req-1', payload: { outcome: 'satisfied', reason: '' } }).valid, false)
  assert.equal(validateVerificationPayload({ kind: 'condition', requestId: 'req-1', payload: { outcome: 'cancelled', reason: '取消' } }).valid, false)
  assert.equal(validateVerificationPayload({ kind: 'closure', requestId: 'req-3', payload: { outcome: 'cancelled', reason: '维护者取消' } }).valid, false, 'closure must include existingResults')
  const closure = validateVerificationPayload({ kind: 'closure', requestId: 'req-3', payload: { outcome: 'abnormal-close', reason: '误关，已有成果未合并', existingResults: ['PR #9 草稿'] } })
  assert.equal(closure.valid, true)
  assert.deepEqual(closure.value.existingResults, ['PR #9 草稿'])
  const inventory = validateVerificationPayload({ kind: 'inventory', requestId: 'req-4', payload: { outcome: 'not-required', reason: '清单完整，无其他前置', existingResults: '无' } })
  assert.equal(inventory.valid, true)
})

test('an unverified or not-satisfied unresolved artifact answer keeps its blocker; only a confirmed answer releases it', () => {
  const itemKey = KEY(REPO_A, 102)
  const dep = KEY(REPO_A, 99)
  const raw = { dependencyKey: dep, kind: 'unknown', basis: '等待接口条件' }
  const blocked = '原单明示的交付条件（等待接口条件）指向的前置 ' + dep + ' 不在本单前置列表中'
  const fingerprint = conditionFingerprint({ itemKey, dependencyKey: dep, condition: { kind: 'unknown', basis: raw.basis, reason: blocked } })
  const evaluate = answer => evaluateArtifactSet({ dependencies: [], conditions: [raw], dependentKey: itemKey, verifications: answer ? [{ kind: 'condition', status: 'verified', fingerprint, dependentKey: itemKey, dependencyKey: dep, source: { role: 'repo-owner' }, answer }] : [], now: new Date('2026-12-25T12:00:00Z') })
  const unverified = evaluate(null)
  assert.equal(unverified.unresolved.length, 1)
  assert.equal(dependencyBlockersOf(unverified).length, 1)
  const negative = evaluate({ outcome: 'not-satisfied', reason: '接口尚未就绪' })
  assert.equal(negative.unresolved.length, 1)
  assert.equal(negative.unresolved[0].verification.answer.outcome, 'not-satisfied')
  assert.equal(dependencyBlockersOf(negative).length, 1, 'not-satisfied evidence is retained but never treated as release')
  for (const outcome of ['satisfied', 'not-required']) {
    const confirmed = evaluate({ outcome, reason: '负责人已核实' })
    assert.equal(confirmed.unresolved.length, 0)
    assert.deepEqual(dependencyBlockersOf(confirmed), [])
  }
})

test('unresolved declaration evidence releases only for satisfied or not-required, never for not-satisfied', () => {
  const depKey = KEY(REPO_A, 99)
  const dependentKey = KEY(REPO_A, 102)
  const issue = { key: depKey, repoKey: REPO_A, number: 99, title: '前置', state: 'CLOSED', stateReason: 'COMPLETED', body: '' }
  const requirement = { dependencyKey: depKey, name: 'api', version: '1.0.0', export: null, error: '声明无效' }
  const condition = { kind: 'condition', basis: null, name: 'api', version: '1.0.0', export: null, error: '声明无效', reason: '所需产物声明无效：声明无效' }
  const fingerprint = conditionFingerprint({ itemKey: dependentKey, dependencyKey: depKey, condition })
  const evaluate = outcome => evaluateArtifactSet({
    dependencies: [{ issue }], requirements: [requirement], dependentKey,
    verifications: [{ kind: 'condition', status: 'verified', source: { role: 'repo-owner' }, dependentKey, dependencyKey: depKey, fingerprint, answer: { outcome, reason: '负责人已核对' } }],
  })
  const rejected = evaluate('not-satisfied')
  assert.equal(rejected.unresolved.length, 1)
  assert.equal(rejected.details[0].status, 'ready')
  assert.equal(dependencyBlockersOf(rejected).length, 1, 'not-satisfied must retain the unresolved blocker')
  for (const outcome of ['satisfied', 'not-required']) {
    const released = evaluate(outcome)
    assert.equal(released.unresolved.length, 0, outcome)
    assert.equal(dependencyBlockersOf(released).length, 0, outcome)
  }
})

test('only a routed reply from the delivered owner session to the manager is a real owner answer', () => {
  const request = {
    requestId: 'depverify-owner-1', kind: 'condition',
    target: { role: 'repo-owner', repoKey: REPO_A, ownerId: 'owner-alpha', ownerSessionId: null },
  }
  const consult = {
    consultId: request.requestId, spaceId: 'space-1', ownerId: 'owner-alpha', ownerSessionId: 'owner-sess-1',
    fromSessionId: 'manager-sess', delivered: true, targetWorkspaceId: 'ws-alpha',
  }
  const answer = 'HIVE-DEPENDENCY-VERIFY ' + JSON.stringify({ requestId: request.requestId, outcome: 'satisfied', reason: '已核对交付结果', existingResults: ['产物 v1.2'] })
  const reply = { replyId: 'reply:' + request.requestId, consultId: request.requestId, fromSessionId: 'owner-sess-1', toSessionId: 'manager-sess', routed: true, answer, observedAt: '2026-12-25T00:00:00Z' }
  const ok = verifyOwnerReply({ request, consult, reply, mainSessionId: 'manager-sess' })
  assert.equal(ok.valid, true, ok.reason)
  assert.deepEqual(ok.answer, { outcome: 'satisfied', reason: '已核对交付结果', existingResults: ['产物 v1.2'] })
  assert.equal(ok.source.role, 'repo-owner')
  assert.equal(ok.source.ownerId, 'owner-alpha')
  assert.equal(ok.source.sessionId, 'owner-sess-1')
  assert.equal(ok.source.replyId, reply.replyId)

  const reject = (override, pattern) => {
    const result = verifyOwnerReply({ request, consult: { ...consult, ...(override.consult ?? {}) }, reply: { ...reply, ...(override.reply ?? {}) }, mainSessionId: override.mainSessionId ?? 'manager-sess' })
    assert.equal(result.valid, false, JSON.stringify(result))
    if (pattern) assert.match(result.reason, pattern)
  }
  reject({ consult: { delivered: false } }, /送达|投递/)
  reject({ consult: { ownerId: 'owner-beta' } }, /负责人/)
  reject({ reply: { routed: false } }, /回投|路由/)
  reject({ reply: { fromSessionId: 'other-sess' } }, /来源|负责人会话/)
  reject({ reply: { toSessionId: 'other-main' }, mainSessionId: 'manager-sess' }, /回投|主会话/)
  reject({ reply: { answer: 'HIVE-DEPENDENCY-VERIFY ' + JSON.stringify({ requestId: 'other', outcome: 'satisfied', reason: 'x' }) } }, /request|编号|对应/)
  reject({ reply: { answer: '没有协议行，模型口头说已完成' } }, /协议|答复|格式/)
  reject({ reply: { answer: 'HIVE-DEPENDENCY-VERIFY ' + JSON.stringify({ requestId: request.requestId, outcome: 'cancelled', reason: '取消' }) } }, /outcome|结果/)
  assert.equal(verifyOwnerReply({ request, consult: null, reply, mainSessionId: 'manager-sess' }).valid, false)
})
