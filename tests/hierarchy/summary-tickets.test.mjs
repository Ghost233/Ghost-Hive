import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeScopeAdjustment } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { ensureIterationBranch, iterationBranchName, prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

function tempStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-hierarchy-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return openIntakeStore(path.join(root, 'intakes.json'))
}

function repoOf({ workspaceId, workspacePath, owner, repo }) {
  return {
    workspaceId, workspacePath, repoName: repo, displayName: repo,
    remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: `owner-${repo}`, role: 'repo-owner', displayName: `${repo} 仓库负责人`, sessionId: null },
  }
}

function singleSpace() {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: repoOf({ workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', owner: 'acme-org', repo: 'service-alpha' }),
  }
}

function homeSpace() {
  return {
    id: 'space-home', name: 'Home 空间', multiRepoMode: true, repo: null,
    coordinationRepo: repoOf({ workspaceId: 'ws-coord', workspacePath: '/repo/coord', owner: 'acme-org', repo: 'coord' }),
    businessRepos: [
      repoOf({ workspaceId: 'ws-service', workspacePath: '/repo/service', owner: 'acme-org', repo: 'service' }),
      repoOf({ workspaceId: 'ws-billing', workspacePath: '/repo/billing', owner: 'acme-org', repo: 'billing' }),
    ],
  }
}

function registryFor(space) {
  const repos = space.multiRepoMode ? [space.coordinationRepo, ...space.businessRepos] : [space.repo]
  const byId = new Map(repos.map(repo => [repo.workspaceId, { id: repo.workspaceId, path: repo.workspacePath, title: repo.repoName, sessionIds: ['session-main-1'] }]))
  return { get: id => byId.get(id), list: () => [...byId.values()] }
}

function fakeAgent({ text, cwd }) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: 'session-main-1', header: { id: 'session-main-1', cwd }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number, title: '工单 ' + ref.number, bodyExcerpt: 'fixture', bodyTruncated: false,
    state: 'OPEN', labels: ['ready-for-agent'], url: `https://${ref.repoKey}/issues/${ref.number}`,
    author: 'fixture', updatedAt: '2026-12-21T10:00:00Z', ...overrides,
  }
}

function reader(issues, reads = []) {
  return async ({ ref, repoPath }) => {
    reads.push({ key: ref.key, repoPath })
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
}

function byKey(records) {
  return new Map(records.map(record => [record.repoKey + '#' + record.number, record]))
}

async function threeLevelSingle(t) {
  const space = singleSpace()
  const intakeStore = tempStore(t)
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const root = parseIssueReference('acme-org/service-alpha#100')
  const summary = parseIssueReference('acme-org/service-alpha#101')
  const leaf = parseIssueReference('acme-org/service-alpha#102')
  const issues = new Map([
    [root.key, issueFor(root, { title: '父单 100', subIssues: [{ ...summary, title: '汇总子单 101', state: 'OPEN' }] })],
    [summary.key, issueFor(summary, { title: '汇总子单 101', subIssues: [{ ...leaf, title: '最终执行单 102', state: 'OPEN' }] })],
    [leaf.key, issueFor(leaf, { title: '最终执行单 102' })],
  ])
  const readIssue = reader(issues)
  const agent = fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工', cwd: '/repo/service-alpha' })
  const result = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })
  return { space, intakeStore, listSpaces, workspaceRegistry, readIssue, issues, root, summary, leaf, result }
}

