import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference, analyzeScopeAdjustment, IssueIntakeError } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeScopeAdjustment, executeProgressQuery } from '../plugin/dsh-ghost-hive/lib/intake.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-inflight-test-'))
}

function repoOf({ workspaceId, workspacePath, owner, repo, ownerId, displayName }) {
  return {
    workspaceId,
    workspacePath,
    repoName: repo,
    displayName: repo,
    remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName, sessionId: null },
  }
}

function singleSpace() {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    homeRepoMode: false,
    repo: repoOf({ workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', owner: 'acme-org', repo: 'service-alpha', ownerId: 'owner-alpha', displayName: 'service-alpha 仓库负责人' }),
  }
}

function homeSpace() {
  return {
    id: 'space-home',
    name: 'Home 空间',
    homeRepoMode: true,
    repo: null,
    homeRepo: repoOf({ workspaceId: 'ws-coord', workspacePath: '/repo/coord', owner: 'acme-org', repo: 'coord', ownerId: 'owner-coord', displayName: 'coord 仓库负责人' }),
    businessRepos: [repoOf({ workspaceId: 'ws-biz', workspacePath: '/repo/business', owner: 'acme-org', repo: 'service', ownerId: 'owner-biz', displayName: 'service 仓库负责人' })],
  }
}

function registryFor(space, sessionIds = ['session-main-1']) {
  const repos = space.homeRepoMode ? [space.homeRepo, ...space.businessRepos] : [space.repo]
  const byId = new Map(repos.map(repo => [repo.workspaceId, { id: repo.workspaceId, path: repo.workspacePath, title: repo.repoName, sessionIds: [...sessionIds] }]))
  return { get: id => byId.get(id), list: () => [...byId.values()] }
}

function turnEvents(text) {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
}

function fakeAgent({ text, id = 'session-main-1', cwd = '/repo/coord' }) {
  return {
    session: { id, header: { id, cwd }, readEvents: async () => turnEvents(text) },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number,
    title: '工单 ' + ref.number,
    bodyExcerpt: 'fixture',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: `https://${ref.repoKey}/issues/${ref.number}`,
    author: 'fixture',
    updatedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  }
}

function issueMap(entries) {
  const map = new Map()
  for (const [ref, overrides] of entries) map.set(ref.key, issueFor(ref, overrides))
  return map
}

function reader(issues, reads = []) {
  return async ({ ref, repoPath }) => {
    reads.push({ key: ref.key, repoPath })
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
}

test('analyzeScopeAdjustment authorizes only a direct user command on the same iteration root', () => {
  const root = parseIssueReference('acme-org/service-alpha#100')
  const parsed = analyzeScopeAdjustment('调整 acme-org/service-alpha#100：追加 #101 #102，取消 #103', root)
  assert.equal(parsed.kind, 'adjustment')
  assert.deepEqual(parsed.operations.map(op => op.action), ['append', 'cancel'])
  assert.deepEqual(parsed.operations[0].refs.map(ref => ref.key), ['github.com/acme-org/service-alpha#101', 'github.com/acme-org/service-alpha#102'])
  assert.deepEqual(parsed.operations[1].refs.map(ref => ref.key), ['github.com/acme-org/service-alpha#103'])

  const modify = analyzeScopeAdjustment('acme-org/service-alpha#100 修改 #101 为 acme-org/service#201', root)
  assert.equal(modify.kind, 'adjustment')
  assert.deepEqual(modify.operations[0].pairs.map(pair => [pair.from.key, pair.to.key]), [['github.com/acme-org/service-alpha#101', 'github.com/acme-org/service#201']])

  for (const [text, kind] of [
    ['要不要追加 #101？', 'discussion'],
    ['如果测试通过就追加 #101', 'not-direct'],
    ['若测试通过就追加 #101', 'not-direct'],
    ['他说：acme-org/service-alpha#100 追加 #101', 'not-direct'],
    ['先别取消 #101', 'not-direct'],
    ['#100 追加 #101', 'not-direct'],
    ['other-owner/service-beta#100 追加 #101', 'not-direct'],
    ['acme-org/service-alpha#100 追加', 'scope-error'],
    ['acme-org/service-alpha#100 追加 #101 #101', 'adjustment'],
    ['acme-org/service-alpha#100 修改 #101', 'scope-error'],
    ['acme-org/service-alpha#100 修改 #101 为 #101', 'scope-error'],
    ['acme-org/service-alpha#100 接管 #101', 'not-direct'],
  ]) {
    assert.equal(analyzeScopeAdjustment(text, root).kind, kind, text)
  }
})

async function takenOver({ space = homeSpace(), text = '接管 acme-org/coord#100 并开工' } = {}) {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parent = parseIssueReference('acme-org/coord#100')
  const child101 = parseIssueReference('acme-org/coord#101')
  const child102 = parseIssueReference('acme-org/coord#102')
  const issues = issueMap([
    [parent, { title: '迭代主单', subIssues: [{ ...child101, title: '子单 101', state: 'OPEN' }, { ...child102, title: '子单 102', state: 'OPEN' }] }],
    [child101, { title: '子单 101' }],
    [child102, { title: '子单 102' }],
  ])
  const reads = []
  const readIssue = reader(issues, reads)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent({ text }), reference: 'acme-org/coord#100' })
  return { root, space, intakeStore, listSpaces, workspaceRegistry, issues, reads, readIssue, parent, child101, child102 }
}

