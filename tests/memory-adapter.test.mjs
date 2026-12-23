import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createMemoryAdapter } from '../plugin/dsh-ghost-hive/lib/memory-adapter.js'
import { assessMemoryScope, memoryCharterText, memoryEnvelope } from '../plugin/dsh-ghost-hive/lib/memory.js'

function fakePluginPolicy() {
  const calls = []
  return { calls, setSessionPolicy(id, mode) { calls.push({ id, mode }); return mode } }
}

async function startStubServer({ enforce = true } = {}) {
  const accounts = new Map()
  const searches = []
  const reply = { outside: false }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    const url = new URL(req.url, 'http://127.0.0.1')
    const key = (req.headers.authorization || '').replace(/^Bearer /, '')
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (req.method === 'POST' && url.pathname === '/api/v1/admin/accounts') {
      accounts.set(body.account_id, { userId: body.admin_user_id + '-' + body.account_id, apiKey: 'key-for-' + body.account_id })
      const acc = accounts.get(body.account_id)
      return send(200, { status: 'ok', result: { account_id: body.account_id, user_key: acc.apiKey, user_id: acc.userId } })
    }
    const owner = [...accounts.values()].find(a => a.apiKey === key)
    if (!owner) return send(401, { status: 'error', error: { code: 'UNAUTHENTICATED' } })
    const myUserRoot = `viking://user/${owner.userId}`
    if (req.method === 'GET' && url.pathname === '/api/v1/fs/ls') {
      return send(200, { status: 'ok', result: [{ uri: myUserRoot, isDir: true }] })
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/search/find') {
      const target = body?.target_uri || ''
      const actor = req.headers['x-openviking-actor-peer']
      const uriUser = target.split('/')[3]
      const peerMatch = /\/peers\/([^/]+)\/memories/.exec(target)
      if (!enforce) return send(200, { status: 'ok', result: { memories: [] } })
      if (uriUser && uriUser !== owner.userId) return send(403, { status: 'error', error: { code: 'PERMISSION_DENIED' } })
      if (peerMatch && actor && peerMatch[1] !== actor) return send(403, { status: 'error', error: { code: 'PERMISSION_DENIED' } })
      return send(200, { status: 'ok', result: { memories: [] } })
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/search/search') {
      searches.push({ body, actor: req.headers['x-openviking-actor-peer'] || null, key, spoofUser: req.headers['x-openviking-user'] || null })
      const uri = reply.outside ? `${myUserRoot}/memories/entities/a.md` : `${myUserRoot}/peers/${req.headers['x-openviking-actor-peer']}/memories/entities/a.md`
      return send(200, { status: 'ok', result: { entries: [{ uri, origin: 'actor_peer', score: 0.8, text: 'peer memory' }], rendered: 'UNVERIFIED_ROOT_MARKER' } })
    }
    send(404, { status: 'error' })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, server, accounts, searches, reply }
}

