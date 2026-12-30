import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectReadyQueue, countEffectiveUnlockables, readyQueueSources } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { buildInboxSnapshot, buildDeliveryInbox, projectPendingActions } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { verifyBatchStartSource } from '../plugin/dsh-ghost-hive/lib/start/source.js'
import { createStartAuthorization } from '../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { createDiscoveryService } from '../plugin/dsh-ghost-hive/lib/discover/index.js'
import { managerOrderPassed } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { verifyBatchStartAuthorization } from '../plugin/dsh-ghost-hive/lib/batch-authorization.js'

const REPO = 'github.com/acme/service'
const SPACE_ID = 'space-cancel'
const MAIN_SESSION = 'sess-main-cancel'
const AT = '2026-12-30T10:00:00.000Z'

function makeIntake(number, overrides = {}) {
  const repoKey = overrides.repoKey ?? REPO
  const key = repoKey + '#' + number
  return {
    id: 'intake-' + number,
    spaceId: SPACE_ID,
    spaceName: '取消测试空间',
    host: 'github.com',
    owner: 'acme',
    repo: 'service',
    repoKey,
    number,
    title: `工单 #${number}`,
    url: `https://github.com/acme/service/issues/${number}`,
    issueState: 'OPEN',
    mainSessionId: MAIN_SESSION,
    takeover: { state: 'taken-over', sessionId: MAIN_SESSION, takenOverAt: AT },
    startIntent: { requested: true, requestedAt: AT, sessionId: MAIN_SESSION, source: { userSeq: 1, turnSeq: 0, turn: 1 } },
    queue: { ready: true, readyAt: AT, manualPriority: 0, unlockCount: 0, resume: false, blockers: [] },
    scope: { state: 'active' },
    activity: [{ id: `act-${number}`, type: 'taken-over', at: AT, sessionId: MAIN_SESSION }],
    ...overrides,
    key,
  }
}

function makeExecution(number, overrides = {}) {
  const repoKey = overrides.repoKey ?? REPO
  const issueKey = repoKey + '#' + number
  return {
    id: 'exec-' + number,
    spaceId: SPACE_ID,
    repoKey,
    number,
    issueKey,
    sessionId: 'sess-exec-' + number,
    status: 'active',
    updatedAt: AT,
    seats: [{ id: 'seat-' + number, slotId: 'slot-1', status: 'held', acquiredAt: AT, deliveryId: 'del-' + number }],
    deliveries: [{ id: 'del-' + number, status: 'accepted', requestedAt: AT }],
    ...overrides,
  }
}

function makeIntakeStore(initial = []) {
  let records = initial.map(item => structuredClone(item))
  const handoffs = new Map()
  return {
    records,
    setRecords(next) { records = next.map(item => structuredClone(item)) },
    setHandoff(spaceId, issueKey, value) { handoffs.set(spaceId + '::' + issueKey, structuredClone(value)) },
    getPlanHandoff({ spaceId, issueKey }) { return handoffs.get(spaceId + '::' + issueKey) ?? null },
    listTakeovers() { return records.map(item => structuredClone(item)) },
    getTakeover(ref) { return records.find(item => item.repoKey === ref.repoKey && item.number === ref.number) ? structuredClone(records.find(item => item.repoKey === ref.repoKey && item.number === ref.number)) : undefined },
    takeOver({ space, ref, issue, sessionId, startRequested, origin }) {
      if (records.some(item => item.repoKey === ref.repoKey && item.number === ref.number)) return { created: false }
      const created = makeIntake(ref.number, {
        spaceId: space.id,
        spaceName: space.name,
        repoKey: ref.repoKey,
        title: issue.title,
        mainSessionId: sessionId,
        startIntent: { requested: startRequested === true },
        origin,
      })
      records.push(created)
      return { created: true, record: structuredClone(created) }
    },
    mutate(number, fn) {
      const target = records.find(item => item.number === number)
      if (target) fn(target)
    },
  }
}

function makeExecutionStore(initial = []) {
  const records = initial.map(item => structuredClone(item))
  return {
    list() { return records.map(item => structuredClone(item)) },
    getById(id) { const found = records.find(item => item.id === id); return found ? structuredClone(found) : null },
    getByIssue(repoKey, number) { const found = records.find(item => item.repoKey === repoKey && item.number === number); return found ? structuredClone(found) : null },
    update(id, fn) {
      const target = records.find(item => item.id === id)
      if (!target) return null
      fn(target)
      return structuredClone(target)
    },
  }
}

