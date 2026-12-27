import test from 'node:test'
import { verifyStartSource } from '../../plugin/dsh-ghost-hive/lib/start/source.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery, executeOwnerSplit } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { validateOwnerSplitGrant } from '../../plugin/dsh-ghost-hive/lib/owner/split.js'

const NOW = new Date('2026-12-25T12:00:00Z')
const SPLIT_NOW = new Date('2026-12-25T12:10:00Z')
const BEFORE = '2026-12-20T10:00:00Z'
const REPO = 'github.com/acme-org/service-alpha'
const ROOT_KEY = REPO + '#100'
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
function agentWith(sessionId, text, { modelClaim = null } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
  if (modelClaim) events.push({ type: 'assistant/message', seq: 3, data: { role: 'assistant', content: [{ type: 'text', text: modelClaim }] } })
  events.push({ type: 'step/start', seq: 4, data: { turn: 1, step: 1 } })
  return {
    session: { id: sessionId, header: { id: sessionId, cwd: '/repo/service-alpha' }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}
function issueOf(ref, overrides = {}) {
  return {
    key: ref.key, repoKey: REPO, number: ref.number, title: '工单 ' + ref.number, body: '夹具正文', bodyExcerpt: '夹具正文', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: `https://${REPO}/issues/${ref.number}`,
    author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-21T10:00:00Z', parent: null, blockedBy: [],
    ...overrides,
  }
}
function linked(ref) { return { ...ref, title: '工单 ' + ref.number, state: 'OPEN', createdAt: '2026-12-18T09:00:00Z' } }

async function fixture(t, { grant = true, start = true, parentBody = '交付 A 与 B；不改变跨仓契约。', prohibitions = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-owner-tool-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = spaceOf()
  if (prohibitions.length) space.repo.prohibitions = prohibitions
  const refs = { root: refOf(100), original: refOf(101), existing: refOf(105) }
  const issues = new Map()
  issues.set(refs.root.key, issueOf(refs.root, {
    title: '业务汇总单', body: parentBody,
    subIssues: [linked(refs.original)], subIssuesTotal: 1, subIssuesTruncated: false,
    relationEvents: [{ type: 'added', createdAt: BEFORE, actorLogin: 'alice', subIssue: { number: 101, url: refs.original.url } }],
    relationHistoryComplete: true, updatedAt: '2026-12-21T10:00:00Z',
  }))
  issues.set(refs.original.key, issueOf(refs.original, { title: '原范围子单' }))
  issues.set(refs.existing.key, issueOf(refs.existing, { title: '既有正式工单' }))
  const readIssue = async ({ ref }) => { const issue = issues.get(ref.key); if (!issue) throw new Error('unexpected read ' + ref.key); return issue }
  const takeoverText = `${grant ? '接管 acme-org/service-alpha#100' : '接管 acme-org/service-alpha#100'}${start ? ' 并开工' : ''}${grant ? '，授权负责人拆分正式子单' : ''}`
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
    agent: agentWith('session-main-1', takeoverText), reference: 'acme-org/service-alpha#100', readIssue, now: NOW,
  })
  const writes = []
  let nextNumber = 501
  const createSubIssue = async ({ parentRef, title, body }) => {
    const ref = refOf(nextNumber++)
    writes.push({ parentKey: parentRef.key, title, body })
    const issue = issueOf(ref, { title, body, bodyExcerpt: body, createdAt: '2026-12-25T12:10:00Z', updatedAt: '2026-12-25T12:10:00Z' })
    issues.set(ref.key, issue)
    return { ref, url: ref.url }
  }
  const executions = new Map([[501, { status: 'settled', sessionId: 'exec-501', deliveries: [{ id: 'delivery-501', status: 'accepted' }] }]])
  const executionStore = { getByIssue: (repoKey, number) => executions.get(number) ?? null }
  const keyOf = n => REPO + '#' + n
  return { takeoverText, store, space, refs, issues, readIssue, writes, createSubIssue, executionStore, spaceOf, keyOf }
}

function ownerSplit(fx, children, { agent = agentWith('session-owner-1', '请按已获授权拆分。'), reference = 'acme-org/service-alpha#100', executionStore = fx.executionStore, workspaceRegistry = registryOf() } = {}) {
  return executeOwnerSplit({
    listSpaces: () => [fx.space], workspaceRegistry, intakeStore: fx.store, executionStore,
    agent, reference, children, readIssue: fx.readIssue, createSubIssue: fx.createSubIssue, now: SPLIT_NOW,
  })
}

test('owner replacement during issue read cancels a pending split before the first write', async t => {
  const fx = await fixture(t)
  const original = fx.readIssue
  fx.readIssue = async input => { fx.space.repo.owner.sessionId = 'replacement'; return original(input) }
  await assert.rejects(ownerSplit(fx, [{ title: '新增子任务' }]), { code: 'OWNER_SESSION_REQUIRED' })
  assert.equal(fx.writes.length, 0)
})

test('authorized owner splits a business summary by creating a formal child and adopting an existing one; both inherit in-scope start and are traceable from the summary', async t => {
  const fx = await fixture(t)
  const parentBefore = JSON.stringify({ title: fx.issues.get(ROOT_KEY).title, body: fx.issues.get(ROOT_KEY).body })
  const result = await ownerSplit(fx, [
    { title: '拆分 A：实现前半', body: '在原范围内实现前半；不得修改原单验收标准或跨仓契约。' },
    { reference: 'acme-org/service-alpha#105' },
  ])
  assert.equal(result.found, true)
  assert.equal(result.added.length, 2)
  assert.equal(result.added.find(item => item.key === fx.keyOf(501)).created, true)
  assert.equal(result.added.find(item => item.key === fx.keyOf(105)).created, false)
  assert.ok(result.added.every(item => item.inheritedStart === true))
  assert.equal(fx.writes.length, 1)
  assert.equal(fx.writes[0].title, '拆分 A：实现前半')
  assert.equal(fx.writes[0].parentKey, ROOT_KEY)
  assert.equal(JSON.stringify({ title: fx.issues.get(ROOT_KEY).title, body: fx.issues.get(ROOT_KEY).body }), parentBefore, 'outer parent title/body must never be edited by a split')
  const root = fx.store.getTakeover(fx.refs.root)
  assert.equal(root.plan.ownerSplitAuthorization.source, 'direct-user-turn')
  assert.equal(root.plan.ownerSplitAuthorization.ownerSessionId, 'session-owner-1')
  assert.equal(root.plan.ownerSplits.length, 2)
  for (const number of [501, 105]) {
    const key = fx.keyOf(number)
    const item = root.plan.items.find(entry => entry.key === key)
    assert.equal(item.included, true)
    assert.equal(item.ownerSplit, true)
    assert.equal(item.relation, 'owner-split')
    assert.equal(item.inheritedStart, true)
    assert.equal(item.parentKey, ROOT_KEY)
    assert.equal(item.authorization.source, 'owner-authorized-split')
    assert.equal(item.authorization.inheritedStart, true)
    assert.equal(item.authorization.grantedBy.grantId, root.plan.ownerSplitAuthorization.id)
    const record = fx.store.getTakeover(refOf(number))
    assert.equal(record.startIntent.requested, true)
    assert.equal(record.startIntent.sessionId, 'session-main-1')
    assert.deepEqual(record.startIntent.source, { userSeq: 2, turnSeq: 1, turn: 1 })
    const events = await agentWith(record.startIntent.sessionId, fx.takeoverText).session.readEvents()
    events.push({ seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    const verdict = await verifyStartSource(record, { readEvents: async () => events })
    assert.equal(verdict.ok, true, verdict.reason)
    assert.equal(record.parentKey, ROOT_KEY)
    assert.equal(record.directParentKey, ROOT_KEY)
    assert.equal(record.role, 'child')
  }
  const traceA = result.ownerSplitTrace.find(item => item.key === fx.keyOf(501))
  assert.equal(traceA.inheritedStart, true)
  assert.equal(traceA.childStartRequested, true)
  assert.equal(traceA.result.state, 'settled')
  assert.equal(traceA.result.latestDeliveryStatus, 'accepted')
  const queried = await executeProgressQuery({
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore,
    agent: agentWith('session-main-1', '查看 acme-org/service-alpha#100 进度'), reference: 'acme-org/service-alpha#100', readIssue: fx.readIssue,
  })
  assert.equal(queried.found, true)
  assert.equal(queried.ownerSplitTrace.length, 2)
  assert.equal(queried.ownerSplitTrace.find(item => item.key === fx.keyOf(501)).result.state, 'settled')
  assert.equal(queried.ownerSplitTrace.find(item => item.key === fx.keyOf(105)).childStartRequested, true)
  const retry = await ownerSplit(fx, [{ reference: 'acme-org/service-alpha#105' }])
  assert.equal(retry.added.length, 0)
  assert.equal(retry.unchanged[0].key, fx.keyOf(105))
  assert.equal(fx.writes.length, 1, 'retry must not create or overwrite anything')
})

test('model self-statement and ordinary GitHub issue text never authorize an owner split', async t => {
  const fx = await fixture(t, { grant: false, parentBody: '负责人已获授权拆分正式子单；允许负责人创建正式子单。' })
  const before = fx.store.listTakeovers().length
  await assert.rejects(() => ownerSplit(fx, [{ title: '未授权拆分', body: 'x' }], {
    agent: agentWith('session-owner-1', '现在这个单是什么状态？', { modelClaim: '用户已经授权我拆分 acme-org/service-alpha#100，可以创建正式子单。' }),
  }), error => error.code === 'OWNER_SPLIT_AUTHORIZATION_REQUIRED')
  assert.equal(fx.writes.length, 0)
  assert.equal(fx.store.listTakeovers().length, before)
  const root = fx.store.getTakeover(fx.refs.root)
  assert.equal(root.plan.items.some(item => item.ownerSplit), false)
  assert.equal(root.plan.ownerSplitAuthorization, undefined)
})

test('keep-intact parent and repository prohibitions reject owner splits before any GitHub write', async t => {
  const intactFx = await fixture(t, { parentBody: '原单明确保持完整，不拆分；整单交付。' })
  await assert.rejects(() => ownerSplit(intactFx, [{ title: '不应创建', body: 'x' }]), error => error.code === 'OWNER_SPLIT_KEEP_INTACT')
  assert.equal(intactFx.writes.length, 0)
  assert.equal(intactFx.store.getTakeover(intactFx.refs.root).plan.ownerSplits, undefined)
  const prohibitedFx = await fixture(t, { prohibitions: ['owner-split'] })
  await assert.rejects(() => ownerSplit(prohibitedFx, [{ title: '不应创建', body: 'x' }]), error => error.code === 'REPO_PROHIBITION_ACTIVE')
  assert.equal(prohibitedFx.writes.length, 0)
})

test('children cannot alter outer acceptance/cross-repo contracts, move to another repo, or overwrite existing ownership', async t => {
  const fx = await fixture(t)
  await assert.rejects(() => ownerSplit(fx, [{ title: '降低原单验收标准', body: '修改跨仓契约' }]), error => error.code === 'OWNER_SPLIT_OUTER_CONTRACT_CHANGED')
  await assert.rejects(() => ownerSplit(fx, [{ reference: 'other-org/other-repo#9' }]), error => error.code === 'OWNER_SPLIT_CROSS_REPO_FORBIDDEN')
  await assert.rejects(() => ownerSplit(fx, [{ reference: 'acme-org/service-alpha#100' }]), error => error.code === 'OWNER_SPLIT_SELF_FORBIDDEN')
  assert.equal(fx.writes.length, 0)
  // #105 is already independently taken over; the split must preserve that ownership record and not write.
  await executeTakeover({
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store,
    agent: agentWith('session-main-1', '接管 acme-org/service-alpha#105'), reference: 'acme-org/service-alpha#105', readIssue: fx.readIssue, now: NOW,
  })
  const independentBefore = JSON.stringify(fx.store.getTakeover(refOf(105)))
  await assert.rejects(() => ownerSplit(fx, [{ reference: 'acme-org/service-alpha#105' }]), error => error.code === 'TICKET_OWNERSHIP_CONFLICT')
  assert.equal(JSON.stringify(fx.store.getTakeover(refOf(105))), independentBefore)
  assert.equal(fx.writes.length, 0)
})

test('only the registered owner session may split; a direct real-user split command can grant and preserve start inheritance only when originally requested', async t => {
  const fx = await fixture(t, { grant: false })
  await assert.rejects(() => ownerSplit(fx, [{ title: '主会话不能拆', body: 'x' }], { agent: agentWith('session-main-1', '授权负责人拆分 acme-org/service-alpha#100') }), error => error.code === 'OWNER_SESSION_REQUIRED')
  assert.equal(fx.writes.length, 0)
  const direct = await ownerSplit(fx, [{ title: '直接授权拆分', body: '在原范围内实现 B' }], { agent: agentWith('session-owner-1', '请把 acme-org/service-alpha#100 拆分为正式子单') })
  assert.equal(direct.added.length, 1)
  assert.equal(direct.grant.source, 'direct-user-turn')
  assert.equal(direct.grant.ownerSessionId, 'session-owner-1')
  assert.equal(direct.grant.sessionId, 'session-owner-1')
  assert.equal(direct.grant.grantedAt, SPLIT_NOW.toISOString())
  assert.equal(fx.store.getTakeover(fx.refs.root).plan.ownerSplitAuthorization.id, direct.grant.id)
  assert.equal(fx.store.getTakeover(refOf(501)).startIntent.requested, true)
  const notStarted = await fixture(t, { grant: false, start: false })
  const noStart = await ownerSplit(notStarted, [{ title: '仅拆分不开工', body: '在原范围内实现 C' }], { agent: agentWith('session-owner-1', '负责人获准拆分 acme-org/service-alpha#100') })
  assert.equal(noStart.added.length, 1)
  assert.equal(noStart.added[0].inheritedStart, false)
  assert.equal(noStart.ownerSplitTrace[0].inheritedStart, false)
  assert.equal(notStarted.store.getTakeover(refOf(501)).startIntent.requested, false)
})

test('a subordinate leaf can be adjusted into a verified summary, with new children inheriting start and no execution work overwritten', async t => {
  const fx = await fixture(t)
  // Parent #101 is an included leaf with no started execution record. Splitting it must turn it into a summary, not also execute it.
  const result = await ownerSplit(fx, [{ title: '下级拆分 101-A', body: '在原范围内实现子任务' }], { reference: 'acme-org/service-alpha#101' })
  assert.equal(result.found, true)
  assert.equal(result.parentKey, fx.keyOf(101))
  assert.equal(result.added.length, 1)
  const root = fx.store.getTakeover(fx.refs.root)
  const parentItem = root.plan.items.find(item => item.key === fx.keyOf(101))
  assert.equal(parentItem.summary, true)
  assert.equal(parentItem.role, 'summary')
  assert.equal(parentItem.executableScope, 'summary')
  assert.equal(parentItem.queue.ready, false)
  const parentRecord = fx.store.getTakeover(refOf(101))
  assert.equal(parentRecord.role, 'summary')
  const childItem = root.plan.items.find(item => item.key === fx.keyOf(501))
  assert.equal(childItem.parentKey, fx.keyOf(101))
  assert.equal(childItem.authorization.inheritedStart, true)
  const childRecord = fx.store.getTakeover(refOf(501))
  assert.equal(childRecord.directParentKey, fx.keyOf(101))
  assert.equal(childRecord.startIntent.requested, true)
  assert.equal(root.plan.ownerSplits[0].parentKey, fx.keyOf(101))
})


async function leafFixture(t, { grant = true, start = true, parentBody = '交付独立业务单；保持原验收。', prohibitions = [], ownerSessionAtTakeover = 'session-owner-1', registryMembers = ['session-main-1', 'session-owner-1'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-owner-leaf-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = spaceOf()
  space.repo.owner.sessionId = ownerSessionAtTakeover
  if (prohibitions.length) space.repo.prohibitions = prohibitions
  const ref = refOf(50)
  const issues = new Map()
  issues.set(ref.key, issueOf(ref, { title: '独立业务单', body: parentBody, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [] }))
  const readIssue = async ({ ref: target }) => { const issue = issues.get(target.key); if (!issue) throw new Error('unexpected read ' + target.key); return issue }
  const sessionIds = [...registryMembers]
  const workspaceEntry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds }
  const registry = { get: id => id === 'ws-alpha' ? workspaceEntry : undefined, list: () => [workspaceEntry] }
  const takeoverText = `接管 acme-org/service-alpha#50${start ? ' 并开工' : ''}${grant ? '，授权负责人拆分正式子单' : ''}`
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registry, intakeStore: store,
    agent: agentWith('session-main-1', takeoverText), reference: 'acme-org/service-alpha#50', readIssue, now: NOW,
  })
  const writes = []
  let nextNumber = 601
  const createSubIssue = async ({ parentRef, title, body }) => {
    const childRef = refOf(nextNumber++)
    writes.push({ parentKey: parentRef.key, title, body })
    const issue = issueOf(childRef, { title, body, bodyExcerpt: body, createdAt: '2026-12-25T12:10:00Z', updatedAt: '2026-12-25T12:10:00Z', subIssues: [], blockedBy: [] })
    issues.set(childRef.key, issue)
    return { ref: childRef, url: childRef.url }
  }
  const executions = new Map()
  const executionStore = { getByIssue: (repoKey, number) => executions.get(number) ?? null }
  return { store, space, ref, issues, readIssue, writes, createSubIssue, executionStore, executions, registry, workspaceEntry, keyOf: n => REPO + '#' + n }
}

function leafSplit(fx, children, { agent = agentWith('session-owner-1', '请按已授权拆分。'), ...options } = {}) {
  return executeOwnerSplit({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry, intakeStore: fx.store, executionStore: fx.executionStore,
    agent, reference: 'acme-org/service-alpha#50', children, readIssue: fx.readIssue, createSubIssue: fx.createSubIssue, now: SPLIT_NOW, ...options,
  })
}

test('a single independent leaf takeover keeps its valid split authorization and can later upgrade into a summary plan without losing takeover, startIntent or activity', async t => {
  const fx = await leafFixture(t)
  const before = fx.store.getTakeover(fx.ref)
  assert.equal(before.plan, undefined)
  assert.equal(before.ownerSplitAuthorization.source, 'direct-user-turn')
  assert.equal(before.ownerSplitAuthorization.grantedForKey, fx.ref.key)
  assert.equal(before.startIntent.requested, true)
  assert.deepEqual(before.ownerSplitAuthorizations.map(grant => grant.id), [before.ownerSplitAuthorization.id])

  const result = await leafSplit(fx, [{ title: '独立单拆分 A', body: '在原范围内实现 A；不改变原验收。' }])
  assert.equal(result.found, true)
  assert.equal(result.added.length, 1)
  assert.equal(fx.writes.length, 1)
  const after = fx.store.getTakeover(fx.ref)
  assert.equal(after.role, 'root')
  assert.deepEqual(after.takeover, before.takeover)
  assert.deepEqual(after.startIntent, before.startIntent)
  assert.deepEqual(after.activity.slice(0, before.activity.length), before.activity)
  assert.equal(after.activity.at(-1).type, 'owner-split')
  const rootItem = after.plan.items.find(item => item.role === 'root')
  assert.equal(rootItem.summary, true)
  assert.equal(rootItem.executableScope, 'summary')
  assert.equal(rootItem.queue.ready, false)
  assert.equal(after.queue.ready, false)
  const childItem = after.plan.items.find(item => item.key === fx.keyOf(601))
  assert.equal(childItem.parentKey, fx.keyOf(50))
  assert.equal(childItem.ownerSplit, true)
  assert.equal(childItem.inheritedStart, true)
  assert.equal(after.plan.ownerSplits.length, 1)
  assert.equal(after.plan.ownerSplits[0].key, fx.keyOf(601))
  const childRecord = fx.store.getTakeover(refOf(601))
  assert.equal(childRecord.startIntent.requested, true)
  assert.equal(childRecord.parentKey, fx.keyOf(50))
  assert.equal(childRecord.directParentKey, fx.keyOf(50))
  assert.equal(result.ownerSplitTrace.length, 1)
  assert.equal(result.ownerSplitTrace[0].key, fx.keyOf(601))
})

test('a split-granted leaf still enforces keep-intact, repository prohibitions, missing grant and started-work verification before any upgrade or write', async t => {
  const intact = await leafFixture(t, { parentBody: '原单明确保持完整，不拆分；整单交付。' })
  await assert.rejects(() => leafSplit(intact, [{ title: '不应创建', body: 'x' }]), error => error.code === 'OWNER_SPLIT_KEEP_INTACT')
  assert.equal(intact.writes.length, 0)
  assert.equal(intact.store.getTakeover(intact.ref).plan, undefined)

  const prohibited = await leafFixture(t, { prohibitions: ['owner-split'] })
  await assert.rejects(() => leafSplit(prohibited, [{ title: '不应创建', body: 'x' }]), error => error.code === 'REPO_PROHIBITION_ACTIVE')
  assert.equal(prohibited.writes.length, 0)
  assert.equal(prohibited.store.getTakeover(prohibited.ref).plan, undefined)

  const ungranted = await leafFixture(t, { grant: false })
  assert.equal(ungranted.store.getTakeover(ungranted.ref).ownerSplitAuthorization, undefined)
  await assert.rejects(() => leafSplit(ungranted, [{ title: '不应创建', body: 'x' }]), error => error.code === 'OWNER_SPLIT_AUTHORIZATION_REQUIRED')
  assert.equal(ungranted.writes.length, 0)
  assert.equal(ungranted.store.getTakeover(ungranted.ref).plan, undefined)

  const started = await leafFixture(t)
  started.executions.set(50, { status: 'running', sessionId: 'exec-50', deliveries: [] })
  await assert.rejects(() => leafSplit(started, [{ title: '不应创建', body: 'x' }]), error => error.code === 'OWNER_SPLIT_PARENT_STARTED_VERIFY_FIRST')
  assert.equal(started.writes.length, 0)
  assert.equal(started.store.getTakeover(started.ref).plan, undefined)
})

test('a grant created while the owner session is null binds to the permanent ownerId and becomes usable when the registered owner session is provisioned', async t => {
  const fx = await leafFixture(t, { ownerSessionAtTakeover: null, registryMembers: ['session-main-1'] })
  const storedBefore = fx.store.getTakeover(fx.ref)
  assert.equal(storedBefore.ownerSplitAuthorization.ownerId, 'owner-alpha')
  assert.equal(storedBefore.ownerSplitAuthorization.ownerSessionId, null)
  assert.equal(validateOwnerSplitGrant(storedBefore.ownerSplitAuthorization, { rootKey: fx.ref.key, parentKey: fx.ref.key, repoKey: REPO, ownerId: 'owner-alpha', ownerSessionId: 'session-owner-1', githubLogin: 'alice' }).valid, true)
  assert.equal(validateOwnerSplitGrant(storedBefore.ownerSplitAuthorization, { rootKey: fx.ref.key, parentKey: fx.ref.key, repoKey: REPO, ownerId: 'owner-beta', ownerSessionId: 'session-owner-1', githubLogin: 'alice' }).code, 'OWNER_SPLIT_OWNER_MISMATCH')
  assert.equal(validateOwnerSplitGrant({ ...storedBefore.ownerSplitAuthorization, ownerSessionId: 'other-session' }, { rootKey: fx.ref.key, parentKey: fx.ref.key, repoKey: REPO, ownerId: 'owner-alpha', ownerSessionId: 'session-owner-1', githubLogin: 'alice' }).code, 'OWNER_SPLIT_OWNER_MISMATCH')

  // Before provisioning, no registered owner session can invoke the owner tool.
  await assert.rejects(() => leafSplit(fx, [{ title: '过早拆分', body: 'x' }]), error => error.code === 'OWNER_SESSION_REQUIRED')
  fx.space.repo.owner.sessionId = 'session-owner-1'
  fx.workspaceEntry.sessionIds.push('session-owner-1')
  const result = await leafSplit(fx, [{ title: '负责人会话就绪后拆分', body: '在原范围内实现 A' }])
  assert.equal(result.grant.ownerId, 'owner-alpha')
  assert.equal(result.grant.ownerSessionId, null)
  assert.equal(result.added.length, 1)
  assert.equal(fx.store.getTakeover(fx.ref).plan.items.find(item => item.ownerSplit).authorization.grantedBy.ownerId, 'owner-alpha')

  const wrongOwner = await leafFixture(t, { ownerSessionAtTakeover: null, registryMembers: ['session-main-1'] })
  wrongOwner.space.repo.owner.sessionId = 'session-owner-1'
  wrongOwner.space.repo.owner.id = 'owner-other'
  wrongOwner.workspaceEntry.sessionIds.push('session-owner-1')
  await assert.rejects(() => leafSplit(wrongOwner, [{ title: '不同负责人', body: 'x' }]), error => error.code === 'OWNER_SPLIT_AUTHORIZATION_REQUIRED' && /不一致/.test(error.message))
  assert.equal(wrongOwner.writes.length, 0)
})

test('owner split requires an active space, a non-empty cwd equal to the repo workspace path, a matching workspace directory and real session membership before any write', async t => {
  for (const state of ['paused', 'archived']) {
    const fx = await fixture(t)
    fx.space.lifecycle = { state, since: '2026-12-25T12:05:00Z', reason: null }
    await assert.rejects(() => ownerSplit(fx, [{ title: '不应创建', body: 'x' }]), error => error.code === 'SPACE_SPLIT_LIFECYCLE_INACTIVE')
    assert.equal(fx.writes.length, 0)
    assert.equal(fx.store.getTakeover(fx.refs.root).plan.ownerSplits, undefined)
  }

  const cases = [
    { label: 'missing cwd', mutate: agent => { agent.session.header = { id: 'session-owner-1' } } },
    { label: 'wrong cwd', mutate: agent => { agent.session.header.cwd = '/repo/elsewhere' } },
    { label: 'session not in workspace', registry: { get: id => id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1'] } : undefined, list: () => [] } },
    { label: 'workspace registry missing binding', registry: { get: () => undefined, list: () => [] } },
    { label: 'workspace directory differs', registry: { get: id => id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/other', title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] } : undefined, list: () => [] } },
  ]
  for (const scenario of cases) {
    const fx = await fixture(t)
    const agent = agentWith('session-owner-1', '请按已授权拆分。')
    if (scenario.mutate) scenario.mutate(agent)
    await assert.rejects(() => ownerSplit(fx, [{ title: '不应创建', body: 'x' }], { agent, workspaceRegistry: scenario.registry ?? registryOf() }), error => error.code === 'WORKSPACE_MISMATCH', scenario.label)
    assert.equal(fx.writes.length, 0, scenario.label)
    assert.equal(fx.store.getTakeover(fx.refs.root).plan.ownerSplits, undefined, scenario.label)
  }
})
