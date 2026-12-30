import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeResourceId,
  openExclusiveResourceStore,
  ExclusiveResourceError,
} from '../../plugin/dsh-ghost-hive/lib/exclusive-resources.js'
import { heldFromExecutions, planCapacity } from '../../plugin/dsh-ghost-hive/lib/capacity.js'
import { planResume } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'

function tmpDir(prefix = 'dsh-hive-res-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSpace(id, name = id) {
  return { id, name, repo: { host: 'github.com', owner: 'acme', repo: id, repoKey: 'github.com/acme/' + id } }
}

function takeOver(intakeStore, space, number, title = '真机测试') {
  const ref = parseIssueReference('acme/' + space.repo.repo + '#' + number)
  const outcome = intakeStore.takeOver({
    space,
    ref,
    issue: { url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 完成真机验证\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-' + space.id,
    startRequested: true,
    queue: { ready: true, blockers: [] },
  })
  return outcome.record ?? outcome
}

function heldExecution(executionStore, space, intake, sessionId, deliveryId = 'd-1') {
  const { record } = executionStore.acquireSeat({
    space,
    intake,
    slot: { slotId: 'slot-' + intake.repoKey + '#' + intake.number, status: 'granted', issueKey: intake.repoKey + '#' + intake.number, spaceId: space.id, resources: [] },
  })
  return executionStore.update(record.id, draft => {
    draft.sessionId = sessionId
    draft.originalSessionId = sessionId
    draft.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
    draft.worktreePath = '/tmp/wt-' + sessionId
    draft.branch = 'feat/' + sessionId
    draft.baseCommit = 'abc123'
    draft.status = 'active'
    draft.deliveries = [{ id: deliveryId, sessionId, status: 'observed', endKind: null, requestedAt: '2026-12-29T00:00:00Z' }]
  })
}

test('normalizeResourceId creates stable cross-space host identifiers and rejects invalid values', () => {
  assert.equal(normalizeResourceId('  Android:EMULATOR-5554  '), 'android:EMULATOR-5554')
  assert.equal(normalizeResourceId('IOS:00008110-0012'), 'ios:00008110-0012')
  assert.equal(normalizeResourceId('phone-a'), 'phone-a')
  assert.throws(() => normalizeResourceId(''), err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID')
  assert.throws(() => normalizeResourceId('   '), err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID')
  assert.throws(() => normalizeResourceId('bad\nid'), err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID')
  assert.throws(() => normalizeResourceId(null), err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID')
})

test('same phone across two spaces serializes; independent phone runs in parallel; release preserves app data', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  const a = store.request({
    resourceId: 'Android:RF8M123',
    spaceId: 'space-a',
    issueKey: 'github.com/acme/app-a#1',
    sessionId: 'sess-a',
    reason: '登录回归',
  })
  assert.equal(a.status, 'held')
  assert.equal(a.resourceId, 'android:RF8M123')
  assert.equal(a.preserveData, true)
  assert.deepEqual(a.entry.resourceIds, ['android:RF8M123'])
  assert.equal(a.entry.holdState, 'active')

  // Space B requests the exact same phone (different casing in scheme prefix) -> waits, does not overlap.
  const b = store.request({
    resourceId: 'android:RF8M123',
    spaceId: 'space-b',
    issueKey: 'github.com/acme/app-b#2',
    sessionId: 'sess-b',
    reason: '支付验证',
  })
  assert.equal(b.status, 'waiting')
  assert.equal(b.position, 1)
  assert.equal(b.holder.spaceId, 'space-a')
  assert.equal(b.holder.issueKey, 'github.com/acme/app-a#1')
  assert.equal(store.isSessionWaitingOnly('sess-b'), true)
  assert.equal(store.isSessionWaitingOnly('sess-a'), false)

  // Space B requests a different phone -> granted immediately in parallel!
  const c = store.request({
    resourceId: 'ios:00008110-ABCD',
    spaceId: 'space-b',
    issueKey: 'github.com/acme/app-b#3',
    sessionId: 'sess-c',
  })
  assert.equal(c.status, 'held')
  assert.equal(c.resourceId, 'ios:00008110-ABCD')

  // Duplicate request by same holder is idempotent.
  const aDup = store.request({
    resourceId: 'android:RF8M123',
    spaceId: 'space-a',
    issueKey: 'github.com/acme/app-a#1',
    sessionId: 'sess-a',
  })
  assert.equal(aDup.status, 'held')
  assert.equal(aDup.duplicate, true)
  assert.equal(aDup.requestId, a.requestId)

  // Cross-space release by space B is rejected.
  assert.throws(() => store.release({
    resourceId: 'android:RF8M123',
    spaceId: 'space-b',
    sessionId: 'sess-b',
    issueKey: 'github.com/acme/app-b#2',
  }), err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_RELEASE_FORBIDDEN')

  // Holder releases: preserves app data by default, does NOT auto-preempt anyone, ready for backfill.
  const released = store.release({
    resourceId: 'android:RF8M123',
    spaceId: 'space-a',
    sessionId: 'sess-a',
    issueKey: 'github.com/acme/app-a#1',
  })
  assert.equal(released.released, true)
  assert.equal(released.preserveData, true)
  assert.equal(released.appDataAction, 'preserve')

  // Explicit backfill grants B now that A released.
  const bf = store.backfill({ canGrant: () => ({ allowed: true }) })
  assert.equal(bf.granted.length, 1)
  assert.equal(bf.granted[0].requestId, b.requestId)
  assert.equal(bf.granted[0].spaceId, 'space-b')
  assert.equal(bf.granted[0].status, 'held')
  assert.equal(store.isSessionWaitingOnly('sess-b'), false)

  // Query reflects current holder and empty queue, plus independent device C still held.
  const q = store.query({ resourceId: 'android:RF8M123' })
  assert.equal(q.resources.length, 1)
  assert.equal(q.resources[0].holder.sessionId, 'sess-b')
  assert.deepEqual(q.resources[0].queue, [])
  assert.equal(store.query({}).resources.length, 2)
})

test('explicit priority and order beat ordinary requests, ordinary requests queue FIFO across spaces', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  const holder = store.request({ resourceId: 'phone-1', spaceId: 's0', issueKey: 'github.com/acme/r0#1', sessionId: 'h0' })
  assert.equal(holder.status, 'held')

  const normal1 = store.request({ resourceId: 'phone-1', spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'w1' })
  const normal2 = store.request({ resourceId: 'phone-1', spaceId: 's2', issueKey: 'github.com/acme/r2#2', sessionId: 'w2' })
  const ordered2 = store.request({ resourceId: 'phone-1', spaceId: 's3', issueKey: 'github.com/acme/r3#3', sessionId: 'w3', explicitOrder: 2 })
  const ordered1 = store.request({ resourceId: 'phone-1', spaceId: 's4', issueKey: 'github.com/acme/r4#4', sessionId: 'w4', explicitOrder: 1 })
  const urgent = store.request({ resourceId: 'phone-1', spaceId: 's5', issueKey: 'github.com/acme/r5#5', sessionId: 'w5', priority: 10 })

  const q = store.query({ resourceId: 'phone-1' }).resources[0].queue.map(item => item.sessionId)
  assert.deepEqual(q, ['w5', 'w4', 'w3', 'w1', 'w2'])
  assert.ok(normal1.requestId && normal2.requestId && ordered1.requestId && ordered2.requestId && urgent.requestId)

  // Reopen from disk and verify durable order and sequence survive restart without auto-waking.
  const reopened = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const q2 = reopened.query({ resourceId: 'phone-1' }).resources[0].queue.map(item => item.sessionId)
  assert.deepEqual(q2, ['w5', 'w4', 'w3', 'w1', 'w2'])
})

test('backfill skips paused/unauthorized waiters, stops on capacity limit, and never drops data', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  store.request({ resourceId: 'phone-1', spaceId: 's0', issueKey: 'github.com/acme/r0#1', sessionId: 'h0' })
  const wPaused = store.request({ resourceId: 'phone-1', spaceId: 's-paused', issueKey: 'github.com/acme/p#1', sessionId: 'wp', priority: 5 })
  const wUnauth = store.request({ resourceId: 'phone-1', spaceId: 's-unauth', issueKey: 'github.com/acme/u#1', sessionId: 'wu', priority: 3 })
  const wOk = store.request({ resourceId: 'phone-1', spaceId: 's-ok', issueKey: 'github.com/acme/ok#1', sessionId: 'wo' })
  const wLate = store.request({ resourceId: 'phone-1', spaceId: 's-late', issueKey: 'github.com/acme/l#1', sessionId: 'wl' })
  store.release({ resourceId: 'phone-1', spaceId: 's0', sessionId: 'h0', issueKey: 'github.com/acme/r0#1' })

  // Capacity full blocks grant without skipping ahead.
  const blockedCap = store.backfill({
    canGrant: () => ({ allowed: false, reason: 'waiting-capacity', blocking: true }),
  })
  assert.equal(blockedCap.granted.length, 0)
  assert.equal(store.query({ resourceId: 'phone-1' }).resources[0].queue[0].requestId, wPaused.requestId)
  assert.equal(store.query({ resourceId: 'phone-1' }).resources[0].queue[0].lastSkipReason, 'waiting-capacity')

  // When capacity opens, paused and unauthorized waiters are skipped; wOk wins over wLate!
  const bf = store.backfill({
    canGrant: entry => {
      if (entry.spaceId === 's-paused') return { allowed: false, reason: 'space-paused', blocking: false }
      if (entry.spaceId === 's-unauth') return { allowed: false, reason: 'unauthorized', blocking: false }
      return { allowed: true }
    },
  })
  assert.equal(bf.granted.length, 1)
  assert.equal(bf.granted[0].requestId, wOk.requestId)
  assert.equal(bf.skipped.some(s => s.requestId === wPaused.requestId && s.reason === 'space-paused'), true)
  assert.equal(bf.skipped.some(s => s.requestId === wUnauth.requestId && s.reason === 'unauthorized'), true)
  assert.equal(wLate.status, 'waiting')
})

test('waiting for a resource does not occupy an execution slot, and resolved wait resumes via planResume', () => {
  const dir = tmpDir()
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  const sA = makeSpace('space-a')
  const sB = makeSpace('space-b')
  const rA = heldExecution(execStore, sA, { repoKey: sA.repo.repoKey, number: 1, host: 'github.com', owner: 'acme', repo: 'space-a' }, 'sess-a')
  const rB = heldExecution(execStore, sB, { repoKey: sB.repo.repoKey, number: 2, host: 'github.com', owner: 'acme', repo: 'space-b' }, 'sess-b')

  // Mark B as waiting on a resource: safeWait.kind='resource', active=true.
  execStore.update(rB.id, draft => {
    draft.safeWait = {
      active: true,
      kind: 'resource',
      requestId: 'req-b',
      resourceIds: ['android:phone-1'],
      condition: '等待独占资源 android:phone-1',
      sessionId: 'sess-b',
      worktreePath: draft.worktreePath,
      branch: draft.branch,
      since: '2026-12-29T00:01:00Z',
      resolvedAt: null,
      consumedAt: null,
    }
  })

  const leases = heldFromExecutions(execStore.list())
  assert.deepEqual(leases.map(l => l.sessionId), ['sess-a'])
  const cap = planCapacity({ capacity: 1, held: leases, candidates: [] })
  assert.equal(cap.occupied, 1)
  assert.equal(cap.free, 0)

  // While waiting, planResume skips instead of waking.
  const intakeB = {
    repoKey: sB.repo.repoKey, number: 2, title: '支付验证', issueState: 'OPEN',
    bodyExcerpt: '## 验收标准\n- [ ] 完成真机支付验证\n',
  }
  const waitingPlan = planResume({
    record: {
      ...execStore.getById(rB.id),
      seats: [{ ...execStore.getById(rB.id).seats[0], status: 'released', releasedAt: '2026-12-29T00:01:05Z', releaseReason: 'settled', releaseCount: 1 }],
      deliveries: [{ id: 'd-1', sessionId: 'sess-b', status: 'observed', endKind: 'completed', requestedAt: '2026-12-29T00:00:00Z' }],
    },
    intake: intakeB,
    evidence: { headCommit: 'abc123', issueState: 'OPEN', body: intakeB.bodyExcerpt },
  })
  assert.equal(waitingPlan.action, 'skip')
  assert.equal(waitingPlan.state, 'waiting-external')

  // Once granted (resolvedAt set, active=false, not consumed), planResume emits deterministic resume deliveryId.
  const resolvedRecord = {
    ...execStore.getById(rB.id),
    seats: [{ ...execStore.getById(rB.id).seats[0], status: 'released', releasedAt: '2026-12-29T00:01:05Z', releaseReason: 'settled', releaseCount: 1 }],
    deliveries: [{ id: 'd-1', sessionId: 'sess-b', status: 'observed', endKind: 'completed', requestedAt: '2026-12-29T00:00:00Z' }],
    safeWait: {
      ...execStore.getById(rB.id).safeWait,
      active: false,
      resolvedAt: '2026-12-29T00:02:00Z',
    },
  }
  const resumePlan = planResume({
    record: resolvedRecord,
    intake: intakeB,
    evidence: { headCommit: 'abc123', commitProgress: 'same', issueState: 'OPEN', body: intakeB.bodyExcerpt },
  })
  assert.equal(resumePlan.action, 'resume', JSON.stringify(resumePlan))
  assert.equal(resumePlan.deliveryId, 'hive-resource-2-req-b')
  assert.match(resumePlan.instruction, /android:phone-1/)
  assert.match(resumePlan.instruction, /保留应用数据/)
  assert.ok(rA.id)
})

test('capacityService enforces cross-space pause, lifecycle, and slot gates during release backfill', async () => {
  const dir = tmpDir()
  const sA = makeSpace('space-a')
  const sB = makeSpace('space-b')
  const spaces = new Map([[sA.id, { ...sA, lifecycle: 'active' }], [sB.id, { ...sB, lifecycle: 'active' }]])
  const store = {
    getSpace: id => spaces.get(id) ?? null,
    listSpaces: () => [...spaces.values()],
  }
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 1 })
  const iA = takeOver(intakeStore, sA, 1)
  const iB = takeOver(intakeStore, sB, 2)
  let issueBody = iB.bodyExcerpt
  const rA = heldExecution(executionStore, sA, iA, 'sess-a')
  const rB = heldExecution(executionStore, sB, iB, 'sess-b')
  executionStore.update(rB.id, draft => {
    draft.seats[0].status = 'released'
    draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
    draft.seats[0].releaseReason = 'settled'
    draft.seats[0].releaseCount = 1
    draft.deliveries[0].endKind = 'completed'
  })

  const dispatched = []
  const { capacityService } = createCapacityService({}, {
    store,
    intakeStore,
    executionStore,
    exclusiveResourceStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => r.repoKey },
  }, {
    capacity: 1,
    capacitySettings: settings,
    capacityDispatchOverride: async ({ entry, space, intake, slot, resume, deliveryId }) => {
      dispatched.push({ key: entry.key, deliveryId, resume: resume?.instruction ?? null })
      const { record } = executionStore.acquireSeat({ space, intake, slot })
      return executionStore.update(record.id, draft => {
        draft.deliveries.push({ id: deliveryId, sessionId: draft.sessionId, status: 'observed', endKind: null, requestedAt: '2026-12-29T00:06:00Z' })
        draft.seats.at(-1).deliveryId = deliveryId
        if (draft.safeWait?.resolvedAt && !draft.safeWait.consumedAt) {
          draft.safeWait.active = false
          draft.safeWait.consumedAt = '2026-12-29T00:06:00Z'
          draft.safeWait.consumedDeliveryId = deliveryId
        }
      })
    },
    capacitySpaceLifecycle: id => spaces.get(id)?.lifecycle ?? 'unbound',
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same', body: issueBody }),
  })

  // Space A acquires phone-1.
  const reqA = capacityService.resources.request({
    resourceId: 'android:phone-1',
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(reqA.status, 'held')

  // Space B requests phone-1 -> waits and marks safeWait.kind='resource'.
  const reqB = capacityService.resources.request({
    resourceIds: ['android:phone-1', 'ios:phone-2'],
    sessionId: 'sess-b',
    spaceId: sB.id,
    issueKey: rB.issueKey,
  })
  assert.equal(reqB.status, 'waiting')
  assert.equal(executionStore.getById(rB.id).safeWait?.kind, 'resource')
  assert.equal(executionStore.getById(rB.id).safeWait?.active, true)

  // While Hive is paused, releasing A returns the phone with preserveData=true but does NOT grant B!
  capacityService.pause()
  const relPaused = await capacityService.resources.release({
    resourceId: 'android:phone-1',
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(relPaused.released, true)
  assert.equal(relPaused.preserveData, true)
  assert.equal(relPaused.backfilled.length, 0)
  assert.equal(dispatched.length, 0)

  // Even after Hive resumes, space A still holds the single capacity slot (1/1), so B stays waiting!
  await capacityService.resume()
  assert.equal(exclusiveResourceStore.query({ resourceId: 'android:phone-1' }).resources[0].holder, null)
  assert.equal(exclusiveResourceStore.query({ resourceId: 'android:phone-1' }).resources[0].queue[0].lastSkipReason, 'waiting-capacity')

  // Release A's execution seat (now 0/1 free), and trigger backfill via space/capacity path -> B gets phone-1 and is woken!
  executionStore.update(rA.id, draft => {
    draft.seats[0].status = 'released'
    draft.seats[0].releasedAt = '2026-12-29T00:05:00Z'
    draft.seats[0].releaseReason = 'settled'
    draft.seats[0].releaseCount = 1
    draft.deliveries[0].endKind = 'completed'
  })
  // Note: pause space B briefly to prove paused space blocks wake, then reactivate space B.
  spaces.get(sB.id).lifecycle = 'paused'
  const bfPausedSpace = await capacityService.resources.backfill()
  assert.equal(bfPausedSpace.granted.length, 0)
  spaces.get(sB.id).lifecycle = 'active'

  issueBody = '等待手机验证，尚无可推导的验收步骤。'
  const blocked = await capacityService.resources.backfill()
  const members = () => reqB.resourceIds.map(resourceId => capacityService.resources.query({ resourceId }).resources[0])
  assert.deepEqual(members().map(row => row.holder), [null, null])
  assert.ok(members().every(row => row.queue[0]?.requestId === reqB.requestId && row.queue[0].lastSkipReason === 'waiting-decision'))
  assert.equal(blocked.granted.length, 0)
  assert.equal(dispatched.length, 0)

  const contender = capacityService.resources.request({
    resourceIds: reqB.resourceIds,
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(contender.status, 'held')
  assert.ok(members().every(row => row.holder?.requestId === contender.requestId))
  const handback = await capacityService.resources.release({
    requestId: contender.requestId,
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(handback.released, true)
  assert.deepEqual(handback.backfilled, [])
  issueBody = iB.bodyExcerpt
  const bfActive = await capacityService.resources.backfill()
  assert.equal(bfActive.granted.length, 1)
  assert.equal(bfActive.granted[0].sessionId, 'sess-b')
  assert.ok(members().every(row => row.holder?.requestId === reqB.requestId))
  assert.equal(executionStore.getById(rB.id).safeWait?.active, false)
  assert.ok(executionStore.getById(rB.id).safeWait?.resolvedAt)
  assert.equal(dispatched.length, 1, JSON.stringify({ wake: bfActive.wake, execB: executionStore.getById(rB.id).safeWait }))
  assert.equal(dispatched[0].deliveryId, 'hive-resource-2-' + reqB.requestId)
})

test('request on free resource stays waiting when space is paused, and independent device hold prevents waiting-only safeWait', async () => {
  const dir = tmpDir()
  const sA = makeSpace('space-a')
  const sB = makeSpace('space-b')
  const spaces = new Map([[sA.id, { ...sA, lifecycle: 'active' }], [sB.id, { ...sB, lifecycle: 'paused' }]])
  const store = {
    getSpace: id => spaces.get(id) ?? null,
    listSpaces: () => [...spaces.values()],
  }
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 2 })
  const iA = takeOver(intakeStore, sA, 1)
  const iB = takeOver(intakeStore, sB, 2)
  const rA = heldExecution(executionStore, sA, iA, 'sess-a')
  const rB = heldExecution(executionStore, sB, iB, 'sess-b')

  const { capacityService } = createCapacityService({}, {
    store,
    intakeStore,
    executionStore,
    exclusiveResourceStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => r.repoKey },
  }, {
    capacity: 2,
    capacitySettings: settings,
    capacityDispatchOverride: async () => assert.fail('已经持席的执行者不应收到额外的续做投递'),
    capacitySpaceLifecycle: id => spaces.get(id)?.lifecycle ?? 'unbound',
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same', body: '没有验收清单' }),
  })

  // Free phone requested by paused space B -> queued waiting, not granted.
  const pausedReq = capacityService.resources.request({
    resourceId: 'android:free-phone',
    sessionId: 'sess-b',
    spaceId: sB.id,
    issueKey: rB.issueKey,
  })
  assert.equal(pausedReq.status, 'waiting')
  assert.equal(pausedReq.blockReason, 'space-paused')

  // Space A holds ios:ipad while requesting a busy phone held by someone else -> A is NOT marked waiting-only.
  const aIpad = capacityService.resources.request({
    resourceId: 'ios:ipad-1',
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(aIpad.status, 'held')
  spaces.get(sB.id).lifecycle = 'active'
  const bfFree = await capacityService.resources.backfill()
  assert.equal(bfFree.granted.length, 1)
  assert.equal(bfFree.granted[0].resourceId, 'android:free-phone')
  assert.deepEqual(bfFree.wake.results, [])

  const aBusy = capacityService.resources.request({
    resourceId: 'android:free-phone',
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(aBusy.status, 'waiting')
  assert.equal(exclusiveResourceStore.isSessionWaitingOnly('sess-a'), false)
  assert.equal(executionStore.getById(rA.id).safeWait ?? null, null)
})

test('scheduler skips candidate from another space when declared resource is held in exclusiveResourceStore', () => {
  const dir = tmpDir()
  const sA = makeSpace('space-a')
  const sB = makeSpace('space-b')
  const spaces = new Map([[sA.id, { ...sA, lifecycle: 'active' }], [sB.id, { ...sB, lifecycle: 'active' }]])
  const store = {
    getSpace: id => spaces.get(id) ?? null,
    listSpaces: () => [...spaces.values()],
  }
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 2 })
  const iA = takeOver(intakeStore, sA, 1)
  const iB = takeOver(intakeStore, sB, 2)
  const rA = heldExecution(executionStore, sA, iA, 'sess-a')

  // Simulate readyQueueSources.resourcesOf returning JSON.stringify([spaceId, resourceId]) for space B.
  const origGetPlanHandoff = intakeStore.getPlanHandoff?.bind(intakeStore)
  intakeStore.getPlanHandoff = ({ spaceId, issueKey }) => {
    if (spaceId === sB.id && issueKey === iB.repoKey + '#2') {
      return {
        spaceId,
        issueKeys: [issueKey],
        plan: {
          dispatch: { started: true },
          authorization: { mode: 'registered-intake' },
          items: [{ key: issueKey, included: true, authorization: { authorized: true }, declarations: { resources: ['Android:SHARED-99'] } }],
        },
      }
    }
    return origGetPlanHandoff ? origGetPlanHandoff({ spaceId, issueKey }) : null
  }

  const { capacityBackfill, capacityService } = createCapacityService({}, {
    store,
    intakeStore,
    executionStore,
    exclusiveResourceStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => r.repoKey },
  }, {
    capacity: 2,
    capacitySettings: settings,
    capacityDispatchOverride: async ({ entry }) => executionStore.getByIssue(entry.repoKey, entry.number),
    capacitySpaceLifecycle: id => spaces.get(id)?.lifecycle ?? 'unbound',
  })

  const holdA = capacityService.resources.request({
    resourceId: 'android:SHARED-99',
    sessionId: 'sess-a',
    spaceId: sA.id,
    issueKey: rA.issueKey,
  })
  assert.equal(holdA.status, 'held')

  const preview = capacityBackfill.preview()
  assert.equal(preview.wouldGrant.includes(iB.repoKey + '#2'), false)
  const skipB = preview.skipped.find(item => item.key === iB.repoKey + '#2')
  assert.equal(skipB?.reason, 'exclusive')
  assert.match(skipB?.detail ?? '', /android:SHARED-99/)
  assert.match(skipB?.detail ?? '', /space-a/)
})

test('backfill reserves new sessions per batch across different resources and deduplicates same session', async () => {
  const dir = tmpDir()
  const sA = makeSpace('space-a')
  const sB = makeSpace('space-b')
  const sC = makeSpace('space-c')
  const spaces = new Map([
    [sA.id, { ...sA, lifecycle: 'active' }],
    [sB.id, { ...sB, lifecycle: 'active' }],
    [sC.id, { ...sC, lifecycle: 'active' }],
  ])
  const store = { getSpace: id => spaces.get(id) ?? null, listSpaces: () => [...spaces.values()] }
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 1 })
  const iA = takeOver(intakeStore, sA, 1)
  const iB = takeOver(intakeStore, sB, 2)
  const iC = takeOver(intakeStore, sC, 3)
  const rA = heldExecution(executionStore, sA, iA, 'sess-a')
  const rB = heldExecution(executionStore, sB, iB, 'sess-b')
  const rC = heldExecution(executionStore, sC, iC, 'sess-c')

  // Mark B and C released (only A holds the single seat 1/1).
  for (const r of [rB, rC]) {
    executionStore.update(r.id, draft => {
      draft.seats[0].status = 'released'
      draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
      draft.seats[0].releaseReason = 'settled'
      draft.seats[0].releaseCount = 1
      draft.deliveries[0].endKind = 'completed'
    })
  }

  const { capacityService } = createCapacityService({}, {
    store, intakeStore, executionStore, exclusiveResourceStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => r.repoKey },
  }, {
    capacity: 1,
    capacitySettings: settings,
    capacityDispatchOverride: async ({ entry, space, intake, slot, deliveryId }) => {
      const { record } = executionStore.acquireSeat({ space, intake, slot })
      return executionStore.update(record.id, draft => {
        draft.deliveries.push({ id: deliveryId, sessionId: draft.sessionId, status: 'observed', endKind: null, requestedAt: '2026-12-29T00:06:00Z' })
        draft.seats.at(-1).deliveryId = deliveryId
      })
    },
    capacitySpaceLifecycle: id => spaces.get(id)?.lifecycle ?? 'unbound',
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })

  // Pause Hive briefly to enqueue waiters for two DIFFERENT free resources with capacity 1.
  capacityService.pause()
  const b1 = capacityService.resources.request({ resourceId: 'android:phone-1', sessionId: 'sess-b', spaceId: sB.id, issueKey: rB.issueKey, ownerKind: 'execution' })
  const b2 = capacityService.resources.request({ resourceId: 'android:phone-2', sessionId: 'sess-b', spaceId: sB.id, issueKey: rB.issueKey, ownerKind: 'execution' })
  const c1 = capacityService.resources.request({ resourceId: 'ios:phone-3', sessionId: 'sess-c', spaceId: sC.id, issueKey: rC.issueKey, ownerKind: 'execution' })
  assert.equal(b1.status, 'waiting')
  assert.equal(b2.status, 'waiting')
  assert.equal(c1.status, 'waiting')

  // Release A's seat so exactly 1 free slot exists (0/1), then resume Hive.
  executionStore.update(rA.id, draft => {
    draft.seats[0].status = 'released'
    draft.seats[0].releasedAt = '2026-12-29T00:05:00Z'
    draft.seats[0].releaseReason = 'settled'
    draft.seats[0].releaseCount = 1
    draft.deliveries[0].endKind = 'completed'
  })
  await capacityService.resume()

  // Same session B gets BOTH phone-1 and phone-2 (deduplicated to 1 slot);
  // different session C waiting on phone-3 MUST stay waiting!
  const q1 = exclusiveResourceStore.query({ resourceId: 'android:phone-1' }).resources[0]
  const q2 = exclusiveResourceStore.query({ resourceId: 'android:phone-2' }).resources[0]
  const q3 = exclusiveResourceStore.query({ resourceId: 'ios:phone-3' }).resources[0]
  assert.equal(q1.holder?.sessionId, 'sess-b')
  assert.equal(q2.holder?.sessionId, 'sess-b')
  assert.equal(q3.holder, null)
  assert.equal(q3.queue[0]?.sessionId, 'sess-c')
  assert.equal(q3.queue[0]?.lastSkipReason, 'waiting-capacity')
})

test('canGrantResourceWaiter fails closed on missing space/intake, revoked intent, reassigned executor, and cancelled participant', async () => {
  const dir = tmpDir()
  const sA = makeSpace('space-a')
  const sLost = makeSpace('space-lost')
  const sRev = makeSpace('space-rev')
  const sSwap = makeSpace('space-swap')
  const sNoIntake = makeSpace('space-no-intake')
  const sOk = makeSpace('space-ok')
  const spaces = new Map([
    [sA.id, { ...sA, lifecycle: 'active' }],
    [sLost.id, { ...sLost, lifecycle: 'active' }],
    [sRev.id, { ...sRev, lifecycle: 'active' }],
    [sSwap.id, { ...sSwap, lifecycle: 'active' }],
    [sNoIntake.id, { ...sNoIntake, lifecycle: 'active' }],
    [sOk.id, { ...sOk, lifecycle: 'active' }],
  ])
  const store = { getSpace: id => spaces.get(id) ?? null, listSpaces: () => [...spaces.values()] }
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 4 })

  const iA = takeOver(intakeStore, sA, 1)
  const iLost = takeOver(intakeStore, sLost, 2)
  const iRev = takeOver(intakeStore, sRev, 3)
  const iSwap = takeOver(intakeStore, sSwap, 4)
  const iNo = takeOver(intakeStore, sNoIntake, 5)
  const iOk = takeOver(intakeStore, sOk, 6)

  const rA = heldExecution(executionStore, sA, iA, 'sess-a')
  const rLost = heldExecution(executionStore, sLost, iLost, 'sess-lost')
  const rRev = heldExecution(executionStore, sRev, iRev, 'sess-rev')
  const rSwap = heldExecution(executionStore, sSwap, iSwap, 'sess-old')
  const rNo = heldExecution(executionStore, sNoIntake, iNo, 'sess-no')
  const rOk = heldExecution(executionStore, sOk, iOk, 'sess-ok')

  // Wrap intakeStore.listTakeovers so we can simulate lost/revoked intakes without mutating store internals.
  let hideNoIntake = false
  let revokeIntake = false
  const origListTakeovers = intakeStore.listTakeovers.bind(intakeStore)
  intakeStore.listTakeovers = () => origListTakeovers()
    .filter(item => !(hideNoIntake && item.spaceId === sNoIntake.id))
    .map(item => revokeIntake && item.spaceId === sRev.id
      ? { ...item, scope: { ...(item.scope ?? {}), state: 'cancelled' }, startIntent: { ...(item.startIntent ?? {}), revoked: true } }
      : item)

  const { capacityService } = createCapacityService({}, {
    store, intakeStore, executionStore, exclusiveResourceStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => r.repoKey },
  }, {
    capacity: 4,
    capacitySettings: settings,
    capacityDispatchOverride: async ({ entry }) => executionStore.getByIssue(entry.repoKey, entry.number),
    capacitySpaceLifecycle: id => spaces.has(id) ? spaces.get(id).lifecycle : null,
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })

  // Hold phone-x with A, enqueue all stale candidates ahead of sOk.
  assert.equal(capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-a', spaceId: sA.id, issueKey: rA.issueKey, ownerKind: 'execution' }).status, 'held')
  capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-lost', spaceId: sLost.id, issueKey: rLost.issueKey, ownerKind: 'execution', explicitOrder: 1 })
  capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-rev', spaceId: sRev.id, issueKey: rRev.issueKey, ownerKind: 'execution', explicitOrder: 2 })
  capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-old', spaceId: sSwap.id, issueKey: rSwap.issueKey, ownerKind: 'execution', explicitOrder: 3 })
  capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-no', spaceId: sNoIntake.id, issueKey: rNo.issueKey, ownerKind: 'execution', explicitOrder: 4 })
  capacityService.resources.request({ resourceId: 'android:phone-x', sessionId: 'sess-ok', spaceId: sOk.id, issueKey: rOk.issueKey, ownerKind: 'execution', explicitOrder: 5 })

  // Invalidate the 4 earlier waiters.
  spaces.delete(sLost.id)
  revokeIntake = true
  hideNoIntake = true
  executionStore.update(rSwap.id, draft => {
    draft.sessionId = 'sess-new'
    draft.sessions.push({ sessionId: 'sess-new', replaces: 'sess-old', reason: 'handover', at: '2026-12-29T00:05:00Z' })
  })

  const rel = await capacityService.resources.release({ resourceId: 'android:phone-x', sessionId: 'sess-a', spaceId: sA.id, issueKey: rA.issueKey })
  assert.equal(rel.released, true)
  assert.equal(rel.backfilled.length, 1)
  assert.equal(rel.backfilled[0].sessionId, 'sess-ok')

  const reasons = new Map(rel.skipped.map(item => [item.sessionId, item.reason]))
  assert.equal(reasons.get('sess-lost'), 'space-missing')
  assert.equal(reasons.get('sess-rev'), 'scope-cancelled')
  assert.equal(reasons.get('sess-old'), 'owner-changed')
  assert.equal(reasons.get('sess-no'), 'intake-missing')
})

test('group request acquires all-or-nothing, keeps free member parallel, and rejects ambiguous dual inputs', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  // Ambiguous dual inputs and empty/invalid lists fail closed.
  assert.throws(
    () => store.request({ resourceId: 'android:a', resourceIds: ['ios:b'], spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'sess-1' }),
    error => error instanceof ExclusiveResourceError && error.code === 'RESOURCE_ID_INVALID'
  )
  assert.throws(
    () => store.request({ resourceIds: [], spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'sess-1' }),
    error => error instanceof ExclusiveResourceError && error.code === 'RESOURCE_ID_INVALID'
  )

  // Space 1 holds android:A.
  const holdA = store.request({ resourceIds: null, resourceId: 'Android:A', spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'sess-1' })
  assert.equal(holdA.status, 'held')
  assert.deepEqual(holdA.resourceIds, ['android:A'])

  // Space 2 needs [android:A, ios:B] atomically -> android:A is busy, so ios:B MUST stay free.
  const waitGroup = store.request({ resourceIds: ['iOS:B', 'Android:A', 'android:A'], spaceId: 's2', issueKey: 'github.com/acme/r2#2', sessionId: 'sess-2', reason: '双端联测' })
  assert.equal(waitGroup.status, 'waiting')
  assert.deepEqual(waitGroup.resourceIds, ['android:A', 'ios:B'])
  assert.deepEqual(waitGroup.blockingResourceIds, ['android:A'])
  assert.equal(waitGroup.conflicts.length, 1)
  assert.equal(waitGroup.conflicts[0].resourceId, 'android:A')
  assert.equal(waitGroup.conflicts[0].holder.sessionId, 'sess-1')

  // Duplicate group request in reversed order is idempotent and preserves conflict metadata.
  const dupWait = store.request({ resourceIds: ['android:A', 'ios:B'], spaceId: 's2', issueKey: 'github.com/acme/r2#2', sessionId: 'sess-2' })
  assert.equal(dupWait.duplicate, true)
  assert.equal(dupWait.requestId, waitGroup.requestId)
  assert.deepEqual(dupWait.blockingResourceIds, ['android:A'])

  // Independent request for ios:B MUST succeed immediately (no partial hold by Space 2).
  const holdB = store.request({ resourceId: 'ios:B', spaceId: 's3', issueKey: 'github.com/acme/r3#3', sessionId: 'sess-3' })
  assert.equal(holdB.status, 'held')

  // Another group request [android:A, ios:B] sees BOTH conflicts clearly.
  const waitBoth = store.request({ resourceIds: ['ios:B', 'android:A'], spaceId: 's4', issueKey: 'github.com/acme/r4#4', sessionId: 'sess-4' })
  assert.equal(waitBoth.status, 'waiting')
  assert.deepEqual(waitBoth.blockingResourceIds, ['android:A', 'ios:B'])
  assert.equal(waitBoth.conflicts.length, 2)

  // Query by resourceIds returns views for every member; query by requestId scopes mine.
  const qGroup = store.query({ resourceIds: ['ios:B', 'android:A'], sessionId: 'sess-2', spaceId: 's2' })
  assert.deepEqual(qGroup.resources.map(r => r.resourceId), ['android:A', 'ios:B'])
  assert.equal(qGroup.mine.length, 1)
  assert.equal(qGroup.mine[0].requestId, waitGroup.requestId)
  assert.deepEqual(store.query({ requestId: waitGroup.requestId, sessionId: 'sess-3', spaceId: 's3' }).mine, [])
  assert.deepEqual(store.query({ requestId: waitGroup.requestId, sessionId: 'sess-3', spaceId: 's3' }).resources, [])
  assert.deepEqual(store.query({ requestId: waitGroup.requestId, sessionId: 'sess-2', spaceId: 's2' }).resources.map(r => r.resourceId), ['android:A', 'ios:B'])
})

