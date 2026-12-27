import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openOwnerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/owner/handover-store.js'
import { createOwnerHandover } from '../../plugin/dsh-ghost-hive/lib/owner/handover.js'

const P1 = { provider: 'mock', model: 'm1', reasoningEffort: 'low' }
const P2 = { provider: 'mock', model: 'm2', reasoningEffort: 'high' }
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-handover-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }

function facts(name, dir) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: 'https://github.com/acme/' + name + '.git', host: 'github.com', owner: 'acme', repo: name },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'tester', host: 'github.com' },
  }
}
function fakeAgent(id, { header = {}, permission = 'read-write' } = {}) {
  return {
    id, session: { id, header: { id, ...header } }, inbox: [], permission,
    model: {
      current: null,
      select(selection) { this.current = structuredClone(selection) },
      clear() { this.current = null },
    },
    inject(message) { this.inbox.push(message) },
  }
}

function fixture(t) {
  const dir = tmp(t)
  const store = openHiveStore(path.join(dir, 'spaces.json'))
  let space = store.createSpace({ name: 'OwnerHandover', multiRepoMode: true })
  const dirs = { coord: path.join(dir, 'coord'), a: path.join(dir, 'ws-a'), b: path.join(dir, 'ws-b') }
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true })
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: 'coord', path: dirs.coord }, repoFacts: facts('coord', dirs.coord) })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-a', title: 'a', path: dirs.a }, repoFacts: facts('service-a', dirs.a) })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-b', title: 'b', path: dirs.b }, repoFacts: facts('service-b', dirs.b) })
  store.setManagerSession({ spaceId: space.id, sessionId: 's-manager' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-a', sessionId: 's-old-a' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-b', sessionId: 's-old-b' })
  store.updateOwnerSettings({ spaceId: space.id, workspaceId: 'ws-a', responsibility: '负责 A 仓验收与发布', supplement: '关注发布风险' })
  space = store.getSpace(space.id)
  const ownerA = space.businessRepos.find(r => r.workspaceId === 'ws-a').owner
  const ownerB = space.businessRepos.find(r => r.workspaceId === 'ws-b').owner
  const agents = {
    's-manager': fakeAgent('s-manager'),
    's-old-a': fakeAgent('s-old-a', { permission: 'read-only' }),
    's-new-a': fakeAgent('s-new-a'),
    's-new-a2': fakeAgent('s-new-a2'),
    's-exec-a': fakeAgent('s-exec-a'),
    's-sub-a': fakeAgent('s-sub-a', { header: { parentSession: 's-old-a', origin: 'subagent' } }),
    's-old-b': fakeAgent('s-old-b', { permission: 'read-only' }),
    's-other-target': fakeAgent('s-other-target'),
    's-outside': fakeAgent('s-outside'),
  }
  const workspaces = [
    { id: 'ws-coord', title: 'coord', path: dirs.coord, sessionIds: ['s-manager'] },
    { id: 'ws-a', title: 'a', path: dirs.a, sessionIds: ['s-old-a', 's-new-a', 's-new-a2', 's-exec-a', 's-sub-a'] },
    { id: 'ws-b', title: 'b', path: dirs.b, sessionIds: ['s-old-b', 's-other-target'] },
    { id: 'ws-out', title: 'out', path: path.join(dir, 'out'), sessionIds: ['s-outside'] },
  ]
  const workspaceRegistry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null }
  const sessionItems = Object.keys(agents).map(sessionId => ({ sessionId })).concat([{ sessionId: 's-sub-a', parentSessionId: 's-old-a', origin: 'subagent' }])
  const injected = []
  const hostState = { down: false }
  const hosts = {
    resolveAgent: async id => { if (hostState.down) throw new Error('host rpc unavailable'); return agents[id] ?? null },
    inject: async (agent, message) => { injected.push({ to: agent.id, message }); return agent.inject(message) },
    setModel: (agent, selection) => agent.model.select(selection),
    setPermission: (id, preset) => { agents[id].permission = preset },
    getPermission: id => agents[id]?.permission ?? null,
  }
  const pending = [
    { consultId: 'c-a', spaceId: space.id, repositoryWorkspaceId: 'ws-a', ownerId: ownerA.id, ownerSessionId: 's-old-a', question: 'A 仓契约怎么定？', ticket: 'acme/service-a#1', fromSessionId: 's-manager', fromLabel: '主管', status: 'delivered-to-owner', delivered: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { consultId: 'c-b', spaceId: space.id, repositoryWorkspaceId: 'ws-b', ownerId: ownerB.id, ownerSessionId: 's-old-b', question: 'B 仓怎么回事？', fromSessionId: 's-manager', fromLabel: '主管', status: 'delivered-to-owner', delivered: true, createdAt: '2026-01-02T00:00:00.000Z' },
  ]
  const adopted = []
  const delivered = []
  const consult = {
    listOwnerConsultations({ spaceId, repositoryWorkspaceId }) { return structuredClone(pending.filter(item => item.spaceId === spaceId && item.repositoryWorkspaceId === repositoryWorkspaceId)) },
    async adoptOwnerSession(input) {
      adopted.push(structuredClone(input))
      for (const item of pending) {
        if (input.spaceId === item.spaceId && input.repositoryWorkspaceId === item.repositoryWorkspaceId && item.ownerSessionId === input.fromSessionId) {
          item.ownerSessionId = input.toSessionId; item.delivered = false; item.status = 'queued'
        }
      }
      return { reassigned: pending.filter(item => item.ownerSessionId === input.toSessionId).map(item => item.consultId) }
    },
    async deliverPendingOwnerConsultations({ spaceId, repositoryWorkspaceId, ownerSessionId }) {
      const ids = []
      for (const item of pending) {
        if (item.spaceId !== spaceId || item.repositoryWorkspaceId !== repositoryWorkspaceId || item.ownerSessionId !== ownerSessionId || item.delivered) continue
        item.delivered = true; item.status = 'delivered-to-owner'; ids.push({ consultId: item.consultId, ownerSessionId, status: item.status, accepted: true })
      }
      delivered.push({ ownerSessionId, ids })
      return { delivered: ids, errors: [], pending: 0, ownerSessionId }
    },
  }
  const intake = {
    records: [
      { spaceId: space.id, repoKey: 'acme/service-a', number: 1, title: '实现 A1', startIntent: { requested: true, sessionId: 's-manager' }, issueState: 'OPEN', activity: [{ type: 'delivery-failed', message: 'A boom', at: '2026-01-01T00:00:00.000Z' }] },
      { spaceId: space.id, repoKey: 'acme/service-a', number: 2, title: '安排 A2', startIntent: { requested: false }, issueState: 'OPEN', activity: [] },
      { spaceId: space.id, repoKey: 'acme/service-b', number: 9, title: '实现 B9', startIntent: { requested: true }, issueState: 'OPEN', activity: [{ type: 'delivery-failed', message: 'B boom', at: '2026-01-01T00:00:00.000Z' }] },
    ],
    listTakeovers() { return structuredClone(this.records) },
  }
  const executionRecords = [
    { spaceId: space.id, repoKey: 'acme/service-a', number: 1, sessionId: 's-exec-a', seats: [{ status: 'held' }], sessions: [{ sessionId: 's-exec-a' }], manualGate: { active: true, reason: '等 A 人工确认' }, deliveries: [] },
    { spaceId: space.id, repoKey: 'acme/service-b', number: 9, sessionId: 's-exec-b', seats: [{ status: 'held' }], sessions: [{ sessionId: 's-exec-b' }], manualGate: { active: true, reason: '等 B 人工确认' }, deliveries: [] },
  ]
  const execution = { list: () => structuredClone(executionRecords) }
  const ledgerPath = path.join(dir, 'owner-handover.json')
  const storeLedger = openOwnerHandoverStore(ledgerPath)
  const coordinator = createOwnerHandover({
    store, consult, intakeStore: intake, executionStore: execution, handoverStore: storeLedger,
    workspaceRegistry, listSessions: async () => { if (hostState.down) throw new Error('host rpc unavailable'); return { items: structuredClone(sessionItems) } }, hosts,
    resolveModel: async (_spaceId, context) => ({ source: 'global', selection: P2, role: 'repo-owner', repoKey: context.repositoryKey }),
    readEvents: async id => [{ seq: 1, type: 'message', sessionId: id, text: 'old transcript ' + id }],
    briefSources: { pendingDecisions: () => [
      { id: 'd-a', issueKey: 'acme/service-a#1', title: 'A 发布窗口' },
      { id: 'd-b', issueKey: 'acme/service-b#9', title: 'B 发布窗口' },
      { id: 'd-common', title: '全局约定' },
    ] },
  })
  return { dir, store, space, ownerA, ownerB, agents, workspaces, sessionItems, injected, pending, adopted, delivered, consult, ledgerPath, storeLedger, hostState, coordinator, executionRecords, intake }
}

