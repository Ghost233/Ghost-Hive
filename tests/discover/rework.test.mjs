// Rework acceptance for #103: stale in-flight responses, revalidation, clear, and paging.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createDiscoveryService, DISCOVERY_FILE } from '../../plugin/dsh-ghost-hive/lib/discover/index.js'
import { createGhDiscoveryAdapter } from '../../plugin/dsh-ghost-hive/lib/discover/gh.js'
import { createClearDataHandler, CONFIRM_CLEAR_LABEL } from '../../plugin/dsh-ghost-hive/lib/clear-data.js'
import { ALPHA, T0, makeWorld, makeNative, tempDir, cleanup } from './helpers.mjs'

const agent = sid => ({ session: { id: sid, header: { cwd: '/repo', parentSession: null } } })
const issue = (n, createdAt, overrides = {}) => ({ repoKey: ALPHA, number: n, title: '新单 ' + n, url: 'https://github.com/acme-org/service-alpha/issues/' + n, createdAt: new Date(createdAt).toISOString(), state: 'OPEN', author: 'external', ...overrides })
const tickUntil = async predicate => { for (let i = 0; i < 100; i += 1) { if (predicate()) return true; await new Promise(resolve => setImmediate(resolve)) } return predicate() }

function fixture({ issues = () => [], now = { value: T0 + 60_000 }, nativeServices = null, record = { injected: [], prompts: 0 } } = {}) {
  const world = makeWorld()
  const native = makeNative(record)
  native.agentFor('session-main-alpha')
  native.agentFor('session-main-beta')
  const calls = []
  const adapter = { async listIssues(repoKey) { calls.push(repoKey); return issues(repoKey) } }
  const make = () => createDiscoveryService({ stateDir: tempDir(), store: world.store, intakeStore: { listTakeovers: () => world.intakes }, workspaceRegistry: world.registry, adapter, now: () => now.value, nativeServices: nativeServices ?? native.nativeServices })
  const stateDir = tempDir()
  const makeAt = () => createDiscoveryService({ stateDir, store: world.store, intakeStore: { listTakeovers: () => world.intakes }, workspaceRegistry: world.registry, adapter, now: () => now.value, nativeServices: nativeServices ?? native.nativeServices })
  return { world, native, record, calls, stateDir, make: makeAt, service: makeAt() }
}

test('same-turn close/reopen, dispose, or disable during a poll never injects an expired response', async t => {
  for (const action of ['reopen', 'dispose', 'disable']) {
    const now = { value: T0 + 60_000 }
    const started = Promise.withResolvers()
    const response = Promise.withResolvers()
    const f = fixture({ now, issues: () => { started.resolve(); return response.promise } })
    t.after(() => cleanup(f.stateDir))
    const change = enabled => f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled, agent: agent('session-main-alpha') })
    await change(true)
    const pending = f.service.tick()
    await started.promise
    now.value += 20_000
    if (action === 'dispose') f.service.dispose()
    else await change(false)
    if (action === 'reopen') await change(true)
    response.resolve([issue(8, T0 + 70_000)])
    await pending
    assert.equal(f.record.injected.length, 0, action + ' must not inject an issue from the superseded window')
    assert.equal(f.record.prompts, 0)
    assert.equal(f.service.status().notices.some(notice => notice.status === 'delivered'), false)
  }
})

test('clear during an in-flight poll drops the old response and restart has no discovery residue', async t => {
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  const f = fixture({ issues: () => { started.resolve(); return response.promise } })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  const pending = f.service.tick()
  await started.promise
  f.service.clearAll()
  response.resolve([issue(8, T0 + 70_000)])
  await pending
  assert.equal(f.record.injected.length, 0)
  assert.deepEqual(f.service.status(), { version: 1, spaces: {}, notices: [] })
  const restarted = f.make()
  assert.deepEqual(restarted.status(), { version: 1, spaces: {}, notices: [] })
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateDir, DISCOVERY_FILE), 'utf8')).notices.length, 0)
  const calls = f.calls.length
  await restarted.tick()
  assert.equal(f.calls.length, calls, 'cleared configs do not poll after restart')
  assert.equal(f.record.injected.length, 0)
})

