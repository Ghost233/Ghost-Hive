import test from 'node:test'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { classifyRecovery, recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'
import { analyzeRecoveryInstruction } from '../plugin/dsh-ghost-hive/lib/github-issue.js'

const REPO_KEY = 'github.com/acme-org/service'

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-recovery-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function git(cwd, args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }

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
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 27,
    url: 'https://github.com/acme-org/service/issues/27',
    title: 'Recover managed dispatch',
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

function initGitWorktree(worktreePath, branch = null) {
  fs.mkdirSync(worktreePath, { recursive: true })
  execFileSync('git', ['-C', worktreePath, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] })
  execFileSync('git', ['-C', worktreePath, 'config', 'user.email', 'hive@example.test'])
  execFileSync('git', ['-C', worktreePath, 'config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(worktreePath, 'README.md'), '# recovery fixture\n')
  execFileSync('git', ['-C', worktreePath, 'add', '.'])
  execFileSync('git', ['-C', worktreePath, 'commit', '-m', 'initial'], { stdio: ['ignore', 'pipe', 'pipe'] })
  if (branch !== null) execFileSync('git', ['-C', worktreePath, 'checkout', '-b', branch], { stdio: ['ignore', 'pipe', 'pipe'] })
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
  const calls = { created: [], prompted: [], events: 0, lists: 0, states: 0, cancels: 0 }
  const extraRows = []
  const stateErrors = []
  const eventsErrors = []
  const listErrors = []
  const workspacePaths = new Map()
  let counter = 0
  let nextPromptMode = 'auto'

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
    setNextStateError(error) { stateErrors.push(error) },
    setNextEventsError(error) { eventsErrors.push(error) },
    setNextListError(error) { listErrors.push(error) },
    setWorkspacePath(workspaceId, workspacePath) { workspacePaths.set(workspaceId, workspacePath) },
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
      const resolved = cwd ?? workspacePaths.get(workspaceId) ?? null
      sessions.set(id, { id, cwd: resolved, events: [], prompted: new Set(), state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } })
      calls.created.push({ id, cwd: resolved, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      calls.prompted.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) throw notFound()
      if (session.prompted.has(request.requestId)) return { accepted: true }
      const mode = nextPromptMode
      nextPromptMode = 'auto'
      if (mode === 'reject') return { accepted: false, reason: 'prompt content rejected' }
      session.prompted.add(request.requestId)
      const turn = startTurn(session, request.requestId)
      if (mode === 'land-then-throw') {
        session.state = { cursor: session.events.at(-1).seq, active: true, running: true, queue: [], pendingInput: [] }
        throw new Error('connection closed after admission')
      }
      push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok' }] } })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    async cancel({ sessionId }) {
      calls.cancels += 1
      const session = sessions.get(sessionId)
      if (!session) throw notFound()
      const turn = session.events.filter(event => event.type === 'turn/start').length
      push(session, 'turn/end', { turn, reason: { kind: 'aborted' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
      return { ok: true }
    },
    async events({ address, beforeSeq }) {
      calls.events += 1
      if (eventsErrors.length > 0) throw eventsErrors.shift()
      const session = sessions.get(address.sessionId)
      if (!session) throw notFound()
      const events = session.events.filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false, cursor: session.events.at(-1)?.seq ?? 0 }
    },
    async list() {
      calls.lists += 1
      if (listErrors.length > 0) throw listErrors.shift()
      const rows = [...sessions.values()].map(session => ({
        sessionId: session.id,
        cwd: session.cwd,
        running: session.state.running,
        agentAvailable: session.agentAvailable ?? true,
        blank: session.events.length === 0,
      }))
      return { items: [...rows, ...extraRows] }
    },
    async state({ sessionId }) {
      calls.states += 1
      if (stateErrors.length > 0) throw stateErrors.shift()
      const session = sessions.get(sessionId)
      if (!session) throw notFound()
      return { ...session.state, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
    },
  }
  return controller
}

function makeAgents(statuses = new Map()) {
  return {
    get(id) { return { id, status: statuses.get(id) ?? 'idle', whenIdle: async () => {} } },
  }
}

function makeJobs(list = []) {
  return { list: () => list }
}

function makeDeps(t, overrides = {}) {
  const root = tempRoot(t)
  const worktreePath = path.join(root, 'worktree')
  initGitWorktree(worktreePath, 'issue/27-recovery')
  const realHead = git(worktreePath, ['rev-parse', 'HEAD'])
  const canonicalPath = fs.realpathSync(worktreePath)
  const commonRaw = git(worktreePath, ['rev-parse', '--git-common-dir'])
  const commonDir = fs.realpathSync(path.isAbsolute(commonRaw) ? commonRaw : path.join(worktreePath, commonRaw))
  const branch = 'issue/27-recovery'
  const registration = { id: 'worktree-1', path: canonicalPath, repoIdentity: commonDir, branch, baseCommit: realHead }
  const intake = overrides.intake ?? makeIntake()
  const space = overrides.space ?? makeSpace(worktreePath)
  const worktreeStore = {
    getById: id => (id === 'worktree-1' ? { ...registration } : undefined),
    getByIssue: (repoKey, number) => (repoKey === REPO_KEY && number === intake.number ? { ...registration } : undefined),
  }
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'state', 'intakes.json'))
  intakeStore.takeOver({
    space,
    ref: { host: 'github.com', owner: 'acme-org', repo: 'service', number: intake.number, repoKey: REPO_KEY, key: `${REPO_KEY}#${intake.number}`, url: intake.url },
    issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n\n- [x] 环境准备\n- [ ] 核心实现', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
    sessionId: 'session-main-1',
    startRequested: true,
    queue: { ready: true, blockers: [] },
  })
  const sessionController = overrides.sessionController ?? makeSessionController()
  sessionController.setWorkspacePath('workspace-1', canonicalPath)
  const workspaceRegistry = overrides.workspaceRegistry ?? makeWorkspaceRegistry()
  const prepareWorktree = overrides.prepareWorktree ?? (async () => ({
    prepared: true, created: false, initializationRan: false,
    record: { id: 'worktree-1', path: canonicalPath, branch, baseCommit: realHead },
  }))
  const deps = {
    root, worktreePath, canonicalPath, registration, intake, space, worktreeStore, executionStore, intakeStore, sessionController, workspaceRegistry,
    agents: overrides.agents ?? makeAgents(),
    subagents: overrides.subagents ?? { waitForTreeWork: async () => false },
    jobs: overrides.jobs ?? makeJobs([]),
    prepareWorktree,
    slotFor(id = 'slot-1') { return makeSlot(intake, { slotId: id }) },
    dispatch(extra = {}) {
      return dispatchIssueExecution({
        space: this.space, intake: intakeStore.listTakeovers().find(item => item.repoKey === REPO_KEY && item.number === intake.number), slot: extra.slot ?? this.slotFor('slot-1'),
        worktreeStore: this.worktreeStore, executionStore: this.executionStore,
        sessionController: this.sessionController, workspaceRegistry: this.workspaceRegistry,
        agents: this.agents, subagents: this.subagents, jobs: this.jobs,
        prepareWorktree: this.prepareWorktree, deliveryId: 'delivery-1', ...extra,
      })
    },
    record() { return executionStore.getByIssue(REPO_KEY, intake.number) },
    async recover(action = 'inspect', extra = {}) {
      return recoverIssueExecution({
        repoKey: REPO_KEY,
        number: this.intake.number,
        action,
        executionStore: this.executionStore,
        intakeStore: this.intakeStore,
        sessionController: this.sessionController,
        agents: this.agents,
        subagents: this.subagents,
        jobs: this.jobs,
        workspaceRegistry: this.workspaceRegistry,
        worktreeStore: this.worktreeStore,
        resolveSpace: () => ({ ...this.space, repo: this.space.repo }),
        prepareWorktree: this.prepareWorktree,
        env: {},
        ...extra,
      })
    },
    registerGhost(id = 'hive-ghost-27', status = 'unknown') {
      const record = this.record()
      executionStore.update(record.id, next => {
        next.deliveries.push({ id, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status, error: null })
      })
    },
  }
  return deps
}

// 模拟重启后释放回执丢失：回合回执已完整，席位回卷为占用。
function rewindSeatHeld(executionStore, record) {
  executionStore.update(record.id, next => {
    next.seats.at(-1).status = 'held'
    next.seats.at(-1).releasedAt = null
    next.seats.at(-1).releaseReason = null
    next.seats.at(-1).releaseCount = 0
  })
}

// ---------- analyzeRecoveryInstruction (authorization parser) ----------

const REF8 = { key: 'github.com/acme-org/service#8', host: 'github.com', owner: 'acme-org', repo: 'service', number: 8, repoKey: 'github.com/acme-org/service' }

test('analyzeRecoveryInstruction: explicit single-issue commands and action ceiling', () => {
  const inspect = analyzeRecoveryInstruction('请恢复 acme-org/service#8 的派单', REF8)
  assert.equal(inspect.kind, 'recovery')
  assert.equal(inspect.action, 'inspect')
  const redispatch = analyzeRecoveryInstruction('检查 acme-org/service#8 现场并明确重投', REF8)
  assert.equal(redispatch.kind, 'recovery')
  assert.equal(redispatch.action, 'redispatch')
  const reopen = analyzeRecoveryInstruction('恢复 acme-org/service#8，原会话另开会话继续', REF8)
  assert.equal(reopen.kind, 'recovery')
  assert.equal(reopen.action, 'reopen')
})

test('analyzeRecoveryInstruction: questions, negations and reported speech never authorize', () => {
  assert.equal(analyzeRecoveryInstruction('要不要恢复 acme-org/service#8 的派单？', REF8).kind, 'discussion')
  assert.equal(analyzeRecoveryInstruction('恢复 acme-org/service#8 的派单吗', REF8).kind, 'discussion')
  assert.equal(analyzeRecoveryInstruction('他说可以恢复 acme-org/service#8', REF8).kind, 'discussion')
  assert.equal(analyzeRecoveryInstruction('恢复 acme-org/service#8，但先别重投', REF8).kind, 'negated')
  assert.equal(analyzeRecoveryInstruction('不用恢复 acme-org/service#8', REF8).kind, 'negated')
  for (const text of [
    '确认有空时请恢复 acme-org/service#8 的派单',
    '会上提到恢复 acme-org/service#8 的派单',
    '恢复 acme-org/service#8，等批准后重投',
    '恢复 acme-org/service#8，重投或另开会话',
  ]) assert.equal(analyzeRecoveryInstruction(text, REF8).kind, 'not-direct', text)
})

test('analyzeRecoveryInstruction: unique reference must match the tool argument', () => {
  assert.equal(analyzeRecoveryInstruction('恢复 acme-org/service#8 的派单', { ...REF8, key: 'github.com/acme-org/service#9', number: 9 }).kind, 'mismatch')
  const ambiguous = analyzeRecoveryInstruction('恢复 acme-org/service#8 和 acme-org/service#9', REF8)
  assert.equal(ambiguous.kind, 'ambiguous')
  assert.equal(analyzeRecoveryInstruction('现在进度如何？', REF8).kind, 'discussion')
  assert.equal(analyzeRecoveryInstruction('接管 acme-org/service#8', REF8).kind, 'not-direct')
})

// ---------- classifyRecovery (pure) ----------

test('classifyRecovery: pending input and manual gate are preserved before any probe', () => {
  const base = { seats: [{ status: 'held' }], deliveries: [], sessionId: 's1' }
  const waiting = classifyRecovery({ record: { ...base }, session: { status: 'readable', running: false, pendingInput: [], cwd: '/w' }, pendingInput: ['question'], receipts: new Map() })
  assert.equal(waiting.state, 'waiting-decision')
  const stopped = classifyRecovery({ record: { ...base, manualGate: { active: true, reason: 'stopped' } }, session: { status: 'readable', running: false, pendingInput: [], cwd: '/w' }, pendingInput: [], receipts: new Map() })
  assert.equal(stopped.state, 'stopped')
})

test('classifyRecovery: not-found session with a held seat is unrecoverable, released seat is settled', () => {
  const held = classifyRecovery({ record: { seats: [{ status: 'held' }], deliveries: [{ id: 'd1', status: 'observed', userSeq: 3 }], sessionId: 's1' }, session: { status: 'not-found', running: null, pendingInput: [], cwd: null }, pendingInput: [], receipts: new Map() })
  assert.equal(held.state, 'session-unrecoverable')
  const released = classifyRecovery({ record: { seats: [{ status: 'released', releaseReason: 'done' }], deliveries: [], sessionId: 's1' }, session: { status: 'not-found', running: null, pendingInput: [], cwd: null }, pendingInput: [], receipts: new Map() })
  assert.equal(released.state, 'settled')
})

test('classifyRecovery: unreadable session and running session stay needs-verification', () => {
  const unreadable = classifyRecovery({ record: { seats: [{ status: 'held' }], deliveries: [{ id: 'd1', status: 'unknown', userSeq: null }], sessionId: 's1' }, session: { status: 'unreadable', running: null, pendingInput: [], cwd: null, error: 'boom' }, pendingInput: [], receipts: new Map() })
  assert.equal(unreadable.state, 'needs-verification')
  const running = classifyRecovery({ record: { seats: [{ status: 'held' }], deliveries: [{ id: 'd1', status: 'unknown', userSeq: null }], sessionId: 's1' }, session: { status: 'readable', running: true, pendingInput: [], cwd: '/w' }, pendingInput: [], receipts: new Map([['d1', { landed: false, inLog: false, inQueue: false }]]) })
  assert.equal(running.state, 'needs-verification')
})

test('classifyRecovery: landed-but-open round is round-open', () => {
  const open = classifyRecovery({ record: { seats: [{ status: 'held' }], deliveries: [{ id: 'd1', status: 'unknown', userSeq: null }], sessionId: 's1' }, session: { status: 'readable', running: true, pendingInput: [], cwd: '/w' }, pendingInput: [], receipts: new Map([['d1', { landed: true, endSeq: null }]]) })
  assert.equal(open.state, 'round-open')
})

test('classifyRecovery: finite-log absence never proves loss; only persisted native rejection counts', () => {
  const base = { seats: [{ status: 'held' }], worktreePath: '/w', sessionId: 's1' }
  const session = { status: 'readable', running: false, pendingInput: [], cwd: '/w' }
  const neg = { landed: false, inLog: false, inQueue: false }
  // unknown / requested / accepted：负证据不成立 → 待核实
  for (const status of ['unknown', 'requested', 'accepted']) {
    const result = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status, userSeq: null }] }, session, pendingInput: [], receipts: new Map([['d1', neg]]) })
    assert.equal(result.state, 'needs-verification', status)
    assert.match(result.deliveries[0].reason, /缺席证明不成立/)
  }
  // 核对缺失/受阻/工作目录未知 → 待核实
  const missing = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status: 'unknown', userSeq: null }] }, session, pendingInput: [], receipts: new Map() })
  assert.equal(missing.state, 'needs-verification')
  const blocked = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status: 'unknown', userSeq: null }] }, session, pendingInput: [], receipts: new Map([['d1', { landed: false, probeError: 'truncated' }]]) })
  assert.equal(blocked.state, 'needs-verification')
  const unknownCwd = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status: 'rejected', userSeq: null }] }, session: { ...session, cwd: null }, pendingInput: [], receipts: new Map([['d1', neg]]) })
  assert.equal(unknownCwd.state, 'needs-verification')
  // 持久化的原生拒绝/撤回：可授权重投
  const rejected = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status: 'rejected', userSeq: null }] }, session, pendingInput: [], receipts: new Map([['d1', neg]]) })
  assert.equal(rejected.state, 'provably-lost')
  assert.equal(rejected.deliveries[0].basis, 'native-rejected')
  // 混合矛盾（一条未落地未知 + 一条拒绝）→ 整体待核实
  const mixed = classifyRecovery({ record: { ...base, deliveries: [{ id: 'd1', status: 'rejected', userSeq: null }, { id: 'd2', status: 'unknown', userSeq: null }] }, session, pendingInput: [], receipts: new Map([['d1', neg], ['d2', neg]]) })
  assert.equal(mixed.state, 'needs-verification')
})