test('owner ledger: pending handover never takes effect and restart recovery keeps the original owner', t => {
  const fx = fixture(t)
  const s = fx.storeLedger
  s.ensureBaseline({ spaceId: fx.space.id, workspaceId: 'ws-a', sessionId: 's-old-a', permissionPreset: 'read-only', supplement: '旧提示' })
  const p = s.begin({ spaceId: fx.space.id, workspaceId: 'ws-a', kind: 'handover', fromSessionId: 's-old-a', targetSessionId: 's-new-a', config: { model: P2, permissionPreset: 'read-only', supplement: '新提示' } })
  assert.equal(s.getRepository({ spaceId: fx.space.id, workspaceId: 'ws-a' }).current.sessionId, 's-old-a')
  assert.equal(s.getRepository(fx.space.id, 'ws-a').pending.id, p.id)
  assert.equal(s.getRepository(fx.space.id, 'ws-b'), null, 'other repositories keep no pending identity change')
  assert.throws(() => s.begin({ spaceId: fx.space.id, workspaceId: 'ws-a', fromSessionId: 's-old-a', targetSessionId: 's-new-a' }), /正在进行的/)
  const reopened = openOwnerHandoverStore(fx.ledgerPath)
  const recovered = reopened.recoverInterrupted([fx.space.id])
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].workspaceId, 'ws-a')
  assert.equal(recovered[0].status, 'failed')
  assert.equal(recovered[0].preservedSessionId, 's-old-a')
  assert.equal(reopened.getRepository(fx.space.id, 'ws-a').current.sessionId, 's-old-a')
  assert.equal(reopened.getRepository(fx.space.id, 'ws-a').pending, null)
  assert.equal(reopened.history(fx.space.id, 'ws-a').history[0].status, 'failed')
})