function gatedDelivery({ issues = () => [issue(8, T0 + 70_000)] } = {}) {
  const world = makeWorld()
  const gate = Promise.withResolvers()
  const injected = []
  const sessions = new Map()
  let prompts = 0
  const live = { session: { id: 'session-main-alpha' }, status: 'idle', inject(message) { injected.push(message); sessions.set('session-main-alpha', [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [message] } } }]) } }
  const sessionController = {
    async resolveAgent(id) { if (id === 'session-main-alpha') await gate.promise; return id === 'session-main-alpha' ? live : null },
    async events({ address }) { return { records: sessions.get(address.sessionId) ?? [] } },
    async prompt() { prompts += 1; throw new Error('must never prompt') },
  }
  const adapter = { async listIssues() { return issues() } }
  const stateDir = tempDir()
  const now = { value: T0 + 60_000 }
  const make = () => createDiscoveryService({ stateDir, store: world.store, intakeStore: { listTakeovers: () => world.intakes }, workspaceRegistry: world.registry, adapter, now: () => now.value, nativeServices: () => ({ sessionController }) })
  return { world, gate, injected, live, sessionController, adapter, stateDir, now, service: make(), restart: make, get prompts() { return prompts } }
}
async function startSending(f) {
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  const pending = f.service.tick()
  assert.equal(await tickUntil(() => f.service.status().notices.some(notice => notice.status === 'sending')), true, 'delivery request reached in-flight state')
  return { pending }
}

test('in-flight delivery revalidates disable, close/reopen, dispose, clear, pause, unbind, manager replacement, and later takeover', async t => {
  const cases = [
    ['disable', async f => f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: false, agent: agent('session-main-alpha') }), 'cancelled-disabled'],
    ['reopen', async f => { await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: false, agent: agent('session-main-alpha') }); f.now.value += 20_000; await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') }) }, 'cancelled-window-changed'],
    ['dispose', async f => f.service.dispose(), 'cancelled-disposed'],
    ['clear', async f => f.service.clearAll(), 'cleared'],
    ['pause', async f => { f.world.spaces[0].lifecycle = { state: 'paused', since: new Date(T0 + 80_000).toISOString(), reason: 'user pause' } }, 'cancelled-paused'],
    ['unbind', async f => { f.world.spaces[0].repo = undefined }, 'cancelled-unbound'],
    ['manager replacement', async f => { f.world.intakes[0].mainSessionId = 'session-main-new'; f.world.registry.list().find(ws => ws.id === 'ws-alpha').sessionIds.push('session-main-new') }, 'cancelled-manager-changed'],
    ['later takeover', async f => { f.world.intakes.push({ ...f.world.intakes[0], id: 'intake-a-8', number: 8, mainSessionId: 'session-main-alpha' }) }, 'cancelled-managed'],
  ]
  for (const [name, mutate, expected] of cases) {
    const f = gatedDelivery()
    t.after(() => cleanup(f.stateDir))
    t.after(() => f.gate.resolve())
    const { pending } = await startSending(f)
    await mutate(f)
    f.gate.resolve()
    await pending
    assert.equal(f.injected.length, 0, name + ' must not inject after invalidation')
    assert.equal(f.prompts, 0, name)
    if (expected === 'cleared') {
      assert.deepEqual(f.service.status(), { version: 1, spaces: {}, notices: [] })
      assert.deepEqual(f.restart().status(), { version: 1, spaces: {}, notices: [] })
      assert.equal(fs.readFileSync(path.join(f.stateDir, DISCOVERY_FILE), 'utf8').includes('"notices": []'), true)
    } else {
      const status = f.service.status().notices[0]?.status
      assert.equal(status, expected, name + ' status')
      if (name === 'dispose') {
        assert.equal(f.restart().status().notices[0].status, 'cancelled-disposed')
        await f.restart().tick()
        assert.equal(f.injected.length, 0, 'old in-flight request is not revived after restart')
      }
    }
  }
})

test('paused space is not polled and pending notice does not deliver while paused', async t => {
  const f = fixture({ issues: () => [issue(9, T0 + 70_000)] })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  f.world.spaces[0].lifecycle = { state: 'paused', since: new Date(T0 + 61_000).toISOString(), reason: null }
  const result = await f.service.tick()
  assert.equal(f.calls.length, 0)
  assert.equal(f.record.injected.length, 0)
  assert.equal(result.checked, 0)
})

test('clear-data command clears discovery config, delivered notices, and in-flight requests with no restart residue', async t => {
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  const f = fixture({ issues: () => { started.resolve(); return response.promise } })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  const pending = f.service.tick()
  await started.promise
  const handler = createClearDataHandler({
    store: { listSpaces: () => f.world.spaces, clearAll() { f.world.spaces.length = 0 } },
    intakeStore: { clearAll() { f.world.intakes.length = 0 } },
    executionStore: { clearAll() {} }, worktreeStore: { clearAll() {} }, reminders: { clearAll() {} }, consult: { clearAll() {} }, lifecycle: { clearHistory() {} },
    discovery: f.service, stateDir: f.stateDir,
    userQuestions: { ask: async request => ({ answers: [{ id: request.questions[0].id, selected: [CONFIRM_CLEAR_LABEL] }] }) },
  })
  const cleared = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success')
  response.resolve([issue(10, T0 + 70_000)])
  await pending
  assert.equal(f.record.injected.length, 0)
  const blank = JSON.parse(fs.readFileSync(path.join(f.stateDir, DISCOVERY_FILE), 'utf8'))
  assert.deepEqual(blank.spaces, {})
  assert.deepEqual(blank.notices, [])
  assert.deepEqual(f.make().status(), { version: 1, spaces: {}, notices: [] })
})

