import test from 'node:test'
import { managerProof } from '../../plugin/dsh-ghost-hive/lib/manager-instruction.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference, readGitHubSubIssuesPage } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { assertCompletePlan } from '../../plugin/dsh-ghost-hive/lib/main-settle.js'
import { openCapacityBackfill } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const NOW = new Date('2026-12-25T12:00:00Z')
const BEFORE = '2026-12-20T10:00:00Z'

function refOf(number) { return parseIssueReference(`acme-org/service-alpha#${number}`) }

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

function storeAt(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-batched-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'intakes.json')
  return { root, file, open: () => openIntakeStore(file) }
}

// A parent's first native page is truncated; fullSubs is the only paged view.
function pagedFixture(t, { root, fullSubs, issues, pageSize, batchSize, failure = () => null, pageVersion = (after, parent) => parent?.updatedAt, relationEvents = (parent) => parent?.relationEvents, historyTruncated = () => false }) {
  const space = spaceOf()
  const state = storeAt(t)
  const apply = issue => {
    const full = fullSubs.get(`github.com/${issue.repoKey ?? 'acme-org/service-alpha'}#${issue.number}`) ?? fullSubs.get(issue.key)
    if (!full) return issue
    const first = full.slice(0, 3).map(linked)
    return { ...issue, subIssues: first, subIssuesTotal: full.length, subIssuesTruncated: full.length > first.length }
  }
  const reads = []
  for (const [key, value] of [...issues]) {
    const full = fullSubs.get(key)
    issues.set(key, apply({ ...value, key, repoKey: 'github.com/acme-org/service-alpha' }))
  }
  const readIssue = async ({ ref }) => {
    reads.push(ref.key)
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return apply(issue)
  }
  const readSubIssuesPage = async ({ ref, after, first }) => {
    const all = fullSubs.get(ref.key) ?? []
    const start = after ? Number(after.replace('offset:', '')) : 0
    const slice = all.slice(start, start + first).map(linked)
    const parent = issues.get(ref.key)
    const truncated = historyTruncated(ref, after, parent) === true
    return { items: slice, totalCount: all.length, updatedAt: pageVersion(after, parent),
      relationEvents: relationEvents(parent) ?? [], relationHistoryTruncated: truncated, relationHistoryComplete: !truncated,
      pageInfo: { hasNextPage: start + slice.length < all.length, endCursor: 'offset:' + (start + slice.length) } }
  }
  const read = async ({ ref }) => {
    const failureResult = failure(ref, reads)
    if (failureResult) throw failureResult
    return readIssue({ ref })
  }
  return {
    space, state, issues, reads, read, readIssue, readSubIssuesPage,
    takeover: ({ store = openIntakeStore(state.file), now = NOW } = {}) => executeTakeover({
      listSpaces: () => [space], workspaceRegistry: registryOf(space), intakeStore: store,
      readIssue: read, readSubIssuesPage, agent: fakeAgent(`接管 acme-org/service-alpha#${root.number} 并开工`),
      reference: `acme-org/service-alpha#${root.number}`, expansionBatchSize: batchSize, expansionPageSize: pageSize, now,
    }),
  }
}

test('repeated takeover cannot recreate cancelled scope during the first resumed read', async t => {
  const root = refOf(2000)
  const leaves = [refOf(2001), refOf(2002)]
  const store = openIntakeStore(storeAt(t).file)
  let phase = 0
  const fixture = pagedFixture(t, { root, fullSubs: new Map([[root.key, leaves]]),
    issues: new Map([root, ...leaves].map(ref => [ref.key, issueFor(ref)])), pageSize: 2, batchSize: 2,
    failure: ref => {
      if (ref.key !== leaves[1].key) return null
      if (phase++ === 0) return Object.assign(new Error('API rate limit exceeded'), { transientFailure: true })
      store.adjustScope({ space: fixture.space, rootRef: root, sessionId: 'session-main-1', changes: [{ action: 'cancel', ref: leaves[0] }] })
      return null
    } })
  assert.equal((await fixture.takeover({ store })).plan.truncated, true)
  await assert.rejects(fixture.takeover({ store }), { code: 'EXPANSION_SUPERSEDED' })
  assert.equal(store.getTakeover(root).plan.expansionCheckpoint, undefined)
  assert.equal(store.getTakeover(root).plan.items.find(item => item.key === leaves[0].key).cancelled, true)
})