test('owner handover switches only the target repository owner, adopts latest config and briefs real tasks and pending consultations without copying history', async t => {
  const fx = fixture(t)
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'acme/service-a', targetSessionId: 's-new-a', reason: '用户决定更换 A 仓负责人' })
  assert.equal(out.current.sessionId, 's-new-a')
  assert.equal(out.current.generation, 2)
  assert.equal(out.owner.sessionId, 's-new-a')
  assert.deepEqual(fx.agents['s-new-a'].model.current, P2)
  assert.equal(fx.agents['s-new-a'].permission, 'read-only')
  assert.equal(fx.agents['s-old-a'].model.current, null, 'outgoing owner live config is not rewritten')
  assert.equal(fx.agents['s-old-a'].permission, 'read-only')
  assert.equal(fx.agents['s-old-b'].permission, 'read-only', 'other repository owner untouched')
  const space = fx.store.getSpace(fx.space.id)
  assert.equal(space.managerSessionId, 's-manager', 'manager untouched')
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-a').owner.id, fx.ownerA.id, 'owner role identity is preserved')
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-b').owner.sessionId, 's-old-b')
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-b').owner.id, fx.ownerB.id)
  assert.equal(fx.storeLedger.getRepository(fx.space.id, 'ws-b'), null, 'other repo has no handover ledger changes')
  assert.deepEqual(fx.adopted, [{ spaceId: fx.space.id, repositoryWorkspaceId: 'ws-a', fromSessionId: 's-old-a', toSessionId: 's-new-a', handoverId: out.record.id }], 'only target repo consultations are reassigned')
  assert.equal(fx.pending.find(p => p.consultId === 'c-a').ownerSessionId, 's-new-a')
  assert.equal(fx.pending.find(p => p.consultId === 'c-a').delivered, true)
  assert.equal(fx.pending.find(p => p.consultId === 'c-b').ownerSessionId, 's-old-b')
  assert.deepEqual(out.consultationDelivery.delivered.map(d => d.consultId), ['c-a'])
  assert.equal(out.consultationDelivery.recipientSessionId, 's-new-a')
  // Live executions and other repositories are never reconfigured or interrupted.
  assert.deepEqual(fx.executionRecords.map(r => r.sessionId), ['s-exec-a', 's-exec-b'])
  const brief = fx.coordinator.buildBrief(fx.space.id, 'ws-a')
  assert.deepEqual(brief.oldSessions, ['s-old-a'])
  assert.equal(brief.owner.model.model, 'm2')
  assert.equal(brief.owner.permissionPreset, 'read-only')
  assert.equal(brief.owner.supplement, '关注发布风险')
  assert.equal(brief.owner.responsibility, '负责 A 仓验收与发布')
  assert.deepEqual(brief.pendingTasks.map(task => task.key), ['acme/service-a#1', 'acme/service-a#2'])
  assert.deepEqual(brief.pendingTasks.map(task => task.status), ['in-flight', 'pending'])
  assert.deepEqual(brief.inFlight.map(task => task.key), ['acme/service-a#1'])
  assert.deepEqual(brief.pendingConsultations.map(c => c.consultId), ['c-a'])
  assert.equal(brief.pendingConsultations[0].ownerSessionId, 's-new-a')
  assert.equal(brief.exceptions.some(e => e.issueKey === 'acme/service-a#1' && e.kind === 'delivery-failed'), true)
  assert.equal(brief.exceptions.some(e => e.issueKey === 'acme/service-a#1' && e.kind === 'manual-gate'), true)
  assert.equal(brief.exceptions.some(e => String(e.issueKey).includes('service-b') || String(e.detail).includes('B ')), false)
  assert.deepEqual(brief.pendingDecisions.map(d => d.id), ['d-a', 'd-common'])
  assert.equal(brief.oldSessionContentCopied, false)
  assert.equal(JSON.stringify(brief).includes('old transcript'), false, 'brief never copies old transcript content')
  assert.equal(JSON.stringify(brief).includes('B 仓怎么回事'), false)
  const notice = fx.injected.find(item => item.message.kind === 'hive-owner-handover')
  assert.equal(notice.to, 's-new-a')
  assert.equal(notice.message.text.includes('关注发布风险'), true)
  assert.equal(notice.message.text.includes('实现 A1'), true)
  assert.equal(notice.message.text.includes('A 仓契约怎么定'), true)
  assert.equal(notice.message.text.includes('B 仓怎么回事'), false)
  assert.equal(notice.message.text.includes('old transcript'), false)
  assert.equal(fx.storeLedger.history(fx.space.id, 'ws-a').history[0].sync, 'complete')
  assert.equal(fx.storeLedger.history(fx.space.id, 'ws-a').history[0].brief.status, 'delivered')
  const old = await fx.coordinator.readOldSession(fx.space.id, 's-old-a')
  assert.equal(old.readOnly, true)
  assert.equal(old.events[0].text, 'old transcript s-old-a')
  await assert.rejects(() => fx.coordinator.readOldSession(fx.space.id, 's-old-b'), /不是本仓库的负责人会话/)
  await assert.rejects(() => fx.coordinator.readOldSession(fx.space.id, 'ws-a', 's-old-b'), /不是本仓库的负责人会话/)
  await assert.rejects(() => fx.coordinator.readOldSession(fx.space.id, 's-manager'), /不是本仓库的负责人会话/)
  // Outgoing session remains present in the workspace; archiving/deletion is not performed.
  assert.equal(fx.workspaces.find(w => w.id === 'ws-a').sessionIds.includes('s-old-a'), true)
  assert.equal(fx.coordinator.status(fx.space.id, 'ws-a').current.sessionId, 's-new-a')
  assert.equal(fx.coordinator.status(fx.space.id, 'ws-a').pendingConsultations.length, 1)
  const unchangedB = fx.coordinator.status(fx.space.id, 'ws-b')
  assert.equal(unchangedB.current, null)
  assert.equal(fx.pending.find(p => p.consultId === 'c-b').delivered, true, 'other repo pending consultation not redelivered')
})

