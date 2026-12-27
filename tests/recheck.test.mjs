import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { classifyRecovery, recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'
import { parseErrorKey, parseIssueKey, planErrorAction, recheckDiagnosticError, planRetryHandoff, verifyErrorIdentity } from '../plugin/dsh-ghost-hive/lib/recheck.js'
import { collectDiagnostics, errorFingerprint } from '../plugin/dsh-ghost-hive/lib/diagnostics.js'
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
const NOW = '2026-12-22T00:00:00.000Z'

// 模拟重启后释放回执丢失：回合回执已完整，席位回卷为占用。
function rewindSeatHeld(executionStore, record) {
  executionStore.update(record.id, next => {
    next.seats.at(-1).status = 'held'
    next.seats.at(-1).releasedAt = null
    next.seats.at(-1).releaseReason = null
    next.seats.at(-1).releaseCount = 0
  })
}

// 由 collectDiagnostics 的可信投影取出某工单某类错误的 key/fingerprint/deliveryId。
function projectedError(snapshot, number, errorKind) {
  return snapshot.recentErrors.find(entry => entry.target?.errorKind === errorKind && entry.target.issueKey === REPO_KEY + '#' + number) ?? null
}

function snapshotOf(deps, overrides = {}) {
  return collectDiagnostics({
    now: NOW,
    spaces: [deps.space],
    executions: deps.executionStore.list(),
    worktrees: overrides.worktrees ?? [],
    supervision: overrides.supervision ?? [],
    native: overrides.native ?? { available: true, rows: [], error: null },
    capacity: { available: true, limit: 10, snapshot: null, error: null },
  })
}

function managerRegistry(sessionId = 'session-main-1') {
  return {
    list: () => [{ id: 'ws-1', title: 'checkout', path: '/nonexistent', sessionIds: [sessionId] }],
  }
}

const REF27 = { key: REPO_KEY + '#27', host: 'github.com', owner: 'acme-org', repo: 'service', number: 27, repoKey: REPO_KEY }

test('parseErrorKey strips occurrence suffix; parseIssueKey rejects digit-suffix smuggling', () => {
  const single = parseErrorKey('delivery|NETWORK|' + REPO_KEY + '#27')
  assert.equal(single.kind, 'delivery')
  assert.equal(single.issueKey, REPO_KEY + '#27')
  const dup = parseErrorKey('delivery|NETWORK|' + REPO_KEY + '#27|2')
  assert.equal(dup.issueKey, REPO_KEY + '#27')
  assert.equal(parseIssueKey(REPO_KEY + '#22|2'), null) // parseInt("22|2") 曾吞掉后缀
  assert.equal(parseIssueKey(REPO_KEY + '#22a'), null)
  assert.equal(parseIssueKey('no-hash'), null)
  assert.deepEqual(parseIssueKey(REPO_KEY + '#22'), { repoKey: REPO_KEY, number: 22 })
})

test('fingerprint binds the displayed failure identity and moves with real changes', async (t) => {
  const deps = makeDeps(t)
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-1') })
  deps.executionStore.update(deps.record().id, next => { next.lastError = { code: 'NETWORK', message: 'boom', at: NOW } })
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'execution')
  assert.ok(entry?.fingerprint, 'snapshot carries a fingerprint')
  // 重新计算一致
  const record = deps.executionStore.getByIssue(REPO_KEY, 27)
  const recomputed = errorFingerprint({ errorKind: entry.target?.errorKind ?? 'execution', code: entry.code, issueKey: entry.target?.issueKey ?? REPO_KEY + '#27', executions: [record], worktrees: [], supervision: [] })
  assert.equal(recomputed, entry.fingerprint)
  // 底层失败一变（重Raise），指纹必须变
  deps.executionStore.update(record.id, next => { next.lastError = { code: 'RATE_LIMIT', message: 'changed', at: NOW } })
  const moved = errorFingerprint({ errorKind: 'execution', code: entry.code, issueKey: REPO_KEY + '#27', executions: [deps.executionStore.getByIssue(REPO_KEY, 27)], worktrees: [], supervision: [] })
  assert.notEqual(moved, entry.fingerprint)
})


