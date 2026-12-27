import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseOwnerSplitGrant, validateOwnerSplitGrant, ownerSplitRequirementDigest, analyzeKeepIntact,
  findRepoProhibition, collectRepoProhibitions, analyzeChildContract, evaluateOwnerSplitPreconditions,
  evaluateOwnerSplitChild, classifyOwnerSplitRelation, buildOwnerSplitTrace, renderOwnerSplitTrace,
} from '../../plugin/dsh-ghost-hive/lib/owner/split.js'

const KEY = 'github.com/acme-org/service-alpha#100'
const REPO = 'github.com/acme-org/service-alpha'
const BASE = { targetKey: KEY, rootKey: KEY, parentKey: KEY, repoKey: REPO, ownerId: 'owner-alpha', ownerSessionId: 'session-owner', githubLogin: 'alice', sessionId: 'session-owner', now: '2026-12-25T12:00:00Z' }
const PARENT = { title: '汇总原单', body: '交付 A 与 B；不改变跨仓契约。', state: 'OPEN', repoKey: REPO, number: 100 }

function grantFor(overrides = {}) {
  const parsed = parseOwnerSplitGrant(overrides.text ?? '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单', { ...BASE, ...overrides.base })
  assert.ok(parsed.grant, parsed.reason ?? 'should grant')
  return { ...parsed.grant, parentRequirementDigest: ownerSplitRequirementDigest(overrides.parent ?? PARENT), parentTitle: (overrides.parent ?? PARENT).title }
}

test('direct real-user grant is accepted while questions, conditions, negation, reported speech and wrong refs never authorize', () => {
  for (const text of [
    '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单',
    '授权你拆分 acme-org/service-alpha#100 为正式子单',
    '请把 acme-org/service-alpha#100 拆分为正式子单',
    '负责人获准拆分 acme-org/service-alpha#100',
  ]) {
    const parsed = parseOwnerSplitGrant(text, BASE)
    assert.ok(parsed.grant, text)
    assert.equal(parsed.grant.source, 'direct-user-turn')
    assert.equal(parsed.grant.sourceTurn, 'current-real-user-message')
    assert.equal(parsed.grant.grantedForKey, KEY)
  }
  for (const text of [
    '是否授权负责人拆分 acme-org/service-alpha#100？',
    '如果授权负责人拆分 acme-org/service-alpha#100 就可以开始',
    '他说已授权负责人拆分 acme-org/service-alpha#100',
    '不要授权负责人拆分 acme-org/service-alpha#100',
    '授权负责人拆分 acme-org/service-alpha#999',
    '授权负责人拆分这个工单',
    '授权负责人拆分 acme-org/service-alpha#100，但原单保持完整不拆',
  ]) {
    assert.equal(parseOwnerSplitGrant(text, BASE).grant, null, text)
  }
  const withoutRef = parseOwnerSplitGrant('授权负责人拆分正式子单', BASE)
  assert.equal(withoutRef.grant, null)
  assert.match(withoutRef.reason, /完整工单引用/)
})

test('parent keep-intact and repository prohibitions are hard constraints even with a valid grant', () => {
  const intact = { ...PARENT, body: '本单保持完整，不拆分，整单交付。' }
  assert.equal(analyzeKeepIntact(intact).keepIntact, true)
  assert.equal(analyzeKeepIntact({ ...PARENT, body: '请保持完整交付' }).keepIntact, true)
  assert.equal(analyzeKeepIntact(PARENT).keepIntact, false)
  const grantIntact = grantFor({ parent: intact })
  const deniedIntact = evaluateOwnerSplitPreconditions({ parentIssue: intact, grant: grantIntact, ...BASE })
  assert.equal(deniedIntact.allowed, false)
  assert.equal(deniedIntact.code, 'OWNER_SPLIT_KEEP_INTACT')
  const grant = grantFor()
  assert.equal(evaluateOwnerSplitPreconditions({ parentIssue: PARENT, grant, ...BASE, repoProhibitions: [] }).allowed, true)
  for (const prohibition of [[ '拆分' ], ['owner-split'], [{ action: 'split', effect: 'deny', name: '仓库禁止拆单' }], [{ action: '*', prohibited: true }]]) {
    const denied = evaluateOwnerSplitPreconditions({ parentIssue: PARENT, grant, ...BASE, repoProhibitions: prohibition })
    assert.equal(denied.allowed, false, JSON.stringify(prohibition))
    assert.equal(denied.code, 'REPO_PROHIBITION_ACTIVE')
  }
  assert.equal(findRepoProhibition([{ action: 'split', enabled: false }]).active, false)
  assert.equal(findRepoProhibition(['发布需审批']).active, false)
  assert.deepEqual(collectRepoProhibitions({ actionPolicy: { prohibitions: ['拆分'] } }, { policy: { prohibitions: ['owner-split'] } }), ['owner-split', '拆分'])
})