test('append adds one plan item and one owner-attributed record without asking again', async () => {
  const ctx = await takenOver()
  const extra = parseIssueReference('acme-org/service#201')
  ctx.issues.set(extra.key, issueFor(extra, { title: '业务仓追加单' }))
  const store = openIntakeStore(path.join(ctx.root, 'intakes.json'))
  const text = 'acme-org/coord#100 追加 acme-org/service#201'
  const result = await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
    agent: fakeAgent({ text }), reference: 'acme-org/coord#100',
  })
  assert.equal(result.adjustments.length, 1)
  assert.equal(result.adjustments[0].action, 'append')
  assert.equal(result.adjustments[0].changed, true)
  assert.deepEqual(result.adjustments[0].targets.map(target => target.key), [extra.key])
  assert.equal(result.adjustments[0].targets[0].ownerIdentity.id, 'owner-biz')
  assert.deepEqual(result.adjustments[0].notification.intent.map(intent => intent.ownerId), ['owner-biz'])
  assert.equal(result.adjustments[0].notification.delivered, false)
  assert.equal(result.root.plan.items.find(item => item.key === extra.key).included, true)
  const record = store.getTakeover(extra)
  assert.equal(record.parentKey, ctx.parent.key)
  assert.equal(record.mainSessionId, 'session-main-1')
  assert.equal(record.scope.state, 'active')
  assert.equal(record.activity.some(entry => entry.type === 'scope-appended'), true)

  const before = JSON.stringify(store.listTakeovers())
  const repeat = await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
    agent: fakeAgent({ text }), reference: 'acme-org/coord#100',
  })
  assert.equal(repeat.adjustments[0].changed, false)
  assert.match(repeat.adjustments[0].message, /未重复追加/)
  assert.equal(JSON.stringify(store.listTakeovers()), before)
  fs.rmSync(ctx.root, { recursive: true, force: true })
})

test('cancel only changes the named scope while preserving records, start intent and completed results', async () => {
  const ctx = await takenOver()
  const store = openIntakeStore(path.join(ctx.root, 'intakes.json'))
  const before101 = store.getTakeover(ctx.child101)
  assert.equal(before101.startIntent.requested, true)
  const result = await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
    agent: fakeAgent({ text: 'acme-org/coord#100 取消 acme-org/coord#101' }), reference: 'acme-org/coord#100',
  })
  assert.equal(result.adjustments[0].action, 'cancel')
  assert.equal(result.adjustments[0].recordPreserved, true)
  const after101 = store.getTakeover(ctx.child101)
  assert.equal(after101.id, before101.id)
  assert.equal(after101.takeover.takenOverAt, before101.takeover.takenOverAt)
  assert.equal(after101.startIntent.requested, true)
  assert.equal(after101.scope.state, 'cancelled')
  assert.equal(after101.activity.some(entry => entry.type === 'scope-cancelled'), true)
  const root = store.getTakeover(ctx.parent)
  const item101 = root.plan.items.find(item => item.key === ctx.child101.key)
  assert.equal(item101.included, false)
  assert.equal(item101.cancelled, true)
  assert.equal(item101.scopeHistory.at(-1).includedBefore, true)
  const item102 = root.plan.items.find(item => item.key === ctx.child102.key)
  assert.equal(item102.included, true)
  assert.equal(item102.cancelled, undefined)
  assert.equal(store.getTakeover(ctx.child102).scope, undefined)

  await assert.rejects(
    executeScopeAdjustment({
      listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
      agent: fakeAgent({ text: 'acme-org/coord#100 取消 acme-org/coord#101' }), reference: 'acme-org/coord#100',
    }),
    error => error instanceof IssueIntakeError && error.code === 'TARGET_NOT_IN_SCOPE',
  )
  fs.rmSync(ctx.root, { recursive: true, force: true })
})