test('recheck: stale fingerprint or guessed key fails closed before any native read', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.registerGhost('hive-ghost-27', 'unknown')
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery') ?? snapshot.recentErrors.find(e => e.target)
  const eventsBefore = deps.sessionController.calls.events
  const stale = await recheckDiagnosticError({
    key: entry.key, kind: 'delivery', issueKey: REPO_KEY + '#27',
    fingerprint: '0000000000000000',
    executionStore: deps.executionStore, sessionController: deps.sessionController,
  })
  assert.equal(stale.outcome, 'stale-version')
  assert.equal(deps.sessionController.calls.events, eventsBefore) // 零原生调用
  const missing = await recheckDiagnosticError({
    key: entry.key, kind: 'delivery', issueKey: REPO_KEY + '#27', fingerprint: null,
    executionStore: deps.executionStore, sessionController: deps.sessionController,
  })
  assert.equal(missing.outcome, 'stale-version')
})

test('recheck: already-succeeded is reported, strictly read-only (ledger byte-identical, zero prompts)', async (t) => {
  const deps = makeDeps(t)
  const acquired = deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-1') })
  deps.executionStore.releaseSeat(acquired.record.id, { reason: 'settled' })
  deps.executionStore.update(deps.record().id, next => {
    next.status = 'failed'
    next.lastError = { code: 'NETWORK', message: 'dispatch failed once' }
    next.deliveries = [{ id: 'delivery-1', status: 'observed', userSeq: 3, turn: 1, endSeq: 5, endKind: 'completed', requestedAt: NOW, acceptedAt: NOW }]
    next.sessionId = null
    next.sessions = []
  })
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'execution')
  const ledgerBefore = JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27))
  const outcome = await recheckDiagnosticError({
    key: entry.key, kind: 'execution', issueKey: REPO_KEY + '#27', fingerprint: entry.fingerprint,
    executionStore: deps.executionStore, sessionController: deps.sessionController,
  })
  assert.equal(outcome.outcome, 'succeeded')
  assert.equal(deps.sessionController.calls.prompted.length, 0)
  assert.equal(JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27)), ledgerBefore) // 零台账写入
})

test('recheck: unclear receipt stays waiting with reviewable reasons, zero writes', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  rewindSeatHeld(deps.executionStore, deps.record())
  deps.registerGhost('hive-ghost-27', 'unknown')
  deps.executionStore.update(deps.record().id, next => { next.lastError = { code: 'NETWORK', message: 'receipt lost' } })
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery')
  const ledgerBefore = JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27))
  const dispatchPromptsBefore = deps.sessionController.calls.prompted.length
  const outcome = await recheckDiagnosticError({
    key: entry.key, kind: 'delivery', issueKey: REPO_KEY + '#27', fingerprint: entry.fingerprint,
    deliveryId: entry.target.deliveryId,
    executionStore: deps.executionStore, sessionController: deps.sessionController,
    agents: { get: () => null }, subagents: deps.subagents, jobs: deps.jobs,
  })
  assert.equal(outcome.outcome, 'unclear')
  assert.match(outcome.reason, /回执证据不足|缺席证明不成立/)
  assert.equal(deps.sessionController.calls.prompted.length, dispatchPromptsBefore)
  assert.equal(JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27)), ledgerBefore)
})

test('recheck: a receipt observed in the native log is reported without backfilling', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.registerGhost('hive-ghost-27', 'unknown')
  await deps.sessionController.prompt({ sessionId: deps.record().sessionId, requestId: 'hive-ghost-27' })
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery')
  const outcome = await recheckDiagnosticError({
    key: entry.key, kind: 'delivery', issueKey: REPO_KEY + '#27', fingerprint: entry.fingerprint,
    deliveryId: entry.target.deliveryId,
    executionStore: deps.executionStore, sessionController: deps.sessionController,
    agents: deps.agents, subagents: deps.subagents, jobs: deps.jobs,
  })
  assert.equal(outcome.outcome, 'succeeded')
  assert.match(outcome.reason, /无需重发|已核回|无可恢复现场/)
  const ghost = deps.record().deliveries.find(d => d.id === 'hive-ghost-27')
  assert.equal(ghost.status, 'unknown') // 只读：不回填
  const ghostPrompts = deps.sessionController.calls.prompted.filter(p => p.requestId === 'hive-ghost-27').length
  assert.equal(ghostPrompts, 1) // 只有场景预置的那次落地
})

