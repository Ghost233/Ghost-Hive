import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeOwnerSplit, resumePendingExpansion } from '../../plugin/dsh-ghost-hive/lib/intake.js'

const NOW = new Date('2026-12-25T12:00:00Z')
const BEFORE = '2026-12-20T10:00:00Z'
const REPO = 'github.com/acme-org/service-alpha'
const refOf = n => parseIssueReference(`acme-org/service-alpha#${n}`)

function spaceOf(overrides = {}) {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: 'session-owner-1' },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo, ...overrides }
}
function registryOf() {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}
function mainAgent(text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}
function issueOf(ref, overrides = {}) {
  return {
    key: ref.key, repoKey: REPO, number: ref.number, title: '工单 ' + ref.number, body: '夹具正文', bodyExcerpt: '夹具正文', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: `https://${REPO}/issues/${ref.number}`,
    author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-25T12:07:00Z', parent: null, blockedBy: [],
    ...overrides,
  }
}
function linked(ref) { return { ...ref, title: '工单 ' + ref.number, state: 'OPEN', createdAt: '2026-12-18T09:00:00Z' } }

async function runTakeover(t, { userText, parentBody = '交付 A 与 B；不改变跨仓契约。', prohibitions = [], repoOverrides = {}, preOwned = [], seedOwnerReceipt = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-owner-split-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'intakes.json')
  const store = openIntakeStore(file)
  const root = refOf(100)
  const original = refOf(300)
  const ownerChild = refOf(401)
  const externalChild = refOf(402)
  const unknownChild = refOf(403)
  const space = spaceOf()
  if (prohibitions.length) space.repo.prohibitions = prohibitions
  Object.assign(space.repo, repoOverrides)
  const issues = new Map()
  issues.set(root.key, issueOf(root, {
    title: '业务汇总单', body: parentBody,
    subIssues: [original, ownerChild, externalChild, unknownChild].map(linked), subIssuesTotal: 4, subIssuesTruncated: false,
    relationEvents: [
      { type: 'added', createdAt: BEFORE, actorLogin: 'alice', subIssue: { number: 300, url: original.url } },
      { type: 'added', createdAt: '2026-12-25T12:05:00Z', actorLogin: 'alice', subIssue: { number: 401, url: ownerChild.url } },
      { type: 'added', createdAt: '2026-12-25T12:06:00Z', actorLogin: 'bob', subIssue: { number: 402, url: externalChild.url } },
      { type: 'added', createdAt: '2026-12-25T12:07:00Z', actorLogin: null, subIssue: { number: 403, url: unknownChild.url } },
    ],
    relationHistoryComplete: true,
  }))
  issues.set(original.key, issueOf(original, { title: '原范围迟读工单' }))
  issues.set(ownerChild.key, issueOf(ownerChild, { title: '负责人拆分子单', body: '在原范围内实现 A，交回父单统一验收。', createdAt: '2026-12-25T12:05:00Z' }))
  issues.set(externalChild.key, issueOf(externalChild, { title: '外部追加子单', createdAt: '2026-12-25T12:06:00Z' }))
  issues.set(unknownChild.key, issueOf(unknownChild, { title: '来源不明子单', createdAt: '2026-12-25T12:07:00Z' }))
  const readIssue = async ({ ref }) => { const issue = issues.get(ref.key); if (!issue) throw new Error('unexpected read ' + ref.key); return issue }
  if (seedOwnerReceipt) {
    // Simulate a previously persisted Hive split receipt (same shape applyOwnerSplit writes)
    // before the current relation history is re-read in the receipt-aware batch.
    const fullRoot = issues.get(root.key)
    const initialRoot = { ...fullRoot, subIssues: [linked(original)], subIssuesTotal: 1, subIssuesTruncated: false, relationEvents: fullRoot.relationEvents.slice(0, 1) }
    await executeTakeover({
      listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
      agent: mainAgent(userText), reference: 'acme-org/service-alpha#100',
      readIssue: async ({ ref }) => ref.key === root.key ? initialRoot : readIssue({ ref }), now: NOW,
    })
    const seeded = store.getTakeover(root)
    const grant = seeded.plan?.ownerSplitAuthorization
    assert.ok(grant, 'receipt fixture needs a direct-user grant')
    const ownerIssue = issues.get(ownerChild.key)
    const nextPlan = structuredClone(seeded.plan)
    nextPlan.ownerSplits = [{
      key: ownerChild.key, parentKey: root.key, relation: 'owner-split', title: ownerIssue.title,
      authorization: {
        source: 'owner-authorized-split', authorized: true, inheritedStart: true,
        baselineAt: grant.grantedAt, createdAt: ownerIssue.createdAt, relationAddedAt: '2026-12-25T12:05:00Z', addedBy: 'alice',
        grantedBy: { source: grant.source, sessionId: grant.sessionId, grantedAt: grant.grantedAt, grantId: grant.id, ownerId: grant.ownerId, ownerSessionId: grant.ownerSessionId },
        scope: { rootKey: root.key, parentKey: root.key, repoKey: REPO }, parentRequirementDigest: grant.parentRequirementDigest, ownerSplit: true,
      },
      grantId: grant.id, inheritedStart: true, createdAt: ownerIssue.createdAt, relationAddedAt: '2026-12-25T12:05:00Z', addedBy: 'alice', created: true, at: '2026-12-25T12:10:00Z', sessionId: 'session-owner-1',
    }]
    store.takeOverPlan({
      space, rootRef: root, rootIssue: fullRoot, plan: nextPlan,
      included: nextPlan.items.filter(item => item.included).map(item => ({ item, ref: { host: 'github.com', owner: item.owner, repo: item.repo, number: item.number, repoKey: item.repoKey, key: item.key, url: item.url }, issue: item.role === 'root' ? fullRoot : issues.get(item.key) })),
      sessionId: 'session-main-1', startRequested: true, claimMainSession: true,
    })
  }
  for (const number of preOwned) {
    const ref = refOf(number)
    store.takeOver({ space, ref, issue: issues.get(ref.key), sessionId: 'session-main-1', startRequested: true, queue: null, claimMainSession: true })
  }
  const finalUserText = seedOwnerReceipt ? userText.replace('，授权负责人拆分正式子单', '') : userText
  const result = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
    agent: mainAgent(finalUserText), reference: 'acme-org/service-alpha#100',
    readIssue,
    now: NOW,
  })
  return { result, plan: result.plan, store, space, refs: { root, original, ownerChild, externalChild, unknownChild } }
}