test('single-repo three-level tree queues only the leaf and keeps direct lineage', async t => {
  const ctx = await threeLevelSingle(t)
  const items = new Map(ctx.result.plan.items.map(item => [item.key, item]))
  const root = items.get(ctx.root.key)
  const summary = items.get(ctx.summary.key)
  const leaf = items.get(ctx.leaf.key)
  assert.equal(root.role, 'root')
  assert.equal(root.summary, true)
  assert.equal(root.executableScope, 'summary')
  assert.equal(root.queue.ready, false)
  assert.equal(root.parentKey, null)
  assert.equal(summary.role, 'summary')
  assert.equal(summary.summary, true)
  assert.equal(summary.executableScope, 'summary')
  assert.equal(summary.queue.ready, false)
  assert.equal(summary.parentKey, ctx.root.key)
  assert.equal(leaf.role, 'child')
  assert.equal(leaf.summary, false)
  assert.equal(leaf.executableScope, 'ready')
  assert.equal(leaf.queue.ready, true)
  assert.equal(leaf.parentKey, ctx.summary.key)
  assert.equal(ctx.result.readyToStart, false)

  const records = byKey(ctx.intakeStore.listTakeovers())
  assert.equal(records.size, 3)
  assert.equal(records.get(ctx.root.key).parentKey, null)
  assert.equal(records.get(ctx.root.key).directParentKey, null)
  assert.equal(records.get(ctx.root.key).role, 'root')
  assert.equal(records.get(ctx.root.key).startIntent.requested, false)
  assert.equal(records.get(ctx.summary.key).parentKey, ctx.root.key)
  assert.equal(records.get(ctx.summary.key).directParentKey, ctx.root.key)
  assert.equal(records.get(ctx.summary.key).role, 'summary')
  assert.equal(records.get(ctx.summary.key).startIntent.requested, false)
  assert.equal(records.get(ctx.summary.key).queue.ready, false)
  assert.equal(records.get(ctx.leaf.key).parentKey, ctx.root.key)
  assert.equal(records.get(ctx.leaf.key).directParentKey, ctx.summary.key)
  assert.equal(records.get(ctx.leaf.key).role, 'child')
  assert.equal(records.get(ctx.leaf.key).startIntent.requested, true)

  const queue = collectReadyQueue(ctx.intakeStore.listTakeovers())
  assert.deepEqual(queue.map(entry => entry.key), [ctx.leaf.key])
  assert.deepEqual(partitionReadyQueue(queue).dispatchable.map(entry => entry.key), [ctx.leaf.key])

  const dispatched = []
  const scheduler = openCapacityBackfill({
    intakeStore: ctx.intakeStore,
    executionStore: { list: () => [], getByIssue: () => null },
    capacity: 10,
    dispatch: async ({ entry }) => { dispatched.push(entry.issueKey); return { sessionId: null, seats: [] } },
  })
  const tick = await scheduler.tick()
  assert.deepEqual(dispatched, [ctx.leaf.key])
  assert.deepEqual(tick.granted, [ctx.leaf.key])
})

test('coordination root and business summary do not queue; cross-repo final leaves do', async t => {
  const space = homeSpace()
  const intakeStore = tempStore(t)
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const root = parseIssueReference('acme-org/coord#100')
  const summary = parseIssueReference('acme-org/service#201')
  const serviceLeaf = parseIssueReference('acme-org/service#211')
  const billingLeaf = parseIssueReference('acme-org/billing#301')
  const issues = new Map([
    [root.key, issueFor(root, { title: '协调主单 100', subIssues: [{ ...summary, title: '业务汇总单 201', state: 'OPEN' }] })],
    [summary.key, issueFor(summary, { title: '业务汇总单 201', subIssues: [
      { ...serviceLeaf, title: '服务执行单 211', state: 'OPEN' },
      { ...billingLeaf, title: '账单执行单 301', state: 'OPEN' },
    ] })],
    [serviceLeaf.key, issueFor(serviceLeaf, { title: '服务执行单 211' })],
    [billingLeaf.key, issueFor(billingLeaf, { title: '账单执行单 301' })],
  ])
  const reads = []
  const agent = fakeAgent({ text: '接管 acme-org/coord#100 并开工', cwd: '/repo/coord' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: reader(issues, reads), agent, reference: 'acme-org/coord#100' })
  const records = intakeStore.listTakeovers()
  const byKeyRecords = byKey(records)
  assert.equal(byKeyRecords.get(root.key).summary, undefined)
  assert.equal(byKeyRecords.get(root.key).role, 'root')
  assert.equal(byKeyRecords.get(summary.key).parentKey, root.key)
  assert.equal(byKeyRecords.get(summary.key).directParentKey, root.key)
  assert.equal(byKeyRecords.get(summary.key).role, 'summary')
  assert.equal(byKeyRecords.get(serviceLeaf.key).parentKey, root.key)
  assert.equal(byKeyRecords.get(billingLeaf.key).parentKey, root.key)
  assert.equal(byKeyRecords.get(serviceLeaf.key).directParentKey, summary.key)
  assert.equal(byKeyRecords.get(billingLeaf.key).directParentKey, summary.key)
  assert.equal(byKeyRecords.get(serviceLeaf.key).role, 'child')
  assert.equal(byKeyRecords.get(billingLeaf.key).role, 'child')
  assert.deepEqual(records.filter(record => record.role === 'summary').map(record => record.repoKey + '#' + record.number), [summary.key])
  assert.equal(reads.find(entry => entry.key === summary.key).repoPath, '/repo/service')
  assert.equal(reads.find(entry => entry.key === billingLeaf.key).repoPath, '/repo/billing')

  const plan = byKeyRecords.get(root.key).plan.items
  const rootItem = plan.find(item => item.key === root.key)
  const summaryItem = plan.find(item => item.key === summary.key)
  assert.equal(rootItem.summary, true)
  assert.equal(rootItem.queue.ready, false)
  assert.equal(summaryItem.role, 'summary')
  assert.equal(summaryItem.queue.ready, false)
  assert.equal(plan.find(item => item.key === serviceLeaf.key).parentKey, summary.key)
  assert.equal(plan.find(item => item.key === billingLeaf.key).parentKey, summary.key)

  const queue = collectReadyQueue(records)
  assert.deepEqual(queue.map(entry => entry.key).sort(), [billingLeaf.key, serviceLeaf.key].sort())
  const dispatched = []
  const scheduler = openCapacityBackfill({
    intakeStore, executionStore: { list: () => [], getByIssue: () => null }, capacity: 10,
    dispatch: async ({ entry }) => { dispatched.push(entry.issueKey); return { sessionId: null, seats: [] } },
  })
  await scheduler.tick()
  assert.deepEqual(dispatched.sort(), [billingLeaf.key, serviceLeaf.key].sort())
})