test('adapter verifies scope on the live server, keeps credentials out of public views, and recalls with peer_scope actor + user-root exclusion', async () => {
  const stub = await startStubServer({ enforce: true })
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-adapter-test-'))
  try {
    const adapter = createMemoryAdapter({ config: { endpoint: stub.url, adminKey: 'root-key' }, stateDir })
    const s1 = { id: 'space-a' }
    const s2 = { id: 'space-b' }
    const r1 = await adapter.statusForSpace(s1)
    const r2 = await adapter.statusForSpace(s2)
    assert.equal(r1.verified, true)
    assert.equal(r2.verified, true)
    assert.notEqual(r1.publicBinding.accountId, r2.publicBinding.accountId)
    assert.notEqual(r1.publicBinding.peerId, r2.publicBinding.peerId)
    assert.equal(r1.publicBinding.hasKey, true)
    assert.equal('apiKey' in r1.publicBinding, false)
    // Persisted binding file is mode 0600.
    const mode = fs.statSync(path.join(stateDir, 'memory-bindings.json')).mode & 0o777
    assert.equal(mode, 0o600)

    const scope = assessMemoryScope({ workspacePath: stateDir, memoryService: fakePluginPolicy(), adapterScope: r1 })
    assert.equal(scope.verdict, 'space-scoped-adapter')
    assert.equal(scope.adapterRecall, true)
    assert.equal(scope.policyMode, 'off', 'official plugin stays off; only adapter injects scoped recall')
    assert.match(memoryCharterText(scope, { applied: true }), /hive-memory-context/)
    assert.match(memoryCharterText(scope, { applied: true }), /以当前仓库最新证据为准/)
    assert.equal(memoryEnvelope(scope, { applied: true, mode: 'off' }).adapterRecall, true)

    const recalled = await adapter.recall('space-a', '缓存策略')
    assert.equal(recalled.ok, true)
    assert.match(recalled.rendered, /peer memory/)
    assert.doesNotMatch(recalled.rendered, /UNVERIFIED_ROOT_MARKER/)
    assert.equal(stub.searches.length, 1)
    const call = stub.searches[0]
    assert.equal(call.body.peer_scope, 'actor')
    assert.deepEqual(call.body.exclude_uris, [r1.publicBinding.userRootMemoriesUri ?? `viking://user/${r1.publicBinding.userId}/memories`])
    assert.equal(call.actor, r1.publicBinding.peerId)
    assert.equal(call.key, stub.accounts.get(r1.publicBinding.accountId).apiKey)
    assert.equal(call.spoofUser, null)

    stub.reply.outside = true
    const wrong = await adapter.recall('space-a', '缓存策略')
    assert.equal(wrong.ok, false)
    assert.equal('entries' in wrong, false)
    stub.reply.outside = false

    // Reused binding on a new adapter instance (restart persistence).
    const adapter2 = createMemoryAdapter({ config: { endpoint: stub.url, adminKey: 'root-key' }, stateDir })
    assert.equal((await adapter2.recall('space-a', '缓存策略')).ok, false)
    const r1Again = await adapter2.statusForSpace(s1)
    assert.equal(r1Again.verified, true)
    assert.equal(r1Again.publicBinding.accountId, r1.publicBinding.accountId)
  } finally {
    await new Promise(resolve => stub.server.close(resolve))
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a server that does not enforce negative cross-scope probes is rejected and memory degrades', async () => {
  const stub = await startStubServer({ enforce: false })
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-adapter-untrusted-'))
  try {
    const adapter = createMemoryAdapter({ config: { endpoint: stub.url, adminKey: 'root-key' }, stateDir })
    const result = await adapter.statusForSpace({ id: 'space-a' })
    assert.equal(result.verified, false)
    assert.equal(result.verdict, 'unverified')
    const policyPlugin = fakePluginPolicy()
    const scope = assessMemoryScope({ workspacePath: stateDir, memoryService: policyPlugin, adapterScope: result })
    assert.equal(scope.verdict, 'memory-degraded')
    assert.equal(scope.adapterRecall, false)
    assert.equal(scope.policyMode, 'off')
    assert.match(memoryCharterText(scope, { applied: true, via: 'registerPolicyResolver' }), /普通咨询照常进行/)
  } finally {
    await new Promise(resolve => stub.server.close(resolve))
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('disconnected adapter recall fails cleanly without throwing, and unconfigured/disabled defaults keep memory off', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-adapter-off-'))
  try {
    const unconfigured = createMemoryAdapter({ config: null, stateDir })
    assert.equal(unconfigured.configured, false)
    const st = await unconfigured.statusForSpace({ id: 'space-x' })
    assert.equal(st.verdict, 'unconfigured')
    const offScope = assessMemoryScope({ workspacePath: stateDir, memoryService: fakePluginPolicy(), adapterScope: st })
    assert.equal(offScope.verdict, 'memory-degraded')
    assert.equal(offScope.policyMode, 'off')
    assert.equal(offScope.adapterRecall, false)

    // Disabled adapter config behaves as unconfigured (default-off).
    const disabled = createMemoryAdapter({ config: { enabled: false, endpoint: 'http://127.0.0.1:1' }, stateDir: path.join(stateDir, 'd') })
    assert.equal(disabled.configured, false)

    // Unreachable server: statusForSpace returns unavailable and recall returns ok:false, never throws.
    const unreachable = createMemoryAdapter({ config: { endpoint: 'http://127.0.0.1:1', timeoutMs: 1000 }, stateDir: path.join(stateDir, 'u') })
    const stDown = await unreachable.statusForSpace({ id: 'space-y' })
    assert.equal(stDown.verified, false)
    const rc = await unreachable.recall('space-y', 'anything')
    assert.equal(rc.ok, false)
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})
