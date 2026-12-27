// TDD acceptance for #103: per-repo discover-only notices.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createDiscoveryService, matchDiscoveryInstruction, DISCOVERY_FILE } from '../../plugin/dsh-ghost-hive/lib/discover/index.js'
import { createGhDiscoveryAdapter } from '../../plugin/dsh-ghost-hive/lib/discover/gh.js'
import { ALPHA, BETA, T0, makeWorld, makeNative, tempDir, cleanup } from './helpers.mjs'

function fixture({ stateDir = tempDir(), now = { value: T0 + 60_000 }, issues = () => [], record = { injected: [], prompts: 0 } } = {}) {
  const world = makeWorld()
  const native = makeNative(record)
  native.agentFor('session-main-alpha')
  native.agentFor('session-main-beta')
  const calls = []
  const adapter = { async listIssues(repoKey) { calls.push(repoKey); return issues(repoKey) } }
  const make = () => createDiscoveryService({ stateDir, store: world.store, intakeStore: { listTakeovers: () => world.intakes }, workspaceRegistry: world.registry, adapter, now: () => now.value, nativeServices: native.nativeServices })
  return { world, native, adapter, calls, record, stateDir, make, service: make() }
}
const agent = sid => ({ session: { id: sid, header: { cwd: '/repo', parentSession: null } } })
const issue = (n, createdAt, overrides = {}) => ({ repoKey: ALPHA, number: n, title: '新单 ' + n, url: 'https://github.com/acme-org/service-alpha/issues/' + n, createdAt, state: 'OPEN', author: 'external', ...overrides })

test('default OFF: no source polling, no notifications, and unconfigured file is inert', t => {
  const f = fixture({ issues: () => [issue(7, new Date(T0 + 10_000).toISOString())] })
  t.after(() => cleanup(f.stateDir))
  assert.deepEqual(f.service.status(), { version: 1, spaces: {}, notices: [] })
  assert.equal(fs.existsSync(path.join(f.stateDir, DISCOVERY_FILE)), true)
  return f.service.tick().then(result => {
    assert.equal(result.checked, 0)
    assert.deepEqual(f.calls, [])
    assert.equal(f.record.injected.length, 0)
    assert.equal(f.record.prompts, 0)
    assert.equal(f.world.intakes.length, 2)
  })
})