test('modify replaces one ticket atomically and keeps the replaced record linked', async () => {
  const ctx = await takenOver()
  const replacement = parseIssueReference('acme-org/service#202')
  ctx.issues.set(replacement.key, issueFor(replacement, { title: '替换后的工单' }))
  const store = openIntakeStore(path.join(ctx.root, 'intakes.json'))
  const result = await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
    agent: fakeAgent({ text: `acme-org/coord#100 修改 ${ctx.child102.key.replace('github.com/', '')} 为 acme-org/service#202` }),
    reference: 'acme-org/coord#100',
  })
  assert.equal(result.adjustments[0].action, 'modify')
  assert.equal(result.adjustments[0].from, ctx.child102.key)
  assert.equal(result.adjustments[0].to, replacement.key)
  const root = store.getTakeover(ctx.parent)
  assert.equal(root.plan.items.find(item => item.key === ctx.child102.key).cancelled, true)
  assert.equal(root.plan.items.find(item => item.key === replacement.key).included, true)
  const oldRecord = store.getTakeover(ctx.child102)
  assert.equal(oldRecord.scope.state, 'cancelled')
  assert.equal(oldRecord.scope.replacementKey, replacement.key)
  assert.equal(oldRecord.startIntent.requested, true)
  assert.equal(store.getTakeover(replacement).scope.state, 'active')
  fs.rmSync(ctx.root, { recursive: true, force: true })
})

test('non-authorizing text, another session, unbound or closed targets and partial reads write nothing', async () => {
  const ctx = await takenOver()
  const store = openIntakeStore(path.join(ctx.root, 'intakes.json'))
  const before = JSON.stringify(store.listTakeovers())
  const readsBefore = ctx.reads.length
  const attempt = (text, overrides = {}) => executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: store, readIssue: ctx.readIssue,
    agent: fakeAgent({ text }), reference: 'acme-org/coord#100', ...overrides,
  })
  for (const text of [
    '要不要追加 acme-org/coord#103？',
    '如果测试通过就追加 acme-org/coord#103',
    '他说：acme-org/coord#100 追加 acme-org/coord#103',
    '先别追加 acme-org/coord#103',
  ]) {
    await assert.rejects(attempt(text), error => error.code === 'EXPLICIT_ADJUSTMENT_REQUIRED', text)
  }
  assert.equal(ctx.reads.length, readsBefore)
  await assert.rejects(
    executeScopeAdjustment({
      listSpaces: ctx.listSpaces, workspaceRegistry: registryFor(ctx.space, ['session-main-1', 'session-other']), intakeStore: store, readIssue: ctx.readIssue,
      agent: fakeAgent({ text: 'acme-org/coord#100 追加 acme-org/coord#103', id: 'session-other' }), reference: 'acme-org/coord#100',
    }),
    error => error.code === 'MAIN_SESSION_MISMATCH',
  )
  await assert.rejects(attempt('acme-org/coord#100 追加 other-owner/service-beta#9'), error => error.code === 'REPO_NOT_BOUND')
  ctx.issues.set(parseIssueReference('acme-org/coord#103').key, issueFor(parseIssueReference('acme-org/coord#103'), { state: 'CLOSED' }))
  await assert.rejects(attempt('acme-org/coord#100 追加 acme-org/coord#103'), error => error.code === 'ISSUE_CLOSED')
  ctx.issues.set(parseIssueReference('acme-org/coord#104').key, issueFor(parseIssueReference('acme-org/coord#104')))
  await assert.rejects(attempt('acme-org/coord#100 追加 acme-org/coord#104 acme-org/coord#999'), error => /unexpected read/.test(error.message))
  assert.equal(JSON.stringify(store.listTakeovers()), before)
  fs.rmSync(ctx.root, { recursive: true, force: true })
})