test('ready-queue 排除已取消主单/独立单/子单、cancelled 计划项与主单已取消的子单，且不影响无关单和 unlockCount', () => {
  const mainKey = REPO + '#1'
  const cancelledMain = makeIntake(1, {
    scope: { state: 'cancelled' },
    plan: {
      items: [
        { key: mainKey, included: true, cancelled: false, executableScope: 'ready', dependencies: [] },
        { key: REPO + '#2', included: true, cancelled: false, executableScope: 'ready', dependencies: [] },
      ],
    },
  })
  const childOfCancelledMain = makeIntake(2, { parentKey: mainKey })
  const activeMain = makeIntake(10, {
    plan: {
      items: [
        { key: REPO + '#10', included: true, cancelled: false, executableScope: 'ready', dependencies: [] },
        { key: REPO + '#11', included: true, cancelled: true, executableScope: 'ready', dependencies: [] },
        { key: REPO + '#12', included: true, cancelled: false, executableScope: 'takeover-blocked', dependencies: [REPO + '#10'], dependencyDetails: [{ key: REPO + '#10', status: 'waiting' }] },
        { key: REPO + '#13', included: true, cancelled: false, executableScope: 'takeover-blocked', dependencies: [REPO + '#10'], dependencyDetails: [{ key: REPO + '#10', status: 'waiting' }] },
        { key: REPO + '#14', included: true, cancelled: false, executableScope: 'takeover-blocked', dependencies: [REPO + '#11'], dependencyDetails: [{ key: REPO + '#11', status: 'cancelled' }] },
      ],
    },
  })
  const staleCancelledChild = makeIntake(11, { parentKey: REPO + '#10' })
  const cancelledWaitingDownstream = makeIntake(12, { parentKey: REPO + '#10', scope: { state: 'cancelled' } })
  const activeWaitingDownstream = makeIntake(13, { parentKey: REPO + '#10' })
  const blockedByCancelledDep = makeIntake(14, { parentKey: REPO + '#10' })
  const cancelledStandalone = makeIntake(20, { scope: { state: 'cancelled' } })
  const unrelatedStandalone = makeIntake(30)

  const queue = collectReadyQueue([
    cancelledMain,
    childOfCancelledMain,
    activeMain,
    staleCancelledChild,
    cancelledWaitingDownstream,
    activeWaitingDownstream,
    blockedByCancelledDep,
    cancelledStandalone,
    unrelatedStandalone,
  ])
  assert.deepEqual(queue.map(item => item.key).sort(), [REPO + '#10', REPO + '#30'])
  const activeMainEntry = queue.find(item => item.key === REPO + '#10')
  assert.equal(activeMainEntry.unlockCount, 1, '已取消的下游 #12 不得计入 #10 的 unlockCount')

  const counts = countEffectiveUnlockables([
    { key: REPO + '#11', included: true, cancelled: true, executableScope: 'takeover-blocked', dependencies: [REPO + '#10'] },
    { key: REPO + '#14', included: true, executableScope: 'takeover-blocked', dependencies: [REPO + '#11'], dependencyDetails: [{ key: REPO + '#11', status: 'cancelled' }] },
  ])
  assert.equal(counts.get(REPO + '#10'), undefined)
  assert.equal(counts.get(REPO + '#11'), 1, 'status=cancelled 仍属于未解决依赖，不得视为 ready')

  const intakeStore = makeIntakeStore([unrelatedStandalone])
  intakeStore.setHandoff(SPACE_ID, REPO + '#30', {
    spaceId: SPACE_ID,
    issueKeys: [REPO + '#30'],
    plan: {
      dispatch: { started: true },
      authorization: { mode: 'full' },
      items: [{ key: REPO + '#30', included: true, cancelled: true, authorization: { authorized: true } }],
    },
  })
  assert.equal(readyQueueSources(null, intakeStore).startAuthorizationOf(unrelatedStandalone), false)
})