test('recheck: a latched manual gate blocks with its preserved reason', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.registerGhost('hive-ghost-27', 'rejected')
  deps.executionStore.update(deps.record().id, next => {
    next.manualGate = { active: true, reason: 'manual-stop', sinceSeq: 1, turns: 2, sources: ['user-stop'], updatedAt: NOW }
  })
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery')
  const gatePromptsBefore = deps.sessionController.calls.prompted.length
  const outcome = await recheckDiagnosticError({
    key: entry.key, kind: 'delivery', issueKey: REPO_KEY + '#27', fingerprint: entry.fingerprint,
    deliveryId: entry.target.deliveryId,
    executionStore: deps.executionStore, sessionController: deps.sessionController,
  })
  assert.equal(outcome.outcome, 'blocked')
  assert.equal(outcome.classification.state, 'stopped')
  assert.equal(outcome.classification.gate.active, true)
  assert.equal(deps.sessionController.calls.prompted.length, gatePromptsBefore)
})

test('recheck: worktree kind verifies read-only with identity binding', async (t) => {
  const deps = makeDeps(t)
  const snapshot = collectDiagnostics({
    now: NOW, spaces: [deps.space], executions: deps.executionStore.list(),
    worktrees: [{ id: 'worktree-1', repoKey: REPO_KEY, number: 27, path: deps.canonicalPath, repoIdentity: deps.canonicalPath + '/.git', status: 'failed', initialization: { status: 'failed' }, lastError: null, updatedAt: NOW }],
    supervision: [], native: { available: true, rows: [], error: null },
    capacity: { available: true, limit: 10, snapshot: null, error: null },
  })
  const entry = projectedError(snapshot, 27, 'worktree')
  assert.ok(entry.fingerprint)
  const outcome = await recheckDiagnosticError({
    key: entry.key, kind: 'worktree', issueKey: REPO_KEY + '#27', fingerprint: entry.fingerprint,
    executionStore: deps.executionStore,
    worktreeStore: { ...deps.worktreeStore, list: () => [{ id: 'worktree-1', repoKey: REPO_KEY, number: 27, path: deps.canonicalPath, repoIdentity: deps.canonicalPath + '/.git', status: 'failed', initialization: { status: 'failed' }, lastError: null, updatedAt: NOW }] },
    sessionController: deps.sessionController,
  })
  assert.equal(outcome.outcome, 'succeeded') // 登记工作树现场可读；只读核对不重建
  const okOutcome = await recheckDiagnosticError({
    key: entry.key, kind: 'worktree', issueKey: REPO_KEY + '#27',
    fingerprint: errorFingerprint({ errorKind: 'worktree', code: entry.code, issueKey: REPO_KEY + '#27', executions: [], worktrees: [{ id: 'worktree-1', repoKey: REPO_KEY, number: 27, status: 'ready', initialization: { status: 'done' }, updatedAt: NOW }] }),
    executionStore: deps.executionStore,
    worktreeStore: { ...deps.worktreeStore, list: () => [{ id: 'worktree-1', repoKey: REPO_KEY, number: 27, path: deps.canonicalPath, repoIdentity: deps.canonicalPath + '/.git', status: 'ready', initialization: { status: 'done' }, lastError: null, updatedAt: NOW }] },
    sessionController: deps.sessionController,
  })
  assert.equal(okOutcome.outcome, 'succeeded')
})