test('classifyRecovery: held seat without any delivery is interrupted-preparation', () => {
  const result = classifyRecovery({ record: { seats: [{ status: 'held' }], deliveries: [], sessionId: null }, session: { status: 'readable', running: false, pendingInput: [], cwd: null }, pendingInput: [], receipts: new Map() })
  assert.equal(result.state, 'interrupted-preparation')
})

// ---------- recoverIssueExecution (integrated fakes) ----------

test('inspect on a settled record reports settled and never prompts', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const before = deps.sessionController.calls.prompted.length
  const result = await deps.recover('inspect')
  assert.equal(result.classification.state, 'settled')
  assert.equal(deps.sessionController.calls.prompted.length, before)
  assert.equal(result.record.seat, 'released')
})

test('inspect reconciles a lost receipt from the durable log without re-sending (no double-run)', async (t) => {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('land-then-throw')
  await deps.dispatch()
  const dispatched = deps.record()
  deps.executionStore.update(dispatched.id, next => {
    const delivery = next.deliveries.at(-1)
    delivery.userSeq = null
    delivery.endSeq = null
    delivery.endKind = null
    delivery.status = 'accepted'
    next.status = 'dispatched'
  })
  rewindSeatHeld(deps.executionStore, deps.record())
  const before = deps.sessionController.calls.prompted.length
  const during = await deps.recover('inspect')
  assert.equal(during.classification.state, 'round-open')
  deps.sessionController.finishTurn(dispatched.sessionId)
  const after = await deps.recover('inspect')
  assert.equal(after.classification.state, 'settled')
  assert.equal(deps.sessionController.calls.prompted.length, before)
  const finalRecord = deps.record()
  assert.equal(finalRecord.deliveries.at(-1).status, 'observed')
  assert.ok(finalRecord.deliveries.at(-1).userSeq !== null)
})