test('per-space authorization and bound-repo validation; unbound source is rejected without entering a space', async t => {
  const f = fixture()
  t.after(() => cleanup(f.stateDir))
  await assert.rejects(() => f.service.configure({ spaceId: 'space-alpha', repoKey: BETA, enabled: true, agent: agent('session-main-alpha') }), /未绑定/)
  await assert.rejects(() => f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-beta') }), /授权|会话|主会话/)
  assert.deepEqual(f.service.status().spaces, {})
})

test('first enable baselines existing issues; only a later new issue is delivered once', async t => {
  let list = [issue(7, new Date(T0 - 1000).toISOString())]
  const f = fixture({ issues: () => list })
  t.after(() => cleanup(f.stateDir))
  const configured = await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  assert.equal(configured.enabled, true)
  assert.equal(configured.enabledAt, new Date(T0 + 60_000).toISOString())
  let result = await f.service.tick()
  assert.equal(result.delivered, 0)
  assert.equal(f.record.injected.length, 0)
  list = [issue(7, new Date(T0 - 1000).toISOString()), issue(8, new Date(T0 + 70_000).toISOString())]
  f.world.intakes.push({ ...f.world.intakes[0], id: 'other', repoKey: BETA, number: 8 })
  result = await f.service.tick()
  assert.equal(result.delivered, 1)
  assert.equal(f.record.injected.length, 1)
  const [entry] = f.record.injected
  assert.equal(entry.sessionId, 'session-main-alpha')
  const text = entry.message.content[0].text
  assert.match(text, /^\[HIVE-DISCOVERY\] /)
  const payload = JSON.parse(text.slice('[HIVE-DISCOVERY] '.length))
  assert.equal(payload.noticeId, 'discovery:space-alpha:' + ALPHA + '#8')
  assert.match(payload.text, /新单 8/)
  assert.equal(f.world.intakes.length, 3, 'discovery never takes over or starts work')
  assert.equal(f.record.prompts, 0)
})

test('same new issue returned repeatedly and across restart is delivered only once', async t => {
  let list = []
  const f = fixture({ issues: () => list })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  list = [issue(9, new Date(T0 + 70_000).toISOString())]
  await f.service.tick()
  await f.service.tick()
  assert.equal(f.record.injected.length, 1)
  const restarted = f.make()
  await restarted.tick()
  assert.equal(f.record.injected.length, 1)
  assert.equal(restarted.status().notices.length, 1)
  assert.equal(restarted.status().notices[0].status, 'delivered')
  assert.equal(f.record.prompts, 0)
})

test('cross-space isolation: beta source never enters alpha and alpha notices stay in alpha', async t => {
  const issuesByRepo = {
    [ALPHA]: [issue(11, new Date(T0 + 70_000).toISOString())],
    [BETA]: [issue(11, new Date(T0 + 70_000).toISOString(), { repoKey: BETA, title: 'Beta 独有', url: 'https://github.com/acme-org/service-beta/issues/11' })],
  }
  const f = fixture({ issues: key => issuesByRepo[key] ?? [] })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  await f.service.tick()
  assert.deepEqual(f.calls, [ALPHA])
  assert.deepEqual(f.service.status({ spaceId: 'space-alpha' }).spaces['space-alpha'].repos[ALPHA] ? Object.keys(f.service.status({ spaceId: 'space-alpha' }).spaces['space-alpha'].repos) : [], [ALPHA])
  const betaView = f.service.statusForViewer({ allowedSpaceIds: ['space-beta'] })
  assert.deepEqual(betaView.spaces, {})
  assert.equal(betaView.notices.filter(n => n.spaceId === 'space-alpha').length, 0)
  assert.equal(f.record.injected.filter(e => e.sessionId === 'session-main-beta').length, 0)
})

test('disabling stops polling and delivery for a space while other spaces keep running', async t => {
  const issuesByRepo = {
    [ALPHA]: [issue(12, new Date(T0 + 70_000).toISOString())],
    [BETA]: [issue(13, new Date(T0 + 70_000).toISOString(), { repoKey: BETA, url: 'https://github.com/acme-org/service-beta/issues/13' })],
  }
  const f = fixture({ issues: key => issuesByRepo[key] ?? [] })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  await f.service.configure({ spaceId: 'space-beta', repoKey: BETA, enabled: true, agent: agent('session-main-beta') })
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: false, agent: agent('session-main-alpha') })
  f.calls.length = 0
  await f.service.tick()
  assert.deepEqual(f.calls, [BETA])
  assert.deepEqual(f.record.injected.map(entry => entry.sessionId), ['session-main-beta'])
})

test('lost send receipt reconciles from native log without duplicate, unknown stays once and retries', async t => {
  const f = fixture({ issues: () => [issue(20, new Date(T0 + 70_000).toISOString())] })
  t.after(() => cleanup(f.stateDir))
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  await f.service.tick()
  assert.equal(f.record.injected.length, 1)
  const ledgerPath = path.join(f.stateDir, DISCOVERY_FILE)
  // Simulate a crash after native inject but before the delivered write.
  const doc = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  doc.notices[0].status = 'sending'
  fs.writeFileSync(ledgerPath, JSON.stringify(doc))
  const restarted = f.make()
  await restarted.tick()
  assert.equal(f.record.injected.length, 1, 'native event proves delivery; no resend')
  assert.equal(restarted.status().notices[0].status, 'delivered')

  const g = fixture({ issues: () => [issue(21, new Date(T0 + 70_000).toISOString())] })
  t.after(() => cleanup(g.stateDir))
  await g.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  await g.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  const gDoc = JSON.parse(fs.readFileSync(path.join(g.stateDir, DISCOVERY_FILE), 'utf8'))
  const windowId = gDoc.spaces['space-alpha'].repos[ALPHA].windowId
  gDoc.notices = [{ id: 'discovery:space-alpha:' + ALPHA + '#21', spaceId: 'space-alpha', repoKey: ALPHA, number: 21, title: '新单 21', url: 'https://github.com/acme-org/service-alpha/issues/21', createdAt: new Date(T0 + 70_000).toISOString(), status: 'sending', sessionId: 'session-main-alpha', attempts: 1, lastError: null, windowId, workspaceId: 'ws-alpha' }]
  fs.writeFileSync(path.join(g.stateDir, DISCOVERY_FILE), JSON.stringify(gDoc))
  const gRestart = g.make()
  await gRestart.tick()
  assert.equal(g.record.injected.length, 1, 'unknown send retried once')
  await gRestart.tick()
  assert.equal(g.record.injected.length, 1)
  assert.equal(gRestart.status().notices[0].status, 'delivered')
})

