import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { collectReadyQueue, partitionReadyQueue, priorityClassOf, PRIORITY_CLASSES } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { apply } = await import('../plugin/dsh-ghost-hive/index.js')

const A = 'github.com/acme-org/api-doc'
const B = 'github.com/acme-org/proto'
const SPACE = { id: 'space-1', name: '工作空间' }

function tempDir(t, prefix = 'hive221-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function ref(repoKey, number) {
  const repo = repoKey.split('/').pop()
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: `${repoKey}#${number}`, url: `https://${repoKey}/issues/${number}` }
}

function issue(r, title = `工单 ${r.number}`) {
  return { url: r.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' }
}

function plainRecord(repoKey, number, { queue = {}, ...rest } = {}) {
  const r = ref(repoKey, number)
  return {
    id: `intake-${repoKey}-${number}`, spaceId: SPACE.id, spaceName: SPACE.name,
    repoKey, number, title: `工单 ${number}`, url: r.url,
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    startIntent: { requested: true }, issueState: 'OPEN',
    queue: { ready: true, blockers: [], manualPriority: 0, unlockCount: 0, resume: false, readyAt: '2026-03-01T00:00:00.000Z', ...queue },
    ...rest,
  }
}

function take(store, space, repoKey, number, queue = {}) {
  const r = ref(repoKey, number)
  store.takeOver({
    space, ref: r, issue: issue(r), sessionId: space.managerSessionId ?? 'session-user', startRequested: true,
    queue: { ready: true, blockers: [], manualPriority: 0, resume: false, ...queue },
  })
  return r
}

function makeDispatch(execStore) {
  const calls = []
  async function dispatch({ intake, slot, deliveryId }) {
    calls.push({ key: `${intake.repoKey}#${intake.number}`, slotId: slot.slotId, deliveryId })
    const { record } = execStore.acquireSeat({ space: { id: intake.spaceId, name: intake.spaceName }, intake, slot })
    execStore.update(record.id, next => {
      next.deliveries.push({ id: deliveryId, sessionId: `sess-${intake.number}-${next.deliveries.length}`, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return execStore.getById(record.id)
  }
  return { calls, dispatch }
}

test('仓内调整不能挤掉同仓紧急任务或阻碍交付的返修', () => {
  const order = collectReadyQueue([
    plainRecord(A, 1, { queue: { manualPriority: 5 } }),
    plainRecord(A, 2, { queue: { ownerOrder: 1 } }),
    plainRecord(A, 3, { queue: { rework: true, blockingDelivery: true } }),
  ])
  assert.deepEqual(order.map(item => item.number), [1, 3, 2])
})

test('六档默认顺序依次为紧急、阻碍交付返修/恢复、一般返修、等待解除、可解锁多项、普通新单，依赖阻塞项不入队', () => {
  assert.deepEqual(PRIORITY_CLASSES, ['urgent', 'blocking-rework', 'rework', 'waiting-release', 'unlock-many', 'normal'])
  const multiRoot = 'github.com/acme-org/multi'
  const unlockerKey = `${multiRoot}#1`
  const singleRootKey = `${A}#50`
  // Deliberately give lower lanes much earlier readyAt and opposite input order.
  const records = [
    {
      ...plainRecord(A, 50, { queue: { manualPriority: 0, readyAt: '2026-01-01T00:00:00.000Z' } }),
      plan: { version: 1, items: [
        { key: singleRootKey, repoKey: A, number: 50, title: '单解锁', included: true, executableScope: 'ready', dependencies: [], dependencyDetails: [] },
        { key: `${A}#51`, repoKey: A, number: 51, title: '唯一下游', included: true, executableScope: 'takeover-blocked', dependencies: [singleRootKey], dependencyDetails: [{ key: singleRootKey, status: 'waiting' }] },
      ] },
    },
    {
      ...plainRecord(multiRoot, 1, { queue: { manualPriority: 0, readyAt: '2026-06-01T00:00:00.000Z' } }),
      plan: { version: 1, items: [
        { key: unlockerKey, repoKey: multiRoot, number: 1, title: '解锁多项', included: true, executableScope: 'ready', dependencies: [], dependencyDetails: [], queue: { ready: true, readyAt: '2026-06-01T00:00:00.000Z', manualPriority: 0 } },
        { key: `${multiRoot}#2`, repoKey: multiRoot, number: 2, title: '下游2', included: true, executableScope: 'takeover-blocked', dependencies: [unlockerKey], dependencyDetails: [{ key: unlockerKey, status: 'waiting' }] },
        { key: `${multiRoot}#3`, repoKey: multiRoot, number: 3, title: '下游3', included: true, executableScope: 'takeover-blocked', dependencies: [unlockerKey], dependencyDetails: [{ key: unlockerKey, status: 'waiting' }] },
      ] },
    },
    plainRecord(B, 7, { queue: { manualPriority: 0, readyAt: '2026-01-03T00:00:00.000Z' }, safeWait: { active: false, resolvedAt: '2026-01-03T00:00:00.000Z', consumedAt: null } }),
    plainRecord(B, 6, { rework: true, queue: { resume: false, readyAt: '2026-01-04T00:00:00.000Z' } }),
    { ...plainRecord(B, 5), rework: { active: true }, blocksDelivery: true, queue: { ready: true, manualPriority: 0, resume: false, readyAt: '2026-01-05T00:00:00.000Z' } },
    plainRecord(B, 4, { queue: { manualPriority: 2, readyAt: '2026-01-06T00:00:00.000Z' } }),
    plainRecord(A, 3, { queue: { manualPriority: 5, readyAt: '2026-01-07T00:00:00.000Z' } }),
    plainRecord(A, 99, { queue: { ready: false, manualPriority: 999 } }),
  ]
  const ordered = collectReadyQueue(records)
  assert.deepEqual(ordered.map(e => e.key), [
    `${A}#3`, `${B}#4`,
    `${B}#5`,
    `${B}#6`,
    `${B}#7`,
    `${multiRoot}#1`,
    `${A}#50`,
  ])
  assert.deepEqual(ordered.map(e => e.priorityClass), ['urgent', 'urgent', 'blocking-rework', 'rework', 'waiting-release', 'unlock-many', 'normal'])
  const multiEntry = ordered.find(e => e.key === unlockerKey)
  assert.equal(multiEntry.unlockCount, 2)
  assert.equal(ordered.find(e => e.key === singleRootKey).unlockCount, 1)
  assert.deepEqual(collectReadyQueue([...records].reverse()), ordered, '与输入记录顺序无关')
  assert.equal(priorityClassOf({ manualPriority: 1, resume: true, blocksDelivery: true }), 'urgent', '用户紧急指定优先于返修/恢复')
})

test('真实调度器取得名额后的首个派发与就绪顺序一致，未授权/暂停/hold项即使优先级高也不被派发', async (t) => {
  const dir = tempDir(t)
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  const urgentKey = `${A}#9`
  const blockKey = `${B}#8`
  const reworkKey = `${A}#7`
  const normalKey = `${B}#6`
  const unauthKey = `${A}#100`
  const records = [
    plainRecord(B, 6, { queue: { readyAt: '2026-01-01T00:00:00.000Z' } }),
    plainRecord(A, 7, { rework: true, queue: { resume: false, readyAt: '2026-01-02T00:00:00.000Z' } }),
    { ...plainRecord(B, 8), rework: { active: true }, blocksDelivery: true, queue: { ready: true, manualPriority: 0, resume: false, readyAt: '2026-01-03T00:00:00.000Z' } },
    plainRecord(A, 9, { queue: { manualPriority: 3, readyAt: '2026-01-04T00:00:00.000Z' } }),
    plainRecord(A, 100, { startIntent: { requested: false }, queue: { manualPriority: 99, readyAt: '2025-01-01T00:00:00.000Z' } }),
    plainRecord(A, 101, { queue: { manualPriority: 50, hold: 'stopped', readyAt: '2025-01-01T00:00:00.000Z' } }),
  ]
  const readyOrder = collectReadyQueue(records)
  const eligibleKeys = partitionReadyQueue(readyOrder).dispatchable.map(e => e.key)
  assert.deepEqual(eligibleKeys, [urgentKey, blockKey, reworkKey, normalKey])
  assert.ok(partitionReadyQueue(readyOrder).waitingAuthorization.some(e => e.key === unauthKey), '未授权紧急单只在等待授权区')
  assert.ok(partitionReadyQueue(readyOrder).held.some(e => e.key === `${A}#101`), '人工停止的高优先级单只在 held 区')

  const fakePaused = makeDispatch(execStore)
  const spacePausedScheduler = openCapacityBackfill({
    intakeStore: { listTakeovers: () => records }, executionStore: execStore, capacity: 1,
    spaceLifecycle: () => 'paused', dispatch: fakePaused.dispatch,
  })
  assert.deepEqual((await spacePausedScheduler.tick()).granted, [])
  const flagPausedScheduler = openCapacityBackfill({
    intakeStore: { listTakeovers: () => records }, executionStore: execStore, capacity: 1, paused: true,
    dispatch: fakePaused.dispatch,
  })
  assert.deepEqual((await flagPausedScheduler.tick()).granted, [])
  assert.equal(fakePaused.calls.length, 0)

  const fake = makeDispatch(execStore)
  const backfill = openCapacityBackfill({
    intakeStore: { listTakeovers: () => records }, executionStore: execStore, capacity: 1,
    dispatch: fake.dispatch,
  })
  const dispatched = []
  for (let i = 0; i < eligibleKeys.length; i++) {
    const result = await backfill.tick()
    assert.equal(result.granted.length, 1, `第 ${i + 1} 轮恰好发放 1 个开发名额`)
    dispatched.push(...result.granted)
    const again = await backfill.tick()
    assert.deepEqual(again.granted, [])
    const heldExec = execStore.list().filter(r => r.seats.at(-1)?.status === 'held')
    assert.equal(heldExec.length, 1)
    execStore.releaseSeat(heldExec[0].id, { reason: 'round-finished' })
  }
  assert.deepEqual(dispatched, eligibleKeys, '取得名额后的实际动作顺序与就绪队列 dispatchable 顺序完全一致')
  assert.deepEqual(fake.calls.map(c => c.key), eligibleKeys)
  // Extra ticks after all lanes settled never re-dispatch any of them.
  assert.deepEqual((await backfill.tick()).granted, [])
  assert.equal(fake.calls.length, eligibleKeys.length)
})

test('优先级调整与顺序调整持久化且绝不抢占已在运行的正常单', async (t) => {
  const dir = tempDir(t)
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  take(store, SPACE, A, 1, { readyAt: '2026-02-01T00:00:00.000Z' })
  take(store, SPACE, A, 2, { readyAt: '2026-01-15T00:00:00.000Z' })
  take(store, SPACE, B, 3, { readyAt: '2026-01-10T00:00:00.000Z' })
  take(store, SPACE, B, 4, { readyAt: '2026-01-20T00:00:00.000Z' })
  assert.throws(() => store.setQueueOrder({ repoKey: A, number: 1, scope: 'bad', order: 1 }), /调度顺序范围/)
  assert.throws(() => store.setQueueOrder({ repoKey: A, number: 1, scope: 'manager', order: 0 }), /正整数/)
  assert.throws(() => store.setQueueOrder({ repoKey: A, number: 999, scope: 'manager', order: 1 }), /尚未被 Hive 接管/)

  // Manager cross-repo order gives deterministic cross-repo arrangement: B#4, B#3, A#1, A#2.
  store.setQueueOrder({ repoKey: B, number: 4, scope: 'manager', order: 1, sessionId: 'mgr-1' })
  store.setQueueOrder({ repoKey: B, number: 3, scope: 'manager', order: 2, sessionId: 'mgr-1' })
  store.setQueueOrder({ repoKey: A, number: 1, scope: 'manager', order: 3, sessionId: 'mgr-1' })
  store.setQueueOrder({ repoKey: A, number: 2, scope: 'manager', order: 4, sessionId: 'mgr-1' })
  assert.deepEqual(collectReadyQueue(store.listTakeovers()).map(e => e.key), [`${B}#4`, `${B}#3`, `${A}#1`, `${A}#2`])

  // Owner in-repo order on A permutes only A's slots [2, 3]; B stays at [0, 1].
  store.setQueueOrder({ repoKey: A, number: 2, scope: 'owner', order: 1, sessionId: 'owner-a' })
  store.setQueueOrder({ repoKey: A, number: 1, scope: 'owner', order: 2, sessionId: 'owner-a' })
  assert.deepEqual(collectReadyQueue(store.listTakeovers()).map(e => e.key), [`${B}#4`, `${B}#3`, `${A}#2`, `${A}#1`])

  // Clearing A#2 ownerOrder with null restores managerOrder within A (A#1 order 3 before A#2 order 4).
  store.setQueueOrder({ repoKey: A, number: 2, scope: 'owner', order: null, sessionId: 'owner-a' })
  assert.deepEqual(collectReadyQueue(store.listTakeovers()).map(e => e.key), [`${B}#4`, `${B}#3`, `${A}#1`, `${A}#2`])
  const reloaded = openIntakeStore(path.join(dir, 'intakes.json'))
  assert.equal(reloaded.getTakeover({ repoKey: A, number: 1 }).queue.ownerOrder, 2)
  assert.equal('ownerOrder' in reloaded.getTakeover({ repoKey: A, number: 2 }).queue, false)
  assert.equal(reloaded.getTakeover({ repoKey: A, number: 1 }).queue.managerOrder, 3)
  assert.equal(reloaded.getTakeover({ repoKey: A, number: 2 }).activity.at(-1).type, 'queue-order-adjusted')
})

test('运行中的普通新单不被后来的紧急/高顺序任务抢占，释放座位后才轮到新顺序队首', async (t) => {
  const dir = tempDir(t)
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  take(store, SPACE, A, 1, { readyAt: '2026-01-01T00:00:00.000Z' })
  const fake = makeDispatch(execStore)
  const backfill = openCapacityBackfill({ intakeStore: store, executionStore: execStore, capacity: 1, dispatch: fake.dispatch })
  assert.deepEqual((await backfill.tick()).granted, [`${A}#1`])
  const running = execStore.getByIssue(A, 1)
  assert.equal(running.seats.at(-1).status, 'held')

  // While normal A#1 runs, user marks A#2 urgent and manager sets cross-repo order.
  take(store, SPACE, A, 2, { readyAt: '2026-01-02T00:00:00.000Z' })
  store.setManualPriority({ repoKey: A, number: 2, priority: 10, sessionId: 'session-user' })
  store.setQueueOrder({ repoKey: A, number: 2, scope: 'manager', order: 1, sessionId: 'session-user' })
  assert.equal(collectReadyQueue(store.listTakeovers())[0].key, `${A}#2`, '新顺序中 A#2 已排最前')
  const blocked = await backfill.tick()
  assert.deepEqual(blocked.granted, [])
  assert.equal(fake.calls.length, 1, '运行中的正常单不被强制中断或并发挤占')
  assert.equal(execStore.getByIssue(A, 1).seats.at(-1).status, 'held')
  assert.equal(store.getTakeover({ repoKey: A, number: 1 }).startIntent.requested, true, '原单授权与状态未被改写')

  execStore.releaseSeat(running.id, { reason: 'normal-finished' })
  assert.deepEqual((await backfill.tick()).granted, [`${A}#2`], '座位释放后由当前新队首先获得名额')
})

test('重复恢复事件与重复 tick 不重复派发，投递回执为 unknown 时永久阻止自动重发', async (t) => {
  const dir = tempDir(t)
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  take(store, SPACE, A, 1, { resume: true })
  const fake = makeDispatch(execStore)
  const backfill = openCapacityBackfill({ intakeStore: store, executionStore: execStore, capacity: 2, dispatch: fake.dispatch })
  await backfill.tick()
  assert.equal(fake.calls.length, 1)
  // Repeated recovery/takeover events and repeated ticks while running.
  take(store, SPACE, A, 1, { resume: true })
  store.setManualPriority({ repoKey: A, number: 1, priority: 9, sessionId: 'session-user' })
  await backfill.tick()
  await backfill.tick()
  assert.equal(fake.calls.length, 1, '已持有座位且已投递的恢复单绝不重复派发')
  execStore.releaseSeat(execStore.getByIssue(A, 1).id, { reason: 'settled' })
  await backfill.tick()
  assert.equal(fake.calls.length, 1, '已交付轮次在座位释放后也不被普通恢复标记自动重发')

  // Unknown delivery outcome blocks automatic resend durably (autoResendBlocked).
  const dir2 = tempDir(t, 'hive221-unk-')
  const store2 = openIntakeStore(path.join(dir2, 'intakes.json'))
  const execStore2 = openExecutionStore(path.join(dir2, 'executions.json'))
  take(store2, SPACE, A, 5, { resume: true })
  let calls = 0
  const scheduler2 = openCapacityBackfill({
    intakeStore: store2, executionStore: execStore2, capacity: 1,
    dispatch: async ({ intake, slot, deliveryId }) => {
      calls++
      const { record } = execStore2.acquireSeat({ space: { id: SPACE.id, name: SPACE.name }, intake, slot })
      execStore2.update(record.id, next => {
        next.deliveries.push({ id: deliveryId, sessionId: 's5', requestedAt: new Date().toISOString(), status: 'unknown', error: null })
        next.seats.at(-1).deliveryId = deliveryId
      })
      return execStore2.getById(record.id)
    },
  })
  await scheduler2.tick()
  assert.equal(calls, 1)
  execStore2.releaseSeat(execStore2.getByIssue(A, 5).id, { reason: 'recover-check' })
  take(store2, SPACE, A, 5, { resume: true })
  store2.setManualPriority({ repoKey: A, number: 5, priority: 20, sessionId: 'session-user' })
  await scheduler2.tick()
  await scheduler2.tick()
  assert.equal(calls, 1, 'unknown 回执阻止重复恢复重发')
  assert.equal(execStore2.getByIssue(A, 5).autoResendBlocked, true)
})

function repoFacts(dir, repoName) {
  return {
    gitRoot: dir, repoName,
    remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function bootMultiRepoPlugin(t, batch = false) {
  const root = tempDir(t, 'hive221-plugin-')
  const stateDir = path.join(root, 'state')
  const seed = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = seed.createSpace({ name: '项目空间', multiRepoMode: true })
  const coordDir = path.join(root, 'coord')
  const apiDir = path.join(root, 'api-doc')
  const protoDir = path.join(root, 'proto')
  for (const dir of [coordDir, apiDir, protoDir]) fs.mkdirSync(dir, { recursive: true })
  seed.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: '协调仓', path: coordDir }, repoFacts: repoFacts(coordDir, 'coord') })
  seed.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-api', title: 'API 工作区', path: apiDir }, repoFacts: repoFacts(apiDir, 'api-doc') })
  seed.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-proto', title: 'Proto 工作区', path: protoDir }, repoFacts: repoFacts(protoDir, 'proto') })
  seed.setManagerSession({ spaceId: space.id, sessionId: 'session-mgr' })
  seed.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-api', sessionId: 'session-api-owner' })
  seed.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-proto', sessionId: 'session-proto-owner' })
  const spaceObj = seed.getSpace(space.id)

  const intakeSeed = openIntakeStore(path.join(stateDir, 'intakes.json'))
  take(intakeSeed, spaceObj, A, 1, { readyAt: '2026-02-01T00:00:00.000Z' })
  take(intakeSeed, spaceObj, A, 2, { readyAt: '2026-01-01T00:00:00.000Z' })
  take(intakeSeed, spaceObj, B, 3, { readyAt: '2026-01-02T00:00:00.000Z' })
  if (batch) {
    const item = ref(A, 9)
    intakeSeed.takeOver({ space: spaceObj, ref: item, issue: issue(item), sessionId: 'session-mgr', startRequested: false, queue: { ready: true, blockers: [] } })
    intakeSeed.registerPlanHandoff({ space: spaceObj, entries: [{ ref: item }], sessionId: 'session-mgr',
      plan: { version: 1, planId: 'started-plan', handoff: { ownerEnvelopes: [] }, dispatch: { started: true },
        authorization: { mode: 'explicit' }, items: [{ key: item.key, included: true, authorization: { authorized: true } }] } })
  }

  const noop = () => {}
  const captured = []
  const members = new Map([
    ['ws-coord', new Set(['session-mgr'])],
    ['ws-api', new Set(['session-api-owner'])],
    ['ws-proto', new Set(['session-proto-owner'])],
  ])
  const workspaceRegistry = {
    get(id) {
      const set = members.get(id)
      if (!set) return undefined
      const dir = id === 'ws-coord' ? coordDir : id === 'ws-api' ? apiDir : protoDir
      return { id, title: id, path: dir, sessionIds: [...set] }
    },
    list() { return [...members.keys()].map(id => workspaceRegistry.get(id)) },
  }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: { async list() { return { items: [] } } },
    agents: { get() { return undefined } },
    sessions: { get() { return undefined } },
    permissionPresets: {},
    llm: {}, jobs: {}, subagents: {}, userQuestions: {},
    commands: { register: noop },
  }
  const ctx = {
    ...stubs,
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop,
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const { hiveRemote } = apply(ctx, { stateDir })
  const tool = name => captured.find(item => item.name === name)
  return { tool, stateDir, members, hiveRemote, coordDir }
}


test('优先级不绕过生产授权闸 authorizationOf：高优先级但需确认/被拒绝的单不占用名额，放行单按序派发', async t => {
  const dir = tempDir(t)
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  take(store, SPACE, A, 1, { manualPriority: 50, readyAt: '2026-01-01T00:00:00.000Z' })
  take(store, SPACE, A, 2, { manualPriority: 20, readyAt: '2026-01-02T00:00:00.000Z' })
  take(store, SPACE, A, 3, { manualPriority: 1, readyAt: '2026-01-03T00:00:00.000Z' })
  const seen = []
  const backfill = openCapacityBackfill({
    intakeStore: store,
    executionStore: execStore,
    capacity: 1,
    authorizationOf: record => {
      if (record.number === 1) return { effect: 'deny', reason: '测试拒绝' }
      if (record.number === 2) return { effect: 'confirm', reason: '需要用户确认' }
      return { effect: 'allow' }
    },
    dispatch: async ({ entry }) => {
      seen.push(entry.key)
      const r = execStore.acquireSeat({ space: { id: entry.spaceId, name: '工作' }, intake: { id: 'i' + entry.number, repoKey: entry.repoKey, number: entry.number }, slot: entry.slot })
      return execStore.getById(r.record.id)
    },
  })
  const first = await backfill.tick()
  assert.deepEqual(seen, [`${A}#3`], '仅 authorizationOf=allow 的普通单获得名额，manualPriority 50 的 deny 单未派发')
  assert.deepEqual(first.granted, [`${A}#3`])
})

test('真实 resumeOf 产出的可续做 resumePlan 进入一般返修档：优先于等待解除与普通新单，并携带稳定投递键', async t => {
  const dir = tempDir(t)
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  const r20 = take(store, SPACE, A, 20, { readyAt: '2026-03-01T00:00:00.000Z' })
  // Seed one real released round with an accepted delivery for A#20.
  const initialFake = makeDispatch(execStore)
  const initial = openCapacityBackfill({
    intakeStore: { listTakeovers: () => [store.getTakeover({ repoKey: A, number: 20 })] },
    executionStore: execStore, dispatch: initialFake.dispatch, capacity: 1,
  })
  assert.deepEqual((await initial.tick()).granted, [`${A}#20`])
  execStore.releaseSeat(execStore.getByIssue(A, 20).id, { reason: 'seat-released-for-continuation' })
  take(store, SPACE, A, 21, { waitingRelease: true, readyAt: '2026-02-01T00:00:00.000Z' })
  take(store, SPACE, B, 22, { readyAt: '2026-01-01T00:00:00.000Z' })
  const calls = []
  const backfill = openCapacityBackfill({
    intakeStore: store,
    executionStore: execStore,
    capacity: 2,
    isCompleted: () => false,
    resumeOf: (entry) => entry.number === 20 ? { action: 'resume', deliveryId: 'resume-stable-20', instruction: '继续剩余验收', prompt: '继续剩余验收' } : null,
    dispatch: async ({ entry, deliveryId, resume }) => {
      calls.push({ key: entry.key, priorityClass: entry.priorityClass, deliveryId, hasResumePlan: Boolean(resume) })
      return { sessionId: 'session-' + entry.number }
    },
  })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [`${A}#20`, `${A}#21`])
  assert.equal(calls[0].key, `${A}#20`)
  assert.equal(calls[0].priorityClass, 'rework', '带真实 resumePlan 的续做单归入一般返修档')
  assert.equal(calls[0].deliveryId, 'resume-stable-20')
  assert.equal(calls[0].hasResumePlan, true)
  assert.equal(calls[1].key, `${A}#21`)
  assert.equal(calls[1].priorityClass, 'waiting-release')
  void r20
})
test('就绪工具沿用已启动批次中当前工单的授权，原接管意图不变', async t => {
  const { tool, stateDir, hiveRemote } = bootMultiRepoPlugin(t, true)
  const queue = await tool('hive_list_ready_queue').execute({})
  assert.deepEqual(JSON.parse(JSON.stringify(queue)), queue, 'registered tool result must be lossless JSON')
  const row = hiveRemote.board().rows.find(row => row.number === 9)
  assert.equal(row.queuePartition, 'dispatchable')
  assert.equal(row.status, 'queued')
  assert.ok(queue.dispatchable.some(row => row.key === `${A}#9`))
  assert.ok(!queue.waitingAuthorization.some(row => row.key === `${A}#9`))
  const intake = openIntakeStore(path.join(stateDir, 'intakes.json'))
  assert.equal(intake.getTakeover({ repoKey: A, number: 9 }).startIntent.requested, false)
})

test('真实插件入口 hive_adjust_queue_order 工具严格区分主管跨仓与负责人仓内权限并更新实际就绪顺序', async (t) => {
  const { tool, stateDir, members, coordDir } = bootMultiRepoPlugin(t)
  await resumeManagement(tool('hive_lifecycle'), 'session-mgr', coordDir)
  const adjustTool = tool('hive_adjust_queue_order')
  const queueTool = tool('hive_list_ready_queue')
  assert.ok(adjustTool, 'hive_adjust_queue_order 已在正式入口注册')
  assert.ok(queueTool, 'hive_list_ready_queue 已注册')

  const execAs = sessionId => ({ agent: { id: sessionId } })
  const readyKeys = async () => (await queueTool.execute({}, execAs('session-mgr'))).dispatchable.map(e => e.key)
  const before = await readyKeys()
  const baselineOrder = collectReadyQueue(openIntakeStore(path.join(stateDir, 'intakes.json')).listTakeovers()).map(e => e.key)
  assert.deepEqual(before, baselineOrder, '工具 dispatchable 顺序与 collectReadyQueue 就绪顺序一致')

  // Unauthorized: manager cannot set owner scope; owner cannot set manager scope or other repo's order; stranger rejected.
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 1, scope: 'owner', order: 1 }, execAs('session-mgr')), /没有权限/)
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 1, scope: 'manager', order: 1 }, execAs('session-api-owner')), /没有权限/)
  await assert.rejects(adjustTool.execute({ repoKey: B, number: 3, scope: 'owner', order: 1 }, execAs('session-api-owner')), /没有权限/)
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 1, scope: 'manager', order: 1 }, execAs('session-stranger')), /没有权限/)
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 1, scope: 'manager', order: 0 }, execAs('session-mgr')), /正整数/)
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 999, scope: 'manager', order: 1 }, execAs('session-mgr')), /尚未被 Hive 接管/)
  assert.deepEqual(await readyKeys(), before, '所有被拒调整均未改变实际顺序')

  // Manager sets cross-repo order across A and B.
  const mOut = await adjustTool.execute({ repoKey: B, number: 3, scope: 'manager', order: 2 }, execAs('session-mgr'))
  await adjustTool.execute({ repoKey: A, number: 1, scope: 'manager', order: 1 }, execAs('session-mgr'))
  assert.match(adjustTool.output.render(null, mOut)[0].text, /跨仓顺序/)
  assert.deepEqual(await readyKeys(), [`${A}#1`, `${B}#3`, `${A}#2`])

  // Repo A owner reorders A in-repo; B keeps its cross-repo position.
  await adjustTool.execute({ repoKey: A, number: 2, scope: 'owner', order: 1 }, execAs('session-api-owner'))
  await adjustTool.execute({ repoKey: A, number: 1, scope: 'owner', order: 2 }, execAs('session-api-owner'))
  assert.deepEqual(await readyKeys(), [`${A}#2`, `${B}#3`, `${A}#1`])

  members.get('ws-api').delete('session-api-owner')
  await assert.rejects(adjustTool.execute({ repoKey: A, number: 2, scope: 'owner', order: 7 }, execAs('session-api-owner')), /没有权限/)
  // Persisted on disk under the exact repoKey#number and auditable activity.
  const onDisk = openIntakeStore(path.join(stateDir, 'intakes.json'))
  assert.equal(onDisk.getTakeover({ repoKey: A, number: 2 }).queue.ownerOrder, 1)
  assert.equal(onDisk.getTakeover({ repoKey: A, number: 2 }).queue.managerOrder, undefined)
  assert.equal(onDisk.getTakeover({ repoKey: B, number: 3 }).queue.ownerOrder, undefined)
})