test('invalid owner handover targets are rejected before any ledger or identity write', async t => {
  const fx = fixture(t)
  const cases = [
    ['s-old-a', /不能与原负责人相同/],
    ['s-manager', /主管会话/],
    ['s-old-b', /已是仓库负责人/],
    ['s-sub-a', /原生根会话/],
    ['s-exec-a', /在途执行会话/],
    ['s-missing', /原生根会话/],
    ['s-outside', /不属于仓库/],
  ]
  for (const [target, pattern] of cases) {
    await assert.rejects(() => fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: target }), pattern, target)
    assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(r => r.workspaceId === 'ws-a').owner.sessionId, 's-old-a', target)
    assert.equal(fx.store.getSpace(fx.space.id).managerSessionId, 's-manager', target)
    assert.equal(fx.storeLedger.getRepository(fx.space.id, 'ws-a'), null, 'no baseline or pending record written for invalid target ' + target)
  }
  assert.equal(fx.agents['s-new-a'].model.current, null)
  assert.equal(fx.agents['s-new-a'].permission, 'read-write')
  assert.equal(fx.agents['s-new-a'].inbox.length, 0)
  assert.equal(fx.injected.length, 0)
})

test('failed owner live config application preserves original identity and retry can succeed', async t => {
  const fx = fixture(t)
  const target = fx.agents['s-new-a']
  const originalSelect = target.model.select
  target.model.select = () => { throw new Error('model unavailable') }
  await assert.rejects(() => fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a' }), /交接未生效，保留原负责人 s-old-a/)
  let ledger = fx.storeLedger.history(fx.space.id, 'ws-a')
  assert.equal(ledger.current.sessionId, 's-old-a')
  assert.equal(ledger.current.generation, 1)
  assert.equal(ledger.pending, null)
  assert.equal(ledger.history[0].status, 'failed')
  assert.match(ledger.history[0].error, /model unavailable/)
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(r => r.workspaceId === 'ws-a').owner.sessionId, 's-old-a')
  assert.equal(target.permission, 'read-write')
  assert.equal(fx.adopted.length, 0)
  assert.equal(fx.injected.length, 0)
  target.model.select = originalSelect
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.equal(out.current.sessionId, 's-new-a')
  assert.equal(out.current.generation, 2)
  ledger = fx.storeLedger.history(fx.space.id, 'ws-a')
  assert.equal(ledger.history[0].status, 'failed')
  assert.equal(ledger.history[1].status, 'committed')
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(r => r.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
})

test('owner configure updates the current owner live config and only the target repository profile', async t => {
  const fx = fixture(t)
  await fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a' })
  const configured = await fx.coordinator.configure(fx.space.id, { repository: 'ws-a', patch: { model: P1, permissionPreset: 'read-only', supplement: '新补充提示' }, reason: '调整配置' })
  assert.equal(configured.current.sessionId, 's-new-a')
  assert.equal(configured.current.generation, 2)
  assert.deepEqual(fx.agents['s-new-a'].model.current, P1)
  assert.equal(fx.agents['s-new-a'].permission, 'read-only')
  const space = fx.store.getSpace(fx.space.id)
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-a').owner.supplement, '新补充提示')
  assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-b').owner.supplement, '')
  assert.equal(fx.coordinator.buildBrief(fx.space.id, 'ws-a').owner.supplement, '新补充提示')
})

test('supplement over the 1200 character owner limit is rejected before any handover or store write', async t => {
  const fx = fixture(t)
  const spacesPath = path.join(fx.dir, 'spaces.json')
  const spacesBefore = fs.readFileSync(spacesPath, 'utf8')
  const ledgerBefore = fs.readFileSync(fx.ledgerPath, 'utf8')
  const tooLong = '长'.repeat(1201)
  await assert.rejects(
    () => fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a', patch: { supplement: tooLong } }),
    error => error?.code === 'SUPPLEMENT_TOO_LONG' && error.message.includes('1200'),
  )
  assert.equal(fs.readFileSync(fx.ledgerPath, 'utf8'), ledgerBefore, 'handover ledger is byte-for-byte untouched')
  assert.equal(fs.readFileSync(spacesPath, 'utf8'), spacesBefore, 'space store is byte-for-byte untouched')
  assert.equal(fx.storeLedger.getRepository(fx.space.id, 'ws-a'), null, 'no baseline or pending record was written')
  assert.equal(fx.agents['s-new-a'].model.current, null)
  assert.equal(fx.agents['s-new-a'].permission, 'read-write')
  assert.equal(fx.injected.length, 0)
  assert.equal(fx.adopted.length, 0)
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-old-a')
  await assert.rejects(() => fx.coordinator.configure(fx.space.id, { repository: 'ws-a', patch: { supplement: tooLong } }), error => error?.code === 'SUPPLEMENT_TOO_LONG')
  assert.equal(fs.readFileSync(fx.ledgerPath, 'utf8'), ledgerBefore, 'configure rejects before baseline or history writes')
  const accepted = await fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a', patch: { supplement: '长'.repeat(1200) } })
  assert.equal(accepted.current.supplement.length, 1200, 'the exact owner limit remains accepted')
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.supplement.length, 1200)
})