test('single-repo iteration can append a same-repo ticket and rejects a root without a plan', async () => {
  const root = tempDir()
  const store = openIntakeStore(path.join(root, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parent = parseIssueReference('acme-org/service-alpha#100')
  const child = parseIssueReference('acme-org/service-alpha#101')
  const extra = parseIssueReference('acme-org/service-alpha#105')
  const issues = issueMap([[parent, { subIssues: [{ ...child, title: '子单 101', state: 'OPEN' }] }], [child, {}], [extra, { title: '追加单' }]])
  const readIssue = reader(issues)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: fakeAgent({ text: '接管 acme-org/service-alpha#100', cwd: '/repo/service-alpha' }), reference: 'acme-org/service-alpha#100' })
  const result = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: fakeAgent({ text: 'acme-org/service-alpha#100 追加 #105', cwd: '/repo/service-alpha' }), reference: 'acme-org/service-alpha#100',
  })
  assert.equal(result.adjustments[0].targets[0].key, extra.key)
  assert.equal(store.getTakeover(extra).owner, 'acme-org')

  const bare = parseIssueReference('acme-org/service-alpha#120')
  issues.set(bare.key, issueFor(bare))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: fakeAgent({ text: '接管 acme-org/service-alpha#120', cwd: '/repo/service-alpha' }), reference: 'acme-org/service-alpha#120' })
  await assert.rejects(
    executeScopeAdjustment({
      listSpaces, workspaceRegistry, intakeStore: store, readIssue,
      agent: fakeAgent({ text: 'acme-org/service-alpha#120 追加 #105', cwd: '/repo/service-alpha' }), reference: 'acme-org/service-alpha#120',
    }),
    error => error.code === 'ITERATION_PLAN_MISSING',
  )
  fs.rmSync(root, { recursive: true, force: true })
})