test('batch takeover keeps original late read, but a same-account late addition without a persisted Hive split receipt is unknown attribution and never inherits start', async t => {
  const { plan, store, refs } = await runTakeover(t, { userText: '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单' })
  const original = plan.items.find(item => item.key === refs.original.key)
  assert.equal(original.included, true)
  assert.equal(original.authorization.source, 'trusted-relation-added-at')
  // actorLogin === repo.account.login is the human user's own account; without a Hive receipt it is
  // indistinguishable from a manual web addition, so only this item waits for verification.
  const split = plan.items.find(item => item.key === refs.ownerChild.key)
  assert.equal(split.role, 'gap')
  assert.equal(split.included, false)
  assert.equal(split.authorizationSource, 'owner-split-attribution-unknown')
  assert.equal(split.authorized, null)
  assert.equal(split.code, 'OWNER_SPLIT_RECEIPT_MISSING')
  assert.match(split.reason, /回执|待核实/)
  assert.equal(plan.items.some(item => item.key === refs.ownerChild.key && item.ownerSplit === true), false)
  assert.equal(plan.ownerSplitAuthorization.source, 'direct-user-turn')
  assert.equal(plan.ownerSplitAuthorization.ownerSessionId, 'session-owner-1')
  assert.equal(plan.ownerSplitAuthorization.parentRequirementDigest.length, 64)
  const records = store.listTakeovers()
  const childRecord = records.find(record => record.repoKey + '#' + record.number === refs.ownerChild.key)
  assert.equal(childRecord, undefined)
  const external = plan.external.find(item => item.key === refs.externalChild.key)
  assert.equal(external.authorized, false)
  assert.equal(external.addedBy, 'bob')
  assert.notEqual(external.authorizationSource, 'owner-authorized-split')
  assert.equal(plan.items.some(item => item.key === refs.externalChild.key && item.included), false)
  assert.equal(records.some(record => record.repoKey + '#' + record.number === refs.externalChild.key), false)
  const unknown = plan.items.find(item => item.key === refs.unknownChild.key)
  assert.equal(unknown.role, 'gap')
  assert.equal(unknown.included, false)
  assert.equal(unknown.authorizationSource, 'owner-split-attribution-unknown')
  assert.equal(unknown.authorized, null)
  assert.equal(plan.items.some(item => item.key === refs.original.key && item.summary === true), false)
  assert.equal(records.some(record => record.repoKey + '#' + record.number === refs.unknownChild.key), false)
})