test('recheck: a readable worktree with a stale backlink stays unresolved and its index is unchanged', async t => {
  const deps = makeDeps(t)
  const linkedPath = path.join(deps.root, 'linked')
  git(deps.canonicalPath, ['worktree', 'add', '-b', 'issue/27-linked', linkedPath])
  const admin = git(linkedPath, ['rev-parse', '--absolute-git-dir'])
  const backlink = path.join(admin, 'gitdir')
  const index = path.join(admin, 'index')
  const original = fs.readFileSync(backlink)
  const stale = path.join(deps.root, 'missing-worktree', '.git') + '\n'
  fs.writeFileSync(backlink, stale)
  fs.utimesSync(path.join(linkedPath, 'README.md'), 1, 1)
  const indexBefore = fs.readFileSync(index)
  const worktree = {
    ...deps.registration, path: linkedPath, branch: 'issue/27-linked', repoKey: REPO_KEY, number: 27,
    status: 'failed', initialization: { status: 'failed' }, lastError: null, updatedAt: NOW,
  }
  const recheck = () => recheckDiagnosticError({
    key: 'worktree|WORKTREE_FAILED|' + REPO_KEY + '#27', kind: 'worktree', issueKey: REPO_KEY + '#27',
    fingerprint: errorFingerprint({ errorKind: 'worktree', code: 'WORKTREE_FAILED', issueKey: REPO_KEY + '#27', worktrees: [worktree] }),
    executionStore: deps.executionStore,
    worktreeStore: { list: () => [worktree], getByIssue: () => worktree },
    sessionController: deps.sessionController,
  })
  const before = await recheck()
  assert.equal(before.outcome, 'unclear')
  assert.match(before.reason, /反向链接/)
  assert.equal(fs.readFileSync(backlink, 'utf8'), stale)
  assert.deepEqual(fs.readFileSync(index), indexBefore)

  fs.writeFileSync(backlink, original)
  assert.equal((await recheck()).outcome, 'succeeded')
  assert.deepEqual(fs.readFileSync(index), indexBefore)
})

function planArgs(deps, entry, overrides = {}) {
  return {
    key: entry.key,
    kind: 'delivery',
    issueKey: REPO_KEY + '#27',
    deliveryId: entry.target?.deliveryId ?? null,
    fingerprint: entry.fingerprint,
    executionStore: deps.executionStore,
    store: { getSpace: () => deps.space },
    intakeStore: deps.intakeStore,
    worktreeStore: deps.worktreeStore,
    sessionController: deps.sessionController,
    workspaceRegistry: managerRegistry(),
    agents: deps.agents, subagents: deps.subagents, jobs: deps.jobs,
    ...overrides,
  }
}

test('planRetryHandoff: a provably-lost delivery resolves the manager draft with exactly one #27-redispatch instruction', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery')
  const ledgerBefore = JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27))
  const planPromptsBefore = deps.sessionController.calls.prompted.length
  const plan = await planRetryHandoff(planArgs(deps, entry))
  assert.equal(plan.outcome, 'handoff')
  assert.equal(plan.managerSessionId, 'session-main-1')
  assert.match(plan.prompt, /^请恢复 acme-org\/service#27 的派单并明确重投/)
  const verdict = analyzeRecoveryInstruction(plan.prompt, REF27)
  assert.equal(verdict.kind, 'recovery')
  assert.equal(verdict.action, 'redispatch')
  // 零写入、零投递
  assert.equal(JSON.stringify(deps.executionStore.getByIssue(REPO_KEY, 27)), ledgerBefore)
  assert.equal(deps.sessionController.calls.prompted.length, planPromptsBefore)
})

test('planRetryHandoff: unclear / gated / succeeded windows refuse with zero deliveries', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  rewindSeatHeld(deps.executionStore, deps.record())
  deps.registerGhost('hive-ghost-27', 'unknown')
  const snapshot = snapshotOf(deps)
  const entry = projectedError(snapshot, 27, 'delivery')
  const unclear = await planRetryHandoff(planArgs(deps, entry, { agents: { get: () => null } }))
  assert.equal(unclear.outcome, 'unclear')
  assert.equal(unclear.managerSessionId, null)
  // 门闩场景
  const deps2 = makeDeps(t)
  await deps2.dispatch()
  deps2.executionStore.acquireSeat({ space: deps2.space, intake: deps2.intake, slot: deps2.slotFor('slot-2') })
  deps2.registerGhost('hive-rejected-27', 'rejected')
  deps2.executionStore.update(deps2.record().id, next => {
    next.manualGate = { active: true, reason: 'manual-stop', sinceSeq: 1, turns: 2, sources: ['user-stop'], updatedAt: NOW }
  })
  const gatedPromptsBefore = deps2.sessionController.calls.prompted.length
  const gated = await planRetryHandoff(planArgs(deps2, projectedError(snapshotOf(deps2), 27, 'delivery')))
  assert.equal(gated.outcome, 'blocked')
  assert.equal(deps2.sessionController.calls.prompted.length, gatedPromptsBefore)
})