test('scheduler 拒绝重派已取消主单/独立单/子单及竞争窗口内取消的任务，并放行无关单', async () => {
  const cancelledMain = makeIntake(1, { scope: { state: 'cancelled' } })
  const childOfCancelledMain = makeIntake(2, { parentKey: REPO + '#1' })
  const cancelledStandalone = makeIntake(3, { scope: { state: 'cancelled' } })
  const raceTicket = makeIntake(4)
  const unrelated = makeIntake(5)
  const intakeStore = makeIntakeStore([cancelledMain, childOfCancelledMain, cancelledStandalone, raceTicket, unrelated])
  const executionStore = makeExecutionStore([])
  const dispatched = []
  const backfill = openCapacityBackfill({
    intakeStore,
    executionStore,
    capacity: 4,
    answerOf: (entry) => entry.number === 3 || entry.number === 2
      ? { action: 'answer', kind: 'answer', decisionId: 'dec-' + entry.number }
      : null,
    dispatch: async ({ entry }) => {
      dispatched.push(entry.key)
      return { sessionId: 'sess-' + entry.number, seats: [{ status: 'held' }], deliveries: [{ id: 'd-' + entry.number, status: 'accepted' }] }
    },
  })

  const started = backfill.start()
  // 在 await Promise.resolve() 之前取消 #4，模拟 reserve 与 dispatch 间的竞争取消。
  intakeStore.mutate(4, record => { record.scope = { state: 'cancelled' } })
  const results = await Promise.all(started.pending)

  assert.deepEqual(dispatched, [REPO + '#5'])
  const raceResult = results.find(item => item.issueKey === REPO + '#4')
  assert.equal(raceResult.ok, false)
  assert.equal(raceResult.stopped, 'scope-cancelled')
  assert.equal(backfill.snapshot().reservations.length, 0)
  assert.equal(backfill.snapshot().inFlight.length, 0)
})

test('scheduler 批次授权 recheck 拦截已取消主单子项和最新项 cancelled=true 的重复条目', async () => {
  const root = makeIntake(100, { scope: { state: 'active' }, queue: { ready: false, blockers: [] } })
  const child = makeIntake(101, {
    parentKey: REPO + '#100',
    plan: {
      items: [
        { key: REPO + '#101', included: true, cancelled: false, executableScope: 'ready' },
        { key: REPO + '#101', included: false, cancelled: true, executableScope: 'cancelled' },
      ],
    },
  })
  const intakeStore = makeIntakeStore([root, child])
  intakeStore.setHandoff(SPACE_ID, REPO + '#101', { planId: 'plan-1', issueKeys: [REPO + '#101'] })
  const executionStore = makeExecutionStore([])
  const captured = []
  const backfill = openCapacityBackfill({
    intakeStore,
    executionStore,
    startAuthorizationOf: () => true,
    confirmationOf: () => ({ applicable: true, authorized: true, allowed: true, planId: 'plan-1' }),
    dispatch: async ({ entry, intake }) => {
      captured.push(intake)
      return { sessionId: 'sess-101', seats: [{ status: 'held' }], deliveries: [{ id: 'd-101', status: 'accepted' }] }
    },
  })
  const result = await backfill.tick()
  assert.equal(result.results.length, 1)
  assert.equal(verifyBatchStartAuthorization({ space: { id: SPACE_ID }, intake: captured[0] }), null)
  // 若主单在派发后被取消，同样拦截 recheck
  intakeStore.mutate(101, record => { record.plan.items = [{ key: REPO + '#101', included: true, cancelled: false, executableScope: 'ready' }] })
  const second = await backfill.tick()
  assert.equal(second.results.length, 1)
  assert.ok(verifyBatchStartAuthorization({ space: { id: SPACE_ID }, intake: captured[1] })?.authorized === true)
  intakeStore.mutate(100, record => { record.scope = { state: 'cancelled' } })
  assert.equal(verifyBatchStartAuthorization({ space: { id: SPACE_ID }, intake: captured[1] }), null)
})

test('start/source 与 start/authorization 拦截已取消记录及主单已取消的子单批次授权', async () => {
  const root = makeIntake(40, { scope: { state: 'cancelled' } })
  const child = makeIntake(41, { parentKey: REPO + '#40', startIntent: { requested: false } })
  const intakeStore = makeIntakeStore([root, child])
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { text: `开工 ${REPO}#40` } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const handoff = {
    spaceId: SPACE_ID,
    planId: 'plan-40',
    mainSessionId: MAIN_SESSION,
    issueKeys: [REPO + '#40', REPO + '#41'],
    registeredAt: AT,
    source: { userSeq: 1, turnSeq: 0, turn: 1 },
    plan: {
      planId: 'plan-40',
      dispatch: { started: true },
      authorization: { mode: 'full' },
      items: [
        { key: REPO + '#40', included: true, cancelled: false },
        { key: REPO + '#41', included: true, cancelled: false, ownership: { kind: 'iteration-child', parentKey: REPO + '#40', ticketKey: REPO + '#41', spaceId: SPACE_ID } },
      ],
    },
  }
  const batchResult = await verifyBatchStartSource(child, {
    readEvents: async () => events,
    getPlanHandoff: () => handoff,
    getTakeover: ref => intakeStore.getTakeover(ref),
  })
  assert.equal(batchResult.ok, false)
  assert.equal(batchResult.reason, 'source-unverified')

  const auth = createStartAuthorization({
    store: {
      policy: () => ({ global: { mode: 'full', allowlist: [] }, space: {}, repo: {}, task: {} }),
      revision: () => 1,
    },
    readEvents: async () => events,
  })
  const denied = await auth.evaluate(root)
  assert.equal(denied.effect, 'deny')
  assert.equal(denied.reason, 'scope-cancelled')
})