test('an owner relation added after baseline without a real-user grant never inherits start', async t => {
  const { plan, store, refs } = await runTakeover(t, { userText: '接管 acme-org/service-alpha#100 并开工' })
  assert.equal(plan.ownerSplitAuthorization, undefined)
  const external = plan.external.find(item => item.key === refs.ownerChild.key)
  assert.ok(external)
  assert.equal(external.authorized, false)
  assert.equal(external.authorizationSource, 'owner-split-authorization-missing')
  assert.equal(plan.items.some(item => item.key === refs.ownerChild.key && item.included), false)
  assert.equal(store.listTakeovers().some(record => record.repoKey + '#' + record.number === refs.ownerChild.key), false)
})

test('an explicit keep-intact parent rejects a verified owner split before it enters scope', async t => {
  const { plan, store, refs } = await runTakeover(t, { userText: '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单', parentBody: '原单明确保持完整，不得拆分；整单交付。', seedOwnerReceipt: true })
  const denied = plan.ownerSplitDecisions.find(item => item.key === refs.ownerChild.key)
  assert.ok(denied)
  assert.equal(denied.code, 'OWNER_SPLIT_KEEP_INTACT')
  assert.equal(denied.authorized, false)
  assert.equal(denied.inheritedStart, false)
  assert.equal(plan.items.some(item => item.key === refs.ownerChild.key && item.included), false)
  assert.equal(plan.external.some(item => item.key === refs.ownerChild.key), false)
  assert.equal(store.listTakeovers().some(record => record.repoKey + '#' + record.number === refs.ownerChild.key), false)
})

test('repository prohibitions always remain effective even when the user granted owner split authority', async t => {
  const { plan, store, refs } = await runTakeover(t, { userText: '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单', prohibitions: ['owner-split', { action: '拆分', name: '本仓禁止拆分' }], seedOwnerReceipt: true })
  const denied = plan.ownerSplitDecisions.find(item => item.key === refs.ownerChild.key)
  assert.ok(denied)
  assert.equal(denied.code, 'REPO_PROHIBITION_ACTIVE')
  assert.match(denied.reason, /仓库禁止项/)
  assert.equal(plan.items.some(item => item.key === refs.ownerChild.key && item.included), false)
  assert.equal(store.listTakeovers().some(record => record.repoKey + '#' + record.number === refs.ownerChild.key), false)
  assert.equal(plan.external.some(item => item.key === refs.ownerChild.key), false)
})

// Keep the preserved independent ownership record unchanged when the same key appears in a newly authorized split.
test('a verified owner split never duplicates or overwrites a ticket that already has independent ownership', async t => {
  const { plan, store, refs } = await runTakeover(t, { userText: '接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单', preOwned: [401], seedOwnerReceipt: true })
  const existing = store.getTakeover(refs.ownerChild)
  assert.ok(existing)
  assert.equal(existing.role, 'root')
  assert.equal(existing.parentKey ?? null, null)
  assert.equal(existing.startIntent.requested, true)
  const denied = plan.ownerSplitDecisions.find(item => item.key === refs.ownerChild.key)
  assert.ok(denied)
  assert.equal(denied.code, 'TICKET_OWNERSHIP_CONFLICT')
  assert.equal(denied.inheritedStart, false)
  assert.equal(plan.items.some(item => item.key === refs.ownerChild.key && item.included), false)
  assert.deepEqual(plan.ownerSplits.map(entry => entry.key), [refs.ownerChild.key], 'only the earlier persisted receipt remains; no new split was added')
})