test('cancelling the leaf removes it from the queue while its records keep parent and summary chain', async t => {
  const ctx = await threeLevelSingle(t)
  const agent = fakeAgent({ text: 'acme-org/service-alpha#100 取消 acme-org/service-alpha#102', cwd: '/repo/service-alpha' })
  await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: ctx.intakeStore,
    readIssue: ctx.readIssue, agent, reference: 'acme-org/service-alpha#100',
  })
  const records = byKey(ctx.intakeStore.listTakeovers())
  const rootRecord = records.get(ctx.root.key)
  const summaryRecord = records.get(ctx.summary.key)
  const leafRecord = records.get(ctx.leaf.key)
  const plan = new Map(rootRecord.plan.items.map(item => [item.key, item]))
  assert.equal(plan.get(ctx.root.key).role, 'root')
  assert.equal(plan.get(ctx.summary.key).role, 'summary')
  assert.equal(plan.get(ctx.summary.key).parentKey, ctx.root.key)
  assert.equal(plan.get(ctx.leaf.key).included, false)
  assert.equal(plan.get(ctx.leaf.key).cancelled, true)
  assert.equal(plan.get(ctx.leaf.key).parentKey, ctx.summary.key)
  assert.equal(leafRecord.parentKey, ctx.root.key)
  assert.equal(leafRecord.directParentKey, ctx.summary.key)
  assert.equal(leafRecord.role, 'child')
  assert.equal(leafRecord.scope.state, 'cancelled')
  assert.equal(summaryRecord.parentKey, ctx.root.key)
  assert.equal(summaryRecord.directParentKey, ctx.root.key)
  assert.equal(summaryRecord.role, 'summary')
  assert.deepEqual(collectReadyQueue(ctx.intakeStore.listTakeovers()), [])
})

