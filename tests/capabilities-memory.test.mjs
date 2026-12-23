import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { buildCapabilityDiagnostics } from '../plugin/dsh-ghost-hive/lib/capabilities.js'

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

const itemOf = (report, id) => report.capabilities.find(c => c.id === id)
const baseInput = () => ({
  externalSkills: { available: true, skillCount: 2 },
  githubAuth: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'ok' }],
  executionModel: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'ok' }],
  workspace: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'ok' }],
  supervision: { state: 'ok', detail: 'ok' },
})
const sp = (id, name, assessment, extra = {}) => ({ spaceId: id, spaceName: name, repoKey: `github.com/acme/${id}`, workspaceId: `ws-${id}`, assessment, ...extra })

test('buildMemory distinguishes not-checked, offline, unconfigured, service-absent, verified and opt-out with non-blocking impact and remedy', () => {
  // Unconfigured default (adapter off + plugin absent, no attempts) -> disabled (overall stays ok, like supervision disabled).
  const unconf = buildCapabilityDiagnostics({ ...baseInput(), memory: { adapterConfigured: false, pluginPresent: false, spaces: [sp('a', 'A', { verdict: 'memory-unavailable', recallEnabled: null })] } })
  assert.equal(itemOf(unconf, 'memory').status, 'disabled')
  assert.equal(itemOf(unconf, 'memory').spaces[0].memoryState, 'unconfigured')
  assert.equal(unconf.overall, 'ok')

  // Adapter configured but no attempt facts yet -> not-checked / unknown; never reported as verified.
  const notChecked = buildCapabilityDiagnostics({ ...baseInput(), memory: { adapterConfigured: true, pluginPresent: false, spaces: [sp('a', 'A', {})] } })
  assert.equal(itemOf(notChecked, 'memory').spaces[0].memoryState, 'not-checked')
  assert.equal(itemOf(notChecked, 'memory').status, 'unknown')
  assert.match(itemOf(notChecked, 'memory').remedy, /发起一次负责人咨询/)

  // A verified, B offline -> rollup degraded, per-space contrast explicit; #32 policy-off facts preserved.
  const mixed = buildCapabilityDiagnostics({
    ...baseInput(),
    memory: {
      adapterConfigured: true, pluginPresent: true,
      spaces: [
        sp('a', 'A', {}, { lastStatus: { state: 'verified', at: '2026-12-22T10:00:00Z', peerId: 'sp-a', accountId: 'acc-a' } }),
        sp('b', 'B', {}, { lastStatus: { state: 'unavailable', at: '2026-12-22T10:01:00Z', reason: 'ECONNREFUSED' } }),
      ],
    },
  })
  const mItem = itemOf(mixed, 'memory')
  assert.equal(mItem.status, 'degraded')
  assert.equal(mItem.spaces[0].memoryState, 'verified')
  assert.equal(mItem.spaces[0].sharedUserRootRisk, 'excluded-from-recall-query')
  assert.equal(mItem.spaces[1].memoryState, 'offline')
  assert.equal(mItem.spaces[1].status, 'unavailable')
  assert.match(mItem.spaces[0].detail, /排除共享用户根.*off/)
  assert.match(mItem.impact, /MEMORY_POLICY_UNAVAILABLE/)
  assert.ok(mItem.unaffectedActions.some(a => a.includes('执行派单')))
  assert.ok(mItem.impact.includes('普通负责人咨询'))

  // Previously attempted, then both adapter unconfigured and official plugin removed -> service-absent unavailable.
  const absent = buildCapabilityDiagnostics({
    ...baseInput(),
    memory: { adapterConfigured: false, pluginPresent: false, spaces: [sp('a', 'A', { verdict: 'memory-unavailable' }, { ledger: { at: '2026-12-22T09:00:00Z', verdict: 'memory-degraded' } })] },
  })
  assert.equal(itemOf(absent, 'memory').spaces[0].memoryState, 'service-absent')
  assert.equal(itemOf(absent, 'memory').status, 'unavailable')
  assert.match(itemOf(absent, 'memory').spaces[0].remedy, /重新挂载官方 OpenViking 记忆插件/)

  // Workspace recall.enabled=false opt-out -> disabled-by-config even while adapter configured.
  const optOut = buildCapabilityDiagnostics({
    ...baseInput(),
    memory: { adapterConfigured: true, pluginPresent: true, spaces: [sp('b', 'B', { verdict: 'memory-disabled', recallEnabled: false, policyMode: 'off' })] },
  })
  assert.equal(itemOf(optOut, 'memory').status, 'disabled')
  assert.equal(itemOf(optOut, 'memory').spaces[0].memoryState, 'disabled-by-config')
})