test('owner ledger begin and commit reject oversized supplement before writing any ledger bytes', t => {
  const fx = fixture(t)
  const s = fx.storeLedger
  s.ensureBaseline({ spaceId: fx.space.id, workspaceId: 'ws-a', sessionId: 's-old-a', permissionPreset: 'read-only', supplement: '旧提示' })
  const before = fs.readFileSync(fx.ledgerPath, 'utf8')
  const tooLong = '长'.repeat(1201)
  assert.throws(
    () => s.begin({ spaceId: fx.space.id, workspaceId: 'ws-a', kind: 'handover', fromSessionId: 's-old-a', targetSessionId: 's-new-a', config: { model: P2, permissionPreset: 'read-only', supplement: tooLong } }),
    error => error?.code === 'SUPPLEMENT_TOO_LONG' && error.message.includes('1200'),
  )
  assert.equal(fs.readFileSync(fx.ledgerPath, 'utf8'), before, 'begin writes nothing')
  assert.equal(s.getRepository(fx.space.id, 'ws-a').pending, null)
  assert.equal(s.history(fx.space.id, 'ws-a').history.length, 0)
  // A pending record that predates the shared limit (or was tampered on disk) must also be stopped before commit persists it.
  const legacyPath = path.join(fx.dir, 'legacy-owner-handover.json')
  const id = 'owner-handover-legacy-oversized'
  const startedAt = '2026-01-01T00:00:00.000Z'
  const config = { model: P2, permissionPreset: 'read-only', supplement: tooLong, supplementExplicit: true }
  fs.writeFileSync(legacyPath, JSON.stringify({
    version: 1,
    spaces: { [fx.space.id]: { 'ws-a': {
      current: { sessionId: 's-old-a', generation: 1, model: null, permissionPreset: 'read-only', supplement: '旧提示', supplementExplicit: false, committedAt: startedAt },
      pending: { id, kind: 'handover', fromSessionId: 's-old-a', targetSessionId: 's-new-a', config, reason: null, startedAt },
      history: [{ id, kind: 'handover', status: 'pending', fromSessionId: 's-old-a', toSessionId: 's-new-a', ...config, reason: null, startedAt }],
    } } },
  }, null, 2) + '\n')
  const legacy = openOwnerHandoverStore(legacyPath)
  const legacyBefore = fs.readFileSync(legacyPath, 'utf8')
  assert.throws(() => legacy.commit({ spaceId: fx.space.id, workspaceId: 'ws-a', id }), error => error?.code === 'SUPPLEMENT_TOO_LONG' && error.message.includes('1200'))
  assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyBefore, 'commit writes nothing')
  assert.equal(legacy.getRepository(fx.space.id, 'ws-a').current.sessionId, 's-old-a')
  assert.equal(legacy.getRepository(fx.space.id, 'ws-a').pending.id, id)
  assert.equal(legacy.history(fx.space.id, 'ws-a').history[0].status, 'pending')
})