test('inspect keeps a readable ghost delivery needs-verification and never re-sends it', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-ghost-27', 'accepted')
  const before = deps.sessionController.calls.prompted.length
  const result = await deps.recover('inspect')
  assert.equal(result.classification.state, 'needs-verification')
  assert.match(result.classification.deliveries[0].reason, /缺席证明不成立/)
  assert.equal(deps.sessionController.calls.prompted.length, before)
})

test('inspect marks blocked probes needs-verification and never re-sends', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-ghost-27', 'unknown')
  deps.sessionController.setNextStateError(new Error('state backend unavailable'))
  deps.sessionController.setNextStateError(new Error('state backend unavailable'))
  const before = deps.sessionController.calls.prompted.length
  const result = await deps.recover('inspect')
  assert.equal(result.classification.state, 'needs-verification')
  assert.equal(deps.sessionController.calls.prompted.length, before)
})

test('redispatch is refused for a ghost (absence is not proof) even when authorized', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-ghost-27', 'accepted')
  const before = deps.sessionController.calls.prompted.length
  await assert.rejects(() => deps.recover('redispatch'), (error) => error.code === 'RECOVERY_STATE_MISMATCH')
  const seen = await deps.recover('inspect')
  assert.equal(seen.classification.state, 'needs-verification')
  const record = deps.record()
  const ghost = record.deliveries.find(d => d.id === 'hive-ghost-27')
  assert.equal(ghost.status, 'accepted')
  assert.equal(ghost.error, null)
  assert.equal(deps.sessionController.calls.prompted.length, before)
})