test('two competing group requests have zero partial occupancy; phased workflow releases and reacquires cleanly', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  // Phase 1: Space 1 acquires [android:A, ios:B].
  const g1 = store.request({ resourceIds: ['android:A', 'ios:B'], spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'sess-1', reason: '阶段1双端联测' })
  assert.equal(g1.status, 'held')
  assert.deepEqual(g1.resourceIds, ['android:A', 'ios:B'])

  // Competing Space 2 requests same group in reversed order -> waits with zero partial hold.
  const g2 = store.request({ resourceIds: ['ios:B', 'android:A'], spaceId: 's2', issueKey: 'github.com/acme/r2#2', sessionId: 'sess-2', reason: '阶段1竞争联测' })
  assert.equal(g2.status, 'waiting')
  // Competing Space 3 requests overlapping [ios:B, ios:C] -> waits, ios:C remains FREE for independent work.
  const g3 = store.request({ resourceIds: ['ios:B', 'ios:C'], spaceId: 's3', issueKey: 'github.com/acme/r3#3', sessionId: 'sess-3' })
  assert.equal(g3.status, 'waiting')
  assert.equal(store.query({ resourceId: 'ios:C' }).resources[0].holder, null)

  // Attempting to release only a subset via resourceIds MUST NOT split or release the group.
  const badSub = store.release({ resourceIds: ['android:A'], spaceId: 's1', sessionId: 'sess-1', issueKey: 'github.com/acme/r1#1' })
  assert.equal(badSub.released, false)
  assert.equal(badSub.reason, 'not-found')
  assert.equal(store.query({ resourceId: 'android:A' }).resources[0].holder?.sessionId, 'sess-1')
  assert.equal(store.query({ resourceId: 'ios:B' }).resources[0].holder?.sessionId, 'sess-1')

  // Release exact group via reversed resourceIds -> frees both atomically; backfill grants g2 (FIFO) atomically, g3 still waits.
  const rel1 = store.release({ resourceIds: ['ios:B', 'android:A'], spaceId: 's1', sessionId: 'sess-1', issueKey: 'github.com/acme/r1#1' })
  assert.equal(rel1.released, true)
  assert.deepEqual(rel1.resourceIds, ['android:A', 'ios:B'])
  const bf1 = store.backfill()
  assert.equal(bf1.granted.length, 1)
  assert.equal(bf1.granted[0].requestId, g2.requestId)
  assert.deepEqual(bf1.granted[0].resourceIds, ['android:A', 'ios:B'])
  assert.equal(store.getRequest(g3.requestId).status, 'waiting')

  // Phase 2: release g2, g3 wins [ios:B, ios:C] atomically; Space 1 now acquires single android:A in parallel with g3!
  const rel2 = store.release({ requestId: g2.requestId, spaceId: 's2', sessionId: 'sess-2', issueKey: 'github.com/acme/r2#2' })
  assert.equal(rel2.released, true)
  const bf2 = store.backfill()
  assert.equal(bf2.granted.length, 1)
  assert.equal(bf2.granted[0].requestId, g3.requestId)
  const phase2 = store.request({ resourceId: 'android:A', spaceId: 's1', issueKey: 'github.com/acme/r1#1', sessionId: 'sess-1', reason: '阶段2单端复测' })
  assert.equal(phase2.status, 'held')
})