test('owner handover result is plain JSON and never exposes the live host agent instance', async t => {
  const fx = fixture(t)
  const liveAgent = fx.agents['s-new-a']
  liveAgent.self = liveAgent
  liveAgent.ownerLoop = { agent: liveAgent }
  const out = await fx.coordinator.startHandover({ spaceId: fx.space.id, repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'agent'), false, 'live agent must not be part of the Remote result')
  let serialized
  assert.doesNotThrow(() => { serialized = JSON.stringify(out) })
  const roundTrip = JSON.parse(serialized)
  assert.equal(roundTrip.current.sessionId, 's-new-a')
  assert.equal(roundTrip.owner.sessionId, 's-new-a')
  assert.equal(roundTrip.brief.oldSessionContentCopied, false)
  assert.equal(roundTrip.consultationDelivery.recipientSessionId, 's-new-a')
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
})


test('owner recovery: deleted owner hands over only its repository from real ledgers, latest config and preserves other identities and executions', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  await fx.coordinator.configureOwner({ spaceId: sid, repository: 'ws-a', patch: { model: P2, permissionPreset: 'read-only', supplement: '旧配置补充' } })
  fx.store.updateOwnerSettings({ spaceId: sid, workspaceId: 'ws-a', supplement: '最新有效补充' })
  const execBefore = structuredClone(fx.executionRecords)
  const oldInbox = structuredClone(fx.agents['s-old-a'].inbox)
  const oldAgent = fx.agents['s-old-a']
  delete fx.agents['s-old-a']
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's-old-a'), 1)
  const out = await fx.coordinator.recoverSession(sid, { repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.equal(out.current.sessionId, 's-new-a')
  assert.equal(out.current.generation, 2)
  assert.deepEqual(out.current.model, P2)
  assert.equal(out.current.permissionPreset, 'read-only')
  assert.equal(out.current.supplement, '最新有效补充')
  assert.equal(out.recovery.mode, 'recovery')
  assert.equal(out.recovery.oldSession.sessionId, 's-old-a')
  assert.equal(out.recovery.oldSession.state, 'deleted')
  assert.equal(out.recovery.oldSessionHistory, 'unknown')
  assert.equal(out.recovery.oldSessionContent, 'unknown')
  assert.ok(out.unknown.includes('old-session-history'))
  assert.match(out.brief.unknownTranscript, /未知/)
  const space = fx.store.getSpace(sid)
  assert.equal(space.managerSessionId, 's-manager')
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-b').owner.sessionId, 's-old-b')
  assert.deepEqual(fx.executionRecords, execBefore)
  assert.deepEqual(oldAgent.inbox, oldInbox)
  assert.equal(fx.adopted.length, 1)
  assert.equal(fx.adopted[0].fromSessionId, 's-old-a')
  assert.equal(fx.adopted[0].toSessionId, 's-new-a')
  assert.equal(fx.pending.find(item => item.consultId === 'c-a').ownerSessionId, 's-new-a')
  assert.equal(fx.pending.find(item => item.consultId === 'c-a').status, 'delivered-to-owner')
  assert.equal(fx.pending.find(item => item.consultId === 'c-b').ownerSessionId, 's-old-b')
  assert.equal(fx.delivered.at(-1).ownerSessionId, 's-new-a')
  assert.deepEqual(fx.agents['s-old-b'].inbox, [])
  const oldRead = await fx.coordinator.readOldSession(sid, 'ws-a', 's-old-a')
  assert.equal(oldRead.available, false)
  assert.equal(oldRead.events, null)
  assert.equal(oldRead.status, 'unknown')
  assert.equal(oldRead.contentUnknown, true)
const status = await fx.coordinator.recoveryStatus(sid, { repository: 'ws-a' })
  assert.equal(status.session.sessionId, 's-new-a')
  assert.equal(status.session.usable, true)
  assert.equal(status.recoverable, false)
})