test('redispatch of a persisted native rejection delivers exactly one new key to the same session and keeps the old key untouched', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  deps.executionStore.update(deps.record().id, next => {
    const delivery = next.deliveries.find(d => d.id === 'hive-rejected-27')
    delivery.error = 'manual-stop-withdrawn：已核实撤回（原生负判定）'
  })
  const oldSession = deps.record().sessionId
  const result = await deps.recover('redispatch')
  assert.equal(result.redispatch.sessionId, oldSession)
  const record = deps.record()
  const old = record.deliveries.find(d => d.id === 'hive-rejected-27')
  assert.equal(old.status, 'rejected')
  assert.match(old.error, /manual-stop-withdrawn/)
  const newDelivery = record.deliveries.find(d => d.id === result.redispatch.deliveryId)
  assert.ok(newDelivery)
  assert.notEqual(newDelivery.id, 'hive-rejected-27')
  const prompts = deps.sessionController.calls.prompted.filter(p => p.sessionId === oldSession)
  assert.equal(prompts.filter(p => p.requestId === result.redispatch.deliveryId).length, 1)
  assert.equal(prompts.filter(p => p.requestId === 'hive-rejected-27').length, 0)
  deps.sessionController.finishTurn(oldSession)
  const settled = await deps.recover('inspect')
  assert.equal(settled.classification.state, 'settled')
})