test('continued batch expansion distinguishes a same-account Hive split with a persisted receipt from a same-account manual addition without one', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-owner-receipt-resume-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = spaceOf()
  const root = refOf(100)
  const original = refOf(300)
  const hiveChild = refOf(501)
  const manualChild = refOf(401)
  const issues = new Map()
  issues.set(root.key, issueOf(root, {
    title: '业务汇总单', body: '交付 A 与 B；不改变跨仓契约。',
    subIssues: [linked(original)], subIssuesTotal: 3, subIssuesTruncated: true,
    relationEvents: [{ type: 'added', createdAt: BEFORE, actorLogin: 'alice', subIssue: { number: 300, url: original.url } }],
    relationHistoryComplete: true, updatedAt: '2026-12-21T10:00:00Z',
  }))
  issues.set(original.key, issueOf(original, { title: '原范围迟读工单' }))
  const readIssue = async ({ ref }) => { const issue = issues.get(ref.key); if (!issue) throw new Error('unexpected read ' + ref.key); return issue }

  // First batch pauses on a truncated native list and persists its checkpoint.
  const first = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
    agent: mainAgent('接管 acme-org/service-alpha#100 并开工，授权负责人拆分正式子单'),
    reference: 'acme-org/service-alpha#100', readIssue, now: NOW,
  })
  assert.equal(first.plan.truncated, true)
  assert.equal(first.plan.items.find(item => item.key === original.key).included, true)
  assert.ok(store.getTakeover(root).plan.expansionCheckpoint)
  const grant = store.getTakeover(root).plan.ownerSplitAuthorization

  // The real Hive owner split writes a persisted receipt and links one formal child.
  const ownerAgent = mainAgent('请按已授权拆分。')
  ownerAgent.session.id = 'session-owner-1'
  ownerAgent.session.header = { id: 'session-owner-1', cwd: '/repo/service-alpha' }
  const writes = []
  const createSubIssue = async ({ parentRef, title, body }) => {
    writes.push({ parentKey: parentRef.key, title, body })
    assert.equal(writes.length, 1)
    issues.set(hiveChild.key, issueOf(hiveChild, { title, body, bodyExcerpt: body, createdAt: '2026-12-25T12:10:00Z', updatedAt: '2026-12-25T12:10:00Z' }))
    const parent = issues.get(root.key)
    parent.subIssues = [...parent.subIssues, linked(hiveChild)]
    parent.relationEvents = [...parent.relationEvents, { type: 'added', createdAt: '2026-12-25T12:15:00Z', actorLogin: 'alice', subIssue: { number: 501, url: hiveChild.url } }]
    parent.subIssuesTotal = parent.subIssues.length
    parent.subIssuesTruncated = false
    parent.updatedAt = '2026-12-25T12:15:00Z'
    return { ref: hiveChild, url: hiveChild.url }
  }
  const split = await executeOwnerSplit({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store, executionStore: { getByIssue: () => null },
    agent: ownerAgent, reference: 'acme-org/service-alpha#100', children: [{ title: 'Hive 合法拆分子单', body: '在原范围内实现 A；不改变原验收。' }],
    readIssue, createSubIssue, now: new Date('2026-12-25T12:10:00Z'),
  })
  assert.equal(split.added.length, 1)
  assert.equal(writes.length, 1)
  assert.equal(store.getTakeover(root).plan.ownerSplits[0].key, hiveChild.key)

  // Same human GitHub account (alice) manually adds #401 from the web with no Hive receipt.
  issues.set(manualChild.key, issueOf(manualChild, { title: '人工外部追加子单', createdAt: '2026-12-25T12:16:00Z', updatedAt: '2026-12-25T12:16:00Z' }))
  const parent = issues.get(root.key)
  parent.subIssues = [...parent.subIssues, linked(manualChild)]
  parent.relationEvents = [...parent.relationEvents, { type: 'added', createdAt: '2026-12-25T12:16:00Z', actorLogin: 'alice', subIssue: { number: 401, url: manualChild.url } }]
  parent.subIssuesTotal = parent.subIssues.length
  parent.updatedAt = '2026-12-25T12:16:00Z'
  assert.equal(space.repo.account.login, 'alice')
  assert.equal(parent.relationEvents.at(-2).actorLogin, parent.relationEvents.at(-1).actorLogin)

  const readSubIssuesPage = async ({ ref, after, first: pageSize }) => {
    assert.equal(ref.key, root.key)
    const current = issues.get(root.key)
    const start = after ? Number(after.replace('offset:', '')) : 0
    const slice = current.subIssues.slice(start, start + pageSize).map(linked)
    return {
      items: slice, totalCount: current.subIssuesTotal, updatedAt: current.updatedAt,
      relationEvents: current.relationEvents, relationHistoryComplete: true, relationHistoryTruncated: false,
      pageInfo: { hasNextPage: start + slice.length < current.subIssues.length, endCursor: 'offset:' + (start + slice.length) },
    }
  }
  const resumed = await resumePendingExpansion({
    intakeStore: store, listSpaces: () => [space], rootRecord: store.getTakeover(root),
    readIssue, readSubIssuesPage, now: new Date('2026-12-25T12:20:00Z'),
  })
  assert.equal(resumed.found, true)
  assert.equal(resumed.committed, true)
  const finalRecord = store.getTakeover(root)
  const finalPlan = finalRecord.plan
  const records = store.listTakeovers()
  const byKey = key => records.find(record => record.repoKey + '#' + record.number === key)

  // #501 matches parentKey + child key + grantId + permanent ownerId => inherited start.
  const authorized = finalPlan.items.find(item => item.key === hiveChild.key)
  assert.equal(authorized.included, true)
  assert.equal(authorized.role, 'child')
  assert.equal(authorized.ownerSplit, true)
  assert.equal(authorized.relation, 'owner-split')
  assert.equal(authorized.inheritedStart, true)
  assert.equal(authorized.authorization.source, 'owner-authorized-split')
  assert.equal(authorized.authorization.authorized, true)
  assert.equal(authorized.authorization.inheritedStart, true)
  assert.equal(authorized.authorization.grantedBy.grantId, grant.id)
  assert.equal(authorized.authorization.grantedBy.ownerId, 'owner-alpha')
  assert.equal(authorized.authorization.addedBy, 'alice')
  assert.equal(authorized.authorization.ownerSplitReceipt.key, hiveChild.key)
  assert.equal(authorized.authorization.ownerSplitReceipt.parentKey, root.key)
  const hiveRecord = byKey(hiveChild.key)
  assert.ok(hiveRecord)
  assert.equal(hiveRecord.startIntent.requested, true)
  assert.equal(hiveRecord.parentKey, root.key)
  assert.equal(hiveRecord.directParentKey, root.key)
  assert.equal(hiveRecord.activity.some(entry => entry.type === 'owner-split-added' && entry.grantId === grant.id), true)

  // #401 has the exact same actorLogin (the user's own GitHub account) but no Hive receipt:
  // attribution is unknown, only this item waits, it enters neither scope nor start.
  const manual = finalPlan.items.find(item => item.key === manualChild.key)
  assert.equal(manual.role, 'gap')
  assert.equal(manual.gapKind, 'pending')
  assert.equal(manual.included, false)
  assert.equal(manual.authorizationSource, 'owner-split-attribution-unknown')
  assert.equal(manual.authorized, null)
  assert.equal(manual.code, 'OWNER_SPLIT_RECEIPT_MISSING')
  assert.match(manual.reason, /回执|待核实/)
  assert.equal(finalPlan.items.some(item => item.key === manualChild.key && (item.ownerSplit === true || item.inheritedStart === true)), false)
  assert.equal(byKey(manualChild.key), undefined)
  assert.equal((finalPlan.external ?? []).some(item => item.key === manualChild.key), false)
  assert.equal(finalPlan.ownerSplits.some(entry => entry.key === manualChild.key), false)
  assert.equal(finalPlan.ownerSplits.filter(entry => entry.key === hiveChild.key).length, 1)
  assert.equal(finalPlan.items.filter(item => item.key === hiveChild.key && item.inheritedStart === true && item.included === true).length, 1)
  assert.equal(finalPlan.items.find(item => item.key === original.key).authorization.source, 'trusted-relation-added-at')
})
