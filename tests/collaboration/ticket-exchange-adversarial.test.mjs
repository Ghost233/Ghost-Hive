import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService, ExchangeError } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createConsultService, ConsultError } from '../../plugin/dsh-ghost-hive/lib/consult.js'

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-170-adv-')) }
function flush(ms = 20) { return new Promise(resolve => setTimeout(resolve, ms)) }
async function waitFor(label, check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await flush()
  }
  throw new Error('timed out: ' + label)
}

// Real stores (spaces.json / executions.json / intakes.json) with two bound GitHub repositories.
function makeWorld({ multiRepoMode = true } = {}) {
  const root = tempDir()
  const rawStore = openHiveStore(path.join(root, 'spaces.json'))
  let store = rawStore
  const space0 = rawStore.createSpace({ name: 'Adversarial Space', multiRepoMode })
  const spaceId = space0.id
  const dirs = { alpha: path.join(root, 'main-alpha'), beta: path.join(root, 'main-beta') }
  fs.mkdirSync(dirs.alpha, { recursive: true })
  fs.mkdirSync(dirs.beta, { recursive: true })

  function repoFacts(name, dir) {
    return {
      gitRoot: dir, repoName: name,
      remote: { name: 'origin', url: 'https://github.com/acme/' + name + '.git', host: 'github.com', owner: 'acme', repo: name },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    }
  }
  if (multiRepoMode) {
    const coord = path.join(root, 'coord')
    fs.mkdirSync(coord)
    rawStore.enableMultiRepo({ spaceId, workspace: { id: 'ws-coord', title: 'coord', path: coord }, repoFacts: repoFacts('coord', coord) })
  }
  rawStore.bindWorkspace({ spaceId, workspace: { id: 'ws-alpha', title: 'alpha', path: dirs.alpha }, repoFacts: repoFacts('alpha', dirs.alpha) })
  rawStore.bindWorkspace({ spaceId, workspace: { id: 'ws-beta', title: 'beta', path: dirs.beta }, repoFacts: repoFacts('beta', dirs.beta) })

  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const workspaceMembers = new Map([['ws-alpha', new Set()], ['ws-beta', new Set()]])
  const workspacePaths = new Map([['ws-alpha', dirs.alpha], ['ws-beta', dirs.beta]])
  const listeners = []
  let seq = 0

  function ensureSession(id, workspaceId, directory) {
    if (!events.has(id)) {
      events.set(id, [])
      agents.set(id, { id, status: 'idle', injected: [], inject(msg) { this.injected.push(msg) } })
      liveSessions.set(id, { id, snapshotEvents() { return events.get(id) ?? [] } })
    }
    if (!workspaceMembers.has(workspaceId)) workspaceMembers.set(workspaceId, new Set())
    workspaceMembers.get(workspaceId).add(id)
    if (directory) workspacePaths.set(workspaceId, directory)
  }

  function bindOwner(repoKey, sessionId, workspaceId, dir) {
    const space = rawStore.getSpace(spaceId)
    const binding = [space.coordinationRepo, ...(space.businessRepos ?? []), space.repo].filter(Boolean).find(r => r.remote.owner + '/' + r.remote.repo === repoKey)
    rawStore.setOwnerSession({ spaceId, sessionId, workspaceId })
    ensureSession(sessionId, workspaceId, dir ?? workspacePaths.get(workspaceId))
    return binding
  }

  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const m = workspaceMembers.get(id); return m ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...m] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      promptHook: null,
      async prompt(request) {
        calls.push({ type: 'prompt', request: structuredClone(request) })
        if (this.promptHook) {
          const custom = await this.promptHook(request)
          if (custom) return custom
        }
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, message: request.content[0] })
        return { accepted: true }
      },
      async create({ workspaceId }) {
        const sessionId = 'session-created-' + (calls.filter(c => c.type === 'create').length + 1)
        calls.push({ type: 'create', workspaceId, sessionId })
        ensureSession(sessionId, workspaceId, workspacePaths.get(workspaceId))
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }) },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async cancel(sessionId) { calls.push({ type: 'cancel', sessionId }) },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(id) { return agents.get(id) } },
    sessions: { get(id) { return liveSessions.get(id) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : undefined },
    on(name, fn) { if (name === 'session/event') listeners.push(fn); return () => {} },
  }

  function emit(sessionId, type, data) {
    const event = { seq: ++seq, type, data }
    if (!events.has(sessionId)) events.set(sessionId, [])
    events.get(sessionId).push(event)
    for (const fn of listeners) fn({ id: sessionId }, event)
  }

  function addExecution({ repo = 'alpha', number, sessionId, directory, workspaceId = 'ws-wt-' + repo + '-' + number, status = 'active', releaseReason = null }) {
    fs.mkdirSync(directory, { recursive: true })
    workspacePaths.set(workspaceId, directory)
    const repoKey = 'github.com/acme/' + repo
    const intake = { repoKey, host: 'github.com', owner: 'acme', repo, number }
    const { record } = executionStore.acquireSeat({ space: rawStore.getSpace(spaceId), intake, slot: { slotId: 'slot-' + repo + '-' + number, status: 'granted', spaceId, issueKey: repoKey + '#' + number } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId }]
      next.worktreePath = directory
      next.branch = 'issue/' + number
      next.status = status
    })
    if (sessionId) ensureSession(sessionId, workspaceId, directory)
    if (releaseReason) {
      executionStore.releaseSeat(record.id, { reason: releaseReason })
      executionStore.update(record.id, next => { next.status = releaseReason.startsWith('settled:') ? 'settled' : 'waiting-verification' })
    }
    return executionStore.getById(record.id)
  }

  function buildServices({ storeOverride } = {}) {
    const s = storeOverride ?? store
    const memoryAdapter = { configured: false, async recall() { return { ok: false } }, lastStatus: {} }
    const stateDir = path.join(root, 'hive-state')
    const consult = createConsultService({ ctx, store: s, stateDir: path.join(root, 'consult-state'), memoryServiceProvider: () => null, memoryAdapter })
    const exchange = createExchangeService({ ctx, store: s, stateDir, executionStore, intakeStore, consult })
    return { consult, exchange }
  }

  return { root, store: rawStore, getStore: () => store, setStore: s => { store = s }, spaceId, dirs, executionStore, intakeStore, ctx, calls, emit, ensureSession, bindOwner, addExecution, workspaceMembers, workspacePaths, buildServices }
}