test('replacing the leaf keeps the original parent chain and links old leaf to replacement', async t => {
  const ctx = await threeLevelSingle(t)
  const replacement = parseIssueReference('acme-org/service-alpha#103')
  ctx.issues.set(replacement.key, issueFor(replacement, { title: '替换执行单 103' }))
  const agent = fakeAgent({ text: 'acme-org/service-alpha#100 修改 acme-org/service-alpha#102 为 acme-org/service-alpha#103', cwd: '/repo/service-alpha' })
  const result = await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: ctx.intakeStore,
    readIssue: ctx.readIssue, agent, reference: 'acme-org/service-alpha#100',
  })
  assert.equal(result.adjustments[0].action, 'modify')
  const records = byKey(ctx.intakeStore.listTakeovers())
  const rootRecord = records.get(ctx.root.key)
  const plan = new Map(rootRecord.plan.items.map(item => [item.key, item]))
  const oldLeaf = plan.get(ctx.leaf.key)
  const newLeaf = plan.get(replacement.key)
  assert.equal(oldLeaf.included, false)
  assert.equal(oldLeaf.cancelled, true)
  assert.equal(oldLeaf.parentKey, ctx.summary.key)
  assert.equal(oldLeaf.replacementKey, replacement.key)
  assert.equal(newLeaf.included, true)
  assert.equal(newLeaf.role, 'child')
  assert.equal(newLeaf.parentKey, ctx.summary.key)
  assert.equal(newLeaf.queue.ready, true)
  assert.equal(plan.get(ctx.summary.key).role, 'summary')
  assert.equal(plan.get(ctx.summary.key).parentKey, ctx.root.key)
  assert.equal(records.get(ctx.summary.key).role, 'summary')
  assert.equal(records.get(ctx.summary.key).parentKey, ctx.root.key)
  const oldRecord = records.get(ctx.leaf.key)
  assert.equal(oldRecord.parentKey, ctx.root.key)
  assert.equal(oldRecord.directParentKey, ctx.summary.key)
  assert.equal(oldRecord.scope.state, 'cancelled')
  assert.equal(oldRecord.scope.replacementKey, replacement.key)
  assert.equal(records.get(replacement.key).parentKey, ctx.root.key)
  assert.equal(records.get(replacement.key).directParentKey, ctx.summary.key)
  assert.equal(records.get(replacement.key).role, 'child')
  assert.deepEqual(collectReadyQueue(ctx.intakeStore.listTakeovers()).map(entry => entry.key), [replacement.key])
})

test('appending a summary records its lineage without granting start intent or a queue seat', async t => {
  const ctx = await threeLevelSingle(t)
  const added = parseIssueReference('acme-org/service-alpha#104')
  const child = parseIssueReference('acme-org/service-alpha#105')
  ctx.issues.set(added.key, issueFor(added, {
    title: '追加的汇总单', subIssues: [{ ...child, title: '汇总单的下级', state: 'OPEN' }],
  }))
  const agent = fakeAgent({ text: 'acme-org/service-alpha#100 追加 acme-org/service-alpha#104', cwd: '/repo/service-alpha' })
  await executeScopeAdjustment({
    listSpaces: ctx.listSpaces, workspaceRegistry: ctx.workspaceRegistry, intakeStore: ctx.intakeStore,
    readIssue: ctx.readIssue, agent, reference: 'acme-org/service-alpha#100',
  })
  const records = byKey(ctx.intakeStore.listTakeovers())
  const planItem = records.get(ctx.root.key).plan.items.find(item => item.key === added.key)
  assert.equal(planItem.summary, true)
  assert.equal(planItem.role, 'summary')
  assert.equal(planItem.parentKey, ctx.root.key)
  assert.equal(planItem.executableScope, 'summary')
  assert.equal(planItem.queue.ready, false)
  assert.equal(records.get(added.key).role, 'summary')
  assert.equal(records.get(added.key).parentKey, ctx.root.key)
  assert.equal(records.get(added.key).directParentKey, ctx.root.key)
  assert.equal(records.get(added.key).startIntent.requested, false)
  assert.equal(records.has(child.key), false)
  assert.deepEqual(collectReadyQueue(ctx.intakeStore.listTakeovers()).map(entry => entry.key), [ctx.leaf.key])
})

test('parent-only takeover records the summary root without starting or queueing it', async t => {
  const space = singleSpace()
  const intakeStore = tempStore(t)
  const root = parseIssueReference('acme-org/service-alpha#100')
  const child = parseIssueReference('acme-org/service-alpha#101')
  const issues = new Map([
    [root.key, issueFor(root, { title: '父单 100', subIssues: [{ ...child, title: '子单 101', state: 'OPEN' }] })],
    [child.key, issueFor(child, { title: '子单 101' })],
  ])
  const result = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryFor(space), intakeStore,
    readIssue: reader(issues), agent: fakeAgent({ text: '接管 acme-org/service-alpha#100，只接管主单', cwd: '/repo/service-alpha' }),
    reference: 'acme-org/service-alpha#100',
  })
  assert.equal(result.readyToStart, false)
  assert.equal(result.plan.items.length, 1)
  assert.equal(result.plan.items[0].summary, true)
  assert.equal(result.plan.items[0].executableScope, 'summary')
  const records = intakeStore.listTakeovers()
  assert.equal(records.length, 1)
  assert.equal(records[0].startIntent.requested, false)
  assert.equal(records[0].queue.ready, false)
  assert.deepEqual(collectReadyQueue(records), [])
})