test('118 subordinates and 108 native dependencies expand through bounded batches and multi-page parents', async t => {
  const root = refOf(1000)
  const summaries = Array.from({ length: 9 }, (_, index) => refOf(1001 + index))
  const leaves = Array.from({ length: 109 }, (_, index) => refOf(2001 + index))
  const issues = new Map([[root.key, issueFor(root)]])
  const fullSubs = new Map([[root.key, summaries]])
  let offset = 0
  for (let index = 0; index < summaries.length; index++) {
    const summary = summaries[index]
    const count = index === 0 ? 13 : 12
    const children = leaves.slice(offset, offset + count)
    offset += count
    issues.set(summary.key, issueFor(summary, { title: '汇总 ' + summary.number }))
    fullSubs.set(summary.key, children)
  }
  assert.equal(offset, 109)
  for (let index = 0; index < leaves.length; index++) {
    const leaf = leaves[index]
    const blockedBy = []
    if (index >= 73) {
      const slot = index - 73
      for (let shift = 0; shift < 3; shift++) {
        const upstream = leaves[(slot * 2 + shift) % 72]
        blockedBy.push(linked(upstream))
      }
    }
    issues.set(leaf.key, issueFor(leaf, { blockedBy, blockedByTotal: blockedBy.length, blockedByTruncated: false }))
  }
  const fixture = pagedFixture(t, { root, fullSubs, issues, pageSize: 4, batchSize: 25 })
  const result = await fixture.takeover()
  const plan = result.plan
  assert.equal(plan.truncated, false)
  assert.equal(plan.items.filter(item => item.role === 'summary').length, 9)
  assert.equal(plan.items[0].role, 'root')
  assert.equal(plan.items[0].summary, true)
  assert.equal(plan.items.filter(item => item.role === 'child').length, 109)
  assert.equal(plan.items.filter(item => ['child', 'summary'].includes(item.role) && item.included).length, 118)
  assert.equal(plan.items.filter(item => item.role === 'child').reduce((sum, item) => sum + item.dependencies.length, 0), 108)
  assert.equal(plan.expansionAudit.batchSize, 25)
  assert.ok(plan.expansionAudit.batches >= 5, 'large expansion must commit across multiple batches')
  assert.equal(plan.expansionAudit.discovered, 119)
  assert.equal(plan.expansionAudit.verified, 118)
  assert.equal(plan.expansionAudit.pending, 0)
  assert.equal(plan.expansionCheckpoint, undefined)
  assert.equal(result.record.plan.items.some(item => item.role === 'summary' && item.queue.ready), false)
  const ready = collectReadyQueue(result.intakes ?? openIntakeStore(fixture.state.file).listTakeovers())
  assert.equal(ready.length, 73)
  assert.equal(new Set(ready.map(item => item.key)).size, ready.length)
  assert.equal(ready.some(item => item.key === root.key), false)
  assert.doesNotThrow(() => assertCompletePlan(result.record))
})

