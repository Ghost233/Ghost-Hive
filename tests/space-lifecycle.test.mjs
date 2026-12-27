import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, HiveStoreError, spaceLifecycleOf } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { pauseSpace, archiveSpace, resumeSpace, unbindSpace, listInFlightIssues, analyzeLifecycleCommand, LifecycleError } from '../plugin/dsh-ghost-hive/lib/lifecycle.js'
// The worktree has no node_modules install; resolve DSH peer packages against
// the installed Host exactly as the profile-linked plugin does at runtime.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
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
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const REPO = 'github.com/acme-org/service-alpha'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function workspace(id, dir) {
  return { id, title: path.basename(dir), path: dir }
}

function repoFacts(overrides = {}) {
  return {
    gitRoot: '/repo',
    repoName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    ...overrides,
  }
}

function ref(number, repo = 'service') {
  const repoKey = 'github.com/acme-org/' + repo
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
}

function issueOf(target, title = null) {
  return { url: target.url, title: title ?? '工单 ' + target.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' }
}

function fixture(root) {
  const stateDir = path.join(root, 'state')
  const spacesFile = path.join(stateDir, 'spaces.json')
  return {
    spacesFile,
    store: openHiveStore(spacesFile),
    intakeStore: openIntakeStore(path.join(stateDir, 'intakes.json')),
    executionStore: openExecutionStore(path.join(stateDir, 'executions.json')),
    worktreeStore: openWorktreeStore(path.join(stateDir, 'worktrees.json')),
  }
}

function turnEvents(text) {
  return [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }]
}

function fakeAgent({ text = '', id = 'session-main', cwd = '/repo/service', parentSession = undefined } = {}) {
  return {
    session: {
      id,
      header: { id, cwd, parentSession },
      readEvents: async () => turnEvents(text),
    },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock' }) },
  }
}

function boundFixture(t) {
  const root = tempDir(t)
  const fx = fixture(root)
  const one = path.join(root, 'one')
  fs.mkdirSync(one, { recursive: true })
  const work = fx.store.createSpace({ name: '工作' })
  fx.store.bindWorkspace({ spaceId: work.id, workspace: workspace('ws-1', one), repoFacts: repoFacts({ gitRoot: one }) })
  const personal = fx.store.createSpace({ name: '个人' })
  const workspaceRegistry = fakeRegistry({ 'ws-1': { path: one, sessionIds: ['session-main'] } })
  return { root, ...fx, one, work, personal, workspaceRegistry }
}

function fakeRegistry(entries) {
  return { get: id => (entries[id] ? { id, ...entries[id] } : undefined) }
}

function agentInOne(one, text) {
  return fakeAgent({ text, cwd: one })
}
test('analyzeLifecycleCommand accepts only direct action-first commands and extracts the unbind disposition verbatim', () => {
  const ok = analyzeLifecycleCommand('解除绑定空间 工作，#12 转交新空间继续，执行会话保留。之后随便记录。')
  assert.equal(ok.action, 'unbind')
  assert.equal(ok.spaceName, '工作')
  assert.equal(ok.disposition, '#12 转交新空间继续，执行会话保留', 'later sentences never extend the disposition')
  assert.equal(analyzeLifecycleCommand('暂停空间 Alpha').action, 'pause')
  assert.equal(analyzeLifecycleCommand('archive space Beta').action, 'archive')
  assert.equal(analyzeLifecycleCommand('resume space Gamma').action, 'resume')
  assert.equal(analyzeLifecycleCommand('解除绑定空间「工作」').spaceName, '工作')
  for (const text of [
    '要不要暂停空间 工作？',
    '如果验收过了就归档空间 工作',
    '他说可以暂停空间工作',
    '先不要移除空间 工作',
    '请帮我看看是否需要暂停空间 工作',
    '暂停空间 工作，另外归档空间 个人',
    '随便聊聊',
  ]) {
    const parsed = analyzeLifecycleCommand(text)
    assert.ok(!parsed.action, 'must not authorize: ' + text)
  }
})