test('deep subtree scope selections keep root ownership and the planned direct parent', async t => {
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const root = parseIssueReference('acme-org/service-alpha#100')
  const summary = parseIssueReference('acme-org/service-alpha#101')
  const leaf = parseIssueReference('acme-org/service-alpha#102')
  const issues = new Map([
    [root.key, issueFor(root, { title: '父单 100', subIssues: [{ ...summary, title: '汇总子单 101', state: 'OPEN' }] })],
    [summary.key, issueFor(summary, { title: '汇总子单 101', subIssues: [{ ...leaf, title: '最终执行单 102', state: 'OPEN' }] })],
    [leaf.key, issueFor(leaf, { title: '最终执行单 102' })],
  ])

  const onlyStore = tempStore(t)
  await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: onlyStore, readIssue: reader(issues),
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工，只处理 #102', cwd: '/repo/service-alpha' }),
    reference: 'acme-org/service-alpha#100',
  })
  const onlyRecords = byKey(onlyStore.listTakeovers())
  assert.deepEqual([...onlyRecords.keys()].sort(), [root.key, leaf.key].sort())
  assert.equal(onlyRecords.get(leaf.key).parentKey, root.key)
  assert.equal(onlyRecords.get(leaf.key).directParentKey, summary.key)
  assert.equal(onlyRecords.get(leaf.key).startIntent.requested, true)
  assert.deepEqual(collectReadyQueue(onlyStore.listTakeovers()).map(entry => entry.key), [leaf.key])
  assert.equal(onlyStore.listTakeovers()[0].plan.items.find(item => item.key === summary.key).included, false)

  const excludeStore = tempStore(t)
  await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: excludeStore, readIssue: reader(issues),
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工，排除 #102', cwd: '/repo/service-alpha' }),
    reference: 'acme-org/service-alpha#100',
  })
  const excludeRecords = byKey(excludeStore.listTakeovers())
  assert.deepEqual([...excludeRecords.keys()].sort(), [root.key, summary.key].sort())
  assert.equal(excludeRecords.get(summary.key).role, 'summary')
  assert.equal(excludeRecords.get(summary.key).parentKey, root.key)
  assert.equal(excludeRecords.get(summary.key).directParentKey, root.key)
  assert.deepEqual(collectReadyQueue(excludeStore.listTakeovers()), [])
})

async function gitFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-hierarchy-git-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
  const home = path.join(root, 'home')
  fs.mkdirSync(seed)
  fs.mkdirSync(home)
  await execFileAsync('git', ['init', '--bare', remote])
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  const devTip = (await git(checkout, ['rev-parse', 'refs/remotes/origin/dev'])).stdout.trim()
  return { root, checkout: fs.realpathSync(checkout), home, devTip }
}