test('recoverIssueExecution redispatch forwards iterationStore into worktree preparation', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-iter') })
  deps.registerGhost('hive-rejected-iter', 'rejected')
  deps.executionStore.update(deps.record().id, next => {
    next.deliveries.find(d => d.id === 'hive-rejected-iter').error = 'manual-stop-withdrawn：已核实撤回'
  })
  const iterationStore = { marker: 'recovery-iteration-store' }
  let received = null
  const basePrepare = deps.prepareWorktree
  deps.prepareWorktree = async options => { received = options.iterationStore; return basePrepare(options) }
  const result = await deps.recover('redispatch', { iterationStore })
  assert.ok(result.redispatch)
  assert.equal(received, iterationStore)
})

test('redispatch carries the original-session constraint: a session swapped mid-recovery is refused, never replaced', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const foreign = await deps.sessionController.create({ workspaceId: 'ws-other' })
  const inner = deps.executionStore
  let swapped = false
  const racingStore = {
    list: (...a) => inner.list(...a),
    getByIssue: (...a) => inner.getByIssue(...a),
    getById: (...a) => inner.getById(...a),
    acquireSeat: (...a) => inner.acquireSeat(...a),
    update: (...a) => inner.update(...a),
    releaseSeat(...a) {
      const result = inner.releaseSeat(...a)
      if (!swapped) {
        swapped = true
        inner.update(deps.record().id, next => {
          const previous = next.sessionId
          next.sessionId = foreign.sessionId
          next.sessions.push({ sessionId: foreign.sessionId, openedAt: new Date().toISOString(), reason: 'unrecoverable', replaces: previous, verifiedAt: null, workspaceId: null })
        })
      }
      return result
    },
  }
  await assert.rejects(() => recoverIssueExecution({
    repoKey: REPO_KEY, number: deps.intake.number, action: 'redispatch',
    executionStore: racingStore, intakeStore: deps.intakeStore, sessionController: deps.sessionController,
    agents: deps.agents, subagents: deps.subagents, jobs: deps.jobs,
    workspaceRegistry: deps.workspaceRegistry, worktreeStore: deps.worktreeStore,
    resolveSpace: () => ({ ...deps.space, repo: deps.space.repo }), prepareWorktree: deps.prepareWorktree, env: {},
  }), /续做约束/)
  assert.equal(deps.sessionController.calls.prompted.filter(p => p.requestId.startsWith('hive-recovery')).length, 0)
})

