import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover, executeExternalChangeCheck, executeProgressQuery, replanIteration } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill, latestRoundSuperseded } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { dependencyClosure, hasFreshDelivery, requirementDigestOf, staleDeliveryIds } from '../plugin/dsh-ghost-hive/lib/replan.js'
import { dependencyContentDigest } from '../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import crypto from 'node:crypto'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-replan-test-'))
}

function boundSpace() {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-alpha',
      workspacePath: '/repo/service-alpha',
      repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'service-alpha 仓库负责人', sessionId: null },
    },
  }
}

function registryOf(space, sessionIds = ['session-main-1']) {
  const repo = space.repo
  return {
    get: id => id === repo.workspaceId ? { id, path: repo.workspacePath, title: 'workspace', sessionIds: [...sessionIds] } : undefined,
    list: () => [{ id: repo.workspaceId, path: repo.workspacePath, title: 'workspace', sessionIds: [...sessionIds] }],
  }
}

function fakeAgent(text, { id = 'session-main-1', cwd = '/repo/service-alpha' } = {}) {
  return {
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      ],
    },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
  }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number,
    title: '工单 ' + ref.number,
    body: '## 要构建什么\n基础正文。',
    bodyExcerpt: '## 要构建什么\n基础正文。',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    closedAt: null,
    subIssues: [],
    parent: null,
    related: { explicit: [], plain: [] },
    blockedBy: [],
    ...overrides,
  }
}

function setup() {
  const root = tempDir()
  const file = path.join(root, 'intakes.json')
  const space = boundSpace()
  return { root, file, space, intakeStore: openIntakeStore(file), listSpaces: () => [space], workspaceRegistry: registryOf(space) }
}