function promptsTo(w, sessionId, marker) {
  return w.calls.filter(c => c.type === 'prompt' && c.request.sessionId === sessionId && (!marker || c.request.content?.[0]?.text?.startsWith(marker)))
}
function createCalls(w) { return w.calls.filter(c => c.type === 'create') }

test('P1: cross-host ticket reference never falls back to same owner/repo on github.com', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  w.bindOwner('acme/alpha', 'session-owner-alpha', 'ws-alpha', w.dirs.alpha)
  w.bindOwner('acme/beta', 'session-owner-beta', 'ws-beta', w.dirs.beta)
  w.addExecution({ repo: 'beta', number: 30, sessionId: 'exec-beta', directory: path.join(w.root, 'wt-beta-30') })
  const { exchange } = w.buildServices()

  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-beta', exchangeId: 'ex-cross-host', target: 'gitlab.example/acme/alpha#9', message: '跨 host 联调' }),
    err => err instanceof ExchangeError && err.code === 'TARGET_NOT_FOUND',
  )
  assert.equal(promptsTo(w, 'session-owner-alpha').length, 0, 'github.com/acme/alpha owner must not be contacted for gitlab.example ticket')
  assert.equal(createCalls(w).length, 0)
  // URL form on a different host also must not match github.com.
  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-beta', exchangeId: 'ex-cross-host-url', target: 'https://gitlab.example/acme/alpha/issues/9', message: '跨 host URL' }),
    err => err instanceof ExchangeError && err.code === 'TARGET_NOT_FOUND',
  )
  assert.equal(promptsTo(w, 'session-owner-alpha').length, 0)
})

test('P2: closed intake with issueState=CLOSED and null closedAt reports fallbackReason=completed to owner', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  w.bindOwner('acme/beta', 'session-owner-beta', 'ws-beta', w.dirs.beta)
  const ref = { repoKey: 'github.com/acme/beta', host: 'github.com', owner: 'acme', repo: 'beta', number: 31 }
  w.intakeStore.takeOver({
    space: w.store.getSpace(w.spaceId), ref, sessionId: 'session-manager', startRequested: true,
    issue: { url: 'https://github.com/acme/beta/issues/31', title: 'done', state: 'CLOSED', closedAt: null, labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() },
  })
  const intake = w.intakeStore.listTakeovers().find(r => r.number === 31)
  assert.equal(intake.issueState, 'CLOSED')
  assert.equal(intake.issueClosedAt, null)

  w.addExecution({ repo: 'alpha', number: 10, sessionId: 'exec-alpha-src', directory: path.join(w.root, 'wt-alpha-10') })
  const { exchange } = w.buildServices()
  const res = await exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-alpha-src', exchangeId: 'ex-closed-issue', target: 'acme/beta#31', message: '确认已关单后的接口遗留问题' })
  assert.equal(res.targetKind, 'owner')
  assert.equal(res.targetSessionId, 'session-owner-beta')
  assert.equal(res.fallbackReason, 'completed')
})

