import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, resumePendingExpansion } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'

const NOW = new Date('2026-12-25T12:00:00Z')
const BEFORE = '2026-12-20T10:00:00Z'

function refOf(number) { return parseIssueReference(`acme-org/service-alpha#${number}`) }
function keyOf(ref) { return ref.repoKey + '#' + ref.number }

function spaceOf() {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: null },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo }
}
function registryOf(space) {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1'] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}
function fakeAgent(text) {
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
function issueFor(ref, overrides = {}) {
  return {
    number: ref.number, title: '工单 ' + ref.number, body: '夹具', bodyExcerpt: '夹具', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: `https://${ref.repoKey}/issues/${ref.number}`,
    author: 'fixture', createdAt: BEFORE, updatedAt: '2026-12-21T10:00:00Z', ...overrides,
  }
}
function linked(ref) { return { ...ref, title: '工单 ' + ref.number, state: 'OPEN', createdAt: BEFORE } }

function makeWorld(t, { issues, fullSubs }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ownership-batched-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'intakes.json')
  const space = spaceOf()
  for (const [key, value] of [...issues]) issues.set(key, { ...value, key, repoKey: 'github.com/acme-org/service-alpha' })
  const apply = issue => {
    const full = fullSubs.get(keyOf(issue))
    if (!full) return issue
    const first = full.slice(0, 3).map(linked)
    return { ...issue, subIssues: first, subIssuesTotal: full.length, subIssuesTruncated: full.length > first.length }
  }
  const readers = () => {
    const readIssue = async ({ ref }) => {
      const issue = issues.get(ref.key)
      if (!issue) throw new Error('unexpected read ' + ref.key)
      return apply(issue)
    }
    const readSubIssuesPage = async ({ ref, after, first }) => {
      const all = fullSubs.get(ref.key) ?? []
      const start = after ? Number(after.replace('offset:', '')) : 0
      const slice = all.slice(start, start + first).map(linked)
      return { items: slice, totalCount: all.length, updatedAt: issues.get(ref.key)?.updatedAt ?? BEFORE,
        relationEvents: [], relationHistoryTruncated: false, relationHistoryComplete: true,
        pageInfo: { hasNextPage: start + slice.length < all.length, endCursor: 'offset:' + (start + slice.length) } }
    }
    return { readIssue, readSubIssuesPage }
  }
  const run = async (target, { pageSize = 1, batchSize = 1 } = {}) => {
    const store = openIntakeStore(file)
    return executeTakeover({
      listSpaces: () => [space], workspaceRegistry: registryOf(space), intakeStore: store,
      ...readers(), agent: fakeAgent(`接管 ${target.owner}/${target.repo}#${target.number} 并开工`),
      reference: `${target.owner}/${target.repo}#${target.number}`, expansionBatchSize: batchSize, expansionPageSize: pageSize, now: NOW,
    })
  }
  const resume = async target => {
    const store = openIntakeStore(file)
    return resumePendingExpansion({
      intakeStore: store, listSpaces: () => [space], rootRecord: store.getTakeover(target), ...readers(), now: NOW,
    })
  }
  return { file, run, resume, store: () => openIntakeStore(file) }
}

test('batch continuation never overwrites an adopted child or lets the second main schedule it', async t => {
  const rootA = refOf(3000)
  const rootB = refOf(3100)
  const sharedChild = refOf(3001)
  const ownChildA = refOf(3002)
  const childB1 = refOf(3101)
  const childB2 = refOf(3102)
  const childB3 = refOf(3103)
  const issues = new Map([
    [rootA.key, issueFor(rootA, { title: '主单 A' })],
    [rootB.key, issueFor(rootB, { title: '主单 B' })],
    [sharedChild.key, issueFor(sharedChild)], [ownChildA.key, issueFor(ownChildA)],
    [childB1.key, issueFor(childB1)], [childB2.key, issueFor(childB2)], [childB3.key, issueFor(childB3)],
  ])
  const fullSubs = new Map([
    [rootA.key, [sharedChild, ownChildA]],
    [rootB.key, [sharedChild, childB1, childB2, childB3]],
  ])
  const world = makeWorld(t, { issues, fullSubs })
  // A adopts the shared child first; B later encounters it in a multi-batch expansion.
  const firstMain = await world.run(rootA, { pageSize: 4, batchSize: 10 })
  const before = world.store().getTakeover(sharedChild)
  assert.equal(before.parentKey, rootA.key)
  assert.equal(firstMain.record.plan.items.find(item => item.key === sharedChild.key).included, true)

  const partial = await world.run(rootB, { pageSize: 1, batchSize: 1 })
  assert.equal(partial.plan.truncated, true)
  assert.equal(partial.plan.items.some(item => item.role === 'gap' && item.gapKind === 'pending'), true)
  assert.equal(partial.records.some(record => record.repoKey + '#' + record.number === childB3.key), false)
  const partialShared = partial.plan.items.find(item => item.key === sharedChild.key)
  assert.equal(partialShared.role, 'gap')
  assert.equal(partialShared.included, false)
  assert.equal(partialShared.ownershipConflict.requestedBy, rootB.key)
  assert.equal(partial.records.some(record => record.repoKey + '#' + record.number === sharedChild.key), false)
  assert.deepEqual(world.store().getTakeover(sharedChild), before)

  // Restart and continue the saved checkpoint through the remaining page/batch.
  const resumed = await world.resume(rootB)
  assert.equal(resumed.committed, true)
  assert.equal(resumed.exhausted, true)
  assert.equal(resumed.plan.truncated, false)
  const resumedShared = resumed.plan.items.find(item => item.key === sharedChild.key)
  assert.equal(resumedShared.role, 'gap')
  assert.equal(resumedShared.included, false)
  assert.equal(resumedShared.ownershipConflict.requestedBy, rootB.key)
  assert.deepEqual(world.store().getTakeover(sharedChild), before)
  assert.equal(world.store().listTakeovers().filter(record => record.repoKey + '#' + record.number === sharedChild.key).length, 1)
  const rootBRecord = world.store().getTakeover(rootB)
  assert.equal(rootBRecord.plan.items.some(item => item.key === sharedChild.key && item.included === true), false)
  assert.deepEqual(rootBRecord.plan.items.filter(item => item.role === 'child' && item.included).map(item => item.key).sort(), [childB1.key, childB2.key, childB3.key].sort())

  // The shared child stays only in A's dispatch identity, never B's, even when A is not in the read set.
  const all = world.store().listTakeovers()
  const sharedEntries = collectReadyQueue(all).filter(entry => entry.key === sharedChild.key)
  assert.equal(sharedEntries.length, 1)
  assert.equal(sharedEntries[0].iterationKey, rootA.key)
  const withoutA = all.filter(record => record.repoKey + '#' + record.number !== rootA.key)
  const sharedWithoutA = collectReadyQueue(withoutA).filter(entry => entry.key === sharedChild.key)
  assert.equal(sharedWithoutA.length, 1)
  assert.equal(sharedWithoutA[0].iterationKey, rootA.key)
  assert.notEqual(sharedWithoutA[0].iterationKey, rootB.key)
})