test('redispatch is refused while a manual gate is latched (stop preserved)', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const record = deps.record()
  deps.executionStore.update(record.id, next => { next.manualGate = { active: true, reason: 'stopped', untilSeq: 5, at: new Date().toISOString() } })
  const before = deps.sessionController.calls.prompted.length
  await assert.rejects(() => deps.recover('redispatch'), (error) => error.code === 'RECOVERY_STATE_MISMATCH')
  const seen = await deps.recover('inspect')
  assert.equal(seen.classification.state, 'stopped')
  assert.equal(deps.sessionController.calls.prompted.length, before)
})

test('redispatch is refused when the issue is closed (fresh read)', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  await assert.rejects(() => deps.recover('redispatch', {
    checkIssueFresh: async () => ({ state: 'CLOSED' }),
  }), (error) => error.code === 'RECOVERY_ISSUE_CLOSED')
})

test('concurrent reopen requests inspect the updated registration and only create one replacement', async t => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const old = deps.record()
  deps.sessionController.sessions.delete(old.sessionId)
  rewindSeatHeld(deps.executionStore, old)
  const results = await Promise.allSettled([deps.recover('reopen'), deps.recover('reopen')])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  assert.equal(deps.record().sessions.length, 2)
})

test('reopen after a proven session loss keeps lineage and passes the worktree preservation threshold', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const old = deps.record()
  const headBefore = git(deps.worktreePath, ['rev-parse', 'HEAD'])
  deps.sessionController.sessions.delete(old.sessionId)
  rewindSeatHeld(deps.executionStore, deps.record())
  const seen = await deps.recover('inspect')
  assert.equal(seen.classification.state, 'session-unrecoverable')
  const reconciled = []
  const result = await deps.recover('reopen', { onReconciled: id => reconciled.push(id) })
  assert.equal(result.reopen.previousSessionId, old.sessionId)
  assert.notEqual(result.reopen.sessionId, old.sessionId)
  assert.deepEqual(reconciled, [result.reopen.sessionId])
  const record = deps.record()
  assert.equal(record.originalSessionId, old.originalSessionId ?? old.sessionId)
  assert.equal(record.sessions.at(-1).reason, 'user-requested')
  assert.equal(record.sessions.at(-1).replaces, old.sessionId)
  const headAfter = git(deps.worktreePath, ['rev-parse', 'HEAD'])
  assert.equal(headAfter, headBefore)
  deps.sessionController.finishTurn(record.sessionId)
  const settled = await deps.recover('inspect')
  assert.equal(settled.classification.state, 'settled')
})

test('reopen is refused when the worktree is missing, replaced by another repo, on another branch, or when the native list is unreadable', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const old = deps.record()
  deps.sessionController.sessions.delete(old.sessionId)
  rewindSeatHeld(deps.executionStore, deps.record())
  // 目录缺失
  fs.rmSync(deps.worktreePath, { recursive: true, force: true })
  await assert.rejects(() => deps.recover('reopen'), /工作树目录缺失|保全门槛/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  // 同路径被另一个 Git 仓替换
  initGitWorktree(deps.worktreePath)
  await assert.rejects(() => deps.recover('reopen'), /另一个 Git 仓|保全门槛/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  // 分支漂移：重建为登记现场后切分支
  fs.rmSync(deps.worktreePath, { recursive: true, force: true })
  initGitWorktree(deps.worktreePath)
  const base = git(deps.worktreePath, ['rev-parse', 'HEAD'])
  execFileSync('git', ['-C', deps.worktreePath, 'checkout', '-b', 'other-branch'], { stdio: ['ignore', 'pipe', 'pipe'] })
  await assert.rejects(() => deps.recover('reopen'), /分支与登记不一致|保全门槛/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  execFileSync('git', ['-C', deps.worktreePath, 'checkout', '-B', 'issue/27-recovery', base], { stdio: ['ignore', 'pipe', 'pipe'] })
  // 原生列表不可读：占用不可排除 → 拒绝
  deps.sessionController.setNextListError(new Error('native list unavailable'))
  await assert.rejects(() => deps.recover('reopen'), /列表不可读|占用无法排除|保全门槛/)
  assert.equal(deps.sessionController.calls.created.length, 1)
  const record = deps.record()
  assert.equal(record.sessionId, old.sessionId)
  assert.equal(record.seats.at(-1).status, 'held')
})

test('reopen refuses a live occupant of the worktree path but ignores dead rows', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const old = deps.record()
  deps.sessionController.sessions.delete(old.sessionId)
  rewindSeatHeld(deps.executionStore, deps.record())
  // 死行（日志已删的残留登记）不占用
  deps.sessionController.extraRows.push({ sessionId: 'session-dead', cwd: deps.canonicalPath, running: false, agentAvailable: false, blank: false })
  const ok = await deps.recover('reopen')
  assert.ok(ok.reopen)
  // 活会话占用：建一个真实会话指向同一路径
  const live = await deps.sessionController.create({ workspaceId: 'ws-live' })
  deps.sessionController.sessions.get(live.sessionId).cwd = deps.canonicalPath
  rewindSeatHeld(deps.executionStore, deps.record())
  deps.sessionController.sessions.delete(deps.record().sessionId)
  await assert.rejects(() => deps.recover('reopen'), /占用无法排除|保全门槛/)
})

test('reopen is refused for anything but a proven unrecoverable session', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const seen = await deps.recover('inspect')
  assert.equal(seen.classification.state, 'provably-lost')
  await assert.rejects(() => deps.recover('reopen'), (error) => error.code === 'RECOVERY_STATE_MISMATCH')
  await assert.rejects(() => deps.recover('redispatch', { checkIssueFresh: async () => { throw new Error('network down') } }), (error) => error.code === 'RECOVERY_FRESHNESS_UNREADABLE')
})