test('capacity-service 不续跑已取消主单的 expansionCheckpoint，也不放行已取消单或主单已取消子单', async () => {
  const cancelledMain = makeIntake(50, {
    scope: { state: 'cancelled' },
    plan: {
      items: [],
      expansionCheckpoint: { version: 1, runId: 'run-50', phase: 'pending', exhausted: false, rootKey: REPO + '#50', pending: [], deferred: [], rootIssue: { number: 50, title: '已取消主单' } },
    },
  })
  const childOfCancelled = makeIntake(51, { parentKey: REPO + '#50' })
  const activeStandalone = makeIntake(52)
  const intakeStore = makeIntakeStore([cancelledMain, childOfCancelled, activeStandalone])
  const executionStore = makeExecutionStore([])
  const readIssues = []
  const space = { id: SPACE_ID, name: '取消测试空间', lifecycle: { state: 'active' }, repo: { remote: { owner: 'acme', repo: 'service' }, workspaceId: 'ws-1' } }
  const { capacityService } = createCapacityService(
    {},
    {
      store: { getSpace: id => id === SPACE_ID ? space : null, listSpaces: () => [space] },
      intakeStore,
      executionStore,
      readIssue: async ({ ref }) => { readIssues.push(ref.key); throw new Error('should-not-read-cancelled') },
    },
    {
      capacity: 2,
      capacitySettings: {
        paused: () => false,
        configuredCapacity: () => 2,
        effectiveCapacity: () => 2,
        configuredReviewCapacity: () => 1,
        effectiveReviewCapacity: () => 1,
        snapshot: () => ({ pools: { review: {} } }),
      },
      capacityDispatchOverride: async ({ entry }) => ({ sessionId: 'sess-' + entry.number, seats: [{ status: 'held' }], deliveries: [{ id: 'd-' + entry.number, status: 'accepted' }] }),
    },
  )
  assert.equal(capacityService.canContinueHandover(cancelledMain), false)
  assert.equal(capacityService.canContinueHandover(childOfCancelled), false)
  assert.equal(capacityService.canContinueHandover(activeStandalone), true)
  const tick = await capacityService.tick()
  assert.deepEqual(readIssues, [])
  assert.deepEqual(tick.granted, [REPO + '#52'])
})

test('dependency: managerOrderPassed 不把已取消前置当成依赖成功', () => {
  const cancelledPrev = makeIntake(60, { scope: { state: 'cancelled' } })
  const waiting = makeIntake(61, { queue: { ready: false, blockers: [], after: REPO + '#60' } })
  const intakeStore = makeIntakeStore([cancelledPrev, waiting])
  const executionStore = makeExecutionStore([makeExecution(60, { seats: [{ status: 'released', deliveryId: 'del-60' }], deliveries: [{ id: 'del-60', status: 'observed', endKind: 'completed' }] })])
  const reviewStore = { getLatestByIssue: () => ({ executionId: 'exec-60', status: 'passed' }) }
  assert.equal(managerOrderPassed(waiting, { intakeStore, executionStore, reviewStore }), false)
})