test('owner recovery: healthy old owner is refused; corrupt listed owner is recoverable; sync failure rolls back target repository only', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  await fx.coordinator.configureOwner({ spaceId: sid, repository: 'ws-a', patch: { model: P2, permissionPreset: 'read-only', supplement: '保留' } })
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { repository: 'ws-a', targetSessionId: 's-new-a' }), error => error.code === 'OLD_SESSION_AVAILABLE')
  fx.agents['s-old-a'] = null
  const originalAdopt = fx.consult.adoptOwnerSession
  let failedOnce = false
  fx.consult.adoptOwnerSession = async function (input) {
    if (!failedOnce) { failedOnce = true; throw new Error('injected consult sync failure') }
    return originalAdopt.call(this, input)
  }
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { repository: 'ws-a', targetSessionId: 's-new-a' }), error => error.code === 'HANDOVER_FAILED' && /回滚并保留原负责人 s-old-a/.test(error.message))
  let space = fx.store.getSpace(sid)
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-old-a')
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-b').owner.sessionId, 's-old-b')
  let ledger = fx.storeLedger.getRepository({ spaceId: sid, workspaceId: 'ws-a' })
  assert.equal(ledger.current.sessionId, 's-old-a')
  assert.equal(ledger.current.generation, 1)
  assert.equal(ledger.pending, null)
  assert.equal(ledger.history.at(-1).status, 'failed')
  assert.equal(ledger.history.at(-1).sync, 'rolled-back')
  assert.equal(fx.pending.find(item => item.consultId === 'c-a').ownerSessionId, 's-old-a')
  const out = await fx.coordinator.recoverSession(sid, { repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.equal(out.current.sessionId, 's-new-a')
  assert.equal(out.current.generation, 2)
  assert.equal(out.recovery.oldSession.state, 'corrupted')
  space = fx.store.getSpace(sid)
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-b').owner.sessionId, 's-old-b')
  ledger = fx.storeLedger.getRepository({ spaceId: sid, workspaceId: 'ws-a' })
  assert.equal(ledger.current.sessionId, 's-new-a')
  assert.equal(fx.pending.find(item => item.consultId === 'c-a').ownerSessionId, 's-new-a')
})