test('HiveRemoteService capabilities() memory reads never call statusForSpace, recall, model or network', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cap-mem-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wsA = path.join(root, 'ws-a'), wsB = path.join(root, 'ws-b')
  for (const d of [wsA, wsB]) fs.mkdirSync(d, { recursive: true })
  // B opts out via local .openviking config; decoy peer.id present on A must not appear as authorized.
  fs.mkdirSync(path.join(wsA, '.openviking'), { recursive: true })
  fs.writeFileSync(path.join(wsA, '.openviking', 'config.local.json'), JSON.stringify({ version: 1, peer: { id: 'decoy-peer' }, recall: { peer_scope: 'actor' } }))
  fs.mkdirSync(path.join(wsB, '.openviking'), { recursive: true })
  fs.writeFileSync(path.join(wsB, '.openviking', 'config.local.json'), JSON.stringify({ version: 1, recall: { enabled: false } }))

  const gitBin = path.join(root, 'bin'); fs.mkdirSync(gitBin)
  // Use non-git directories so inspectRepository fails fast locally (no gh / network for githubAuth).
  const spaces = [
    { id: 'sa', name: 'A', homeRepoMode: false, repo: { workspaceId: 'wa', workspacePath: wsA, remote: null, displayName: 'ra' } },
    { id: 'sb', name: 'B', homeRepoMode: false, repo: { workspaceId: 'wb', workspacePath: wsB, remote: null, displayName: 'rb' } },
  ]
  const calls = { statusForSpace: 0, recall: 0, llmStream: 0, policyWrites: 0 }
  const adapter = {
    configured: true,
    get lastStatus() { return { sa: { state: 'verified', at: '2026-12-22T10:00:00Z', peerId: 'sp-a', accountId: 'acc-a', userId: 'space-owner' } } },
    async statusForSpace() { calls.statusForSpace += 1; throw new Error('must not be called by diagnostics') },
    async recall() { calls.recall += 1; throw new Error('must not be called by diagnostics') },
  }
  const memoryService = {
    getSessionPolicy: () => 'off',
    setSessionPolicy() { calls.policyWrites += 1; return 'off' },
  }
  const ctx = {
    get: name => name === 'llm' ? { stream() { calls.llmStream += 1; throw new Error('no model call') }, listModels: async () => [] } : name === 'openvikingMemory' ? memoryService : undefined,
  }
  const store = { listSpaces: () => spaces }
  const self = {
    store, registry: { list: () => [{ id: 'wa', path: wsA }, { id: 'wb', path: wsB }] }, ctx,
    modelSettings: { resolveRole: () => ({ selection: null, source: 'host-default' }) },
    supervisionConfig: { enabled: false },
    memoryDiagnosticsSource: {
      adapter,
      serviceProvider: () => memoryService,
      overview: () => ({ adapterConfigured: true, spaces: {}, adapterLastStatus: adapter.lastStatus, ledgerMemory: {} }),
    },
  }
  const r1 = await HiveRemoteService.prototype.capabilities.call(self)
  const r2 = await HiveRemoteService.prototype.capabilities.call(self)
  assert.equal(calls.statusForSpace + calls.recall + calls.llmStream + calls.policyWrites, 0, 'zero side-effect calls')
  const m1 = itemOf(r1, 'memory')
  assert.equal(m1.spaces.length, 2)
  const ma = m1.spaces.find(s => s.spaceId === 'sa'), mb = m1.spaces.find(s => s.spaceId === 'sb')
  assert.equal(ma.memoryState, 'verified')
  assert.equal(ma.diagnosticPeerId, 'decoy-peer', 'repo peer.id reported only as diagnosticPeerId')
  assert.notEqual(ma.isolation, 'unverified', 'verified adapter scope is server-enforced, not repo peer id')
  assert.equal(mb.memoryState, 'disabled-by-config')
  assert.deepEqual(m1.spaces.map(s => [s.memoryState, s.status]), itemOf(r2, 'memory').spaces.map(s => [s.memoryState, s.status]), 'repeat polling is stable and side-effect free')
})