function reader(issues) {
  return async ({ ref }) => {
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
}

test('requirement digest changes with a requirement edit, and the closure never leaves the plan', () => {
  const base = { key: 'github.com/acme-org/service-alpha#101', included: true, dependencies: ['github.com/acme-org/service-alpha#99'] }
  const before = requirementDigestOf({ item: base, issue: { title: 't', body: 'a' } })
  const after = requirementDigestOf({ item: base, issue: { title: 't', body: 'a\n新增功能：必须支持导出。' } })
  assert.notEqual(before, after)
  assert.equal(requirementDigestOf({ item: base, issue: { title: 't', body: 'a' } }), before)

  const plan = { items: [
    { key: 'r', included: true },
    { key: 'a', included: true, dependencies: [] },
    { key: 'b', included: true, dependencies: ['a'] },
    { key: 'c', included: true, artifactRequirements: [{ dependencyKey: 'b', name: 'api', version: '1.0.0' }] },
    { key: 'd', included: false, dependencies: ['a'] },
  ] }
  assert.deepEqual(dependencyClosure(plan, ['a']).sort(), ['a', 'b', 'c'])
  assert.deepEqual(dependencyClosure(plan, ['missing']), [])
  const parallelPaths = { items: [
    { key: 'base', included: true },
    { key: 'final', included: true, dependencies: ['base', 'second'] },
    { key: 'first', included: true, dependencies: ['base'] },
    { key: 'second', included: true, dependencies: ['first'] },
  ] }
  assert.deepEqual(dependencyClosure(parallelPaths, ['base']), ['base', 'first', 'second', 'final'])

  const execution = { deliveries: [
    { id: 'x', iteration: { iterationKey: 'A', revision: 1 } },
    { id: 'y', iteration: { iterationKey: 'B', revision: 1 } },
    { id: 'z', iteration: { iterationKey: 'A', revision: 2 } },
    { id: 'w', iteration: { iterationKey: 'A', revision: 1 }, superseded: { at: 't', byRevision: 2, reason: 'r' } },
  ] }
  assert.deepEqual(staleDeliveryIds({ execution, iterationKey: 'A', belowRevision: 2 }), ['x'])
  assert.equal(hasFreshDelivery({ execution, iterationKey: 'A', revision: 2 }), false)
  const withObserved = { deliveries: [{ id: 'q', status: 'observed', endSeq: 9, endKind: 'completed', iteration: { iterationKey: 'A', revision: 2 } }] }
  assert.equal(hasFreshDelivery({ execution: withObserved, iterationKey: 'A', revision: 2 }), true)
  assert.equal(hasFreshDelivery({ execution: withObserved, iterationKey: 'B', revision: 2 }), false)
  // Just accepted, a failed/aborted end, or an observed round without a real end never qualifies.
  for (const bad of [
    { id: 'q', status: 'accepted', endSeq: null, endKind: null, iteration: { iterationKey: 'A', revision: 2 } },
    { id: 'q', status: 'observed', endSeq: 9, endKind: 'aborted', iteration: { iterationKey: 'A', revision: 2 } },
    { id: 'q', status: 'observed', endSeq: null, endKind: null, iteration: { iterationKey: 'A', revision: 2 } },
  ]) assert.equal(hasFreshDelivery({ execution: { deliveries: [bad] }, iterationKey: 'A', revision: 2 }), false, JSON.stringify(bad))
})

test('a trusted change replans only its iteration: dependents wait, unrelated items and a second iteration stay byte-identical, and no new scope enters', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const readIssue = reader(new Map())
  const refs = Object.fromEntries(['100', '101', '102', '103', '110', '120', '105'].map(number => [number, parseIssueReference('acme-org/service-alpha#' + number)]))
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[101].key, issueFor(refs[101], { title: '共享上游' })],
    [refs[102].key, issueFor(refs[102], { title: 'A 下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1, body: '## 要构建什么\n下游。\nHive-Requires: acme-org/service-alpha#101 api@1.0.0' })],
    [refs[103].key, issueFor(refs[103], { title: 'A 独立' })],
    [refs[110].key, issueFor(refs[110], { title: '迭代 B', subIssues: [refs[101], refs[120]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[120].key, issueFor(refs[120], { title: 'B 独立' })],
  ])
  const read = reader(issues)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#110 并开工'), reference: 'acme-org/service-alpha#110' })

  const planBBefore = JSON.stringify(intakeStore.getTakeover(refs[110]).plan)
  const item103Before = JSON.stringify(intakeStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[103].key))
  const record101Before = JSON.stringify(intakeStore.getTakeover(refs[101]))

  // GitHub side: a requirement was added to the shared upstream and a new sub-issue appeared.
  issues.set(refs[101].key, issueFor(refs[101], {
    title: '共享上游',
    body: '## 要构建什么\n基础正文。\n新增功能：必须支持导出。',
    bodyExcerpt: '## 要构建什么\n基础正文。\n新增功能：必须支持导出。',
    subIssues: [{ ...refs[105], state: 'OPEN' }],
  }))
  const check = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  assert.equal(check.review.decision, 'wait-for-confirmation')
  assert.deepEqual(check.replan.direct, [refs[101].key])
  assert.deepEqual(check.replan.dependents, [refs[102].key])

  const rootA = intakeStore.getTakeover(refs[100])
  const item101A = rootA.plan.items.find(item => item.key === refs[101].key)
  const item102A = rootA.plan.items.find(item => item.key === refs[102].key)
  assert.equal(item101A.requirementRevision, 2)
  assert.equal(item101A.invalidated.revision, 2)
  assert.match(item101A.invalidated.reason, /新增/)
  assert.equal(item102A.replanBlocked[0].upstreamKey, refs[101].key)
  assert.equal(item102A.replanBlocked[0].requiredRevision, 2)
  assert.equal(item102A.executableScope, 'takeover-blocked')
  // Untouched items and the other iteration keep every byte.
  assert.equal(JSON.stringify(rootA.plan.items.find(item => item.key === refs[103].key)), item103Before)
  assert.equal(JSON.stringify(intakeStore.getTakeover(refs[110]).plan), planBBefore)
  // The shared record keeps its single identity; B's plan item is the isolation boundary.
  assert.equal(intakeStore.getTakeover(refs[101]).id, JSON.parse(record101Before).id)
  // No external sub-issue enters the plan or the intake table.
  assert.equal(rootA.plan.items.some(item => item.key === refs[105].key), false)
  assert.equal(intakeStore.getTakeover(refs[105]), undefined)

  const queue = partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()))
  const dispatchable = queue.dispatchable.map(entry => entry.key)
  assert.equal(dispatchable.includes(refs[102].key), false)
  assert.equal(dispatchable.includes(refs[103].key), true)
  assert.equal(dispatchable.includes(refs[120].key), true)
  assert.equal(queue.waitingAuthorization.concat(queue.held).some(entry => entry.key === refs[105].key), false)
  fs.rmSync(root, { recursive: true, force: true })
})