test('mid-turn manager defers without waking and delivers after it becomes idle', async t => {
  const f = fixture({ issues: () => [issue(22, new Date(T0 + 70_000).toISOString())] })
  t.after(() => cleanup(f.stateDir))
  const busy = f.native.agentFor('session-main-alpha', { status: 'running' })
  await f.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, enabled: true, agent: agent('session-main-alpha') })
  await f.service.tick()
  assert.equal(f.record.injected.length, 0)
  assert.equal(f.record.prompts, 0)
  assert.equal(f.service.status().notices[0].status, 'pending')
  busy.status = 'idle'
  await f.service.tick()
  assert.equal(f.record.injected.length, 1)
})

test('instruction parser requires direct, authorized per-space activation wording', () => {
  const spaces = makeWorld().spaces
  const match = matchDiscoveryInstruction({ spaces })
  assert.equal(match({ userText: '为 Alpha 空间 的 acme-org/service-alpha 启用仅发现通知', spaceId: 'space-alpha', repoKey: ALPHA }).enabled, true)
  assert.equal(match({ userText: '为 Beta 空间 的 acme-org/service-beta 启用仅发现通知', spaceId: 'space-alpha', repoKey: ALPHA }), null)
  assert.equal(match({ userText: '要不要为 Alpha 空间 的 acme-org/service-alpha 启用仅发现通知？', spaceId: 'space-alpha', repoKey: ALPHA }), null)
  assert.equal(match({ userText: '不要为 Alpha 空间 的 acme-org/service-alpha 启用仅发现通知', spaceId: 'space-alpha', repoKey: ALPHA }), null)
  assert.equal(match({ userText: '不为 Alpha 空间 的 acme-org/service-alpha 开启仅发现通知', spaceId: 'space-alpha', repoKey: ALPHA }), null)
  assert.equal(match({ userText: '为 Alpha 空间 的 acme-org/service-alpha 关闭仅发现通知', spaceId: 'space-alpha', repoKey: ALPHA }).enabled, false)
  assert.equal(match({ userText: 'enable discover-only notices for acme-org/service-alpha in space Alpha 空间', spaceId: 'space-alpha', repoKey: ALPHA }).enabled, true)
})

test('GitHub adapter is read-only, isolates tenant and repo, and reports rate limits', async () => {
  const seen = []
  const adapter = createGhDiscoveryAdapter({
    enabled: () => true,
    exec: async (command, args, options) => {
      seen.push({ command, args, options })
      assert.equal(args.includes('service-beta'), false)
      return { stdout: JSON.stringify([[{ number: 31, title: '外部新单', html_url: 'https://github.com/acme-org/service-alpha/issues/31', created_at: '2026-12-22T00:00:10Z', updated_at: '2026-12-22T00:00:10Z', state: 'open', user: { login: 'reporter' } }]]) }
    },
  })
  const rows = await adapter.listIssues(ALPHA, { enabledAt: '2026-12-22T00:00:00.000Z' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].number, 31)
  assert.equal(seen[0].command, 'gh')
  assert.deepEqual(seen[0].args.slice(0, 5), ['api', '--method', 'GET', '--paginate', '--slurp'])
  assert.match(seen[0].args[5], /^repos\/acme-org\/service-alpha\/issues\?/)
  assert.equal(seen[0].args.some(a => ['create', 'comment', 'edit', 'close', 'reopen'].includes(a)), false)
  const limited = createGhDiscoveryAdapter({ enabled: () => true, exec: async () => { throw Object.assign(new Error('API rate limit exceeded'), { stderr: 'HTTP 403: API rate limit exceeded' }) } })
  await assert.rejects(() => limited.listIssues(ALPHA, { enabledAt: '2026-12-22T00:00:00.000Z' }), /rate limit/i)
  const disabled = createGhDiscoveryAdapter({ enabled: () => false, exec: async () => { throw new Error('must not call') } })
  await assert.rejects(() => disabled.listIssues(ALPHA, { enabledAt: '2026-12-22T00:00:00.000Z' }), /不可用|未启用|disabled/)
})