test('same-repo sibling summaries share the root iteration branch and never create summary worktrees', async t => {
  const fixture = await gitFixture(t)
  const space = singleSpace()
  space.repo.workspacePath = fixture.checkout
  space.repo.devBranch = { name: 'origin/dev', source: 'local', ref: 'refs/remotes/origin/dev', remote: 'origin' }
  const intakeStore = openIntakeStore(path.join(fixture.root, 'state', 'intakes.json'))
  const root = parseIssueReference('acme-org/service-alpha#184')
  const summaryA = parseIssueReference('acme-org/service-alpha#185')
  const summaryB = parseIssueReference('acme-org/service-alpha#186')
  const leafA = parseIssueReference('acme-org/service-alpha#191')
  const leafB = parseIssueReference('acme-org/service-alpha#192')
  const replacement = parseIssueReference('acme-org/service-alpha#193')
  const issues = new Map([
    [root.key, issueFor(root, { title: '同仓主单 184', subIssues: [
      { ...summaryA, title: '业务汇总 185', state: 'OPEN' },
      { ...summaryB, title: '业务汇总 186', state: 'OPEN' },
    ] })],
    [summaryA.key, issueFor(summaryA, { title: '业务汇总 185', subIssues: [{ ...leafA, title: '执行单 191', state: 'OPEN' }] })],
    [summaryB.key, issueFor(summaryB, { title: '业务汇总 186', subIssues: [{ ...leafB, title: '执行单 192', state: 'OPEN' }] })],
    [leafA.key, issueFor(leafA, { title: '执行单 191' })],
    [leafB.key, issueFor(leafB, { title: '执行单 192' })],
    [replacement.key, issueFor(replacement, { title: '替换执行单 193' })],
  ])
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const readIssue = reader(issues)
  const subspaces = { listSpaces, workspaceRegistry, intakeStore, readIssue }
  await executeTakeover({ ...subspaces, agent: fakeAgent({ text: '接管 acme-org/service-alpha#184 并开工', cwd: fixture.checkout }), reference: 'acme-org/service-alpha#184' })

  const records = byKey(intakeStore.listTakeovers())
  for (const key of [summaryA.key, summaryB.key, leafA.key, leafB.key]) assert.equal(records.get(key).parentKey, root.key)
  assert.equal(records.get(summaryA.key).directParentKey, root.key)
  assert.equal(records.get(summaryB.key).directParentKey, root.key)
  assert.equal(records.get(leafA.key).directParentKey, summaryA.key)
  assert.equal(records.get(leafB.key).directParentKey, summaryB.key)

  const iterationStore = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const env = { PATH: process.env.PATH, HOME: fixture.home, DSH_HOME: path.join(fixture.home, '.dsh') }
  const prepareLeaf = record => prepareIssueWorktree({
    space,
    intake: record,
    slot: { slotId: 'slot-' + record.number, status: 'granted', spaceId: space.id, issueKey: record.repoKey + '#' + record.number },
    store: worktreeStore,
    iterationStore,
    env,
  })
  const first = await prepareLeaf(records.get(leafA.key))
  const second = await prepareLeaf(records.get(leafB.key))
  const expectedBranch = iterationBranchName(root.repoKey, root.number)
  assert.equal(expectedBranch, 'dev-acme--org-service--alpha-184')
  assert.equal(first.record.baseSource, 'iteration')
  assert.equal(second.record.baseSource, 'iteration')
  assert.equal(first.record.baseRef, 'refs/heads/' + expectedBranch)
  assert.equal(second.record.baseRef, 'refs/heads/' + expectedBranch)
  assert.equal(first.record.baseCommit, fixture.devTip)
  assert.equal(second.record.baseCommit, fixture.devTip)

  const iterations = iterationStore.list()
  assert.equal(iterations.length, 1)
  assert.equal(iterations[0].mainKey, root.repoKey)
  assert.equal(iterations[0].mainNumber, root.number)
  assert.equal(iterations[0].branch, expectedBranch)
  assert.equal((await git(fixture.checkout, ['branch', '--list', 'dev-*', '--format=%(refname:short)'])).stdout.trim(), expectedBranch)
  assert.deepEqual(worktreeStore.list().map(item => item.number).sort((a, b) => a - b), [191, 192])
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree', 'issue-185')), false)
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree', 'issue-186')), false)

  await executeScopeAdjustment({
    ...subspaces,
    agent: fakeAgent({ text: 'acme-org/service-alpha#184 修改 acme-org/service-alpha#191 为 acme-org/service-alpha#193', cwd: fixture.checkout }),
    reference: 'acme-org/service-alpha#184',
  })
  const adjusted = byKey(intakeStore.listTakeovers())
  const oldLeaf = adjusted.get(leafA.key)
  const newLeaf = adjusted.get(replacement.key)
  assert.equal(oldLeaf.parentKey, root.key)
  assert.equal(oldLeaf.directParentKey, summaryA.key)
  assert.equal(oldLeaf.scope.state, 'cancelled')
  assert.equal(oldLeaf.scope.replacementKey, replacement.key)
  assert.equal(newLeaf.parentKey, root.key)
  assert.equal(newLeaf.directParentKey, summaryA.key)
  const adjustedPlan = new Map(adjusted.get(root.key).plan.items.map(item => [item.key, item]))
  assert.equal(adjustedPlan.get(leafA.key).parentKey, summaryA.key)
  assert.equal(adjustedPlan.get(leafA.key).replacementKey, replacement.key)
  assert.equal(adjustedPlan.get(replacement.key).parentKey, summaryA.key)
  assert.equal(adjustedPlan.get(replacement.key).iterationKey, root.key)

  const reused = await ensureIterationBranch({ space, intake: newLeaf, store: iterationStore, repo: space.repo })
  assert.equal(reused.created, false)
  assert.equal(reused.record.id, iterations[0].id)
  assert.equal(reused.branch, expectedBranch)
  assert.equal(iterationStore.list().length, 1)
})