test('owner recovery regression: latest effective role model wins over stale baseline', async t => {
  const fx = fixture(t)
  await fx.coordinator.configureOwner({ spaceId: fx.space.id, repository: 'ws-a', patch: { model: P1, permissionPreset: 'read-only', supplement: 'stale baseline v1' } })
  assert.equal(fx.storeLedger.getRepository({ spaceId: fx.space.id, workspaceId: 'ws-a' }).current.model.model, 'm1')
  delete fx.agents['s-old-a']
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's-old-a'), 1)
  const out = await fx.coordinator.recoverSession(fx.space.id, { repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.deepEqual(out.current.model, P2, '最新角色配置 latest-v2 必须覆盖台账里的旧基线 stale-v1')
  assert.deepEqual(fx.agents['s-new-a'].model.current, P2)
  assert.equal(out.recovery.unknown.includes('model'), false)
})

test('owner recovery regression: deleted old owner with unknown live preset still enforces read-only on new owner and marks old permission unknown', async t => {
  const fx = fixture(t)
  delete fx.agents['s-old-a']
  fx.sessionItems.splice(fx.sessionItems.findIndex(item => item.sessionId === 's-old-a'), 1)
  const out = await fx.coordinator.recoverSession(fx.space.id, { repository: 'ws-a', targetSessionId: 's-new-a' })
  assert.equal(out.current.permissionPreset, 'read-only')
  assert.equal(fx.agents['s-new-a'].permission, 'read-only')
  assert.equal(out.recovery.oldSessionPermission, 'unknown')
  assert.equal(fx.store.getSpace(fx.space.id).businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-new-a')
})

test('owner recovery regression: host session-list RPC failure leaves old owner unverified, never recoverable or taken over', async t => {
  const fx = fixture(t)
  const sid = fx.space.id
  fx.hostState.down = true
  const status = await fx.coordinator.recoveryStatus(sid, { repository: 'ws-a' })
  assert.equal(status.session.state, 'unverified')
  assert.equal(status.session.usable, false)
  assert.equal(status.session.listed, 'unknown')
  assert.equal(status.recoverable, false)
  assert.equal(status.oldSessionHistory, 'unknown')
  await assert.rejects(() => fx.coordinator.recoverSession(sid, { repository: 'ws-a', targetSessionId: 's-new-a' }), error => error.code === 'OLD_SESSION_UNVERIFIED')
  const space = fx.store.getSpace(sid)
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-a').owner.sessionId, 's-old-a')
  assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-b').owner.sessionId, 's-old-b')
  assert.equal(fx.storeLedger.getRepository({ spaceId: sid, workspaceId: 'ws-a' }), null)
  assert.equal(fx.adopted.length, 0)
})