test('pause and archive transitions persist, resume restores, and legacy records without lifecycle read as active', async (t) => {
  const { store, spacesFile, work, one, workspaceRegistry } = boundFixture(t)
  assert.equal(spaceLifecycleOf(store.getSpace(work.id)), 'active')
  assert.equal(store.getSpace(work.id).lifecycle, undefined)

  const paused = await pauseSpace({ store, workspaceRegistry, spaceId: work.id, reason: '  现场冻结  ', agent: agentInOne(one, '暂停空间 工作') })
  assert.equal(paused.lifecycle.state, 'paused')
  assert.equal(paused.lifecycle.reason, '现场冻结')
  assert.match(paused.lifecycle.since, /^\d{4}-/)

  const archived = await archiveSpace({ store, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '归档空间 工作') })
  assert.equal(archived.lifecycle.state, 'archived')
  assert.equal(archived.lifecycle.reason, null)

  const reopened = openHiveStore(spacesFile)
  assert.equal(spaceLifecycleOf(reopened.getSpace(work.id)), 'archived')
  const resumed = await resumeSpace({ store: reopened, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '恢复空间 工作') })
  assert.equal(resumed.lifecycle.state, 'active')
  assert.equal(reopened.isRemovedSpace(work.id), false)
  assert.throws(() => store.setSpaceLifecycle({ spaceId: work.id, state: 'deleted' }), error => error instanceof HiveStoreError && error.code === 'INVALID_LIFECYCLE')
  fs.writeFileSync(spacesFile, JSON.stringify({ version: 1, spaces: [{ id: 'space-legacy', name: '旧', multiRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', repo: null }] }))
  const legacy = openHiveStore(spacesFile)
  assert.equal(spaceLifecycleOf(legacy.getSpace('space-legacy')), 'active')
  assert.deepEqual(legacy.listSpaces().map(item => item.id), ['space-legacy'])
  fs.writeFileSync(spacesFile, JSON.stringify({ version: 1, spaces: [{ id: 'space-bad', name: '坏', multiRepoMode: false, lifecycle: { state: 'frozen', since: '2026-01-01T00:00:00.000Z', reason: null }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', repo: null }] }))
  assert.throws(() => openHiveStore(spacesFile), /invalid space lifecycle/)
})

test('paused spaces keep every binding and stay in the default view; archived leave it and come back on resume', async (t) => {
  const { store, work, personal, one, workspaceRegistry } = boundFixture(t)
  const paused = await pauseSpace({ store, workspaceRegistry, spaceId: work.id, reason: '在途核对', agent: agentInOne(one, '暂停空间 工作') })
  assert.equal(paused.repo.workspaceId, 'ws-1')
  assert.deepEqual(store.listSpaces().map(item => item.id), [work.id, personal.id])
  await archiveSpace({ store, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '归档空间 工作') })
  assert.deepEqual(store.listSpaces().map(item => item.id), [personal.id])
  const withArchived = store.listSpaces({ includeArchived: true })
  assert.deepEqual(withArchived.map(item => item.id), [work.id, personal.id])
  assert.equal(withArchived.find(item => item.id === work.id).repo.workspaceId, 'ws-1')
  await resumeSpace({ store, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '恢复空间 工作') })
  assert.deepEqual(store.listSpaces().map(item => item.id), [work.id, personal.id])
  assert.equal(store.getSpace(work.id).repo.devBranch.name, 'dev')
})
test('lifecycle gate: model-chosen target, wrong origin, non-main session and non-commands all write nothing', async (t) => {
  const { store, work, personal, one, workspaceRegistry } = boundFixture(t)
  const other = path.join(path.dirname(one), 'elsewhere')
  fs.mkdirSync(other, { recursive: true })
  const cases = [
    ['target mismatch: command names 个人 but args say 工作', fakeAgent({ text: '暂停空间 个人', cwd: one }), 'pause', work.id],
    ['unknown space name', fakeAgent({ text: '暂停空间 不存在的空间', cwd: one }), 'pause', work.id],
    ['session not in the bound workspace', fakeAgent({ text: '暂停空间 工作', cwd: other }), 'pause', work.id],
    ['subagent session', fakeAgent({ text: '暂停空间 工作', cwd: one, parentSession: 'session-parent' }), 'pause', work.id],
    ['discussion instead of command', fakeAgent({ text: '要不要暂停空间 工作？', cwd: one }), 'pause', work.id],
    ['action mismatch: user said pause, model called archive', fakeAgent({ text: '暂停空间 工作', cwd: one }), 'archive', work.id],
  ]
  for (const [label, agent, action, spaceId] of cases) {
    const fn = action === 'pause' ? pauseSpace : archiveSpace
    await assert.rejects(() => fn({ store, workspaceRegistry, spaceId, agent }), error => error instanceof Error && error.message.trim() !== '', label)
  }
  assert.equal(store.getSpace(work.id).lifecycle, undefined, '工作 untouched')
  assert.equal(store.getSpace(personal.id).lifecycle, undefined, '个人 untouched')
})

test('ready queue holds paused/archived space entries with explicit reasons while other spaces stay dispatchable', async () => {
  const entries = collectReadyQueue([
    { repoKey: REPO, number: 1, spaceId: 'space-a', startIntent: { requested: true }, queue: { ready: true } },
    { repoKey: REPO, number: 2, spaceId: 'space-b', startIntent: { requested: true }, queue: { ready: true } },
    { repoKey: REPO, number: 3, spaceId: 'space-c', startIntent: { requested: true }, queue: { ready: true } },
  ])
  const states = { 'space-a': 'paused', 'space-b': 'archived', 'space-c': 'active' }
  const queue = partitionReadyQueue(entries, { spaceLifecycle: spaceId => states[spaceId] ?? 'active' })
  assert.deepEqual(queue.dispatchable.map(entry => entry.key), [REPO + '#3'])
  assert.deepEqual(queue.held.map(entry => [entry.key, entry.dispatchReason]), [
    [REPO + '#1', '空间已暂停，停止自动推进'],
    [REPO + '#2', '空间已归档，不再调度'],
  ])
  const legacy = partitionReadyQueue(entries)
  assert.equal(legacy.dispatchable.length, 3)
  const removed = partitionReadyQueue(entries, { spaceLifecycle: spaceId => spaceId === 'space-a' ? 'unbound' : 'active' })
  assert.deepEqual(removed.held.map(entry => [entry.key, entry.dispatchReason]), [[REPO + '#1', '空间已解除绑定，不再调度（仅保留历史记录）']])
})

function seedTicket(fx, space, number, { startRequested = true, state = 'OPEN' } = {}) {
  const target = ref(number)
  fx.intakeStore.takeOver({ space, ref: target, issue: { ...issueOf(target), state }, sessionId: 'session-main', startRequested, queue: { ready: true, blockers: [], manualPriority: 0 } })
  return target
}

function holdSeat(fx, space, target, slotId) {
  const slot = { slotId, status: 'granted', spaceId: space.id, issueKey: target.key, resources: [] }
  const acquired = fx.executionStore.acquireSeat({ space, intake: fx.intakeStore.getTakeover(target), slot })
  fx.executionStore.update(acquired.record.id, next => { next.deliveries.push({ id: 'delivery-' + slotId, sessionId: 'session-exec', requestedAt: '2026-12-21T01:00:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null }) })
  return acquired.record.id
}

test('an open issue with a settled round stays in-flight until issue closure', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  const live = seedTicket(fx, space, 12)
  const roundEnded = seedTicket(fx, space, 13)
  const settledOpen = seedTicket(fx, space, 14)
  const settledResume = seedTicket(fx, space, 15)
  const closed = seedTicket(fx, space, 16, { state: 'CLOSED' })
  holdSeat(fx, space, live, 'slot-12')
  const endedId = holdSeat(fx, space, roundEnded, 'slot-13')
  fx.executionStore.releaseSeat(endedId, { reason: 'round-settled' })
  const doneId = holdSeat(fx, space, settledOpen, 'slot-14')
  fx.executionStore.update(doneId, next => { next.status = 'settled' })
  fx.executionStore.releaseSeat(doneId, { reason: 'round-settled' })
  const resumeId = holdSeat(fx, space, settledResume, 'slot-15')
  fx.executionStore.update(resumeId, next => { next.status = 'settled' })
  fx.intakeStore.takeOver({ space, ref: ref(15), issue: issueOf(ref(15), '工单 15'), sessionId: 'session-main', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0, resume: true } })
  const inFlight = () => listInFlightIssues({ intakeStore: fx.intakeStore, executionStore: fx.executionStore, spaceId: space.id }).map(item => item.key)
  assert.deepEqual(inFlight(), [live.key, roundEnded.key, settledOpen.key, settledResume.key])
  holdSeat(fx, space, closed, 'slot-16')
  assert.ok(inFlight().includes(closed.key), 'a closed issue still holding a seat needs a disposition')
})
test('unbind refuses without a user-stated destination, then removes only the space record with the user words on file', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  const flying = seedTicket(fx, space, 12)
  const done = seedTicket(fx, space, 13, { state: 'CLOSED' })
  const idle = seedTicket(fx, space, 14, { startRequested: false })
  holdSeat(fx, space, flying, 'slot-12')
  const doneId = holdSeat(fx, space, done, 'slot-13')
  fx.executionStore.update(doneId, next => { next.status = 'settled' })
  fx.executionStore.releaseSeat(doneId, { reason: 'round-settled' })
  fx.worktreeStore.register({ spaceId: space.id, repoKey: flying.repoKey, number: 12, path: path.join(fx.root, 'wt-12'), repoIdentity: fx.one, branch: 'issue/12', baseRef: 'refs/remotes/origin/dev', baseCommit: 'a'.repeat(40) })

  assert.deepEqual(listInFlightIssues({ intakeStore: fx.intakeStore, executionStore: fx.executionStore, spaceId: space.id }).map(item => item.key), [flying.key])

  await assert.rejects(
    () => unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '解除绑定空间 工作') }),
    error => error instanceof LifecycleError && error.code === 'IN_FLIGHT_DESTINATION_REQUIRED' && error.message.includes(flying.key),
  )
  assert.ok(fx.store.getSpace(space.id), 'refused unbind must keep the space')

  const text = '解除绑定空间 工作，#12 转交新空间继续，执行会话保留'
  const result = await unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, text) })
  assert.equal(result.removed.id, space.id)
  assert.equal(result.disposition, '#12 转交新空间继续，执行会话保留')
  assert.deepEqual(result.inFlight.map(item => item.key), [flying.key])
  assert.deepEqual(result.preserved, { intakes: 3, executions: 2, worktrees: 1 })
  assert.equal(fx.store.getSpace(space.id), undefined)
  assert.equal(fx.store.isRemovedSpace(space.id), true)

  const ticket = fx.intakeStore.getTakeover(flying)
  assert.equal(ticket.activity.at(-1).type, 'space-unbound')
  assert.equal(ticket.activity.at(-1).disposition, '#12 转交新空间继续，执行会话保留')
  assert.equal(ticket.startIntent.requested, true, 'ticket content preserved')
  assert.equal(fx.executionStore.getByIssue(flying.repoKey, 12).seats.at(-1).status, 'held', 'execution seat preserved')
  assert.equal(fx.worktreeStore.getByIssue(flying.repoKey, 12).branch, 'issue/12', 'worktree registration preserved')

  const reopened = fixture(fx.root)
  assert.equal(reopened.store.getSpace(space.id), undefined)
  assert.equal(reopened.store.isRemovedSpace(space.id), true, 'removal tombstone survives restart')
  assert.equal(reopened.intakeStore.listTakeovers().length, 3, 'tickets survive restart')
  assert.equal(reopened.executionStore.list().length, 2)
  assert.equal(reopened.worktreeStore.list().length, 1)

  const nextSpace = reopened.store.createSpace({ name: '新空间' })
  const bound = reopened.store.bindWorkspace({ spaceId: nextSpace.id, workspace: workspace('ws-1', fx.one), repoFacts: repoFacts({ gitRoot: fx.one }) })
  assert.equal(bound.repo.workspaceId, 'ws-1', 'removed space frees its workspace for rebinding')
})

test('unbind without in-flight tickets needs no disposition and still preserves records', async (t) => {
  const fx = boundFixture(t)
  const idle = seedTicket(fx, fx.work, 21, { startRequested: false })
  const result = await unbindSpace({ ...fx, spaceId: fx.work.id, agent: agentInOne(fx.one, '解除绑定空间 工作') })
  assert.equal(result.inFlight.length, 0)
  assert.equal(result.disposition, '')
  assert.equal(result.preserved.intakes, 1)
  assert.equal(fx.store.getSpace(fx.work.id), undefined)
  assert.ok(idle)
  await assert.rejects(() => unbindSpace({ ...fx, spaceId: fx.work.id, agent: agentInOne(fx.one, '解除绑定空间 工作') }), error => error instanceof LifecycleError && error.code === 'SPACE_NOT_FOUND')
})

test('unbind keeps the space when a disposition record fails, and retry is safe without duplicates', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  seedTicket(fx, space, 31)
  seedTicket(fx, space, 32)
  const original = fx.intakeStore.recordSpaceUnbound.bind(fx.intakeStore)
  let calls = 0
  fx.intakeStore.recordSpaceUnbound = payload => {
    calls += 1
    if (calls === 2) throw new Error('磁盘写入失败')
    return original(payload)
  }
  await assert.rejects(
    () => unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '解除绑定空间 工作，#31 #32 全部移交新空间') }),
    error => error instanceof LifecycleError && error.code === 'DISPOSITION_RECORD_FAILED',
  )
  assert.ok(fx.store.getSpace(space.id), 'space kept on partial record failure')
  assert.equal(fx.intakeStore.getTakeover(ref(31)).activity.filter(entry => entry.type === 'space-unbound').length, 1)
  assert.equal(fx.intakeStore.getTakeover(ref(32)).activity.filter(entry => entry.type === 'space-unbound').length, 0)
  fx.intakeStore.recordSpaceUnbound = original
  const result = await unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '解除绑定空间 工作，#31 #32 全部移交新空间') })
  assert.equal(result.removed.id, space.id)
  assert.equal(fx.intakeStore.getTakeover(ref(31)).activity.filter(entry => entry.type === 'space-unbound').length, 1, 'retry does not duplicate the first ticket note')
  assert.equal(fx.intakeStore.getTakeover(ref(32)).activity.filter(entry => entry.type === 'space-unbound').length, 1)
})