test('rate limit pauses only one read; reopening the persisted store resumes without duplicate dispatch', async t => {
  const root = refOf(1100)
  const leaves = Array.from({ length: 5 }, (_, index) => refOf(1101 + index))
  const issues = new Map([[root.key, issueFor(root)]])
  for (const leaf of leaves) issues.set(leaf.key, issueFor(leaf))
  const fullSubs = new Map([[root.key, leaves]])
  let throttled = true
  let attempts = 0
  const fixture = pagedFixture(t, {
    root, fullSubs, issues, pageSize: 2, batchSize: 2,
    failure: ref => {
      if (ref.key !== leaves[2].key || !throttled) return null
      attempts += 1
      if (attempts > 0) { throttled = false; return Object.assign(new Error('API rate limit exceeded'), { transientFailure: true }) }
      return null
    },
  })
  const first = await fixture.takeover({ store: openIntakeStore(fixture.state.file), now: NOW })
  assert.equal(first.plan.truncated, true)
  assert.equal(first.plan.expansionAudit.discovered, 6)
  assert.equal(first.plan.expansionAudit.verified, 4)
  assert.ok(first.plan.expansionAudit.pending >= 1)
  const firstReady = collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers()).map(item => item.key).sort()
  assert.deepEqual(firstReady, [leaves[0].key, leaves[1].key, leaves[3].key, leaves[4].key].sort())
  assert.equal(first.plan.items.find(item => item.key === leaves[2].key).gapKind, 'pending')

  // A fresh store instance is a process restart: only persisted JSON and the
  // interrupted checkpoint can carry progress into the continuation.
  const restartedStore = openIntakeStore(fixture.state.file)
  const second = await fixture.takeover({ store: restartedStore, now: NOW })
  assert.equal(second.plan.truncated, false)
  assert.equal(second.plan.items.filter(item => item.role === 'child' && item.included).length, 5)
  assert.equal(second.plan.expansionAudit.verified, 5)
  assert.equal(second.plan.expansionAudit.pending, 0)
  assert.ok(second.plan.expansionAudit.batches > first.plan.expansionAudit.batches)
  assert.equal(second.record.plan.items.filter(item => item.role === 'child').length, 5)
  const records = restartedStore.listTakeovers()
  const keys = records.flatMap(record => record.plan?.items?.map(item => item.key).filter(key => key === `github.com/acme-org/service-alpha#${record.number}`) ?? [])
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(records.length, 6)
  const ready = collectReadyQueue(records).map(item => item.key)
  assert.equal(ready.length, 5)
  assert.equal(new Set(ready).size, 5)
  assert.doesNotThrow(() => assertCompletePlan(second.record))
  // The first verified four remain one scheduler-visible seat each; continuation
  // adds only the formerly deferred leaf and never duplicates an intake key.
  assert.equal(records.filter(record => record.repoKey === root.repoKey && record.number === root.number).length, 1)
})

test('createdAt alone never authorizes a late-read ticket; trusted relation evidence separates external and unknown', async t => {
  const root = refOf(1200)
  const anchors = [refOf(1220), refOf(1221), refOf(1222)]
  const external = refOf(1204)
  const lateOld = refOf(1205)
  const unknown = refOf(1206)
  const independent = refOf(1207)
  const order = [...anchors, external, lateOld, unknown, independent]
  const issues = new Map([[root.key, issueFor(root, {
    relationEvents: [
      { type: 'added', createdAt: '2026-12-25T12:05:00Z', subIssue: external },
      { type: 'added', createdAt: '2026-12-20T09:00:00Z', subIssue: lateOld },
      { type: 'added', createdAt: '2026-12-20T09:00:00Z', subIssue: independent },
    ],
  })]])
  for (const ref of order) issues.set(ref.key, issueFor(ref, { createdAt: BEFORE }))
  const fullSubs = new Map([[root.key, order]])
  const fixture = pagedFixture(t, { root, fullSubs, issues, pageSize: 2, batchSize: 2,
    pageVersion: (after) => after && Number(after.slice(7)) >= 4 ? '2026-12-25T12:06:00Z' : issues.get(root.key).updatedAt })
  const result = await fixture.takeover()
  const plan = result.plan
  assert.equal(plan.truncated, true)
  assert.equal(plan.items.some(item => item.key === external.key && item.included), false)
  assert.equal(plan.external.length, 1)
  assert.equal(plan.external[0].key, external.key)
  assert.equal(plan.external[0].authorized, false)
  assert.equal(plan.external[0].authorizationSource, 'trusted-relation-added-after-baseline')
  assert.match(plan.expansionAudit.external[0].authorizationSource, /after-baseline/)
  const late = plan.items.find(item => item.key === lateOld.key)
  assert.equal(late.included, true)
  assert.equal(late.authorization.source, 'trusted-relation-added-at')
  assert.equal(late.authorization.relationAddedAt, '2026-12-20T09:00:00Z')
  const unknownGap = plan.items.find(item => item.key === unknown.key)
  assert.equal(unknownGap.role, 'gap')
  assert.equal(unknownGap.authorizationSource, 'unknown-evidence')
  assert.match(unknownGap.reason, /待核实/)
  const ready = collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers()).map(item => item.key).sort()
  assert.deepEqual(ready, [lateOld.key, independent.key, ...anchors.map(item => item.key)].sort())
  assert.equal(ready.includes(external.key), false)
  assert.equal(ready.includes(unknown.key), false)
  assert.throws(() => assertCompletePlan(result.record), error => error.code === 'PLAN_INCOMPLETE')
})