test('discover 不重接管或重通知已取消工单，且仍发现无关新工单', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cancel-discover-'))
  try {
    const space = {
      id: SPACE_ID,
      name: '取消测试空间',
      lifecycle: { state: 'active' },
      multiRepoMode: false,
      repo: { remote: { host: 'github.com', owner: 'acme', repo: 'service' }, workspaceId: 'ws-1', workspacePath: '/repo/service' },
    }
    const cancelled = makeIntake(70, { scope: { state: 'cancelled' }, startIntent: { requested: false } })
    const intakeStore = makeIntakeStore([cancelled])
    const svc = createDiscoveryService({
      stateDir: dir,
      store: { getSpace: id => id === SPACE_ID ? space : null, listSpaces: () => [space] },
      intakeStore,
      workspaceRegistry: { get: id => id === 'ws-1' ? { id: 'ws-1', path: '/repo/service', sessionIds: [MAIN_SESSION] } : null, list: () => [{ id: 'ws-1', path: '/repo/service', sessionIds: [MAIN_SESSION] }] },
      adapter: {
        listIssues: async () => [
          { number: 70, title: '已取消工单', state: 'open', labels: ['bug'], author: 'alice', createdAt: '2026-12-30T11:00:00.000Z', updatedAt: '2026-12-30T11:00:00.000Z' },
          { number: 71, title: '无关新工单', state: 'open', labels: ['bug'], author: 'alice', createdAt: '2026-12-30T11:00:00.000Z', updatedAt: '2026-12-30T11:00:00.000Z' },
        ],
      },
      now: () => Date.parse('2026-12-30T10:30:00.000Z'),
    })
    await svc.configure({ spaceId: SPACE_ID, repoKey: REPO, mode: 'all', scope: {}, agent: { session: { id: MAIN_SESSION } } })
    const tick = await svc.tick()
    assert.equal(tick.taken, 1)
    assert.equal(intakeStore.getTakeover({ repoKey: REPO, number: 70 }).scope.state, 'cancelled')
    assert.ok(intakeStore.getTakeover({ repoKey: REPO, number: 71 }))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('inbox 过滤已取消工单及主单已取消子单的待处理异常与依赖视图，同时保留历史事件与交付撤销说明', () => {
  const cancelledMain = makeIntake(80, { scope: { state: 'cancelled' }, queue: { ready: false, after: REPO + '#90' } })
  const childOfCancelled = makeIntake(81, { parentKey: REPO + '#80', queue: { ready: false, after: REPO + '#90' } })
  const cancelledStandalone = makeIntake(82, { scope: { state: 'cancelled' }, queue: { ready: false, after: REPO + '#90' } })
  const unrelatedWaiting = makeIntake(83, { queue: { ready: false, after: REPO + '#82' } })
  const activeExec = makeExecution(83, { status: 'waiting-input', seats: [{ id: 's83', status: 'held', acquiredAt: AT }], deliveries: [{ id: 'd83', status: 'unknown', requestedAt: AT }], autoResendBlocked: true })
  const cancelledExecs = [
    makeExecution(80, { status: 'waiting-input', seats: [{ id: 's80', status: 'held', acquiredAt: AT }], deliveries: [{ id: 'd80', status: 'unknown', requestedAt: AT }], autoResendBlocked: true }),
    makeExecution(81, { deliveries: [{ id: 'd81', status: 'rejected', requestedAt: AT }] }),
    makeExecution(82, { autoResendBlocked: true, deliveries: [{ id: 'd82', status: 'unknown', requestedAt: AT }] }),
  ]
  const intakes = [cancelledMain, childOfCancelled, cancelledStandalone, unrelatedWaiting]
  const executions = [...cancelledExecs, activeExec]

  const pendingActions = projectPendingActions({ intakes, executions })
  assert.ok(pendingActions.length > 0)
  assert.ok(pendingActions.every(item => item.issueKey === REPO + '#83'))

  const snapshot = buildInboxSnapshot({ intakes, executions, nowMs: Date.parse(AT) })
  assert.deepEqual(snapshot.dependencies.map(item => item.issueKey), [REPO + '#83'])
  assert.equal(snapshot.dependencies[0].after, REPO + '#82')
  assert.ok(snapshot.events.some(event => event.issueKey === REPO + '#80'), '历史事件必须保留')
  assert.ok(snapshot.events.some(event => event.issueKey === REPO + '#82'), '历史事件必须保留')

  const delivery = buildDeliveryInbox({
    spaces: [{ id: SPACE_ID, name: '取消测试空间', repos: [] }],
    intakes: [cancelledMain],
    candidates: [{ spaceId: SPACE_ID, mainKey: REPO, mainNumber: 80, repoKey: REPO, status: 'prepared', createdAt: AT }],
  })
  assert.equal(delivery.items[0].status, 'plan-unverified')
  assert.match(delivery.items[0].detail, /主单执行范围已撤销/)
})
