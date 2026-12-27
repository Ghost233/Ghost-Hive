import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeScopeAdjustment } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ownership-test-'))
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

function singleSpace(id = 'space-1', name = 'Alpha 单仓空间', repoOverrides = {}) {
  return {
    id,
    name,
    multiRepoMode: false,
    repo: repoOf({
      workspaceId: id + '-ws', workspacePath: '/repo/service-alpha', owner: 'acme-org', repo: 'service-alpha',
      ownerId: 'owner-alpha', displayName: 'service-alpha 仓库负责人', ...repoOverrides,
    }),
  }
}

function registryFor(space, sessionIds = ['session-main-1']) {
  const repos = space.multiRepoMode ? [space.coordinationRepo, ...space.businessRepos] : [space.repo]
  const byId = new Map(repos.map(repo => [repo.workspaceId, { id: repo.workspaceId, path: repo.workspacePath, title: repo.repoName, sessionIds: [...sessionIds] }]))
  return { get: id => byId.get(id), list: () => [...byId.values()] }
}

function fakeAgent({ text, id = 'session-main-1', cwd = '/repo/service-alpha' }) {
  return {
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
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

function reader(issues) {
  return async ({ ref }) => {
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
}

function short(ref) {
  return `${ref.owner}/${ref.repo}#${ref.number}`
}

function executionStoreFor(byNumber = {}) {
  return {
    getByIssue(repoKey, number) {
      const value = byNumber[number]
      return value === undefined ? undefined : structuredClone({ repoKey, number, ...value })
    },
  }
}

function resultFor(number) {
  return {
    status: 'running',
    sessionId: 'session-exec-' + number,
    seats: [{ status: 'held' }],
    testRuns: [{ exitCode: 0 }, { exitCode: 0 }],
    deliveries: [{ id: 'delivery-' + number, status: 'accepted', acceptedAt: '2026-12-22T00:00:00Z', endKind: 'completed' }],
    lastError: null,
  }
}

test('independent ticket taken first is adopted by a main with the same record, evidence and authorization', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parent = parseIssueReference('acme-org/service-alpha#100')
  const child = parseIssueReference('acme-org/service-alpha#101')
  const issues = issueMap([
    [parent, { title: '主单 A', subIssues: [{ ...child, title: '独立单 C', state: 'OPEN' }] }],
    [child, { title: '独立单 C' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text })
  const executionStore = executionStoreFor({ 101: resultFor(101) })

  const independent = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agent('接管 acme-org/service-alpha#101 并开工'), reference: short(child),
  })
  assert.equal(independent.created, true)
  assert.equal(independent.ownership.ownerKey, child.key)
  const before = store.getTakeover(child)
  store.recordProgressQuery({ ref: child, sessionId: 'session-main-1' })
  const progressed = store.getTakeover(child)
  assert.equal(progressed.activity.length, before.activity.length + 1)
  assert.equal(progressed.parentKey, null)

  const included = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: short(parent),
  })
  assert.equal(included.created, true)
  assert.deepEqual(included.ownershipConflicts, [])
  assert.ok(included.records.some(record => record.id === before.id))
  const after = store.getTakeover(child)
  assert.equal(after.id, before.id)
  assert.equal(after.parentKey, parent.key)
  assert.equal(after.directParentKey, parent.key)
  assert.equal(after.takeover.takenOverAt, before.takeover.takenOverAt)
  assert.equal(after.takeover.sessionId, before.takeover.sessionId)
  assert.equal(after.startIntent.requested, true)
  assert.equal(after.startIntent.requestedAt, before.startIntent.requestedAt)
  const activityIds = after.activity.map(entry => entry.id)
  for (const old of progressed.activity) assert.ok(activityIds.includes(old.id), 'prior activity id kept: ' + old.id)
  assert.equal(store.listTakeovers().filter(record => record.number === 101).length, 1)
  assert.equal(included.ownership.ownerKey, parent.key)
  assert.equal(included.ownership.kind, 'iteration-main')
  assert.equal(included.progress.startRequested, false)
  const childView = included.recordsView.find(view => view.ownership.ticketKey === child.key)
  assert.equal(childView.ownership.ownerKey, parent.key)
  assert.equal(childView.ownership.kind, 'iteration-child')
  assert.equal(childView.progress.startRequested, true)
  assert.equal(childView.result.executionStatus, 'running')
  assert.equal(childView.result.delivery.status, 'accepted')
  assert.equal(childView.result.sessionId, 'session-exec-101')
})