test("two iterations in one space sharing a child never overwrite each other's record, plan or evidence", async () => {
  const root = tempDir()
  const store = openIntakeStore(path.join(root, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parentA = parseIssueReference('acme-org/service-alpha#100')
  const parentB = parseIssueReference('acme-org/service-alpha#110')
  const shared = parseIssueReference('acme-org/service-alpha#101')
  const otherB = parseIssueReference('acme-org/service-alpha#112')
  const issues = issueMap([
    [parentA, { title: '迭代 A', subIssues: [{ ...shared, title: '共享子单', state: 'OPEN' }] }],
    [parentB, { title: '迭代 B', subIssues: [{ ...shared, title: '共享子单', state: 'OPEN' }, { ...otherB, title: 'B 独立子单', state: 'OPEN' }] }],
    [shared, { title: '共享子单' }],
    [otherB, { title: 'B 独立子单' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text, cwd: '/repo/service-alpha' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#110'), reference: 'acme-org/service-alpha#110' })

  const sharedBefore = store.getTakeover(shared)
  assert.equal(sharedBefore.parentKey, parentA.key)
  const planBBefore = JSON.stringify(store.getTakeover(parentB).plan)
  const recordBBefore = JSON.stringify(store.getTakeover(parentB))

  const cancelledInA = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('acme-org/service-alpha#100 取消 acme-org/service-alpha#101'), reference: 'acme-org/service-alpha#100',
  })
  assert.equal(cancelledInA.adjustments[0].recordOutcome, 'deferred')
  assert.deepEqual(cancelledInA.adjustments[0].stillActiveIn, [parentB.key])
  assert.equal(JSON.stringify(store.getTakeover(shared)), JSON.stringify(sharedBefore))
  assert.equal(JSON.stringify(store.getTakeover(parentB).plan), planBBefore)
  assert.equal(JSON.stringify(store.getTakeover(parentB)), recordBBefore)
  assert.equal(store.getTakeover(parentA).plan.items.find(item => item.key === shared.key).cancelled, true)

  const cancelledInB = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('acme-org/service-alpha#110 取消 acme-org/service-alpha#101'), reference: 'acme-org/service-alpha#110',
  })
  assert.equal(cancelledInB.adjustments[0].recordOutcome, 'cancelled')
  const sharedAfter = store.getTakeover(shared)
  assert.equal(sharedAfter.parentKey, parentA.key)
  assert.equal(sharedAfter.scope.state, 'cancelled')
  assert.equal(sharedAfter.scope.ownedBy, parentA.key)
  assert.equal(store.getTakeover(parentA).plan.items.find(item => item.key === shared.key).cancelled, true)
  assert.equal(store.getTakeover(parentB).plan.items.find(item => item.key === shared.key).cancelled, true)
  assert.equal(store.getTakeover(parentB).plan.items.find(item => item.key === otherB.key).included, true)
  fs.rmSync(root, { recursive: true, force: true })
})

test('concurrent replacements of the same target commit all-or-nothing instead of cancelling the loser first', async () => {
  const root = tempDir()
  const store = openIntakeStore(path.join(root, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parent = parseIssueReference('acme-org/service-alpha#100')
  const child1 = parseIssueReference('acme-org/service-alpha#101')
  const child2 = parseIssueReference('acme-org/service-alpha#102')
  const target = parseIssueReference('acme-org/service-alpha#106')
  const issues = issueMap([
    [parent, { subIssues: [{ ...child1, title: '子单 101', state: 'OPEN' }, { ...child2, title: '子单 102', state: 'OPEN' }] }],
    [child1, {}], [child2, {}], [target, { title: '共同替换目标' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text, cwd: '/repo/service-alpha' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })

  let release
  const gate = new Promise(resolve => { release = resolve })
  let signalStarted
  const started = new Promise(resolve => { signalStarted = resolve })
  let targetReads = 0
  const gatedRead = async ({ ref }) => {
    assert.equal(ref.key, target.key)
    targetReads += 1
    if (targetReads === 1) { signalStarted(); await gate }
    return issues.get(target.key)
  }
  const callA = executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue: gatedRead,
    agent: agent('acme-org/service-alpha#100 修改 acme-org/service-alpha#101 为 acme-org/service-alpha#106'), reference: 'acme-org/service-alpha#100',
  })
  await started
  const callB = executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue: gatedRead,
    agent: agent('acme-org/service-alpha#100 修改 acme-org/service-alpha#102 为 acme-org/service-alpha#106'), reference: 'acme-org/service-alpha#100',
  })
  await callB
  release()
  await assert.rejects(callA, error => error.code === 'TARGET_ALREADY_IN_SCOPE')

  const finalRoot = store.getTakeover(parent)
  assert.equal(finalRoot.adjustments.length, 1)
  assert.equal(finalRoot.adjustments[0].to, target.key)
  assert.equal(finalRoot.plan.items.filter(item => item.key === target.key).length, 1)
  assert.equal(finalRoot.plan.items.find(item => item.key === child1.key).included, true)
  assert.equal(finalRoot.plan.items.find(item => item.key === child1.key).cancelled, undefined)
  assert.equal(finalRoot.plan.items.find(item => item.key === child2.key).cancelled, true)
  assert.equal(store.getTakeover(child1).scope, undefined)
  assert.equal(store.getTakeover(child2).scope.state, 'cancelled')
  assert.equal(store.getTakeover(target).scope.state, 'active')
  assert.equal(store.listTakeovers().filter(record => record.repoKey === target.repoKey && record.number === target.number).length, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('cancel stays non-dispatchable across query and repeated takeover; only an explicit append restores it', async () => {
  const ctx = await takenOver()
  const store = openIntakeStore(path.join(ctx.root, 'intakes.json'))
  const listSpaces = ctx.listSpaces
  const workspaceRegistry = ctx.workspaceRegistry
  const readIssue = ctx.readIssue
  const agent = text => fakeAgent({ text })
  await executeScopeAdjustment({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/coord#100 取消 acme-org/coord#101'), reference: 'acme-org/coord#100' })

  const query = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore: store, agent: agent('查询 acme-org/coord#100 进度'), reference: 'acme-org/coord#100' })
  assert.equal(query.record.plan.items.find(item => item.number === 101).cancelled, true)
  assert.equal(query.record.plan.items.find(item => item.number === 101).executableScope, 'cancelled')
  assert.equal(store.getTakeover(ctx.child101).scope.state, 'cancelled')

  const repeated = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/coord#100 并开工'), reference: 'acme-org/coord#100' })
  assert.equal(repeated.plan.items.find(item => item.number === 101).cancelled, true)
  assert.equal(repeated.plan.items.find(item => item.number === 101).included, false)
  assert.equal(repeated.includedKeys.includes(ctx.child101.key), false)
  assert.equal(store.getTakeover(ctx.child101).scope.state, 'cancelled')
  assert.equal(store.listTakeovers().length, 3)

  const restored = await executeScopeAdjustment({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/coord#100 追加 acme-org/coord#101'), reference: 'acme-org/coord#100' })
  assert.equal(restored.adjustments[0].changed, true)
  const root = store.getTakeover(ctx.parent)
  assert.equal(root.plan.items.find(item => item.number === 101).included, true)
  assert.equal(root.plan.items.find(item => item.number === 101).cancelled, false)
  assert.equal(store.getTakeover(ctx.child101).scope.state, 'active')
  fs.rmSync(ctx.root, { recursive: true, force: true })
})