test('request does not jump ahead of an earlier blocking group waiter whose resources are all free', () => {
  const dir = tmpDir()
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  // Capacity-blocked group waiter [android:A, ios:B] on FREE resources.
  const blockedGroup = store.request({
    resourceIds: ['android:A', 'ios:B'],
    spaceId: 's1',
    issueKey: 'github.com/acme/r1#1',
    sessionId: 'sess-1',
    canGrantNow: () => ({ allowed: false, reason: 'waiting-capacity', blocking: true }),
  })
  assert.equal(blockedGroup.status, 'waiting')
  assert.equal(blockedGroup.blockReason, 'waiting-capacity')

  // Lower-rank request on android:A that passes canGrantNow MUST queue behind blockedGroup.
  const jumper = store.request({
    resourceId: 'android:A',
    spaceId: 's2',
    issueKey: 'github.com/acme/r2#2',
    sessionId: 'sess-2',
    canGrantNow: () => ({ allowed: true }),
  })
  assert.equal(jumper.status, 'waiting')
  assert.equal(jumper.blockReason, 'queued-behind-waiter')

  // Higher-priority request still outranks ordinary blockedGroup.
  const urgent = store.request({
    resourceId: 'ios:B',
    spaceId: 's3',
    issueKey: 'github.com/acme/r3#3',
    sessionId: 'sess-3',
    priority: 10,
    canGrantNow: () => ({ allowed: true }),
  })
  assert.equal(urgent.status, 'held')

  // Non-blocking paused waiter does NOT block later requests.
  const store2 = openExclusiveResourceStore(path.join(dir, 'exclusive-resources-2.json'))
  const pausedGroup = store2.request({
    resourceIds: ['android:A', 'ios:B'],
    spaceId: 's1',
    issueKey: 'github.com/acme/r1#1',
    sessionId: 'sess-1',
    canGrantNow: () => ({ allowed: false, reason: 'space-paused', blocking: false }),
  })
  assert.equal(pausedGroup.status, 'waiting')
  const freeSingle = store2.request({
    resourceId: 'android:A',
    spaceId: 's2',
    issueKey: 'github.com/acme/r2#2',
    sessionId: 'sess-2',
    canGrantNow: () => ({ allowed: true }),
  })
  assert.equal(freeSingle.status, 'held')

  // Once urgent holds ios:B, blockedGroup can no longer hold both resources;
  // backfill clears its stale blocking flag and grants jumper on free android:A (no deadlock).
  const bf = store.backfill({ canGrant: () => ({ allowed: true }) })
  assert.equal(bf.granted.length, 1)
  assert.equal(bf.granted[0].requestId, jumper.requestId)
  assert.equal(store.getRequest(blockedGroup.requestId).status, 'waiting')
  // Release jumper while ios:B is still held -> s4 acquires free android:A (stale blocking flag cleared).
  assert.equal(store.release({ requestId: jumper.requestId, spaceId: 's2', sessionId: 'sess-2', issueKey: 'github.com/acme/r2#2' }).released, true)
  const afterUrgent = store.request({
    resourceId: 'android:A',
    spaceId: 's4',
    issueKey: 'github.com/acme/r4#4',
    sessionId: 'sess-4',
    canGrantNow: () => ({ allowed: true }),
  })
  assert.equal(afterUrgent.status, 'held')
})