test('ten completed prerequisites are followed by evidence rather than a fixed depth ceiling', async t => {
  const root = refOf(1300)
  const leaf = refOf(1301)
  const chain = Array.from({ length: 10 }, (_, index) => refOf(1400 + index))
  const issues = new Map([[root.key, issueFor(root, { subIssues: [{ ...leaf, createdAt: BEFORE, title: '最终执行项', state: 'OPEN' }] })]])
  issues.set(leaf.key, issueFor(leaf, { blockedBy: [{ ...chain[0], state: 'CLOSED' }], blockedByTotal: 1 }))
  for (let index = 0; index < chain.length; index++) {
    const next = chain[index + 1]
    issues.set(chain[index].key, issueFor(chain[index], {
      state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-21T00:00:00Z',
      blockedBy: next ? [{ ...next, state: 'CLOSED' }] : [], blockedByTotal: next ? 1 : 0,
      body: '## 验收标准\n- [x] 已交付；前置逐项核验',
    }))
  }
  const fixture = pagedFixture(t, { root, fullSubs: new Map(), issues, pageSize: 20, batchSize: 1 })
  const result = await fixture.takeover()
  assert.equal(result.plan.truncated, false)
  const item = result.plan.items.find(entry => entry.key === leaf.key)
  assert.equal(item.executableScope, 'ready', JSON.stringify(item.dependencyDetails, null, 2))
  assert.equal(item.dependencyDetails[0].status, 'ready')
  const ready = collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers()).map(entry => entry.key)
  assert.deepEqual(ready, [leaf.key])
})