test('P3: invalid parameters and exchangeId conflicts never create owner sessions or write ledger/spaces before rejecting', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  w.bindOwner('acme/alpha', 'session-owner-alpha', 'ws-alpha', w.dirs.alpha)
  // beta#30 has NO active executor and beta owner session is NOT created yet (owner.sessionId === null).
  w.addExecution({ repo: 'alpha', number: 10, sessionId: 'exec-alpha', directory: path.join(w.root, 'wt-alpha-10') })
  const { exchange } = w.buildServices()
  const spacesFile = path.join(w.root, 'spaces.json')
  const ledgerFile = path.join(w.root, 'hive-state', 'exchanges.json')

  const invalidCases = [
    [{ exchangeId: 'bad-msg', target: 'acme/beta#30', message: '   ' }, 'INVALID_MESSAGE'],
    [{ exchangeId: 'bad-kind', target: 'acme/beta#30', message: 'ok', kind: 'not-a-kind' }, 'INVALID_KIND'],
    [{ exchangeId: 'bad-contract', target: 'acme/beta#30', message: 'ok', kind: 'contract-change' }, 'CONTRACT_REQUIRED'],
    [{ exchangeId: 'bad-version', target: 'acme/beta#30', message: 'ok', version: { commit: 123 } }, 'INVALID_VERSION'],
  ]
  for (const [input, code] of invalidCases) {
    const beforeSpaces = fs.readFileSync(spacesFile, 'utf8')
    const beforeLedger = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : null
    await assert.rejects(exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-alpha', ...input }), err => err instanceof ExchangeError && err.code === code)
    assert.equal(createCalls(w).length, 0, code + ' must create zero native sessions')
    assert.equal(fs.readFileSync(spacesFile, 'utf8'), beforeSpaces, code + ' must not write spaces.json')
    const afterLedger = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : null
    assert.equal(afterLedger, beforeLedger, code + ' must not write exchanges.json')
  }
  // Seed a valid exchange with exchangeId ex-dup targeting an existing session, then conflict on another ticket without active executor.
  const seed = await exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-alpha', exchangeId: 'ex-dup', target: 'session-owner-alpha', message: 'valid seed' })
  assert.equal(seed.targetSessionId, 'session-owner-alpha')
  const beforeConflictSpaces = fs.readFileSync(spacesFile, 'utf8')
  const beforeConflictLedger = fs.readFileSync(ledgerFile, 'utf8')
  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-alpha', exchangeId: 'ex-dup', target: 'acme/beta#30', message: 'different ticket triggers conflict' }),
    err => err instanceof ExchangeError && err.code === 'EXCHANGE_CONFLICT',
  )
  assert.equal(createCalls(w).length, 0, 'exchangeId conflict must be detected before ensureOwnerSession')
  assert.equal(fs.readFileSync(spacesFile, 'utf8'), beforeConflictSpaces)
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), beforeConflictLedger)
})

test('P4: multi-repo coordinationRepo.owner=null rejects with structured error before creating any session (exchange and consult)', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  w.bindOwner('acme/beta', 'session-owner-beta', 'ws-beta', w.dirs.beta)
  w.addExecution({ repo: 'beta', number: 30, sessionId: 'exec-beta', directory: path.join(w.root, 'wt-beta-30') })
  const wrappedStore = {
    ...w.store,
    getSpace(id) {
      const s = w.store.getSpace(id)
      return s && s.coordinationRepo ? { ...s, coordinationRepo: { ...s.coordinationRepo, owner: null } } : s
    },
  }
  const { exchange, consult } = w.buildServices({ storeOverride: wrappedStore })

  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-beta', exchangeId: 'ex-null-owner-ref', target: 'acme/coord#50', message: '询问协调仓工单' }),
    err => err instanceof ExchangeError && ['OWNER_NOT_CONFIGURED', 'OWNER_SESSION_UNAVAILABLE'].includes(err.code),
  )
  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'exec-beta', exchangeId: 'ex-null-owner-sel', target: 'ws-coord', message: '询问协调仓' }),
    err => err instanceof ExchangeError && ['REPO_OWNER_NOT_APPLICABLE'].includes(err.code),
  )
  await assert.rejects(
    consult.submitConsultation({ spaceId: w.spaceId, repository: 'ws-coord', question: '协调仓负责人?', fromSessionId: 'session-owner-beta' }),
    err => err instanceof ConsultError && ['REPO_OWNER_NOT_APPLICABLE'].includes(err.code),
  )
  assert.equal(createCalls(w).length, 0, 'owner=null must create zero native sessions')
  assert.equal(promptsTo(w, 'ws-coord').length, 0)
})