test('GitHub adapter pages the complete enabled window via read-only API and skips pull requests', async () => {
  const seen = []
  const old = { number: 1, title: 'old', html_url: 'https://github.com/acme-org/service-alpha/issues/1', created_at: '2026-12-21T23:59:59Z', updated_at: '2026-12-22T00:00:05Z', state: 'open', user: { login: 'a' } }
  const page1 = Array.from({ length: 100 }, (_, i) => ({ number: i + 2, title: '新单 ' + (i + 2), html_url: 'https://github.com/acme-org/service-alpha/issues/' + (i + 2), created_at: '2026-12-22T00:00:10Z', updated_at: '2026-12-22T00:00:10Z', state: 'open', user: { login: 'a' } }))
  const page2 = [{ number: 102, title: '第 101 个新单', html_url: 'https://github.com/acme-org/service-alpha/issues/102', created_at: '2026-12-22T00:00:20Z', updated_at: '2026-12-22T00:00:20Z', state: 'open', user: { login: 'a' } }, { number: 103, title: 'PR 不算单', pull_request: { url: 'x' }, html_url: 'https://github.com/acme-org/service-alpha/pull/103', created_at: '2026-12-22T00:00:21Z', updated_at: '2026-12-22T00:00:21Z', state: 'open', user: { login: 'a' } }]
  const adapter = createGhDiscoveryAdapter({ enabled: () => true, exec: async (command, args, options) => { seen.push({ command, args, options }); return { stdout: JSON.stringify([[old, ...page1], page2]) } } })
  const rows = await adapter.listIssues(ALPHA, { enabledAt: '2026-12-22T00:00:00.000Z' })
  assert.equal(rows.length, 102, 'old issue plus 101 new issues; PR excluded')
  assert.ok(rows.some(row => row.number === 102))
  assert.ok(rows.some(row => row.number === 101))
  assert.equal(rows.some(row => row.number === 103), false)
  const call = seen[0]
  assert.equal(call.command, 'gh')
  assert.deepEqual(call.args.slice(0, 5), ['api', '--method', 'GET', '--paginate', '--slurp'])
  assert.match(call.args[5], /^repos\/acme-org\/service-alpha\/issues\?/)
  assert.match(call.args[5], /sort=created/)
  assert.match(call.args[5], /direction=asc/)
  assert.match(call.args[5], /per_page=100/)
  assert.match(call.args[5], /since=2026-12-22T00%3A00%3A00\.000Z/)
  assert.equal(call.args.some(arg => ['create', 'comment', 'edit', 'close', 'reopen', 'delete'].includes(arg)), false)
  await assert.rejects(() => adapter.listIssues(ALPHA, {}), /窗口|enabledAt|since/)
})

test('service discovers and queues all 101 new issues from a multi-page window without truncation', async t => {
  const world = makeWorld()
  const record = { injected: [], prompts: 0 }
  const native = makeNative(record)
  native.agentFor('session-main-alpha')
  const now = { value: T0 + 60_000 }
  const issues = Array.from({ length: 101 }, (_, i) => ({ number: i + 2, title: '新单 ' + (i + 2), html_url: 'https://github.com/acme-org/service-alpha/issues/' + (i + 2), created_at: new Date(T0 + 70_000).toISOString(), updated_at: new Date(T0 + 70_000).toISOString(), state: 'open', user: { login: 'a' } }))
  const pages = [issues.slice(0, 100), issues.slice(100)]
  const adapter = createGhDiscoveryAdapter({ exec: async () => ({ stdout: JSON.stringify(pages) }) })
  const stateDir = tempDir()
  t.after(() => cleanup(stateDir))
  const service = createDiscoveryService({ stateDir, store: world.store, intakeStore: { listTakeovers: () => world.intakes }, workspaceRegistry: world.registry, adapter, now: () => now.value, nativeServices: native.nativeServices })
  await service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  const result = await service.tick()
  assert.equal(result.discovered, 101)
  assert.equal(result.delivered, 101)
  assert.equal(record.injected.length, 101)
  assert.equal(service.status().notices.length, 101)
  assert.ok(service.status().notices.some(notice => notice.number === 102), 'the 101st new issue is present')
  assert.equal(record.prompts, 0)
})