test('native cross-batch dependency releases downstream once after real completion; reading alone never counts', async t => {
  const root = refOf(1500)
  const upstream = refOf(1501)
  const downstream = refOf(1502)
  const independent = refOf(1503)
  const issues = new Map([[root.key, issueFor(root)]])
  issues.set(upstream.key, issueFor(upstream))
  issues.set(downstream.key, issueFor(downstream, { blockedBy: [{ ...upstream, state: 'OPEN' }], blockedByTotal: 1 }))
  issues.set(independent.key, issueFor(independent))
  let throttle = true
  const fixture = pagedFixture(t, {
    root, fullSubs: new Map([[root.key, [upstream, independent, downstream]]]), issues, pageSize: 2, batchSize: 1,
    failure: ref => {
      if (ref.key !== downstream.key || !throttle) return null
      throttle = false
      return Object.assign(new Error('API rate limit exceeded'), { transientFailure: true })
    },
  })
  const first = await fixture.takeover()
  assert.equal(first.plan.truncated, true)
  assert.equal(first.plan.items.find(entry => entry.key === upstream.key).executableScope, 'ready')
  assert.equal(first.plan.items.find(entry => entry.key === independent.key).executableScope, 'ready')
  assert.equal(first.plan.items.find(entry => entry.key === downstream.key).gapKind, 'pending')
  const resumed = await fixture.takeover({ store: openIntakeStore(fixture.state.file) })
  assert.equal(resumed.plan.truncated, false)
  const resumedPlan = resumed.record.plan
  const before = resumedPlan.items.find(entry => entry.key === downstream.key)
  assert.equal(before.dependencies.includes(upstream.key), true)
  assert.equal(before.executableScope, 'takeover-blocked')
  assert.equal(collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers()).some(entry => entry.key === downstream.key), false)

  // Reading the whole expansion is not completion: the real upstream issue must close COMPLETED.
  issues.set(upstream.key, issueFor(upstream, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-24T00:00:00Z' }))
  const store = openIntakeStore(fixture.state.file)
  await executeProgressQuery({
    listSpaces: () => [fixture.space], workspaceRegistry: registryOf(fixture.space), intakeStore: store,
    readIssue: async ({ ref }) => {
      const issue = issues.get(ref.key)
      if (!issue) throw new Error('unexpected read ' + ref.key)
      return issue
    },
    agent: fakeAgent('查询 acme-org/service-alpha#1500 进度'), reference: 'acme-org/service-alpha#1500',
  })
  const released = store.getTakeover(root).plan.items.find(entry => entry.key === downstream.key)
  assert.equal(released.executableScope, 'ready')
  assert.equal(released.queue.ready, true)
  const ready = collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers())
  assert.equal(ready.filter(entry => entry.key === downstream.key).length, 1)

  const dispatched = []
  const scheduler = openCapacityBackfill({
    intakeStore: store, executionStore: { list: () => [], getByIssue: () => null }, capacity: 10,
    dispatch: async ({ entry }) => { dispatched.push(entry.key); return { sessionId: null, seats: [] } },
  })
  await scheduler.tick()
  assert.equal(dispatched.filter(key => key === downstream.key).length, 1)
  await executeProgressQuery({
    listSpaces: () => [fixture.space], workspaceRegistry: registryOf(fixture.space), intakeStore: store,
    readIssue: async ({ ref }) => issues.get(ref.key), agent: fakeAgent('再次查询 acme-org/service-alpha#1500 进度'),
    reference: 'acme-org/service-alpha#1500',
  })
  assert.equal(collectReadyQueue(openIntakeStore(fixture.state.file).listTakeovers()).filter(entry => entry.key === downstream.key).length, 1)
  assert.equal(store.getTakeover(root).plan.items.find(entry => entry.key === downstream.key).requirementRevision, 1)
})
test('same-count replacement is not authorized by old createdAt; stable baseline version authorizes original late reads', async t => {
  for (const scenario of ['stable-original', 'same-count-replaced', 'added-after-page']) {
    const root = refOf(1500)
    const anchors = [refOf(1501), refOf(1502), refOf(1503)]
    const original = refOf(1504)
    const replacement = refOf(1505)
    const order = [...anchors, original]
    const issues = new Map([[root.key, issueFor(root)]])
    for (const ref of [...anchors, original, replacement]) issues.set(ref.key, issueFor(ref, { createdAt: BEFORE }))
    const full = [...order]
    const fixture = pagedFixture(t, { root, fullSubs: new Map([[root.key, full]]), issues, pageSize: 2, batchSize: 2,
      pageVersion: (after) => scenario === 'stable-original' || !after ? issues.get(root.key).updatedAt : '2026-12-25T12:30:00Z',
      relationEvents: (parent) => scenario === 'added-after-page' && parent?.subIssues?.length ? [
        { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-25T12:20:00Z', subIssue: replacement }] : [] })
    const originalPage = fixture.readSubIssuesPage
    fixture.readPage = undefined
    let mutated = false
    const readSubIssuesPage = async args => {
      if (args.after && !mutated) {
        mutated = true
        if (scenario === 'same-count-replaced') full[3] = replacement
        if (scenario === 'added-after-page') full.push(replacement)
      }
      return originalPage(args)
    }
    const takeover = await executeTakeover({ listSpaces: () => [fixture.space], workspaceRegistry: registryOf(fixture.space),
      intakeStore: openIntakeStore(fixture.state.file), readIssue: fixture.read, readSubIssuesPage,
      agent: fakeAgent('接管 acme-org/service-alpha#1500 并开工'), reference: 'acme-org/service-alpha#1500',
      expansionBatchSize: 2, expansionPageSize: 2, now: NOW })
    const plan = takeover.plan
    if (scenario === 'stable-original') {
      const item = plan.items.find(entry => entry.key === original.key)
      assert.equal(item.included, true)
      assert.equal(item.authorization.source, 'original-listing-version-consistent-with-baseline')
      assert.equal(plan.truncated, false)
    } else if (scenario === 'same-count-replaced') {
      assert.equal(plan.items.some(item => item.key === replacement.key && item.included), false)
      const gap = plan.items.find(item => item.key === replacement.key)
      assert.equal(gap.role, 'gap')
      assert.equal(gap.authorizationSource, 'unknown-evidence')
      assert.equal(plan.truncated, true)
    } else {
      const external = plan.external.find(item => item.key === replacement.key)
      assert.equal(external.authorized, false)
      assert.match(external.authorizationSource, /trusted-relation-added-after-baseline|trusted-relation-added/)
      assert.equal(plan.items.some(item => item.key === replacement.key && item.included), false)
    }
  }
})

test('capacity recovery auto-resumes throttled expansion, dispatches confirmed leaves first, and never resurrects cancelled scope', async t => {
  for (const cancelled of [false, true]) {
    const root = refOf(1600)
    const leaves = Array.from({ length: 5 }, (_, index) => refOf(1601 + index))
    const issues = new Map([[root.key, issueFor(root)]])
    for (const leaf of leaves) issues.set(leaf.key, issueFor(leaf))
    let attempts = 0
    const fixture = pagedFixture(t, { root, fullSubs: new Map([[root.key, leaves]]), issues, pageSize: 2, batchSize: 2,
      failure: ref => {
        if (ref.key !== leaves[2].key || attempts >= 2) return null
        attempts += 1
        return Object.assign(new Error('API rate limit exceeded'), { transientFailure: true })
      } })
    const first = await fixture.takeover({ store: openIntakeStore(fixture.state.file), now: NOW })
    assert.equal(first.plan.truncated, true)
    assert.equal(first.plan.expansionAudit.discovered, 6)
    if (cancelled) {
      const store = openIntakeStore(fixture.state.file)
      store.adjustScope({ space: fixture.space, rootRef: root, sessionId: 'session-main-1', changes: [{ action: 'cancel', ref: leaves[0] }] })
      assert.equal(store.getTakeover(root).plan.expansionCheckpoint, undefined)
    }
    const readsAfterCancel = fixture.reads.length
    const executionStore = openExecutionStore(path.join(fixture.state.root, 'executions.json'))
    const dispatched = []
    let confirmedBeforeComplete = false
    const { capacityService } = createCapacityService({}, { intakeStore: openIntakeStore(fixture.state.file), executionStore, store: { listSpaces: () => [fixture.space] } }, {
      capacity: 10, capacityResolveSpace: () => ({ ...fixture.space }),
      capacityReadIssue: fixture.read, capacityExpansionReadIssue: fixture.read,
      capacityExpansionReadPage: fixture.readSubIssuesPage, capacityExpansionRetryMs: 5, capacityNow: () => NOW,
      capacityDispatchOverride: async ({ intake, slot, deliveryId }) => {
        dispatched.push(intake.number)
        if (openIntakeStore(fixture.state.file).getTakeover(root).plan.truncated) confirmedBeforeComplete = true
        const { record } = executionStore.acquireSeat({ space: fixture.space, intake, slot })
        executionStore.update(record.id, next => { next.deliveries.push({ id: deliveryId, sessionId: null, status: 'accepted' }); next.seats.at(-1).deliveryId = deliveryId })
        return { sessionId: null, seats: executionStore.getById(record.id).seats }
      },
    })
    await capacityService.recoverOnStartup()
    const expected = (cancelled ? [leaves[1], leaves[3], leaves[4]] : leaves).map(ref => ref.number).sort()
    const deadline = Date.now() + 2000
    while (dispatched.length < expected.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual([...dispatched].sort((a, b) => a - b), expected)
    assert.equal(new Set(dispatched).size, dispatched.length)
    if (!cancelled) {
      assert.equal(confirmedBeforeComplete, true, 'confirmed independent leaves must dispatch before the full scope completes')
      const done = openIntakeStore(fixture.state.file).getTakeover(root)
      const resumed = openIntakeStore(fixture.state.file).getTakeover(leaves[2])
      assert.deepEqual(resumed.startIntent.source, { userSeq: 2, turnSeq: 1, turn: 1,
        intentProof: managerProof(`接管 acme-org/service-alpha#${root.number} 并开工`, root.key) })
      assert.equal(resumed.startIntent.sessionId, 'session-main-1')
      assert.equal(done.startIntent.requested, false)
      assert.equal(done.plan.truncated, false)
      assert.equal(done.plan.items.filter(item => item.role === 'child' && item.included).length, 5)
    } else {
      assert.equal(dispatched.includes(leaves[2].number), false)
      assert.equal(dispatched.includes(leaves[0].number), false)
      assert.equal(fixture.reads.length, readsAfterCancel, 'a cleared checkpoint must not resume reads')
      assert.equal(dispatched.includes(leaves[4].number), true)
    }
  }
})




test('relationship history merges removal/re-add regardless of event order and refuses truncated history', async t => {
  // Focused state scenarios are exercised through the same paged expansion path:
  // only trusted relationship history or version consistency may authorize a late item.
  for (const scenario of ['remove-after-add', 'reverse-readd', 'valid-readd', 'late-readd', 'truncated-old-added']) {
    const root = refOf(1600)
    const anchors = [refOf(1601), refOf(1602), refOf(1603)]
    const target = refOf(1604)
    const all = [...anchors, target]
    const issues = new Map([[root.key, issueFor(root)]])
    for (const ref of all) issues.set(ref.key, issueFor(ref, { createdAt: BEFORE }))
    let events
    if (scenario === 'remove-after-add') events = [
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-20T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_REMOVED_EVENT', createdAt: '2026-12-24T09:00:00Z', subIssue: target },
    ]
    if (scenario === 'valid-readd') events = [
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-19T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_REMOVED_EVENT', createdAt: '2026-12-21T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-22T09:00:00Z', subIssue: target },
    ]
    if (scenario === 'reverse-readd') events = [
      { type: 'SUB_ISSUE_REMOVED_EVENT', createdAt: '2026-12-21T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-22T09:00:00Z', subIssue: target },
    ]
    if (scenario === 'late-readd') events = [
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-19T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_REMOVED_EVENT', createdAt: '2026-12-21T09:00:00Z', subIssue: target },
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-26T09:00:00Z', subIssue: target },
    ]
    if (scenario === 'truncated-old-added') events = [
      { type: 'SUB_ISSUE_ADDED_EVENT', createdAt: '2026-12-20T09:00:00Z', subIssue: target },
    ]
    issues.get(root.key).relationEvents = events
    const fixture = pagedFixture(t, {
      root, fullSubs: new Map([[root.key, all]]), issues, pageSize: 2, batchSize: 2,
      pageVersion: (after) => after ? '2026-12-25T12:30:00Z' : issues.get(root.key).updatedAt,
      historyTruncated: () => scenario === 'truncated-old-added',
    })
    const result = await fixture.takeover()
    const item = result.plan.items.find(entry => entry.key === target.key)
    if (scenario === 'valid-readd' || scenario === 'reverse-readd') {
      assert.equal(item.included, true, scenario)
      assert.equal(item.authorization.source, 'trusted-relation-added-at', scenario)
    } else if (scenario === 'late-readd') {
      assert.equal(item, undefined)
      assert.equal(result.plan.external.some(entry => entry.key === target.key && entry.relationAddedAt === '2026-12-26T09:00:00Z'), true)
    } else {
      assert.equal(item.role, 'gap', scenario)
      assert.equal(item.included, false, scenario)
      assert.equal(item.authorizationSource, 'unknown-evidence', scenario)
      assert.equal(result.plan.truncated, true, scenario)
    }
    if (scenario === 'truncated-old-added') {
      assert.ok(result.plan.items.some(entry => entry.key === 'truncated:' + root.key + ':relationHistory'))
    }
  }
})

test('GitHub reader uses union fragments and follows relationship-history pages without trusting a prefix', async t => {
  const ref = refOf(184)
  const fullTimeline = (nodes, next, cursor) => ({
    data: { repository: { issue: { number: 184, updatedAt: BEFORE,
      subIssues: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: 'sub-end' },
        nodes: [{ number: 185, title: 'a', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/185', createdAt: BEFORE }] },
      timelineItems: { pageInfo: { hasNextPage: next, endCursor: cursor }, nodes } } } },
  })
  const calls = []
  const exec = async (_file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    const query = args.find(value => value.startsWith('query='))
    const after = args.find(value => value.startsWith('after='))
    calls.push({ query, after })
    assert.equal(/nodes\{__typename\s+createdAt/.test(query), false)
    assert.match(query, /on SubIssueAddedEvent\{createdAt/)
    if (query.includes('subIssues(first:')) {
      return { code: 0, stdout: JSON.stringify(fullTimeline([
        { __typename: 'SubIssueAddedEvent', createdAt: '2026-12-20T09:00:00Z', subIssue: { number: 1104, url: 'https://github.com/acme-org/service-alpha/issues/1104' } },
      ], true, 'history-1')) }
    }
    assert.equal(after, 'after=history-1')
    return { code: 0, stdout: JSON.stringify(fullTimeline([
      { __typename: 'SubIssueRemovedEvent', createdAt: '2026-12-21T09:00:00Z', subIssue: { number: 1104, url: 'https://github.com/acme-org/service-alpha/issues/1104' } },
      { __typename: 'SubIssueAddedEvent', createdAt: '2026-12-22T09:00:00Z', subIssue: { number: 1104, url: 'https://github.com/acme-org/service-alpha/issues/1104' } },
    ], false, 'history-2')) }
  }
  const page = await readGitHubSubIssuesPage({ exec, repoPath: '/repo', ref, first: 2, env: {}, ghPath: 'gh' })
  assert.equal(page.relationHistoryComplete, true)
  assert.equal(page.relationHistoryTruncated, false)
  assert.deepEqual(page.relationEvents.map(event => event.type), ['added', 'removed', 'added'])
  assert.equal(calls.filter(call => call.query.includes('timelineItems')).length >= 2, true)

  const failedExec = async (_file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    const query = args.find(value => value.startsWith('query='))
    if (query.includes('subIssues(first:')) return exec(_file, args)
    return { code: 0, stdout: '{"errors":[{"message":"rate limited"}]}' }
  }
  const partial = await readGitHubSubIssuesPage({ exec: failedExec, repoPath: '/repo', ref, first: 2, env: {}, ghPath: 'gh' })
  assert.equal(partial.relationHistoryComplete, false)
  assert.equal(partial.relationHistoryTruncated, true)
  assert.equal(partial.items.length, 1)
})