test('changed outer requirements invalidate the grant digest and cross-repo/contract overrides are rejected', () => {
  const grant = grantFor()
  const changed = { ...PARENT, body: PARENT.body + ' 新增必须交付 C。' }
  const stale = evaluateOwnerSplitPreconditions({ parentIssue: changed, grant, ...BASE })
  assert.equal(stale.allowed, false)
  assert.equal(stale.code, 'OWNER_SPLIT_OUTER_REQUIREMENTS_CHANGED')
  const outside = evaluateOwnerSplitChild({ parentIssue: PARENT, grant, repoKey: 'github.com/other/repo', child: { title: '跨仓子单', body: 'x' } })
  assert.equal(outside.allowed, false)
  assert.equal(outside.code, 'OWNER_SPLIT_CROSS_REPO_FORBIDDEN')
  const override = evaluateOwnerSplitChild({ parentIssue: PARENT, grant, repoKey: REPO, child: { title: '降低原单验收标准', body: '修改跨仓契约' } })
  assert.equal(override.allowed, false)
  assert.equal(override.code, 'OWNER_SPLIT_OUTER_CONTRACT_CHANGED')
  assert.equal(analyzeChildContract({ title: '实现 A', body: '不得修改原单验收标准，不改变跨仓契约' }).conflict, false)
  const ok = evaluateOwnerSplitChild({ parentIssue: PARENT, grant, repoKey: REPO, child: { title: '实现 A', body: '在原范围内实现 A，交回父单统一验收' } })
  assert.equal(ok.allowed, true)
})