test('an old-requirement receipt is superseded per iteration, survives restart and never counts as a fresh round', async () => {
  const { root, file, space, listSpaces, workspaceRegistry } = setup()
  let intakeStore = openIntakeStore(file)
  const executionFile = path.join(root, 'executions.json')
  let executionStore = openExecutionStore(executionFile)
  const refs = Object.fromEntries(['100', '101', '102', '110'].map(number => [number, parseIssueReference('acme-org/service-alpha#' + number)]))
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [{ ...refs[101], state: 'OPEN' }, { ...refs[102], state: 'OPEN' }] })],
    [refs[101].key, issueFor(refs[101], { title: '共享上游' })],
    [refs[102].key, issueFor(refs[102], { title: 'A 下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1, body: '下游。\nHive-Requires: acme-org/service-alpha#101 api@1.0.0' })],
    [refs[110].key, issueFor(refs[110], { title: '迭代 B', subIssues: [{ ...refs[101], state: 'OPEN' }] })],
  ])
  const read = reader(issues)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#110 并开工'), reference: 'acme-org/service-alpha#110' })

  // One issue record, two iterations' rounds: the old A round is held in the native session.
  const record101 = intakeStore.getTakeover(refs[101])
  const slot = { slotId: 'slot-101', status: 'granted', spaceId: space.id, issueKey: refs[101].key }
  const acquired = executionStore.acquireSeat({ space, intake: record101, slot })
  executionStore.update(acquired.record.id, next => {
    next.deliveries.push({ id: 'round-a-old', sessionId: null, requestedAt: 't1', acceptedAt: 't1', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: refs[100].key, revision: 1 } })
    next.deliveries.push({ id: 'round-b', sessionId: null, requestedAt: 't2', acceptedAt: 't2', userSeq: 3, turn: 2, endSeq: 4, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: refs[110].key, revision: 1 } })
    next.seats.at(-1).deliveryId = 'round-a-old'
  })

  issues.set(refs[101].key, issueFor(refs[101], { title: '共享上游', body: '## 要构建什么\n基础正文。\n新增功能：必须支持导出。', bodyExcerpt: '## 要构建什么\n基础正文。\n新增功能：必须支持导出。' }))
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, executionStore, readIssue: read, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })

  const after = executionStore.getByIssue(refs[101].repoKey, refs[101].number)
  assert.equal(after.deliveries.find(item => item.id === 'round-a-old').superseded.byRevision, 2)
  assert.equal(after.deliveries.find(item => item.id === 'round-b').superseded, undefined)
  assert.equal(latestRoundSuperseded(after), true) // the held seat still belongs to the stale A round
  assert.equal(hasFreshDelivery({ execution: after, iterationKey: refs[100].key, revision: 2 }), false)

  // Restart: a new process reads the same files and keeps the stale marker and the block.
  intakeStore = openIntakeStore(file)
  executionStore = openExecutionStore(executionFile)
  const restarted = executionStore.getByIssue(refs[101].repoKey, refs[101].number)
  assert.equal(restarted.deliveries.find(item => item.id === 'round-a-old').superseded.byRevision, 2)
  const rootA = intakeStore.getTakeover(refs[100])
  assert.equal(rootA.plan.items.find(item => item.key === refs[102].key).replanBlocked[0].requiredRevision, 2)
  assert.equal(rootA.replans.at(-1).supersededDeliveries.includes('round-a-old'), true)

  // A fresh A delivery alone is not enough: without verified artifact identity the block stays.
  executionStore.update(restarted.id, next => {
    next.deliveries.push({ id: 'round-a-new', sessionId: null, requestedAt: 't3', acceptedAt: 't3', userSeq: 5, turn: 3, endSeq: 6, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: refs[100].key, revision: 2 } })
  })
  const reconciled = await replanIteration({ space, rootRef: refs[100], intakeStore, executionStore, sessionId: 'session-main-1', readIssue: read })
  assert.equal(reconciled.changed, true)
  assert.equal(intakeStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[102].key).replanBlocked.length, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('the normal capacity entry keeps an invalidated ticket out and lets the unrelated iteration dispatch', async () => {
  const { root, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const refs = Object.fromEntries(['100', '101', '102', '110', '120'].map(number => [number, parseIssueReference('acme-org/service-alpha#' + number)]))
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [{ ...refs[101], state: 'OPEN' }, { ...refs[102], state: 'OPEN' }] })],
    [refs[101].key, issueFor(refs[101], { title: '共享上游' })],
    [refs[102].key, issueFor(refs[102], { title: 'A 下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1, body: '下游。\nHive-Requires: acme-org/service-alpha#101 api@1.0.0' })],
    [refs[110].key, issueFor(refs[110], { title: '迭代 B', subIssues: [{ ...refs[101], state: 'OPEN' }, { ...refs[120], state: 'OPEN' }] })],
    [refs[120].key, issueFor(refs[120], { title: 'B 独立' })],
  ])
  const read = reader(issues)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#110 并开工'), reference: 'acme-org/service-alpha#110' })
  issues.set(refs[101].key, issueFor(refs[101], { title: '共享上游', body: '基础。\n必须支持导出。', bodyExcerpt: '基础。\n必须支持导出。' }))
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })

  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const grants = []
  const backfill = openCapacityBackfill({
    intakeStore,
    executionStore,
    capacity: 10,
    dispatch: async ({ entry }) => { grants.push(entry.key); return { sessionId: 'session-' + entry.number, seats: [{ status: 'held' }] } },
  })
  const started = await backfill.tick()
  assert.equal(grants.includes(refs[102].key), false)
  assert.equal(grants.includes(refs[120].key), true)
  assert.equal(started.skipped.some(entry => entry.key === refs[102].key), false) // #102 never entered the ready queue
  fs.rmSync(root, { recursive: true, force: true })
})