test('ticket included in a main first then taken over alone returns incumbent, progress and result without reassigning', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parent = parseIssueReference('acme-org/service-alpha#110')
  const child = parseIssueReference('acme-org/service-alpha#111')
  const issues = issueMap([
    [parent, { title: '主单 B', subIssues: [{ ...child, title: '子单 D', state: 'OPEN' }] }],
    [child, { title: '子单 D' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text })
  const executionStore = executionStoreFor({ 111: resultFor(111) })

  const included = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agent('接管 acme-org/service-alpha#110 并开工'), reference: short(parent),
  })
  assert.equal(included.created, true)
  const before = store.getTakeover(child)
  assert.equal(before.parentKey, parent.key)
  assert.equal(before.startIntent.requested, true)
  const activityBefore = before.activity.length
  const recordsBefore = store.listTakeovers().length

  const repeat = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agent('接管 acme-org/service-alpha#111'), reference: short(child),
  })
  assert.equal(repeat.created, false)
  assert.equal(repeat.record.id, before.id)
  assert.equal(repeat.record.parentKey, parent.key)
  assert.equal(repeat.record.takeover.takenOverAt, before.takeover.takenOverAt)
  assert.equal(repeat.record.startIntent.requested, true)
  assert.equal(repeat.record.startIntent.requestedAt, before.startIntent.requestedAt)
  assert.equal(repeat.record.activity.length, activityBefore)
  assert.equal(repeat.record.plan, undefined)
  assert.equal(store.listTakeovers().length, recordsBefore)
  assert.equal(store.listTakeovers().filter(record => record.number === 111).length, 1)
  assert.equal(repeat.ownership.ticketKey, child.key)
  assert.equal(repeat.ownership.ownerKey, parent.key)
  assert.equal(repeat.ownership.kind, 'iteration-child')
  assert.equal(repeat.ownership.takenOverBy, 'session-main-1')
  assert.equal(repeat.progress.startRequested, true)
  assert.equal(repeat.progress.activityCount, activityBefore)
  assert.equal(repeat.progress.issueState, 'OPEN')
  assert.equal(repeat.result.executionStatus, 'running')
  assert.equal(repeat.result.sessionId, 'session-exec-111')
  assert.equal(repeat.result.delivery.id, 'delivery-111')
  assert.equal(repeat.result.delivery.status, 'accepted')
  assert.equal(repeat.result.testRuns, 2)
  assert.equal(repeat.result.issueState, 'OPEN')
  assert.equal(repeat.result.scopeState, 'active')

  const withStart = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agent('接管 acme-org/service-alpha#111 并开工'), reference: short(child),
  })
  assert.equal(withStart.created, false)
  assert.equal(store.getTakeover(child).parentKey, parent.key)
  assert.equal(store.listTakeovers().filter(record => record.number === 111).length, 1)
})