test('relation classification separates original late reads, authorized owner splits, external additions and unknown attribution', () => {
  const grant = grantFor()
  const parentIssue = PARENT
  const child = { title: '子单 401', body: '实现 A', state: 'OPEN', repoKey: REPO, number: 401 }
  const receipt = { key: REPO + '#401', parentKey: KEY, relation: 'owner-split', authorization: { source: 'owner-authorized-split', grantedBy: { grantId: grant.id, ownerId: grant.ownerId } } }
  const common = { parentIssue, parentKey: KEY, childIssue: child, childCandidate: { repoKey: REPO, number: 401 }, baselineAt: '2026-12-25T12:00:00Z', rootKey: KEY, repoKey: REPO, ownerId: 'owner-alpha', ownerSessionId: 'session-owner', githubLogin: 'alice', repoProhibitions: [] }
  assert.equal(classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-20T10:00:00Z', addedBy: 'alice' }, grant }).classification, 'not-after-baseline')
  // Same repo-owner account without a persisted Hive split receipt is unknown attribution, never inherited.
  const noReceipt = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:05:00Z', addedBy: 'alice' }, grant, ownerSplitReceipts: [] })
  assert.equal(noReceipt.classification, 'unknown-attribution')
  assert.equal(noReceipt.allowed, false)
  assert.equal(noReceipt.authorizesOthers, false)
  assert.equal(noReceipt.code, 'OWNER_SPLIT_RECEIPT_MISSING')
  const wrongReceipt = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:05:00Z', addedBy: 'alice' }, grant, ownerSplitReceipts: [{ ...receipt, parentKey: KEY + '-other' }] })
  assert.equal(wrongReceipt.classification, 'unknown-attribution')
  const wrongGrantReceipt = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:05:00Z', addedBy: 'alice' }, grant, ownerSplitReceipts: [{ ...receipt, authorization: { source: 'owner-authorized-split', grantedBy: { grantId: 'other-grant', ownerId: grant.ownerId } } }] })
  assert.equal(wrongGrantReceipt.classification, 'unknown-attribution')
  const authorized = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:05:00Z', addedBy: 'alice' }, grant, ownerSplitReceipts: [receipt] })
  assert.equal(authorized.classification, 'owner-authorized-split')
  assert.equal(authorized.allowed, true)
  assert.equal(authorized.grantedBy.grantId, grant.id)
  assert.equal(authorized.addedBy, 'alice')
  assert.equal(authorized.parentRequirementDigest, grant.parentRequirementDigest)
  assert.equal(authorized.ownerSplitReceipt.grantId, grant.id)
  assert.equal(authorized.ownerSplitReceipt.ownerId, grant.ownerId)
  const external = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:06:00Z', addedBy: 'bob' }, grant })
  assert.equal(external.classification, 'external-addition')
  assert.equal(external.allowed, false)
  const noGrant = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:07:00Z', addedBy: 'alice' }, grant: null })
  assert.equal(noGrant.classification, 'external-addition')
  assert.equal(noGrant.authorizationSource, 'owner-split-authorization-missing')
  const untrusted = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:07:00Z', addedBy: 'alice' }, grant: { ...grant, source: 'model-statement' } })
  assert.equal(untrusted.classification, 'external-addition')
  const unknown = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:08:00Z', addedBy: null }, grant })
  assert.equal(unknown.classification, 'unknown-attribution')
  assert.equal(unknown.allowed, false)
  assert.equal(unknown.code, 'OWNER_SPLIT_ATTRIBUTION_UNKNOWN')
  const prohibited = classifyOwnerSplitRelation({ ...common, grant, ownerSplitReceipts: [receipt], relation: { addedAt: '2026-12-25T12:09:00Z', addedBy: 'alice' }, repoProhibitions: ['拆分'] })
  assert.equal(prohibited.classification, 'split-denied')
  assert.equal(prohibited.code, 'REPO_PROHIBITION_ACTIVE')
  const intact = classifyOwnerSplitRelation({ ...common, parentIssue: { ...PARENT, body: '保持完整，不拆分' }, grant, ownerSplitReceipts: [receipt], relation: { addedAt: '2026-12-25T12:09:00Z', addedBy: 'alice' } })
  assert.equal(intact.classification, 'split-denied')
  assert.equal(intact.code, 'OWNER_SPLIT_KEEP_INTACT')
  const wrongOwner = classifyOwnerSplitRelation({ ...common, relation: { addedAt: '2026-12-25T12:09:00Z', addedBy: 'alice' }, grant: { ...grant, ownerSessionId: 'other-owner' } })
  assert.equal(wrongOwner.classification, 'external-addition')
  assert.equal(validateOwnerSplitGrant(grant, { ...BASE, parentKey: 'github.com/acme-org/service-alpha#999' }).valid, true)
  assert.equal(validateOwnerSplitGrant({ ...grant, grantedForKey: 'github.com/acme-org/service-alpha#999' }, { ...BASE, parentKey: 'github.com/acme-org/service-alpha#998' }).valid, false)
})

test('summary trace follows split children to their actual result state and renders it', () => {
  const rootKey = KEY
  const childKey = REPO + '#401'
  const record = { repoKey: REPO, number: 100, title: '汇总', plan: { items: [
    { key: rootKey, role: 'root', included: true, title: '汇总' },
    { key: childKey, role: 'child', included: true, repoKey: REPO, number: 401, parentKey: rootKey, title: '子单 401', ownerSplit: true, relation: 'owner-split', inheritedStart: true, authorization: { source: 'owner-authorized-split', inheritedStart: true }, state: 'OPEN' },
  ] } }
  const child = { repoKey: REPO, number: 401, title: '子单 401', issueState: 'OPEN', startIntent: { requested: true }, hold: null }
  const intakeStore = { listTakeovers: () => [record, child] }
  const executionStore = { getByIssue: (repoKey, number) => number === 401 ? { status: 'settled', sessionId: 'exec-1', deliveries: [{ id: 'delivery-1', status: 'accepted' }] } : null }
  const trace = buildOwnerSplitTrace({ record, intakeStore, executionStore })
  assert.equal(trace.length, 1)
  assert.equal(trace[0].key, childKey)
  assert.equal(trace[0].inheritedStart, true)
  assert.equal(trace[0].childStartRequested, true)
  assert.equal(trace[0].result.state, 'settled')
  assert.equal(trace[0].result.latestDeliveryStatus, 'accepted')
  const lines = renderOwnerSplitTrace(trace)
  assert.match(lines[0], /负责人授权拆单追踪（1 项）/)
  assert.match(lines[1], /已继承开工许可.*结果=settled.*最近投递=accepted/)
})