test('inspect releases a provably completed round whose session agent is dormant after a crash, only with quiet jobs and subtree', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  const dispatched = deps.record()
  deps.sessionController.sessions.get(dispatched.sessionId).agentAvailable = false
  const noAgents = { get: () => undefined }
  rewindSeatHeld(deps.executionStore, deps.record())
  const result = await deps.recover('inspect', { agents: noAgents })
  assert.equal(result.dormantAgentRelease, true)
  assert.equal(result.record.seat, 'released')
  const record = deps.record()
  assert.equal(record.seats.at(-1).releaseReason, 'recovery-completed-round-agent-dormant')
  assert.equal(result.classification.state, 'settled')
  // 反例：有在跑后台任务 → 不释放
  const deps2 = makeDeps(t)
  await deps2.dispatch()
  const dispatched2 = deps2.record()
  deps2.sessionController.sessions.get(dispatched2.sessionId).agentAvailable = false
  rewindSeatHeld(deps2.executionStore, deps2.record())
  const blocked = await deps2.recover('inspect', { agents: noAgents, jobs: makeJobs([{ id: 'job-1', owner: dispatched2.sessionId, status: 'running' }]) })
  assert.equal(blocked.dormantAgentRelease, false)
  assert.equal(blocked.record.seat, 'held')
  // 反例：后台任务服务缺失 → 无法核对 → 不释放
  const deps3 = makeDeps(t)
  await deps3.dispatch()
  const dispatched3 = deps3.record()
  deps3.sessionController.sessions.get(dispatched3.sessionId).agentAvailable = false
  rewindSeatHeld(deps3.executionStore, deps3.record())
  const noJobs = await deps3.recover('inspect', { agents: noAgents, jobs: null })
  assert.equal(noJobs.dormantAgentRelease, false)
  assert.equal(noJobs.record.seat, 'held')
})

test('recovery without an execution registration fails closed', async (t) => {
  const deps = makeDeps(t)
  await assert.rejects(() => recoverIssueExecution({
    repoKey: REPO_KEY, number: 99, action: 'inspect',
    executionStore: deps.executionStore, intakeStore: deps.intakeStore, sessionController: deps.sessionController,
  }), /没有执行登记/)
})

test('lost receipt in native queue becomes accepted without another prompt', async t => {
  const deps = makeDeps(t)
  const { sessionController } = deps
  sessionController.prompt = async request => {
    sessionController.calls.prompted.push(request)
    throw new Error('receipt lost')
  }
  const pending = await deps.dispatch()
  assert.equal(pending.deliveries[0].status, 'unknown')
  const executionStore = openExecutionStore(path.join(deps.root, 'state', 'executions.json'))
  const queue = sessionController.sessions.get(pending.sessionId).state.queue
  queue.push({ rpcId: 'unrelated' })
  assert.equal((await deps.dispatch({ executionStore })).deliveries[0].status, 'unknown')
  queue.push({ rpcId: sessionController.calls.prompted[0].requestId })
  const recovered = await deps.dispatch({ executionStore })
  assert.equal(recovered.deliveries[0].status, 'accepted')
  assert.equal(sessionController.calls.prompted.length, 1)
})