test('another main including an owned ticket records a manager conflict, mutates nothing and stays order-independent', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parentA = parseIssueReference('acme-org/service-alpha#100')
  const parentB = parseIssueReference('acme-org/service-alpha#110')
  const shared = parseIssueReference('acme-org/service-alpha#101')
  const ownB = parseIssueReference('acme-org/service-alpha#112')
  const issues = issueMap([
    [parentA, { title: '主单 A', subIssues: [{ ...shared, title: '共享子单', state: 'OPEN' }] }],
    [parentB, { title: '主单 B', subIssues: [{ ...shared, title: '共享子单', state: 'OPEN' }, { ...ownB, title: 'B 自有子单', state: 'OPEN' }] }],
    [shared, { title: '共享子单' }],
    [ownB, { title: 'B 自有子单' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text })

  await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: short(parentA),
  })
  const sharedBefore = JSON.stringify(store.getTakeover(shared))
  assert.equal(store.getTakeover(shared).parentKey, parentA.key)

  const second = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('接管 acme-org/service-alpha#110 并开工'), reference: short(parentB),
  })
  assert.equal(second.created, true)
  assert.equal(second.plan.items.find(item => item.key === shared.key).included, false)
  const conflictItem = second.plan.items.find(item => item.key === shared.key)
  assert.equal(conflictItem.role, 'gap')
  assert.match(conflictItem.reason, /管理者核实/)
  assert.equal(conflictItem.ownershipConflict.ownerKey, parentA.key)
  assert.equal(second.ownershipConflicts.length, 1)
  assert.deepEqual(
    {
      code: second.ownershipConflicts[0].code,
      key: second.ownershipConflicts[0].key,
      requestedBy: second.ownershipConflicts[0].requestedBy,
      ownerKey: second.ownershipConflicts[0].ownerKey,
      ownerSpaceId: second.ownershipConflicts[0].ownerSpaceId,
    },
    { code: 'OWNERSHIP_CONFLICT', key: shared.key, requestedBy: parentB.key, ownerKey: parentA.key, ownerSpaceId: space.id },
  )
  assert.equal(JSON.stringify(store.getTakeover(shared)), sharedBefore)
  assert.equal(store.listTakeovers().filter(record => record.number === 101).length, 1)
  assert.equal(store.getTakeover(ownB).parentKey, parentB.key)
  assert.equal(second.includedKeys.includes(shared.key), false)
  assert.equal(second.records.some(record => record.number === 101 && record.repoKey === parentB.repoKey && record.spaceId === parentB.spaceId), false)
  assert.equal(second.records.some(record => record.number === 112), true)
  assert.equal(store.listTakeovers().length, 4)

  // Both reading directions resolve the one persisted owner; the losing plan never schedules it.
  const records = store.listTakeovers()
  for (const order of [records, records.slice().reverse()]) {
    const queue = collectReadyQueue(order)
    const sharedEntries = queue.filter(entry => entry.key === shared.key)
    assert.equal(sharedEntries.length, 1)
    assert.equal(sharedEntries[0].iterationKey, parentA.key)
    const ownedByB = queue.filter(entry => entry.iterationKey === parentB.key && entry.key === shared.key)
    assert.deepEqual(ownedByB, [])
  }
  const { dispatchable } = partitionReadyQueue(collectReadyQueue(records.slice().reverse()))
  assert.equal(dispatchable.some(entry => entry.key === shared.key && entry.iterationKey === parentB.key), false)

  // A repeated takeover by B returns the same conflict and does not copy permission or activity.
  const repeated = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('接管 acme-org/service-alpha#110 并开工'), reference: short(parentB),
  })
  assert.equal(repeated.created, false)
  assert.equal(repeated.ownershipConflicts.length, 1)
  assert.equal(repeated.ownershipConflicts[0].ownerKey, parentA.key)
  assert.equal(JSON.stringify(store.getTakeover(shared)), sharedBefore)
  assert.equal(store.listTakeovers().filter(record => record.number === 101).length, 1)
})

test('a main with its own plan is never adopted as another main child', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const mainA = parseIssueReference('acme-org/service-alpha#120')
  const childA = parseIssueReference('acme-org/service-alpha#121')
  const mainB = parseIssueReference('acme-org/service-alpha#130')
  const issues = issueMap([
    [mainA, { title: '主单甲', subIssues: [{ ...childA, title: '甲子单', state: 'OPEN' }] }],
    [childA, { title: '甲子单' }],
    [mainB, { title: '主单乙', subIssues: [{ ...mainA, title: '主单甲', state: 'OPEN' }] }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text })
  await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('接管 acme-org/service-alpha#120 并开工'), reference: short(mainA),
  })
  const before = JSON.stringify(store.getTakeover(mainA))
  const second = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agent('接管 acme-org/service-alpha#130 并开工'), reference: short(mainB),
  })
  const mainConflict = second.ownershipConflicts.find(conflict => conflict.key === mainA.key)
  assert.equal(mainConflict.kind, 'existing-main-plan')
  assert.equal(mainConflict.ownerKey, mainA.key)
  assert.equal(second.plan.items.find(item => item.key === mainA.key).included, false)
  // Expanding B's view of main A also encounters A's owned child; both collide with A, none are adopted.
  assert.ok(second.ownershipConflicts.some(conflict => conflict.key === childA.key && conflict.ownerKey === mainA.key))
  assert.equal(JSON.stringify(store.getTakeover(mainA)), before)
})