test('an included ticket without explicit start intent is never dispatched after a replan', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const ref = parseIssueReference('acme-org/service-alpha#100')
  const child = parseIssueReference('acme-org/service-alpha#101')
  const issues = new Map([
    [ref.key, issueFor(ref, { subIssues: [{ ...child, state: 'OPEN' }] })],
    [child.key, issueFor(child)],
  ])
  const read = reader(issues)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('接管 acme-org/service-alpha#100'), reference: 'acme-org/service-alpha#100' })
  issues.set(child.key, issueFor(child, { body: '基础。\n必须支持导出。', bodyExcerpt: '基础。\n必须支持导出。' }))
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  const queue = partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()))
  assert.equal(queue.dispatchable.length, 0)
  assert.equal(queue.waitingAuthorization.some(entry => entry.key === child.key), true)
  fs.rmSync(root, { recursive: true, force: true })
})

function writeArtifact(repoDir, relative, manifest) {
  const file = path.join(repoDir, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

test('a block clears only for a settled successful round plus artifact identity at the current iteration and revision', async () => {
  const root = tempDir()
  const repoDir = path.join(root, 'repo')
  fs.mkdirSync(repoDir)
  const file = path.join(root, 'intakes.json')
  const intakeStore = openIntakeStore(file)
  const space = boundSpace()
  space.repo.workspacePath = repoDir
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf(space)
  const A = parseIssueReference('acme-org/service-alpha#100')
  const up1 = parseIssueReference('acme-org/service-alpha#101')
  const up2 = parseIssueReference('acme-org/service-alpha#104')
  const down = parseIssueReference('acme-org/service-alpha#102')
  const issues = new Map([
    [A.key, issueFor(A, { title: '迭代 A', subIssues: [up1, up2, down].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [up1.key, issueFor(up1, { title: '上游一', body: '上游一正文。' })],
    [up2.key, issueFor(up2, { title: '上游二', body: '上游二正文。' })],
    [down.key, issueFor(down, {
      title: '下游',
      body: '下游正文。',
      blockedBy: [{ ...up1, state: 'OPEN' }, { ...up2, state: 'OPEN' }],
      blockedByTotal: 2,
      artifactRequirements: [
        { dependencyKey: up1.key, name: 'api', version: '1.0.0', export: null, error: null },
        { dependencyKey: up2.key, name: 'api', version: '1.0.0', export: null, error: null },
      ],
    })],
  ])
  const read = reader(issues)
  const agent = text => fakeAgent(text, { cwd: repoDir })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })

  const mutate = (ref, body) => issues.set(ref.key, issueFor(ref, { title: issues.get(ref.key).title, body, contentDigest: dependencyContentDigest({ title: issues.get(ref.key).title, body }) }))
  mutate(up1, '上游一正文。\n新增功能：必须支持导出。')
  mutate(up2, '上游二正文。\n必须支持批量导入。')
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue: read, agent: agent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  let downItem = intakeStore.getTakeover(A).plan.items.find(item => item.key === down.key)
  assert.deepEqual(downItem.replanBlocked.map(entry => entry.upstreamKey).sort(), [up1.key, up2.key].sort())

  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const slotFor = (ref) => ({ slotId: 'slot-' + ref.number, status: 'granted', spaceId: space.id, issueKey: ref.key })
  const seat1 = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(up1), slot: slotFor(up1) })
  const seat2 = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(up2), slot: slotFor(up2) })
  const appendRound = (seat, id, extra) => executionStore.update(seat.record.id, next => {
    next.deliveries.push({ id, sessionId: null, requestedAt: 't', acceptedAt: 't', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: A.key, revision: 2 }, ...extra })
    next.seats.at(-1).deliveryId = id
  })
  const query = () => executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, executionStore, readIssue: read, agent: agent('查询 acme-org/service-alpha#100 进度'), reference: 'acme-org/service-alpha#100' })
  const blocked = () => intakeStore.getTakeover(A).plan.items.find(item => item.key === down.key).replanBlocked

  // A round that is only accepted (queued) is not a result.
  appendRound(seat1, 'accepted', { status: 'accepted', endSeq: null, endKind: null })
  await query()
  assert.equal(blocked().length, 2)
  // An observed round whose turn failed/aborted is not a result either.
  appendRound(seat1, 'aborted', { endKind: 'aborted' })
  await query()
  assert.equal(blocked().length, 2)

  const digest1 = dependencyContentDigest({ title: issues.get(up1.key).title, body: issues.get(up1.key).body })
  const artifact1 = writeArtifact(repoDir, 'artifacts/api.json', { name: 'api', version: '1.0.0', exports: [], sourceContentDigest: digest1, iterationKey: A.key, requirementRevision: 2 })
  issues.set(up1.key, issueFor(up1, {
    title: '上游一',
    body: issues.get(up1.key).body + '\nHive-Artifact: name=api path=artifacts/api.json digest=sha256:' + artifact1,
    contentDigest: digest1,
    artifactDeclarations: [{ name: 'api', path: 'artifacts/api.json', digest: artifact1, evidence: null, expires: null, error: null }],
  }))
  // A completed round plus a matching artifact clears only the first upstream.
  appendRound(seat1, 'usable-1', {})
  await query()
  assert.deepEqual(blocked().map(entry => entry.upstreamKey), [up2.key], JSON.stringify({ details: intakeStore.getTakeover(A).plan.items.find(item => item.key === down.key).dependencyDetails, deliveries: executionStore.getByIssue(up1.repoKey, up1.number).deliveries }, null, 2))

  const digest2 = dependencyContentDigest({ title: issues.get(up2.key).title, body: issues.get(up2.key).body })
  const artifact2 = writeArtifact(repoDir, 'artifacts/api-2.json', { name: 'api', version: '1.0.0', exports: [], sourceContentDigest: digest2, iterationKey: A.key, requirementRevision: 2 })
  issues.set(up2.key, issueFor(up2, {
    title: '上游二',
    body: issues.get(up2.key).body + '\nHive-Artifact: name=api path=artifacts/api-2.json digest=sha256:' + artifact2,
    contentDigest: digest2,
    artifactDeclarations: [{ name: 'api', path: 'artifacts/api-2.json', digest: artifact2, evidence: null, expires: null, error: null }],
  }))
  appendRound(seat2, 'usable-2', {})
  await query()
  assert.equal(blocked(), undefined)
  fs.rmSync(root, { recursive: true, force: true })
})