test('late prompt failure cannot replace a native receipt recovered after reload', async t => {
  const deps = makeDeps(t)
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  deps.sessionController.prompt = async request => {
    deps.sessionController.calls.prompted.push(request)
    started.resolve(request)
    return response.promise
  }
  const old = deps.dispatch()
  const request = await started.promise
  const queue = deps.sessionController.sessions.get(request.sessionId).state.queue
  queue.push({ rpcId: request.requestId })
  const reopen = () => openExecutionStore(path.join(deps.root, 'state', 'executions.json'))
  const fresh = await import('../plugin/dsh-ghost-hive/lib/execution.js?reload')
  const recovered = await fresh.syncExecution({ ...deps, executionStore: reopen(), executionId: deps.record().id })
  assert.equal(recovered.deliveries[0].status, 'accepted')
  queue.length = 0
  response.reject(new Error('late failure'))
  await assert.rejects(old, { code: 'STALE_RECEIPT_STORE' })
  assert.equal(reopen().getById(recovered.id).deliveries[0].status, 'accepted')
  assert.equal(deps.sessionController.calls.prompted.length, 1)
})
async function missingExecution(t) {
  const deps = makeDeps(t)
  deps.sessionController.setNextPromptMode('land-then-throw')
  await deps.dispatch()
  const old = deps.record()
  const { sessionController: native } = deps
  native.sessions.delete(old.sessionId)
  rewindSeatHeld(deps.executionStore, old)
  const marker = path.join(deps.worktreePath, 'unfinished')
  fs.writeFileSync(marker, 'keep')
  const reload = (onRead = () => {}) => createCapacityService({ get: name => deps[name] }, {
    ...deps, store: { getSpace: () => deps.space }, nativeServices: () => deps,
  }, { capacityResolveSpace: () => deps.space, capacityReadIssue: async () => {
    onRead()
    return { state: 'OPEN', bodyExcerpt: deps.intakeStore.listTakeovers()[0].bodyExcerpt }
  } }).capacityService.resumeManaged()
  return { deps, old, native, marker, reload }
}

test('managed recovery retains a concurrent handover during the issue recheck', async t => {
  const { deps, old, native, reload } = await missingExecution(t)
  const toSessionId = 'another-executor'
  await reload(() => deps.executionStore.transferExecutor({ id: old.id, fromSessionId: old.sessionId, toSessionId,
    handover: { id: 'h1', reason: 'urgent', kind: 'owner-transfer', deliveryId: 'transfer', fromSessionId: old.sessionId, toSessionId } }))
  assert.equal(deps.record().sessionId, toSessionId)
  assert.equal(native.calls.created.length, 1)
  assert.equal(native.calls.prompted.length, 1)
})

test('managed recovery requires consistent loss and preserves the original checkout across reloads', async t => {
  const { deps, old, native, marker, reload } = await missingExecution(t)
  await reload(() => git(deps.worktreePath, ['commit', '--allow-empty', '-m', 'user progress']))
  const head = git(deps.worktreePath, ['rev-parse', 'HEAD'])
  assert.notEqual(head, old.baseCommit)
  const state = native.state
  native.state = async () => ({ running: true, queue: [] })
  await reload()
  assert.equal(deps.record().sessions.length, 1)
  native.state = state
  native.extraRows.push({ sessionId: old.sessionId, running: false })
  await reload()
  native.extraRows.pop()
  const list = native.list
  native.list = async () => ({})
  await reload()
  native.list = list
  deps.jobs = makeJobs([{ id: 'build', owner: old.sessionId, status: 'running' }])
  await reload()
  deps.jobs = makeJobs()
  git(deps.worktreePath, ['checkout', '-b', 'other'])
  await reload()
  git(deps.worktreePath, ['checkout', old.branch])
  assert.equal(native.calls.created.length, 1)
  assert.equal(deps.record().seats.at(-1).status, 'held')
  await Promise.all([reload(), reload()])
  assert.match(native.calls.prompted.at(-1).content[0].text, /只补齐剩余验收：\n核心实现/)
  assert.match(deps.record().deliveries.at(-1).eventId, /^formal-resume:/)
  assert.equal(deps.record().sessions.length, 2)
  assert.equal(deps.record().sessions.at(-1).reason, 'unrecoverable')
  assert.equal(deps.record().worktreePath, old.worktreePath)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep')
  assert.equal(git(deps.worktreePath, ['rev-parse', 'HEAD']), head)
  await reload()
  assert.equal(deps.record().sessions.length, 2)
  assert.equal(deps.record().deliveries.length, 2)
})