test('scope append, cancel and replace cannot move ownership to another main; cancelled/replaced stay owned', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const space = singleSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryFor(space)
  const parentA = parseIssueReference('acme-org/service-alpha#100')
  const parentB = parseIssueReference('acme-org/service-alpha#110')
  const parentC = parseIssueReference('acme-org/service-alpha#120')
  const childC = parseIssueReference('acme-org/service-alpha#101')
  const childD = parseIssueReference('acme-org/service-alpha#102')
  const replacement = parseIssueReference('acme-org/service-alpha#103')
  const ownB = parseIssueReference('acme-org/service-alpha#112')
  const issues = issueMap([
    [parentA, { title: '主单 A', subIssues: [
      { ...childC, title: '子单 C', state: 'OPEN' },
      { ...childD, title: '子单 D', state: 'OPEN' },
    ] }],
    [parentB, { title: '主单 B', subIssues: [{ ...ownB, title: 'B 自有子单', state: 'OPEN' }] }],
    [parentC, { title: '主单 C', subIssues: [{ ...childD, title: '子单 D', state: 'OPEN' }] }],
    [childC, { title: '子单 C' }],
    [childD, { title: '子单 D' }],
    [replacement, { title: '替换子单 E' }],
    [ownB, { title: 'B 自有子单' }],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent({ text })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: short(parentA) })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#110 并开工'), reference: short(parentB) })

  const bBefore = JSON.stringify(store.getTakeover(parentB))
  const cBefore = JSON.stringify(store.getTakeover(childC))
  await assert.rejects(
    executeScopeAdjustment({
      listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/service-alpha#110 追加 acme-org/service-alpha#101'),
      reference: short(parentB),
    }),
    error => error.code === 'OWNERSHIP_CONFLICT' && error.conflict?.ownerKey === parentA.key,
  )
  assert.equal(JSON.stringify(store.getTakeover(parentB)), bBefore)
  assert.equal(JSON.stringify(store.getTakeover(childC)), cBefore)

  await assert.rejects(
    executeScopeAdjustment({
      listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/service-alpha#110 取消 acme-org/service-alpha#101'),
      reference: short(parentB),
    }),
    error => error.code === 'TARGET_NOT_IN_SCOPE',
  )
  assert.equal(JSON.stringify(store.getTakeover(parentB)), bBefore)
  assert.equal(JSON.stringify(store.getTakeover(childC)), cBefore)

  // Owner A cancels D and replaces C with E; both remain owned by A, not shared.
  const cancelled = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/service-alpha#100 取消 acme-org/service-alpha#102'),
    reference: short(parentA),
  })
  assert.equal(cancelled.adjustments[0].recordOutcome, 'cancelled')
  const dAfter = store.getTakeover(childD)
  assert.equal(dAfter.parentKey, parentA.key)
  assert.equal(dAfter.scope.state, 'cancelled')
  assert.equal(dAfter.scope.ownedBy, undefined)
  assert.equal(dAfter.scope.sharedWith, undefined)

  const replaced = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('acme-org/service-alpha#100 修改 acme-org/service-alpha#101 为 acme-org/service-alpha#103'),
    reference: short(parentA),
  })
  assert.equal(replaced.adjustments[0].changed, true)
  assert.equal(replaced.adjustments[0].replacedRecordOutcome, 'cancelled')
  const cAfter = store.getTakeover(childC)
  const eAfter = store.getTakeover(replacement)
  assert.equal(cAfter.scope.state, 'cancelled')
  assert.equal(cAfter.scope.replacementKey, replacement.key)
  assert.equal(cAfter.parentKey, parentA.key)
  assert.equal(eAfter.parentKey, parentA.key)
  assert.equal(eAfter.scope.state, 'active')

  // Another main including the cancelled ticket still sees A's ownership and does not revive it.
  const late = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue, agent: agent('接管 acme-org/service-alpha#120 并开工'), reference: short(parentC),
  })
  assert.equal(late.created, true)
  assert.equal(late.ownershipConflicts.length, 1)
  assert.equal(late.ownershipConflicts[0].key, childD.key)
  assert.equal(late.ownershipConflicts[0].ownerKey, parentA.key)
  assert.equal(late.plan.items.find(item => item.key === childD.key).included, false)
  assert.equal(JSON.stringify(store.getTakeover(childD)), JSON.stringify(dAfter))
})