test('planRetryHandoff: stale fingerprint, missing manager, duplicate claims and unbound space all fail closed', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const entry = projectedError(snapshotOf(deps), 27, 'delivery')
  const claimsPromptsBefore = deps.sessionController.calls.prompted.length
  // 版本过期（按钮来自旧页面）
  const eventsBefore = deps.sessionController.calls.events
  const stale = await planRetryHandoff(planArgs(deps, entry, { fingerprint: 'ffffffffffffffff' }))
  assert.equal(stale.outcome, 'stale-version')
  assert.equal(deps.sessionController.calls.events, eventsBefore) // 零原生调用
  // 无总管认领（空 registry）
  const noManager = await planRetryHandoff(planArgs(deps, entry, { workspaceRegistry: { list: () => [] } }))
  assert.equal(noManager.outcome, 'blocked')
  assert.match(noManager.reason, /总管会话/)
  // 重复认领
  const dupIntake = {
    listTakeovers: () => [
      { spaceId: 'space-1', mainSessionId: 'session-main-1' },
      { spaceId: 'space-1', mainSessionId: 'session-main-2' },
    ],
  }
  const dup = await planRetryHandoff(planArgs(deps, entry, { intakeStore: dupIntake }))
  assert.equal(dup.outcome, 'blocked')
  assert.match(dup.reason, /唯一/)
  // 空间绑定失效（跨空间/登记失效）
  const unbound = await planRetryHandoff(planArgs(deps, entry, { store: { getSpace: () => null } }))
  assert.equal(unbound.outcome, 'blocked')
  assert.match(unbound.reason, /绑定已失效/)
  assert.equal(deps.sessionController.calls.prompted.length, claimsPromptsBefore)
})// ---------- T58b 末版：诊断草稿沿用户原话携带已验错误身份 ----------

test('analyzeRecoveryInstruction: optional diagnostic basis clause is extracted and only pairs with redispatch', () => {
  const clause = '（诊断错误依据 delivery|NETWORK|hive-rejected-27 指纹 0123456789abcdef）'
  const withBasis = analyzeRecoveryInstruction('请恢复 acme-org/service#27 的派单并明确重投' + clause, REF27)
  assert.equal(withBasis.kind, 'recovery')
  assert.equal(withBasis.action, 'redispatch')
  assert.deepEqual(withBasis.errorBasis, { kind: 'delivery', code: 'NETWORK', deliveryId: 'hive-rejected-27', fingerprint: '0123456789abcdef' })
  // 限定 + 纯 inspect → 不接受（禁止退级语义混淆）
  const inspectWithBasis = analyzeRecoveryInstruction('请恢复 acme-org/service#27 的派单' + clause, REF27)
  assert.equal(inspectWithBasis.kind, 'not-direct')
  // 指纹格式不合法 → 视为普通文本（整体不直通）
  const malformed = analyzeRecoveryInstruction('请恢复 acme-org/service#27 的派单并明确重投（诊断错误依据 delivery|NETWORK 指纹 zz）', REF27)
  assert.equal(malformed.kind, 'not-direct')
  // 无限定：逐字保持原行为
  const plain = analyzeRecoveryInstruction('请恢复 acme-org/service#27 的派单并明确重投', REF27)
  assert.equal(plain.kind, 'recovery')
  assert.equal(plain.action, 'redispatch')
  assert.equal(plain.errorBasis ?? null, null)
})