test('planResume resource wake instruction uses requestId for atomic group release', () => {
  const decision = planResume({
    intake: { number: 268, title: 'T15a', repoKey: 'github.com/acme/app-a', bodyExcerpt: '## 验收标准\n- [ ] 双端联测通过\n' },
    record: {
      issueKey: 'github.com/acme/app-a#268',
      sessionId: 'sess-a',
      worktreePath: '/tmp/wt',
      branch: 'feat/268',
      seats: [{ status: 'released', releaseCount: 1 }],
      safeWait: {
        active: false,
        kind: 'resource',
        requestId: 'res-req-group-1',
        resourceIds: ['android:A', 'ios:B'],
        sessionId: 'sess-a',
        worktreePath: '/tmp/wt',
        branch: 'feat/268',
        resolvedAt: '2026-12-29T01:00:00Z',
        consumedAt: null,
      },
      deliveries: [{ id: 'd-1', sessionId: 'sess-a', status: 'observed', endKind: 'completed', requestedAt: '2026-12-29T00:00:00Z' }],
      resume: { attempts: 0 },
    },
    evidence: { headCommit: 'abc123', commitProgress: 'same', issueState: 'OPEN', body: '## 验收标准\n- [ ] 双端联测通过\n' },
  })
  assert.equal(decision.action, 'resume')
  assert.match(decision.instruction, /android:A, ios:B/)
  assert.match(decision.instruction, /"requestId":"res-req-group-1"/)
})