test('same issue number in another repository and another space stays isolated; the same issue cannot be claimed twice', async t => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const spaceAlpha = singleSpace('space-alpha', 'Alpha 空间')
  const spaceBeta = singleSpace('space-beta', 'Beta 空间', { workspacePath: '/repo/service-beta', repo: 'service-beta', ownerId: 'owner-beta', displayName: 'beta 负责人' })
  const spaceAlpha2 = singleSpace('space-alpha-2', 'Alpha 二号空间')
  const alpha100 = parseIssueReference('acme-org/service-alpha#100')
  const beta100 = parseIssueReference('acme-org/service-beta#100')
  const issues = issueMap([[alpha100, { title: 'alpha 100' }], [beta100, { title: 'beta 100' }]])
  const readIssue = reader(issues)

  const alpha = await executeTakeover({
    listSpaces: () => [spaceAlpha], workspaceRegistry: registryFor(spaceAlpha), intakeStore: store, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工' }), reference: short(alpha100),
  })
  const beta = await executeTakeover({
    listSpaces: () => [spaceBeta], workspaceRegistry: registryFor(spaceBeta), intakeStore: store, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-beta#100 并开工', cwd: '/repo/service-beta' }), reference: short(beta100),
  })
  assert.equal(alpha.created, true)
  assert.equal(beta.created, true)
  assert.equal(alpha.record.number, 100)
  assert.equal(beta.record.number, 100)
  assert.notEqual(alpha.record.repoKey, beta.record.repoKey)
  assert.equal(alpha.record.spaceId, spaceAlpha.id)
  assert.equal(beta.record.spaceId, spaceBeta.id)
  assert.equal(store.listTakeovers().filter(record => record.number === 100).length, 2)

  // Same full identity from another space is rejected with zero writes.
  const before = JSON.stringify(store.listTakeovers())
  await assert.rejects(
    executeTakeover({
      listSpaces: () => [spaceAlpha2], workspaceRegistry: registryFor(spaceAlpha2), intakeStore: store, readIssue,
      agent: fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工' }), reference: short(alpha100),
    }),
    error => error.code === 'SPACE_OWNERSHIP_CONFLICT',
  )
  assert.equal(JSON.stringify(store.listTakeovers()), before)

  // A main in another space including that ticket also reports a manager conflict, not a reassignment.
  const parentKey = parseIssueReference('acme-org/service-alpha#110')
  issues.set(parentKey.key, issueFor(parentKey, { title: '另一空间主单', subIssues: [{ ...alpha100, title: 'alpha 100', state: 'OPEN' }] }))
  const other = await executeTakeover({
    listSpaces: () => [spaceAlpha2], workspaceRegistry: registryFor(spaceAlpha2), intakeStore: store, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#110 并开工' }), reference: short(parentKey),
  })
  assert.equal(other.created, true)
  assert.equal(other.ownershipConflicts.length, 1)
  assert.equal(other.ownershipConflicts[0].code, 'SPACE_OWNERSHIP_CONFLICT')
  assert.equal(other.ownershipConflicts[0].ownerSpaceId, spaceAlpha.id)
  assert.equal(store.getTakeover(alpha100).spaceId, spaceAlpha.id)
  assert.equal(JSON.stringify(store.getTakeover(alpha100)), JSON.stringify(JSON.parse(before).find(record => record.repoKey === alpha100.repoKey && record.number === 100)))
  assert.equal(store.listTakeovers().filter(record => record.repoKey === alpha100.repoKey && record.number === 100).length, 1)
})