test('P5a: executor holding an active seat is rejected when its session is only in another repo main checkout', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  w.addExecution({ repo: 'alpha', number: 34, sessionId: 'sess-exec-a', directory: path.join(w.root, 'wt-a') })
  w.addExecution({ repo: 'beta', number: 35, sessionId: 'sess-exec-b', directory: path.join(w.root, 'wt-b') })
  // Stray executor session detached from wt-a and attached ONLY to ws-beta (main checkout of another repo).
  w.workspaceMembers.get('ws-wt-alpha-34')?.delete('sess-exec-a')
  w.workspaceMembers.get('ws-beta').add('sess-exec-a')
  const { exchange } = w.buildServices()

  await assert.rejects(
    exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'sess-exec-a', exchangeId: 'ex-stray', target: 'acme/beta#35', message: 'stray send' }),
    err => err instanceof ExchangeError && err.code === 'SOURCE_WORKSPACE_MISMATCH',
  )
  assert.equal(promptsTo(w, 'sess-exec-b', '[HIVE-EXCHANGE-REQUEST]').length, 0)
})

test('P5b: session registered in multiple workspaces (A then B) exchanges from B worktree and consult routes replies via all workspaces', async t => {
  const w = makeWorld()
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }))
  const wtA = path.join(w.root, 'wt-a')
  const wtB = path.join(w.root, 'wt-b')
  w.addExecution({ repo: 'alpha', number: 34, sessionId: 'sess-other-a', directory: wtA, workspaceId: 'ws-wt-alpha-34' })
  w.addExecution({ repo: 'beta', number: 35, sessionId: 'sess-shared', directory: wtB, workspaceId: 'ws-wt-beta-35' })
  // Same session listed in A worktree (first in registry insertion order) and B worktree.
  w.workspaceMembers.get('ws-wt-alpha-34').add('sess-shared')
  w.bindOwner('acme/alpha', 'session-owner-alpha', 'ws-alpha', w.dirs.alpha)
  const { exchange, consult } = w.buildServices()

  const sent = await exchange.submitExchange({ spaceId: w.spaceId, fromSessionId: 'sess-shared', exchangeId: 'ex-from-b', target: 'acme/alpha#34', message: '从 B 工作树发起联调' })
  assert.equal(sent.delivered, true)
  assert.equal(sent.originTicket, 'acme/beta#35', 'must identify B as current ticket, not A')
  assert.equal(sent.ticket, 'acme/beta#35')
  w.emit('sess-other-a', 'assistant/message', { message: { content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-from-b', ticket: 'acme/beta#35', answer: '联调答复回 B' }) }] } })
  await waitFor('reply routed to shared session', () => w.exchangeStatus ? true : promptsTo(w, 'sess-shared', '[HIVE-EXCHANGE-REPLY]').length === 1)
  assert.equal(promptsTo(w, 'sess-shared', '[HIVE-EXCHANGE-REPLY]').length, 1)

  // Consult source authorization + stillMember must also consider all workspaces of the session, not only the first match.
  w.workspaceMembers.get('ws-beta').add('session-owner-beta')
  w.bindOwner('acme/beta', 'session-owner-beta', 'ws-beta', w.dirs.beta)
  w.workspaceMembers.get('ws-beta').add('sess-consult')
  // Register sess-consult in ws-beta first and ws-alpha second, consulting alpha from multi-workspace session.
  w.ensureSession('sess-consult', 'ws-alpha', w.dirs.alpha)
  const c = await consult.submitConsultation({ spaceId: w.spaceId, repository: 'ws-alpha', question: '多工作区来源咨询', fromSessionId: 'sess-consult' })
  assert.equal(c.accepted, true)
  const ownerAlphaSession = w.store.getSpace(w.spaceId).businessRepos.find(r => r.repoName === 'alpha')?.owner?.sessionId ?? 'session-owner-alpha'
  w.emit(ownerAlphaSession, 'assistant/message', { message: { content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: c.consultId, answer: '负责人回复' }) }] } })
  await waitFor('consult reply routed to sess-consult', () => promptsTo(w, 'sess-consult', '[HIVE-CONSULT-REPLY]').length === 1)
})