test('planRetryHandoff: the draft prompt pins the verified failure identity in the user words', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const entry = projectedError(snapshotOf(deps), 27, 'delivery')
  const plan = await planRetryHandoff(planArgs(deps, entry))
  assert.equal(plan.outcome, 'handoff')
  const expected = errorFingerprint({ errorKind: 'delivery', code: entry.code, issueKey: REPO_KEY + '#27', deliveryId: 'hive-rejected-27', executions: [deps.record()], worktrees: [], supervision: [] })
  assert.match(plan.prompt, new RegExp('^请恢复 acme-org/service#27 的派单并明确重投（诊断错误依据 delivery\\|' + entry.code + '\\|hive-rejected-27 指纹 ' + expected + '）$'))
  const verdict = analyzeRecoveryInstruction(plan.prompt, REF27)
  assert.equal(verdict.kind, 'recovery')
  assert.equal(verdict.action, 'redispatch')
  assert.deepEqual(verdict.errorBasis, { kind: 'delivery', code: entry.code, deliveryId: 'hive-rejected-27', fingerprint: expected })
  assert.equal(deps.sessionController.calls.prompted.length, 1) // 只有派单那次
})

test('recovery with a matching basis redispatches exactly like the plain instruction', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const basis = { kind: 'delivery', code: 'UNCLASSIFIED', deliveryId: 'hive-rejected-27', fingerprint: errorFingerprint({ errorKind: 'delivery', code: 'UNCLASSIFIED', issueKey: REPO_KEY + '#27', deliveryId: 'hive-rejected-27', executions: [deps.record()], worktrees: [], supervision: [] }) }
  const before = deps.sessionController.calls.prompted.length
  const result = await deps.recover('redispatch', { errorBasis: basis })
  assert.ok(result.redispatch)
  assert.equal(deps.sessionController.calls.prompted.length, before + 1)
  assert.equal(deps.record().deliveries.find(d => d.id === 'hive-rejected-27').status, 'rejected')
})

test('recovery with a stale basis refuses even when another still-retryable failure exists (no downgrade)', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  deps.registerGhost('hive-rejected-b', 'rejected')
  const staleBasis = { kind: 'delivery', code: 'UNCLASSIFIED', deliveryId: 'hive-rejected-27', fingerprint: errorFingerprint({ errorKind: 'delivery', code: 'UNCLASSIFIED', issueKey: REPO_KEY + '#27', deliveryId: 'hive-rejected-27', executions: [deps.record()], worktrees: [], supervision: [] }) }
  // 发送前底层变化：A 被核回（身份变化），B 仍是持久化拒绝（仍符合正常重试条件）。
  deps.executionStore.update(deps.record().id, next => {
    const a = next.deliveries.find(d => d.id === 'hive-rejected-27')
    a.userSeq = 900
    a.endSeq = 901
    a.endKind = 'completed'
  })
  const before = deps.sessionController.calls.prompted.length
  const failure = await deps.recover('redispatch', { errorBasis: staleBasis }).then(() => null, error => error)
  assert.equal(failure?.code, 'RECOVERY_IDENTITY_MISMATCH')
  assert.equal(deps.sessionController.calls.prompted.length, before) // 零新增投递
  // 同一现场的无限定普通指令仍按原契约成功（证明拒绝来自限定，而非状态）。
  const plain = await deps.recover('redispatch')
  assert.ok(plain.redispatch)
  assert.equal(deps.record().deliveries.find(d => d.id === 'hive-rejected-b').status, 'rejected')
})

test('recovery with an unsupported basis kind refuses closed', async (t) => {
  const deps = makeDeps(t)
  await deps.dispatch()
  deps.executionStore.acquireSeat({ space: deps.space, intake: deps.intake, slot: deps.slotFor('slot-2') })
  deps.registerGhost('hive-rejected-27', 'rejected')
  const before = deps.sessionController.calls.prompted.length
  const failure = await deps.recover('redispatch', { errorBasis: { kind: 'worktree', code: 'WORKTREE_FAILED', deliveryId: null, fingerprint: '0123456789abcdef' } }).then(() => null, error => error)
  assert.equal(failure?.code, 'RECOVERY_IDENTITY_MISMATCH')
  assert.equal(deps.sessionController.calls.prompted.length, before)
})