test('model-composed disposition text never authorizes: only the user words in the current turn count', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  seedTicket(fx, space, 41)
  // The model supplies a disposition argument, but the user turn has none: refused, zero writes.
  await assert.rejects(
    () => unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '解除绑定空间 工作') }),
    error => error instanceof LifecycleError && error.code === 'IN_FLIGHT_DESTINATION_REQUIRED',
  )
  assert.ok(fx.store.getSpace(space.id))
  // Reported speech about a destination is still not a direct decision.
  await assert.rejects(
    () => unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '他说可以解除绑定空间 工作，#41 转交出去') }),
    error => error instanceof LifecycleError && error.code === 'EXPLICIT_INTENT_REQUIRED',
  )
  assert.equal(fx.intakeStore.getTakeover(ref(41)).activity.filter(entry => entry.type === 'space-unbound').length, 0, 'zero disposition writes')
})
test('a removed space stays visible as stopped-scheduling history and is never backfilled', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  seedTicket(fx, space, 51)
  await unbindSpace({ ...fx, spaceId: space.id, agent: agentInOne(fx.one, '解除绑定空间 工作，#51 移交新空间') })
  const lifecycleOf = spaceId => {
    const found = fx.store.getSpace(spaceId)
    if (found) return spaceLifecycleOf(found)
    return fx.store.isRemovedSpace(spaceId) ? 'unbound' : null
  }
  const queue = partitionReadyQueue(collectReadyQueue(fx.intakeStore.listTakeovers()), { spaceLifecycle: lifecycleOf })
  assert.equal(queue.dispatchable.length, 0)
  assert.deepEqual(queue.held.map(entry => [entry.key, entry.dispatchReason]), [[ref(51).key, '空间已解除绑定，不再调度（仅保留历史记录）']])

  const calls = []
  const { capacityService } = createCapacityService({}, {
    ...fx,
    multiRepo: { allSpaceRepos, repositoryKey },
  }, {
    capacity: 5,
    capacityDispatchOverride: async ({ intake }) => { calls.push(intake.repoKey + '#' + intake.number); return { sessionId: 'session-exec', seats: [{ status: 'held' }] } },
  })
  const tick = await capacityService.tick()
  assert.deepEqual(calls, [], 'removed space orders are never dispatched')
  assert.equal(tick.granted.length, 0)
})

