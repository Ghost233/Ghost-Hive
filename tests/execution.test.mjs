import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openExecutionStore, ExecutionStoreError } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { listedDirectory, dispatchIssueExecution, syncExecution, buildDispatchPrompt } from '../plugin/dsh-ghost-hive/lib/execution.js'

const BASE_COMMIT = 'a'.repeat(40)

test('cold executors use the last native directory change and never assume an unreadable history is idle', async () => {
  const row = { sessionId: 'cold', cwd: '/repo' }
  const workingDirectory = { get() { throw new Error('no live session') } }
  const controller = { events: async () => ({ records: [12, 13].map(seq => ({
    type: 'workspace-root/change', seq, data: { cwd: '/repo/.worktree/issue-' + seq },
  })), hasMore: false }) }
  assert.equal(await listedDirectory(row, null, workingDirectory, controller), '/repo/.worktree/issue-13')
  controller.events = async () => { throw new Error('unreadable') }
  await assert.rejects(listedDirectory(row, null, workingDirectory, controller), /unreadable/)
})

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-execution-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeSpace(worktreePath, id = 'space-1') {
  return {
    id,
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspaceTitle: 'checkout',
      workspacePath: worktreePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

function makeIntake(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 22,
    url: 'https://github.com/acme-org/service/issues/22',
    title: 'Dispatch execution session',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
    ...overrides,
  }
}

function makeSlot(intake, overrides = {}) {
  return { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}`, ...overrides }
}

function notFound() {
  const error = new Error('Session not found')
  error.name = 'ApiSessionNotFound'
  return error
}

function makeWorkspaceRegistry() {
  const items = []
  return {
    items,
    list() { return [...items] },
    get(id) { return items.find(item => item.id === id) },
    async create(workspacePath, title) {
      const existing = items.find(item => item.path === workspacePath)
      if (existing) return existing
      const workspace = {
        id: `workspace-${items.length + 1}`,
        path: workspacePath,
        title: title ?? null,
        sessionIds: [],
        async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) },
      }
      items.push(workspace)
      return workspace
    },
  }
}

function makeSessionController() {
  const sessions = new Map()
  const calls = { created: [], prompted: [], models: [], events: 0, lists: 0, states: 0 }
  const extraRows = []
  let counter = 0
  let nextPromptMode = 'auto'
  let promptDelayMs = 0

  function push(session, type, data = {}) {
    const seq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    session.events.push({ seq, type, time: Date.now(), data })
    session.state.cursor = seq
    return session.events.at(-1)
  }

  function startTurn(session, requestId) {
    const turn = session.events.filter(event => event.type === 'turn/start').length + 1
    push(session, 'turn/start', { turn })
    push(session, 'agent/inbox/spliced', { target: 'next-turn', inserted: [{ source: { kind: 'user', rpcId: requestId }, role: 'user', content: [] }] })
    push(session, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [] })
    return turn
  }

  const controller = {
    calls,
    sessions,
    extraRows,
    setNextPromptMode(mode) { nextPromptMode = mode },
    setPromptDelay(ms) { promptDelayMs = ms },
    append(sessionId, type, data) {
      const session = sessions.get(sessionId)
      const event = push(session, type, data)
      if (type === 'turn/start') { session.state.active = true; session.state.running = true }
      if (type === 'turn/end') session.state.running = false
      return event
    },
    finishTurn(sessionId) {
      const session = sessions.get(sessionId)
      const turn = session.events.filter(event => event.type === 'turn/start').length
      push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok' }] } })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
    },
    async create({ cwd, workspaceId }) {
      const id = `session-${++counter}`
      sessions.set(id, { id, cwd, events: [], prompted: new Set(), state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } })
      calls.created.push({ id, cwd, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      calls.prompted.push(request)
      if (promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, promptDelayMs))
      const session = sessions.get(request.sessionId)
      if (!session) throw notFound()
      if (session.prompted.has(request.requestId)) return { accepted: true }
      const mode = nextPromptMode
      nextPromptMode = 'auto'
      if (mode === 'reject') return { accepted: false, reason: 'prompt content rejected' }
      if (mode === 'throw') throw new Error('transport reset before admission')
      session.prompted.add(request.requestId)
      const turn = startTurn(session, request.requestId)
      if (mode === 'hold') {
        session.state = { cursor: session.events.at(-1).seq, active: true, running: true, queue: [], pendingInput: ['question'] }
        return { accepted: true }
      }
      if (mode === 'land-then-throw') {
        session.state = { cursor: session.events.at(-1).seq, active: true, running: true, queue: [], pendingInput: [] }
        throw new Error('connection closed after admission')
      }
      push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok' }] } })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    async events({ address, beforeSeq }) {
      calls.events += 1
      const session = sessions.get(address.sessionId)
      if (!session) throw notFound()
      const events = session.events.filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false, cursor: session.events.at(-1)?.seq ?? 0 }
    },
    async list() {
      calls.lists += 1
      const rows = [...sessions.values()].map(session => ({
        sessionId: session.id,
        cwd: session.cwd,
        running: session.state.running,
        agentAvailable: true,
        blank: session.events.length === 0,
      }))
      return { items: [...rows, ...extraRows] }
    },
    async state({ sessionId }) {
      calls.states += 1
      const session = sessions.get(sessionId)
      if (!session) throw notFound()
      return { ...session.state, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
    },
    async resolveAgent(sessionId) {
      if (!sessions.has(sessionId)) throw notFound()
      return { agent: { id: sessionId, model: { select(selection) { calls.models.push({ sessionId, selection: { ...selection } }) } } } }
    },
  }
  return controller
}

function makeAgents(statuses = new Map()) {
  return {
    get(id) { return { id, status: statuses.get(id) ?? 'idle', whenIdle: async () => {} } },
  }
}

function makeDeps(t, overrides = {}) {
  const root = tempRoot(t)
  const worktreePath = path.join(root, 'worktree')
  fs.mkdirSync(worktreePath)
  const intake = overrides.intake ?? makeIntake()
  const space = overrides.space ?? makeSpace(worktreePath)
  const worktreeStore = { getByIssue: () => undefined }
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const sessionController = overrides.sessionController ?? makeSessionController()
  const workspaceRegistry = overrides.workspaceRegistry ?? makeWorkspaceRegistry()
  const prepareWorktree = overrides.prepareWorktree ?? (async () => ({
    prepared: true, created: false, initializationRan: false,
    record: { id: 'worktree-1', path: worktreePath, branch: 'issue/22-dispatch-session', baseCommit: BASE_COMMIT },
  }))
  const deps = {
    root, worktreePath, intake, space, worktreeStore, executionStore, sessionController, workspaceRegistry,
    agents: overrides.agents ?? makeAgents(),
    subagents: overrides.subagents ?? { waitForTreeWork: async () => false },
    jobs: overrides.jobs ?? null,
    prepareWorktree,
    slotFor(id = 'slot-1') { return makeSlot(intake, { slotId: id }) },
    dispatch(extra = {}) {
      return dispatchIssueExecution({
        space: this.space, intake: this.intake, slot: extra.slot ?? this.slotFor('slot-1'),
        worktreeStore: this.worktreeStore, executionStore: this.executionStore,
        sessionController: this.sessionController, workspaceRegistry: this.workspaceRegistry,
        agents: this.agents, subagents: this.subagents, jobs: this.jobs,
        prepareWorktree: this.prepareWorktree, deliveryId: 'delivery-1', ...extra,
      })
    },
    sync(extra = {}) {
      const record = executionStore.getByIssue('github.com/acme-org/service', 22)
      return syncExecution({ executionStore, executionId: record.id, sessionController: this.sessionController, agents: this.agents, subagents: this.subagents, jobs: this.jobs, ...extra })
    },
    record() {
      return executionStore.getByIssue('github.com/acme-org/service', 22)
    },
  }
  return deps
}

function executionStoreOf(deps) { return deps.executionStore }

test('execution store holds one seat, releases once, ignores duplicate releases and starts a new round', (t) => {
  const root = tempRoot(t)
  const store = openExecutionStore(path.join(root, 'executions.json'))
  const intake = makeIntake()
  const space = makeSpace('/tmp/example')
  const slot = makeSlot(intake)
  const first = store.acquireSeat({ space, intake, slot })
  assert.equal(first.created, true)
  const retry = store.acquireSeat({ space, intake, slot })
  assert.equal(retry.created, false)
  assert.equal(retry.record.seats.length, 1)
  const released = store.releaseSeat(first.record.id, { reason: 'settled' })
  assert.equal(released.released, true)
  assert.equal(released.seat.releaseCount, 1)
  const duplicate = store.releaseSeat(first.record.id, { reason: 'settled-again' })
  assert.equal(duplicate.released, false)
  assert.equal(duplicate.seat.duplicateReleaseAttempts, 1)
  const secondRound = store.acquireSeat({ space, intake, slot: makeSlot(intake, { slotId: 'slot-2' }) })
  assert.equal(secondRound.record.seats.length, 2)
  assert.equal(secondRound.record.seats[0].status, 'released')
  assert.equal(secondRound.record.seats[1].status, 'held')
  assert.throws(() => store.acquireSeat({ space, intake, slot: makeSlot(intake, { slotId: 'slot-3' }) }), (error) => error instanceof ExecutionStoreError && error.code === 'SEAT_CONFLICT')
})

test('execution store fails closed on corrupt or duplicate registrations', (t) => {
  const root = tempRoot(t)
  const file = path.join(root, 'executions.json')
  const store = openExecutionStore(file)
  const intake = makeIntake()
  const space = makeSpace('/tmp/example')
  store.acquireSeat({ space, intake, slot: makeSlot(intake) })
  const document = JSON.parse(fs.readFileSync(file, 'utf8'))
  document.executions.push(structuredClone(document.executions[0]))
  fs.writeFileSync(file, JSON.stringify(document))
  assert.throws(() => openExecutionStore(file), /invalid execution store/)
})

test('协调仓主单直接请求派单时，名额、工作树、会话均不创建', async t => {
  const deps = makeDeps(t)
  const space = { ...deps.space, multiRepoMode: true, coordinationRepo: deps.space.repo, repo: null, businessRepos: [] }
  let prepared = false
  await assert.rejects(deps.dispatch({ space, prepareWorktree: async () => { prepared = true; return deps.prepareWorktree() } }), { code: 'COORDINATION_REPO_NOT_BUSINESS' })
  assert.equal(prepared, false)
  assert.equal(deps.executionStore.list().length, 0)
  assert.equal(deps.sessionController.calls.created.length, 0)
})

test('dispatches into one native session and retries reuse it without a second prompt', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  assert.match(deps.sessionController.calls.prompted[0].content[0].text, /API-Doc.*Proto.*内部实现/)
  assert.equal(first.sessionId, deps.sessionController.calls.created[0].id)
  assert.equal(first.deliveries[0].status, 'observed')
  assert.equal(first.seats.at(-1).status, 'released')
  const second = await deps.dispatch()
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.seats.at(-1).status, 'released')
})

test('creates the execution session as a member of the worktree workspace', async (t) => {
  const deps = makeDeps(t)
  const record = await deps.dispatch()
  const workspace = deps.workspaceRegistry.items[0]
  assert.equal(workspace.path, fs.realpathSync(deps.worktreePath))
  assert.ok(workspace.sessionIds.includes(record.sessionId))
  assert.equal(deps.sessionController.calls.created[0].workspaceId, workspace.id)
})

test('alpha: a task reuses its exact workspace across duplicate directories and refuses environment drift', async t => {
  const registry = makeWorkspaceRegistry()
  const deps = makeDeps(t, { workspaceRegistry: registry })
  const dir = fs.realpathSync(deps.worktreePath)
  const workspace = await registry.create(dir, 'task')
  workspace.defaultEnvironmentId = 'env'
  delete workspace.path
  const resources = [{ kind: 'dir', path: dir }]
  registry.environments = { mainDirectory: () => resources[0].path, get: () => ({ resources }) }
  const create = deps.sessionController.create.bind(deps.sessionController)
  deps.sessionController.create = args => create({ ...args, cwd: dir })
  const record = await deps.dispatch()
  assert.equal(record.sessions.at(-1).workspaceId, workspace.id)
  assert.equal(registry.items.length, 1)
  registry.items.unshift({ ...workspace, id: 'other', sessionIds: [] })
  assert.equal((await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2') })).sessionId, record.sessionId)
  const beforePrompt = () => { resources.push({ kind: 'dir', path: '/unrelated' }) }
  const retry = { deliveryId: 'delivery-3', slot: deps.slotFor('slot-3') }
  await assert.rejects(deps.dispatch({ ...retry, beforePrompt }), /执行工作区/)
  await assert.rejects(deps.dispatch(retry), /执行工作区/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 2)
  resources.pop()
  assert.equal((await deps.dispatch(retry)).sessionId, record.sessionId)
  assert.equal(deps.sessionController.calls.prompted.length, 3)
})

test('a workspace that cannot account the session fails the dispatch instead of pretending membership', async (t) => {
  const badRegistry = makeWorkspaceRegistry()
  const original = badRegistry.create.bind(badRegistry)
  badRegistry.create = async (...args) => { const workspace = await original(...args); workspace.attachSession = async () => {}; return workspace }
  const deps = makeDeps(t, { workspaceRegistry: badRegistry })
  await assert.rejects(deps.dispatch(), /未登记到工作区/)
  const record = deps.record()
  assert.ok(record.sessionId)
  assert.equal(record.seats.at(-1).status, 'held')
})

test('a passive context notice does not hold a completed seat, queued and steering work still do', async t => {
  const deps = makeDeps(t)
  const controller = deps.sessionController
  controller.setNextPromptMode('hold')
  const record = await deps.dispatch()
  controller.finishTurn(record.sessionId)
  const session = controller.sessions.get(record.sessionId)
  const context = { id: 'diagnosis', placement: 'context', content: [{ type: 'text', text: 'notice' }] }
  for (const placement of ['queued', 'steering', 'unknown']) {
    session.state.queue = [context, { id: 'work', placement }]
    assert.equal((await deps.sync()).seats.at(-1).status, 'held')
  }
  session.state.queue = [context]
  const seat = (await deps.sync()).seats.at(-1)
  assert.equal(seat.status, 'released')
  assert.equal((await deps.sync()).seats.at(-1).releaseCount, 1)
  assert.deepEqual(session.state.queue, [context])
})

test('a native end between receipt scan and idle check is persisted before releasing for reuse', async t => {
  const deps = makeDeps(t)
  const ctl = deps.sessionController
  ctl.setNextPromptMode('hold')
  const execution = await deps.dispatch()
  const read = ctl.events.bind(ctl)
  let ended = false
  ctl.events = async (...args) => {
    const page = await read(...args)
    if (!ended) { ended = true; ctl.finishTurn(execution.sessionId) }
    return page
  }
  const synced = await deps.sync()
  assert.equal(synced.seats.at(-1).status, 'released')
  assert.equal(synced.deliveries.at(-1).status, 'observed')
  assert.equal(synced.deliveries.at(-1).endKind, 'completed')
  assert.equal(synced.deliveries.at(-1).endSeq, synced.seats.at(-1).evidence.turns.lastEnd.seq)
  assert.equal(synced.status, 'settled')
  assert.equal(deps.record().seats.at(-1).releaseCount, 1)
})

test('a settled delivery stops after one release and cannot release a replacement seat during the barrier', async t => {
  for (const replace of [false, true]) {
    const deps = makeDeps(t)
    deps.sessionController.setNextPromptMode('hold')
    const row = await deps.dispatch()
    deps.sessionController.finishTurn(row.sessionId)
    let joins = 0
    deps.subagents.waitForTreeWork = async () => {
      if (++joins === 1 && replace) {
        deps.executionStore.releaseSeat(row.id, { reason: 'released elsewhere' })
        deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-next') })
      }
      return false
    }
    const result = await deps.sync()
    assert.equal(result.seats.at(-1).status, replace ? 'held' : 'released')
    assert.equal(result.seats[0].duplicateReleaseAttempts, 0)
    assert.equal(joins, 1)
  }
})

test('only authenticated automatic replies avoid the consecutive read-only user gate', async t => {
  for (const kind of ['verified', 'manual', 'aborted']) {
    const deps = makeDeps(t)
    const controller = deps.sessionController
    const record = await deps.dispatch()
    const replies = new Set()
    for (const turn of [2, 3]) {
      controller.append(record.sessionId, 'turn/start', { turn })
      const message = controller.append(record.sessionId, 'user/message', { role: 'user', source: { kind: 'user', rpcId: 'hive:exchange-reply:' + turn }, content: [{ type: 'text', text: '确认联验进度' }] })
      if (kind !== 'manual') replies.add(message)
      controller.append(record.sessionId, 'turn/end', { turn, reason: { kind: kind === 'aborted' ? 'aborted' : 'completed' } })
    }
    const updated = await deps.sync({ userEvents: events => events.filter(event => !replies.has(event)) })
    assert.equal(updated.manualGate?.reason ?? null, kind === 'verified' ? null : kind === 'aborted' ? 'stopped' : 'questioning')
  }
})

test('a pending answer keeps the seat; the completed turn releases it exactly once', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const record = await deps.dispatch()
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(record.status, 'waiting-input', JSON.stringify(record))
  await deps.sync()
  assert.equal(deps.record().seats.at(-1).status, 'held')
  deps.sessionController.finishTurn(record.sessionId)
  const settled = await deps.sync()
  assert.equal(settled.seats.at(-1).status, 'released')
  assert.equal(settled.seats.at(-1).releaseCount, 1)
  const again = await deps.sync()
  assert.equal(again.seats.at(-1).releaseCount, 1)
})

test('an explicit accepted:false is recorded as rejected, never accepted, and releases the round', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('reject')
  const record = await deps.dispatch()
  assert.equal(record.status, 'failed')
  assert.equal(record.deliveries[0].status, 'rejected')
  assert.equal(record.deliveries[0].acceptedAt, null)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.seats.at(-1).releaseReason, 'prompt-rejected-confirmed-no-native-activity')
  assert.equal(deps.sessionController.calls.created.length, 1)
})

test('after queue removal, a stale snapshot cannot prove withdrawal if the item reached the log or reads fail', async (t) => {
  for (const landed of [true, false]) {
    const deps = makeDeps(t)
    await deps.dispatch()
    const initial = deps.record()
    const controller = deps.sessionController
    const session = controller.sessions.get(initial.sessionId)
    session.state.queue = [{ id: 'queued-item', rpcId: 'stale-automatic-request' }]
    deps.executionStore.update(initial.id, record => {
      record.manualGate = { active: true, reason: 'stopped', untilSeq: 100, updatedAt: new Date().toISOString() }
      record.deliveries.push({
        id: 'stale-automatic-request', sessionId: session.id, requestedAt: new Date().toISOString(),
        acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null,
      })
    })
    controller.updateQueue = async () => {
      session.state.queue = []
      if (landed) {
        controller.append(session.id, 'user/message', { source: { kind: 'user', rpcId: 'stale-automatic-request' }, content: [] })
      } else {
        controller.state = async () => { throw new Error('native state unreadable after removal') }
      }
      return { accepted: true }
    }
    await deps.sync()
    const stale = deps.record().deliveries.find(entry => entry.id === 'stale-automatic-request')
    assert.notEqual(stale.status, 'rejected')
    assert.match(stale.error, landed ? /withdraw-pending/ : /withdraw-unverifiable/)
    assert.equal(controller.calls.prompted.length, 1)
  }
})

test('a beforePrompt veto cancels the round before any native prompt write: seat released with evidence, coded error', async (t) => {
  const deps = makeDeps(t)
  let failure = null
  await assert.rejects(deps.dispatch({
    beforePrompt: async (record) => ({ proceed: false, reason: '人工门闩在复核期间落下：stopped', evidence: { manualGate: record.manualGate } }),
  }), error => { failure = error; return error.code === 'MANUAL_HELD_CANCELLED' })
  assert.match(String(failure?.message), /人工门闩/)
  assert.equal((await deps.sync()).status, 'prepared')
  assert.match(deps.record().seats.at(-1).evidence.reason, /stopped/)
  const record = deps.record()
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.seats.at(-1).releaseReason, 'manual-gate-latched-precheck')
  assert.equal(record.deliveries.length, 0)
  assert.equal(deps.sessionController.calls.prompted.length, 0)
})

test('a beforePrompt proceed verdict dispatches normally', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch({ beforePrompt: async () => ({ proceed: true }) })
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  assert.equal(deps.record().deliveries.length, 1)
})

test('a prompt that landed and then threw is recovered from the native request key and keeps the seat until the turn ends', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('land-then-throw')
  const record = await deps.dispatch()
  assert.equal(record.deliveries[0].status, 'accepted')
  assert.ok(record.deliveries[0].userSeq)
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  deps.sessionController.finishTurn(record.sessionId)
  const settled = await deps.sync()
  assert.equal(settled.deliveries[0].status, 'observed')
  assert.equal(settled.seats.at(-1).status, 'released')
})

test('an exception with no matching request key stays unknown and held until the log proves it landed', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('throw')
  const record = await deps.dispatch()
  assert.equal(record.deliveries[0].status, 'unknown')
  assert.equal(record.seats.at(-1).status, 'held')
  assert.equal(record.lastError.pendingVerification, true)
  await deps.sync()
  assert.equal(deps.record().seats.at(-1).status, 'held')
  const sessionId = record.sessionId
  deps.sessionController.append(sessionId, 'turn/start', { turn: 2 })
  deps.sessionController.append(sessionId, 'user/message', { source: { kind: 'user', rpcId: 'delivery-1' }, content: [] })
  deps.sessionController.append(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const reconciled = await deps.sync()
  assert.equal(reconciled.deliveries[0].status, 'observed')
  assert.equal(reconciled.seats.at(-1).status, 'released')
})

test('concurrent submissions of one issue and delivery create one session and send one first prompt', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setPromptDelay(40)
  const [a, b] = await Promise.all([deps.dispatch(), deps.dispatch()])
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  assert.equal(a.sessionId, b.sessionId)
  assert.equal(deps.record().seats.length, 1)
})

test('retrying an accepted delivery while its turn is open never takes a new seat', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const first = await deps.dispatch()
  const seats = first.seats.length
  const retry = await deps.dispatch()
  assert.equal(retry.seats.length, seats)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('a dispatch waiting for the issue lock cannot recreate a cleared execution', async (t) => {
  let startPreparing
  let finishPreparing
  const preparing = new Promise(resolve => { startPreparing = resolve })
  const holdPreparation = new Promise(resolve => { finishPreparing = resolve })
  let preparationCalls = 0
  const deps = makeDeps(t, { async prepareWorktree() {
    preparationCalls += 1
    startPreparing()
    await holdPreparation
    return { record: { id: 'prepared', path: deps.worktreePath, branch: 'issue/22', baseCommit: BASE_COMMIT } }
  } })
  let intakes = [deps.intake]
  const intakeStore = { listTakeovers: () => intakes }
  const first = deps.dispatch({ intakeStore })
  await preparing
  const queued = deps.dispatch({ intakeStore, slot: deps.slotFor('slot-2'), deliveryId: 'delivery-2' })
  const firstOutcome = assert.rejects(first)
  const queuedOutcome = assert.rejects(queued, /原工单接管登记已失效/)
  intakes = [{ ...deps.intake, id: 'intake-recreated' }]
  deps.executionStore.clearAll()
  finishPreparing()
  await Promise.all([firstOutcome, queuedOutcome])
  assert.equal(preparationCalls, 1)
  assert.deepEqual(deps.executionStore.list(), [])
  assert.equal(deps.sessionController.calls.created.length, 0)
})

test('a stale sync cannot release a later round seat before that round lands a turn', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  assert.equal(first.seats.at(-1).status, 'released')
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.executionStore.update(first.id, next => {
    next.deliveries.push({ id: 'delivery-B', sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
    next.seats.at(-1).deliveryId = 'delivery-B'
  })
  const held = await deps.sync()
  assert.equal(held.seats.at(-1).status, 'held')
  deps.sessionController.append(first.sessionId, 'turn/start', { turn: 2 })
  deps.sessionController.append(first.sessionId, 'user/message', { source: { kind: 'user', rpcId: 'delivery-B' }, content: [] })
  deps.sessionController.append(first.sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const released = await deps.sync()
  assert.equal(released.seats.at(-1).status, 'released')
})

test('without a live agent and the native subagent join the seat is not released on speculation', async (t) => {
  const deps = makeDeps(t)
  deps.agents = { get: () => undefined }
  const record = await deps.dispatch()
  assert.equal(record.seats.at(-1).status, 'held')
  deps.agents = makeAgents()
  deps.subagents = null
  const stillHeld = await deps.sync()
  assert.equal(stillHeld.seats.at(-1).status, 'held')
  deps.subagents = { waitForTreeWork: async () => false }
  const released = await deps.sync()
  assert.equal(released.seats.at(-1).status, 'released')
})

test('native compaction keeps the same session and a later delivery continues in it', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  const sessionId = first.sessionId
  deps.sessionController.append(sessionId, 'compaction/start', { turn: null })
  deps.sessionController.append(sessionId, 'compaction/summary', { summary: 'earlier work' })
  deps.sessionController.append(sessionId, 'user/message', { source: { kind: 'compaction' }, content: [{ type: 'text', text: '<compacted-summary>' }] })
  deps.sessionController.append(sessionId, 'compaction/end', { turn: null })
  const synced = await deps.sync()
  assert.equal(synced.sessionId, sessionId)
  assert.equal(synced.compaction.count, 1)
  assert.equal(synced.sessions.length, 1)
  const next = await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2') })
  assert.equal(next.sessionId, sessionId)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 2)
  assert.equal(deps.sessionController.calls.prompted[1].sessionId, sessionId)
  assert.equal(next.compaction.count, 1)
})

test('a compaction in progress holds a live seat until it closes', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const record = await deps.dispatch()
  deps.sessionController.append(record.sessionId, 'compaction/start', { turn: null })
  const held = await deps.sync()
  assert.equal(held.seats.at(-1).status, 'held')
  deps.sessionController.append(record.sessionId, 'compaction/summary', {})
  deps.sessionController.append(record.sessionId, 'compaction/end', {})
  deps.sessionController.finishTurn(record.sessionId)
  const released = await deps.sync()
  assert.equal(released.compaction.count, 1)
  assert.equal(released.seats.at(-1).status, 'released')
})

test('an explicit user request opens a new session and preserves the original lineage', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  const second = await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2'), openNewSession: 'user-requested' })
  assert.notEqual(second.sessionId, first.sessionId)
  assert.equal(second.originalSessionId, first.sessionId)
  assert.equal(second.sessions.length, 2)
  assert.equal(second.sessions[1].reason, 'user-requested')
  assert.equal(second.sessions[1].replaces, first.sessionId)
  assert.equal(deps.sessionController.calls.created.length, 2)
})

test('an explicit new session is refused while the original session still runs', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const first = await deps.dispatch()
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2'), openNewSession: 'user-requested' }), /席位|仍在占用/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.record().sessionId, first.sessionId)
})

test('an unrecoverable recorded session opens a replacement while preserving the original association', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  deps.sessionController.sessions.delete(first.sessionId)
  const second = await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2') })
  assert.notEqual(second.sessionId, first.sessionId)
  assert.equal(second.originalSessionId, first.sessionId)
  assert.equal(second.sessions[1].reason, 'unrecoverable')
  assert.equal(second.sessions[1].replaces, first.sessionId)
})

test('a preparation failure releases the seat once and creates no session', async (t) => {
  const deps = makeDeps(t, { prepareWorktree: async () => { const error = new Error('init failed'); error.code = 'INITIALIZATION_FAILED'; throw error } })
  await assert.rejects(deps.dispatch(), /init failed/)
  const record = deps.record()
  assert.equal(record.sessionId, null)
  assert.equal(record.seats.length, 1)
  assert.equal(record.seats[0].status, 'released')
  assert.equal(record.seats[0].releaseReason, 'preparation-failed')
  assert.equal(record.seats[0].releaseCount, 1)
  assert.equal(deps.sessionController.calls.created.length, 0)
  await assert.rejects(deps.dispatch(), /init failed/)
  const retried = deps.record()
  assert.equal(retried.seats.length, 2)
  assert.equal(retried.seats[0].status, 'released')
  assert.equal(retried.seats[1].status, 'released')
  assert.equal(deps.sessionController.calls.created.length, 0)
})

test('ordinary running sessions do not hold the seat, but a running child or job does', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.extraRows.push({ sessionId: 'ordinary-1', running: true, agentAvailable: true, blank: false, cwd: '/elsewhere' })
  const first = await deps.dispatch()
  assert.equal(first.seats.at(-1).status, 'released')

  const jobsByOwner = new Map()
  deps.jobs = { list: (owner) => jobsByOwner.get(owner) ?? [] }
  deps.sessionController.setNextPromptMode('hold')
  const second = await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2') })
  jobsByOwner.set(second.sessionId, [{ id: 'job-1', owner: second.sessionId, status: 'running', kind: 'bash' }])
  deps.sessionController.finishTurn(second.sessionId)
  const held = await deps.sync()
  assert.equal(held.seats.at(-1).status, 'held')
  jobsByOwner.set(second.sessionId, [{ id: 'job-1', owner: second.sessionId, status: 'completed', kind: 'bash' }])
  deps.sessionController.extraRows.push({ sessionId: 'child-1', parentSessionId: second.sessionId, running: true, agentAvailable: true, blank: false })
  const heldChild = await deps.sync()
  assert.equal(heldChild.seats.at(-1).status, 'held')
  deps.sessionController.extraRows.find(row => row.sessionId === 'child-1').running = false
  const released = await deps.sync()
  assert.equal(released.seats.at(-1).status, 'released')
})

test('refuses to reuse a session whose worktree ownership does not read back', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  deps.sessionController.sessions.get(first.sessionId).cwd = '/some/other/worktree'
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2') }), /工作树归属无法回读/)
  const record = deps.record()
  assert.equal(record.sessionId, first.sessionId)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.seats.at(-1).releaseReason, 'session-ownership-unverified')
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('a stable delivery key cannot be retried against another space', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const other = makeSpace(deps.worktreePath, 'space-2')
  await assert.rejects(deps.dispatch({ space: other }), /不一致/)
})

test('omitting deliveryId on a repeat retries the original first delivery without taking a new seat', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch({ deliveryId: undefined })
  assert.equal(first.deliveries.length, 1)
  assert.equal(first.deliveries[0].id, first.dispatchId)
  assert.equal(first.seats.length, 1)
  const repeat = await deps.dispatch({ deliveryId: undefined })
  assert.equal(repeat.sessionId, first.sessionId)
  assert.equal(repeat.deliveries.length, 1)
  assert.equal(repeat.seats.length, 1)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('omitting deliveryId while the original first turn is open never takes a new seat or reprompts', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const first = await deps.dispatch({ deliveryId: undefined })
  assert.equal(first.seats.at(-1).status, 'held')
  const repeat = await deps.dispatch({ deliveryId: undefined })
  assert.equal(repeat.sessionId, first.sessionId)
  assert.equal(repeat.seats.length, 1)
  assert.equal(repeat.seats.at(-1).status, 'held')
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('omitting deliveryId after the original first delivery used a custom key is rejected with zero side effects', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  assert.equal(first.deliveries[0].id, 'delivery-1')
  const before = JSON.stringify(deps.record())
  await assert.rejects(deps.dispatch({ deliveryId: undefined }), /省略 deliveryId 仅可重试原首条投递/)
  assert.equal(JSON.stringify(deps.record()), before)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('a later round with a new stable key works once released, but is rejected with zero side effects while the prior seat is held', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const first = await deps.dispatch({ deliveryId: undefined })
  const before = JSON.stringify(deps.record())
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-next', slot: deps.slotFor('slot-2') }), /席位仍占用/)
  assert.equal(JSON.stringify(deps.record()), before)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  deps.sessionController.finishTurn(first.sessionId)
  await deps.sync()
  const next = await deps.dispatch({ deliveryId: 'delivery-next', slot: deps.slotFor('slot-2') })
  assert.equal(next.sessionId, first.sessionId)
  assert.equal(next.deliveries.length, 2)
  assert.equal(next.seats.length, 2)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 2)
})

test('requesting a new session with an existing deliveryId is rejected before any seat, session or prompt side effect', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  const before = JSON.stringify(deps.record())
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-1', slot: deps.slotFor('slot-2'), openNewSession: 'user-requested' }), /另开会话必须使用新的稳定 deliveryId/)
  assert.equal(JSON.stringify(deps.record()), before)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('requesting a new session without a key after a first delivery is rejected with zero side effects', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  const before = JSON.stringify(deps.record())
  await assert.rejects(deps.dispatch({ deliveryId: undefined, slot: deps.slotFor('slot-2'), openNewSession: 'user-requested' }), /不能用于另开/)
  assert.equal(JSON.stringify(deps.record()), before)
  assert.equal(deps.sessionController.calls.created.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})

test('a new session opened earlier cannot reuse a delivery key from the previous session', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const second = await deps.dispatch({ deliveryId: 'delivery-2', slot: deps.slotFor('slot-2'), openNewSession: 'user-requested' })
  assert.notEqual(second.sessionId, second.originalSessionId)
  const before = JSON.stringify(deps.record())
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-1', slot: deps.slotFor('slot-3'), openNewSession: 'user-requested' }), /另开会话必须使用新的稳定 deliveryId/)
  assert.equal(JSON.stringify(deps.record()), before)
})

test('applies the execution role model only when a new execution session is created', async (t) => {
  const deps = makeDeps(t)
  const resolutions = []
  const modelForRole = async ({ role, space }) => {
    resolutions.push({ role, spaceId: space.id })
    return { role, source: 'repository', selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' } }
  }
  const first = await deps.dispatch({ modelForRole })
  assert.deepEqual(resolutions, [{ role: 'execution', spaceId: 'space-1' }])
  assert.deepEqual(deps.sessionController.calls.models, [{ sessionId: first.sessionId, selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' } }])
  assert.deepEqual(first.model.selection, { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' })
  assert.equal(first.model.source, 'repository')
  assert.equal(first.model.sessionId, first.sessionId)
  assert.notEqual(first.sessionId, deps.intake.mainSessionId)
  await deps.dispatch({ modelForRole })
  assert.equal(deps.sessionController.calls.models.length, 1, 'retry reuses the session without a second model selection')
})

test('without a role resolver the execution session keeps the Host default and nothing is selected', async (t) => {
  const deps = makeDeps(t)
  const record = await deps.dispatch()
  assert.equal(deps.sessionController.calls.models.length, 0)
  assert.equal(record.model, undefined)
})

test('a configured execution model that cannot be applied fails the dispatch instead of silently using the Host default', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.resolveAgent = async () => ({ agent: {} })
  await assert.rejects(deps.dispatch({ modelForRole: async () => ({ source: 'global', selection: { provider: 'codex', model: 'gpt-6.2-sol' } }) }), /无法取得原生模型选择入口/)
  assert.equal(deps.record().lastError.phase, 'model-selection')
  assert.equal(deps.sessionController.calls.prompted.length, 0)
})

test('a failed execution model application is retried on the same session before delivery, never skipped', async (t) => {
  const deps = makeDeps(t)
  let fail = true
  const modelForRole = async () => {
    if (fail) throw new Error('synthetic model failure')
    return { source: 'global', selection: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } }
  }
  await assert.rejects(deps.dispatch({ modelForRole }), /synthetic model failure/)
  const failed = deps.record()
  assert.equal(failed.seats.at(-1).status, 'held')
  assert.equal(failed.seats.at(-1).deliveryId, null)
  assert.equal(failed.model.status, 'failed')
  assert.equal(deps.sessionController.calls.prompted.length, 0)
  const sessionId = failed.sessionId
  fail = false
  const retried = await deps.dispatch({ modelForRole })
  assert.equal(retried.sessionId, sessionId)
  assert.equal(retried.model.status, 'applied')
  assert.deepEqual(retried.model.selection, { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' })
  assert.equal(deps.sessionController.calls.models.length, 1)
  assert.equal(deps.sessionController.calls.prompted.length, 1)
  assert.equal(retried.seats.at(-1).status, 'released')
})

test('sync attributes provider/model to the round own receipts only and persists a structured redacted failure', async (t) => {
  const deps = makeDeps(t)
  const record = await deps.dispatch()
  const sessionId = record.sessionId
  // History: provider A route recorded (round 1 completed by the harness).
  deps.sessionController.append(sessionId, 'request/context', { provider: 'provider-a', model: 'sol' })
  // Round 2 fails on provider A with a credential-echoing provider error.
  deps.sessionController.append(sessionId, 'turn/start', { turn: 2 })
  deps.sessionController.append(sessionId, 'user/message', { source: { kind: 'user', rpcId: 'delivery-2' }, content: [] })
  const observedEnd = deps.sessionController.append(sessionId, 'turn/end', {
    turn: 2,
    reason: { kind: 'error', error: { message: '401 Unauthorized: invalid api key key=sk-test-LEAK-9f8e7d6c5b4a Authorization: Bearer hive-leak-bearer-1234567890abcdef docs https://leakuser:leakpass@api.example.com/v1' } },
  })
  executionStoreOf(deps).update(record.id, next => {
    next.deliveries.push({ id: 'delivery-2', sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'accepted', error: null })
    next.seats.at(-1).deliveryId = 'delivery-2'
  })
  // A LATER round on provider B must never contaminate the failed round.
  deps.sessionController.append(sessionId, 'turn/start', { turn: 3 })
  deps.sessionController.append(sessionId, 'request/context', { provider: 'provider-b', model: 'luna' })
  deps.sessionController.append(sessionId, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  const synced = await deps.sync()
  const failed = synced.deliveries.find(delivery => delivery.id === 'delivery-2')
  assert.equal(failed.endKind, 'error')
  assert.equal(failed.provider, 'provider-a')
  assert.equal(failed.model, 'sol')
  assert.equal(failed.modelFailure?.class, 'auth-config')
  assert.equal(failed.modelFailure?.provider, 'provider-a')
  assert.equal(failed.endedAt, new Date(observedEnd.time).toISOString())
  assert.equal(failed.modelFailure?.at, failed.endedAt)
  assert.ok(!failed.endError.includes('sk-test-LEAK'))
  assert.ok(!failed.endError.includes('hive-leak-bearer'))
  assert.ok(!failed.endError.includes('leakuser:leakpass'))
})
test('a failed round without an in-turn request receipt inherits the route in effect from earlier receipts', async (t) => {
  const deps = makeDeps(t)
  const record = await deps.dispatch()
  const sessionId = record.sessionId
  // Round 1 completes on provider A and records the route; round 2 fails with
  // the SAME selection, so the agent loop appends no new request/context.
  deps.sessionController.append(sessionId, 'request/context', { provider: 'provider-a', model: 'sol' })
  deps.sessionController.append(sessionId, 'assistant/message', { turn: 1, message: { source: { provider: 'provider-a', model: 'sol' }, content: [{ type: 'text', text: 'ok' }] } })
  deps.sessionController.append(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  deps.sessionController.append(sessionId, 'turn/start', { turn: 2 })
  deps.sessionController.append(sessionId, 'user/message', { source: { kind: 'user', rpcId: 'delivery-2' }, content: [] })
  deps.sessionController.append(sessionId, 'turn/end', {
    turn: 2,
    reason: { kind: 'error', error: { message: '403 insufficient_quota: shared quota exhausted' } },
  })
  executionStoreOf(deps).update(record.id, next => {
    next.deliveries.push({ id: 'delivery-2', sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'accepted', error: null })
    next.seats.at(-1).deliveryId = 'delivery-2'
  })
  const synced = await deps.sync()
  const second = synced.deliveries.find(delivery => delivery.id === 'delivery-2')
  assert.equal(second.endKind, 'error')
  assert.equal(second.provider, 'provider-a')
  assert.equal(second.modelFailure?.class, 'quota-exhausted')
})
test('builds a dispatch envelope that names the issue, delivery, worktree and branch', () => {
  const prompt = buildDispatchPrompt({ record: { issueKey: 'acme/service#22', dispatchId: 'dispatch-1', worktreePath: '/repo/.worktree/issue-22', branch: 'issue/22-x' }, deliveryId: 'delivery-1', instruction: '完成验收。' })
  assert.match(prompt, /HIVE-DISPATCH issue=acme\/service#22/)
  assert.match(prompt, /delivery=delivery-1/)
  assert.match(prompt, /worktree=\/repo\/\.worktree\/issue-22/)
  assert.match(prompt, /完成验收。/)
})
test('dispatch prompt embeds the original ticket snapshot verbatim and grants bounded autonomy', () => {
  const body = '## 验收标准\n- [ ] 实现功能 A\n- [ ] 提供可复现测试\n\n原文中的接口约束：GET /v1/items 返回 {items: []}。'
  const intake = makeIntake({
    title: '原始工单标题',
    baseline: { version: 1, capturedAt: '2026-12-21T10:00:00.000Z', title: '原始工单标题', body, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
  })
  const prompt = buildDispatchPrompt({
    record: { issueKey: 'acme/service#22', dispatchId: 'dispatch-1', worktreePath: '/repo/.worktree/issue-22', branch: 'issue/22-x' },
    deliveryId: 'delivery-1', instruction: '开始本单。', intake,
  })
  assert.match(prompt, /^\[HIVE-DISPATCH issue=acme\/service#22 dispatch=dispatch-1 delivery=delivery-1 /)
  assert.ok(prompt.includes(body), '原始正文必须逐字进入提示词')
  assert.ok(prompt.includes('https://github.com/acme-org/service/issues/22'))
  assert.match(prompt, /原始工单快照/)
  assert.match(prompt, /可随时从该工单引用只读核对最新原文/)
  assert.match(prompt, /AGENTS\.md/)
  assert.match(prompt, /公共契约/)
  assert.match(prompt, /自主决定是否使用临时子代理、使用多少个以及如何分工/)
  assert.match(prompt, /亲自核实其改动与证据、复跑关键测试、处理冲突并整合/)
  assert.match(prompt, /不取得正式工单归属/)
  assert.match(prompt, /不替代 Hive 的正式独立审查/)
  assert.match(prompt, /新增正式任务/)
  assert.match(prompt, /调整他人范围/)
  assert.match(prompt, /变更跨仓契约/)
  assert.match(prompt, /hive_exchange/)
  assert.match(prompt, /scope-request/)
  assert.match(prompt, /contract-change/)
  assert.match(prompt, /不等于批准/)
  assert.ok(prompt.indexOf(body) < prompt.indexOf('执行者自主工作指引'))
  assert.ok(prompt.trim().endsWith('开始本单。'))
})
test('dispatch prompt flags a truncated ticket snapshot and directs the executor to read the full original', () => {
  const prompt = buildDispatchPrompt({
    record: { issueKey: 'acme/service#22', dispatchId: 'dispatch-1', worktreePath: '/repo/.worktree/issue-22', branch: 'issue/22-x' },
    deliveryId: 'delivery-1',
    intake: makeIntake({ baseline: { version: 1, capturedAt: '2026-12-21T10:00:00.000Z', title: '长工单', body: '正文前段…', bodyTruncated: true, state: 'OPEN', labels: [], subIssues: [] } }),
  })
  assert.match(prompt, /正文快照已截断/)
  assert.match(prompt, /直接从上述工单只读获取完整正文和验收标准/)
  assert.match(prompt, /不得用截断快照代替原始要求/)
})
test('dispatch prompt states that a missing ticket body must be read before work starts', () => {
  const prompt = buildDispatchPrompt({
    record: { issueKey: 'acme/service#22', dispatchId: 'dispatch-1', worktreePath: '/repo/.worktree/issue-22', branch: 'issue/22-x' },
    deliveryId: 'delivery-1', intake: makeIntake(),
  })
  assert.match(prompt, /未随派发快照提供/)
  assert.match(prompt, /直接从上述工单只读获取原始正文与验收标准/)
})
test('the native dispatch prompt actually carries the original ticket and autonomy guidance', async (t) => {
  const body = '## 验收标准\n- [ ] 执行者按原始工单自主实现\n- [ ] 边界交负责人协调'
  const intake = makeIntake({
    title: '自主执行工单',
    baseline: { version: 1, capturedAt: '2026-12-21T10:00:00.000Z', title: '自主执行工单', body, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
  })
  const deps = makeDeps(t, { intake })
  const record = await deps.dispatch({ instruction: '完成本单。' })
  assert.equal(record.deliveries[0].status, 'observed')
  const text = deps.sessionController.calls.prompted[0].content[0].text
  assert.ok(text.includes(body))
  assert.match(text, /原始工单快照/)
  assert.match(text, /AGENTS\.md/)
  assert.match(text, /自主决定是否使用临时子代理/)
  assert.match(text, /不替代 Hive 的正式独立审查/)
  assert.match(text, /hive_exchange/)
  assert.ok(text.trim().endsWith('完成本单。'))
})
test('a late round superseded by a requirement change releases as stale and never counts as completion', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('hold')
  const record = await deps.dispatch({ requirement: { iterationKey: 'github.com/acme-org/service#100', revision: 1 } })
  assert.deepEqual(record.deliveries[0].iteration, { iterationKey: 'github.com/acme-org/service#100', revision: 1 })
  deps.sessionController.finishTurn(record.sessionId)
  const superseded = deps.executionStore.supersedeDeliveries({ repoKey: 'github.com/acme-org/service', number: 22, iterationKey: 'github.com/acme-org/service#100', belowRevision: 2, reason: '要求已变更' })
  assert.deepEqual(superseded.superseded, ['delivery-1'])
  // The old round finishes late: the seat is freed, but the result is marked stale.
  const settled = await deps.sync()
  assert.equal(settled.seats.at(-1).status, 'released')
  assert.equal(settled.seats.at(-1).releaseReason, 'superseded-requirement')
  assert.equal(settled.autoResendBlocked, false) // a stale round does not block the next authorized round
  assert.equal(settled.deliveries[0].superseded.byRevision, 2)
})


test('a worktree recovery refusal preserves the registered execution session', async (t) => {
  const deps = makeDeps(t)
  const first = await deps.dispatch()
  assert.ok(first.sessionId)
  assert.equal(first.seats.at(-1).status, 'released')
  deps.prepareWorktree = async () => {
    const error = new Error('无法核实缺失目录中的未暂存成果')
    error.code = 'RECOVERY_REQUIRES_USER_DECISION'
    throw error
  }
  await assert.rejects(deps.dispatch({ deliveryId: 'delivery-2' }), error => error.code === 'RECOVERY_REQUIRES_USER_DECISION')
  const record = deps.record()
  assert.equal(record.sessionId, first.sessionId)
  assert.equal(record.originalSessionId, first.originalSessionId)
  assert.deepEqual(record.sessions, first.sessions)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.lastError.phase, 'preparation')
})

test('dispatchIssueExecution forwards iterationStore to worktree preparation', async (t) => {
  const deps = makeDeps(t)
  const iterationStore = { marker: 'joint-iteration-store' }
  let received
  const basePrepare = deps.prepareWorktree
  deps.prepareWorktree = async (options) => { received = options.iterationStore; return basePrepare(options) }
  await deps.dispatch({ deliveryId: 'delivery-iter-forward', iterationStore })
  assert.equal(received, iterationStore)
})