test('settle protection: releasing a paused space seat refills other spaces only, never the paused one', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  seedTicket(fx, space, 61)
  const personalTicket = ref(71, 'personal')
  fx.intakeStore.takeOver({ space: fx.personal, ref: personalTicket, issue: issueOf(personalTicket), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
  const heldId = holdSeat(fx, space, ref(61), 'slot-61')
  await pauseSpace({ store: fx.store, workspaceRegistry: fx.workspaceRegistry, spaceId: space.id, agent: agentInOne(fx.one, '暂停空间 工作') })
  const calls = []
  const dispatch = async ({ space: resolved, intake, slot }) => {
    calls.push(intake.repoKey + '#' + intake.number)
    const { record } = fx.executionStore.acquireSeat({ space: resolved, intake, slot })
    return fx.executionStore.getById(record.id)
  }
  const open = () => openCapacityBackfill({
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    dispatch,
    capacity: 5,
    spaceLifecycle: spaceId => {
      const found = fx.store.getSpace(spaceId)
      return found ? spaceLifecycleOf(found) : null
    },
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
  })
  fx.executionStore.releaseSeat(heldId, { reason: 'native-settle' })
  const tick = await open().tick()
  assert.deepEqual(tick.granted, [personalTicket.key], 'freed seat serves the other space only')
  assert.deepEqual(calls, [personalTicket.key])
})

test('paused and archived spaces resume dispatch only after resume', async (t) => {
  const fx = boundFixture(t)
  const space = fx.work
  const target = seedTicket(fx, space, 81)
  const calls = []
  const dispatch = async ({ space: resolved, intake, slot }) => {
    calls.push(intake.repoKey + '#' + intake.number)
    const { record } = fx.executionStore.acquireSeat({ space: resolved, intake, slot })
    return fx.executionStore.getById(record.id)
  }
  const open = () => openCapacityBackfill({
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    dispatch,
    capacity: 5,
    spaceLifecycle: spaceId => {
      const found = fx.store.getSpace(spaceId)
      return found ? spaceLifecycleOf(found) : null
    },
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
  })
  await pauseSpace({ store: fx.store, workspaceRegistry: fx.workspaceRegistry, spaceId: space.id, agent: agentInOne(fx.one, '暂停空间 工作') })
  assert.deepEqual((await open().tick()).granted, [])
  assert.deepEqual(calls, [])
  await resumeSpace({ store: fx.store, workspaceRegistry: fx.workspaceRegistry, spaceId: space.id, agent: agentInOne(fx.one, '恢复空间 工作') })
  assert.deepEqual((await open().tick()).granted, [target.key])
  assert.deepEqual(calls, [target.key])
  await archiveSpace({ store: fx.store, workspaceRegistry: fx.workspaceRegistry, spaceId: space.id, agent: agentInOne(fx.one, '归档空间 工作') })
  const archivedTick = await open().tick()
  assert.deepEqual(archivedTick.granted, [])
  assert.deepEqual(calls, [target.key])
  assert.equal(fx.intakeStore.getTakeover(target).activity.filter(entry => entry.type === 'takeover').length, 1, 'archiving does not mutate tickets')
})
test('same cwd without native registry membership, same-name spaces and explicit-ID commands', async (t) => {
  const { store, work, one, workspaceRegistry } = boundFixture(t)
  // Same cwd, but the native registry does not list this session as a workspace member.
  const outsiderRegistry = fakeRegistry({ 'ws-1': { path: one, sessionIds: ['session-someone-else'] } })
  await assert.rejects(
    () => pauseSpace({ store, workspaceRegistry: outsiderRegistry, spaceId: work.id, agent: agentInOne(one, '暂停空间 工作') }),
    error => error instanceof LifecycleError && error.code === 'WORKSPACE_MISMATCH',
  )
  assert.equal(store.getSpace(work.id).lifecycle, undefined, 'zero writes for non-member')

  // Two spaces share the name 同名: the name is ambiguous even when args match one of them.
  const alphaDir = path.join(path.dirname(one), 'alpha')
  fs.mkdirSync(alphaDir, { recursive: true })
  const alpha = store.createSpace({ name: '同名' })
  store.bindWorkspace({ spaceId: alpha.id, workspace: workspace('ws-alpha', alphaDir), repoFacts: repoFacts({ gitRoot: alphaDir, repoName: 'alpha', remote: { name: 'origin', url: 'https://github.com/acme-org/alpha.git', host: 'github.com', owner: 'acme-org', repo: 'alpha' } }) })
  store.createSpace({ name: '同名' })
  const memberRegistry = fakeRegistry({
    'ws-1': { path: one, sessionIds: ['session-main'] },
    'ws-alpha': { path: alphaDir, sessionIds: ['session-main'] },
  })
  await assert.rejects(
    () => pauseSpace({ store, workspaceRegistry: memberRegistry, spaceId: alpha.id, agent: agentInOne(alphaDir, '暂停空间 同名') }),
    error => error instanceof LifecycleError && error.code === 'AMBIGUOUS_SPACE',
  )
  assert.equal(store.getSpace(alpha.id).lifecycle, undefined, 'ambiguity cannot be resolved by tool parameters')

  // Explicit space ID in the command disambiguates and authorizes normally.
  const byId = await pauseSpace({ store, workspaceRegistry: memberRegistry, spaceId: alpha.id, agent: agentInOne(alphaDir, '暂停空间 ' + alpha.id) })
  assert.equal(byId.lifecycle.state, 'paused', 'explicit-ID command is the supported normal path')
})

test('reserved-but-undelivered candidates are stopped at dispatch time when the space pauses', async (t) => {
  const root = tempDir(t)
  const store = openExecutionStore(path.join(root, 'executions.json'))
  const states = { 'space-a': 'active', 'space-b': 'active' }
  const records = [
    { repoKey: REPO, number: 1, spaceId: 'space-a', spaceName: '甲', title: '甲#1', createdAt: '2026-12-21T00:00:00.000Z', startIntent: { requested: true }, queue: { ready: true } },
    { repoKey: REPO, number: 2, spaceId: 'space-b', spaceName: '乙', title: '乙#2', createdAt: '2026-12-21T00:00:00.000Z', startIntent: { requested: true }, queue: { ready: true } },
  ]
  const calls = []
  const dispatch = async ({ space, intake, slot }) => {
    calls.push(intake.repoKey + '#' + intake.number)
    const acquired = store.acquireSeat({ space, intake, slot })
    return store.getById(acquired.record.id)
  }
  const backfill = openCapacityBackfill({
    intakeStore: { listTakeovers: () => records },
    executionStore: store,
    dispatch,
    capacity: 10,
    spaceLifecycle: spaceId => states[spaceId] ?? 'active',
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
  })
  const started = backfill.start()
  // The user pauses 甲 after reservations exist but before native dispatch begins.
  states['space-a'] = 'paused'
  const results = await Promise.all(started.pending)
  const stopped = results.find(item => item.issueKey === REPO + '#1')
  const delivered = results.find(item => item.issueKey === REPO + '#2')
  assert.equal(stopped.ok, false)
  assert.equal(stopped.stopped, 'space-lifecycle')
  assert.match(stopped.error, /空间已暂停，停止自动推进/)
  assert.equal(delivered.ok, true, 'other spaces still dispatch')
  assert.deepEqual(calls, [REPO + '#2'])
  assert.equal(store.list().length, 1, 'only the delivered round holds a seat')
  const snapshot = backfill.snapshot()
  assert.equal(snapshot.free, 9, 'stopped reservation freed; the delivered round holds its seat')
  assert.equal(snapshot.reservations.length, 0, 'no reservation leaks')
})

test('Remote default board/inbox exclude archived spaces while seats, records, task detail and other spaces stay intact', async (t) => {
  const { store, intakeStore, executionStore, work, personal, one, workspaceRegistry } = boundFixture(t)
  const r201 = ref(201, 'service-alpha')
  const r301 = ref(301, 'service-beta')
  const queue = { ready: true, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false }
  intakeStore.takeOver({ space: { id: work.id, name: '工作' }, ref: r201, issue: issueOf(r201), sessionId: 'session-work', startRequested: true, queue, plan: { version: 1, items: [{ key: r201.key, included: true, executableScope: 'ready' }] } })
  intakeStore.takeOver({ space: { id: personal.id, name: '个人' }, ref: r301, issue: issueOf(r301), sessionId: 'session-personal', startRequested: true, queue })
  const acquired = executionStore.acquireSeat({ space: { id: work.id, name: '工作' }, intake: intakeStore.getTakeover(r201), slot: { slotId: 'slot-201', status: 'granted', issueKey: r201.key, spaceId: work.id, resources: [] } })
  executionStore.update(acquired.record.id, next => {
    // 45 天前：历史事件已过期，当前行由未决投影承接（过期仍当前事项的默认路径）。
    next.deliveries.push({ id: 'd-201', sessionId: 'session-exec', requestedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' })
  })
  const fake = {
    store, intakeStore, executionStore, reminders: null, inboxReads: null, decisions: null, capacityService: null,
    registry: { list: () => [] }, ctx: { get: () => undefined },
  }
  const board = () => HiveRemoteService.prototype.board.call(fake)
  const inbox = () => HiveRemoteService.prototype.inbox.call(fake)

  const before = board()
  assert.deepEqual(before.rows.map(row => row.key).sort(), [r201.key, r301.key].sort())
  assert.equal(before.metrics.occupancy.source, 'seats')
  assert.equal(before.metrics.occupancy.occupied, 1, 'held seat counts before archive')
  const inboxBefore = inbox()
  assert.ok(inboxBefore.pending.some(item => item.issueKey === r201.key), 'work pending row visible before archive')
  assert.ok(inboxBefore.events.some(event => event.issueKey === r201.key), 'work takeover history still visible before archive')

  await archiveSpace({ store, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '归档空间 工作') })

  const after = board()
  assert.deepEqual(after.rows.map(row => row.key), [r301.key], 'archived space leaves the default board rows')
  assert.equal(after.metrics.occupancy.occupied, 1, 'a hidden archived space never releases its real held seat')
  assert.equal(after.metrics.occupancy.source, 'seats')
  const inboxAfter = inbox()
  assert.ok(!inboxAfter.pending.some(item => item.issueKey === r201.key), 'archived space leaves the default pending lane')
  assert.ok(!inboxAfter.events.some(event => event.issueKey === r201.key), 'archived space leaves the default history')
  assert.ok(inboxAfter.events.some(event => event.issueKey === r301.key), 'other space keeps its own inbox history and keeps advancing')
  assert.equal(inboxAfter.filters.all, inboxAfter.events.length, 'default view counts match the visible scope')

  // Archive is not an approval and changes no business state on disk.
  const kept = intakeStore.getTakeover(r201)
  assert.equal(kept.startIntent.requested, true, 'authorization state untouched by archive')
  assert.equal(kept.takeover.state, 'taken-over')
  assert.equal(executionStore.list().length, 1, 'execution registration stays on disk')

  // The per-key detail path (native recovery) still resolves the archived issue.
  const detail = await HiveRemoteService.prototype.taskDetail.call(fake, r201.repoKey, 201)
  assert.equal(detail.key, r201.key)
  assert.ok(detail.key === r201.key && (detail.flow.length >= 0), 'archived issues still resolve through the per-key detail path')

  await resumeSpace({ store, workspaceRegistry, spaceId: work.id, agent: agentInOne(one, '恢复空间 工作') })
  const restored = board()
  assert.deepEqual(restored.rows.map(row => row.key).sort(), [r201.key, r301.key].sort())
  assert.equal(restored.metrics.occupancy.occupied, 1)
  assert.ok(inbox().pending.some(item => item.issueKey === r201.key), 'resume brings the pending row back')
})
