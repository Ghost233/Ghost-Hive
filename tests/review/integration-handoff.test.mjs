import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCoalesceService } from '../../plugin/dsh-ghost-hive/lib/coalesce/service.js'
import { createIntegrationHandoff } from '../../plugin/dsh-ghost-hive/lib/review/integration-handoff.js'
import { withoutExchangeDeliveries } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'

function setup(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-handoff-'))
  const calls = []
  const ctx = { sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } } }
  const coalesce = createCoalesceService({ ctx, stateDir, debounceMs: 60000, validateItem: item => handoff.valid(item) })
  t.after(() => { coalesce.dispose(); fs.rmSync(stateDir, { recursive: true, force: true }) })
  const repo = name => ({ remote: { host: 'github.com', owner: 'org', repo: name } })
  const space = { id: 'space', multiRepoMode: true, managerSessionId: 'manager', coordinationRepo: repo('home'), businessRepos: [repo('a'), repo('b')] }
  const base = { spaceId: space.id, mainSessionId: 'manager', takeover: { state: 'taken-over' }, issueState: 'OPEN' }
  const root = { ...base, role: 'root', coordinationOnly: true, repoKey: 'github.com/org/home', number: 100, startIntent: { requested: false } }
  const main = root.repoKey + '#100'
  const children = ['a', 'b'].map(name => ({ ...base, role: 'child', repoKey: 'github.com/org/' + name, number: 1, parentKey: main, startIntent: { requested: true } }))
  root.plan = { items: [{ role: 'root', key: main, repoKey: root.repoKey, number: root.number, included: true, summary: true, authorization: { startRequested: true, sessionId: 'manager', source: 'direct-takeover-user-turn', startSource: { userSeq: 5, turnSeq: 1, turn: 1 } } },
    ...children.map(c => ({ role: 'child', included: true, key: c.repoKey + '#1', repoKey: c.repoKey, number: 1 }))] }
  const jobs = children.map(c => ({ spaceId: space.id, id: 'execution-' + c.repoKey, issueKey: c.repoKey + '#1', status: 'settled', seats: [{ status: 'released' }] }))
  const reviews = jobs.map((job, i) => {
    const commit = (i ? 'b' : 'a').repeat(40)
    return { id: 'review-' + i, spaceId: space.id, issueKey: job.issueKey, executionId: job.id, status: 'passed', currentCandidate: { commit },
      rounds: [{ round: 1, verdict: 'pass', reviewerSessionId: 'reviewer-' + i, candidateCommit: commit }] }
  })
  const records = reviews.flatMap(r => [
    { issueKey: r.issueKey, spaceId: space.id, status: 'verified', node: 'execution', role: 'execution', version: { commit: r.currentCandidate.commit }, source: { binding: { executionId: r.executionId } } },
    { issueKey: r.issueKey, spaceId: space.id, status: 'verified', node: 'review', role: 'reviewer', createdBy: r.rounds[0].reviewerSessionId, source: { binding: { reviewId: r.id, candidateCommit: r.currentCandidate.commit, verdict: 'pass', round: 1 } } },
  ])
  const options = { coalesce, store: { getSpace: () => space }, intakeStore: { getTakeover: ref => [root, ...children].find(r => r.repoKey === ref.repoKey && r.number === ref.number) },
    executionStore: { getByIssue: repoKey => jobs.find(r => r.issueKey === repoKey + '#1') }, reviewStore: { getByExecution: id => reviews.find(r => r.executionId === id) },
    executionPrStore: { findByExecutionCandidate: () => null }, workRecordStore: { list: ({ issueKey }) => records.filter(r => r.issueKey === issueKey) },
    authorizeManager: () => true }
  const handoff = createIntegrationHandoff(options)
  const complete = () => handoff.afterVerified({ verified: true, record: records.at(-1) })
  return { stateDir, calls, complete, space, children, root, records, jobs, reviews, options, coalesce, handoff }
}

test('the last verified review hands the decision to the current manager once and confers no merge permission', async t => {
  const h = setup(t)
  h.records[1].status = 'deferred'
  await h.complete(); await h.coalesce.flush()
  assert.equal(h.calls.length, 0)
  h.records[1].status = 'verified'
  await Promise.all([h.complete(), h.complete()]); await h.coalesce.flush()
  await h.complete(); await h.coalesce.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].sessionId, 'manager')
  assert.equal(h.calls[0].mode, 'queue')
  assert.match(h.calls[0].content[0].text, /org\/home#100/)
  assert.match(h.calls[0].content[0].text, /不授予.*合入/)
})

test('only the intact queued handoff with a delivered ledger receipt is an internal message', async t => {
  const h = setup(t)
  await h.complete()
  await h.coalesce.flush()
  const ledger = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'coalesce.json'), 'utf8'))
  const { requestId, sessionId, content } = h.calls[0]
  const data = { id: 'message', role: 'user', source: { kind: 'user', rpcId: requestId }, content }
  const queued = { sessionId, seq: 1, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } }
  const delivered = { sessionId, seq: 2, type: 'user/message', data }
  const external = () => withoutExchangeDeliveries([queued, delivered], null, ledger, null, h.space.id).includes(delivered)
  assert.equal(external(), false)
  const original = content[0].text
  content[0].text += ' edited'
  assert.equal(external(), true)
  content[0].text = original
  Object.values(ledger.batches)[0].status = 'delivery-unknown'
  assert.equal(external(), true)
})

test('a stale candidate, cancelled scope, changed manager or explicit stop invalidates the queued handoff before delivery', async t => {
  for (const invalidate of [h => { h.reviews[1].currentCandidate.commit = 'c'.repeat(40) }, h => { h.children[0].startIntent.revoked = true },
    h => { h.root.plan.items[1].cancelled = true }, h => { h.jobs[0].manualGate = { active: true } }, h => { h.space.managerSessionId = 'replacement' },
    h => { h.jobs[0].registeredWait = { active: true } }, h => { h.options.executionPrStore.findByExecutionCandidate = () => ({ status: 'created' }) }]) {
    const h = setup(t)
    await h.complete()
    invalidate(h)
    await h.coalesce.flush()
    assert.equal(h.calls.length, 0, String(invalidate))
  }
})

test('passive results, unsettled tasks and untrusted review receipts do not wake a manager', async t => {
  const h = setup(t)
  for (const [row, key, invalid] of [[h.space, 'multiRepoMode', false], [h.root, 'issueState', 'CLOSED'],
    [h.root.plan.items[0].authorization, 'startRequested', false], [h.children[0], 'parentKey', 'other'],
    [h.jobs[0], 'status', 'active'], [h.jobs[1], 'authorizationStop', { active: true }], [h.reviews[0], 'status', 'in-review'],
    [h.records[1].source.binding, 'round', 2], [h.records[0].version, 'commit', 'f'.repeat(40)],
    [h.records[1], 'createdBy', 'wrong'], [h.records[1], 'status', 'unverified']]) {
    const original = row[key]
    row[key] = invalid
    await h.complete()
    assert.equal(h.coalesce.status().items.length, 0, key)
    row[key] = original
  }
  await h.handoff.afterVerified({ verified: true, reused: true, record: h.records.at(-1) })
  await h.handoff.afterVerified({ verified: true, record: { ...h.records.at(-1), role: 'manager' } })
  await h.handoff.afterVerified({ verified: false, record: h.records.at(-1) })
  assert.equal(h.coalesce.status().items.length, 0)
  await h.handoff.afterVerified({ verified: true, reused: true, record: h.records.at(-1) }, true)
  await h.coalesce.flush()
  assert.equal(h.calls.length, 1)
})

test('integration handoff routes to active main-issue session, invalidates on session switch or archive, and fails closed on unlinked manager switch', async t => {
  const h = setup(t)
  const archived = new Set()
  const workspace = { id: 'ws-home', path: '/tmp/home', sessionIds: ['manager', 'manager-2', 'coord-1', 'coord-2'] }
  const registry = {
    archivedSessionIds: archived,
    get: id => id === workspace.id ? workspace : undefined,
    list: () => [workspace],
  }
  h.space.coordinationRepo = { ...h.space.coordinationRepo, workspaceId: workspace.id, workspacePath: workspace.path }
  h.root.coordinationSession = {
    version: 1, sessionId: 'coord-1', workspaceId: workspace.id, generation: 1,
    status: 'active', openedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', history: [],
  }
  const coordStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-handoff-coord-'))
  const coalesceCoord = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { h.calls.push(request); return { accepted: true } } } },
    stateDir: coordStateDir,
    debounceMs: 60000,
    validateItem: item => hCoord.valid(item),
  })
  t.after(() => { coalesceCoord.dispose(); fs.rmSync(coordStateDir, { recursive: true, force: true }) })
  const hCoord = createIntegrationHandoff({ ...h.options, coalesce: coalesceCoord, workspaceRegistry: () => registry })

  // Queues to coord-1 (not space.managerSessionId) and notes manager retains final approval.
  await hCoord.afterVerified({ verified: true, record: h.records.at(-1) })
  await coalesceCoord.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].sessionId, 'coord-1')
  assert.match(h.calls[0].content[0].text, /最终审批与正式合入仍由空间主管负责/)

  // Changing space manager without updating root authorization proof fails closed (no misdelivery).
  const hMgr = setup(t)
  const wsMgr = { id: 'ws-home-mgr', path: '/tmp/home-mgr', sessionIds: ['manager', 'manager-2', 'coord-1'] }
  const regMgr = { archivedSessionIds: new Set(), get: id => id === wsMgr.id ? wsMgr : undefined, list: () => [wsMgr] }
  hMgr.space.coordinationRepo = { ...hMgr.space.coordinationRepo, workspaceId: wsMgr.id, workspacePath: wsMgr.path }
  hMgr.root.coordinationSession = { ...h.root.coordinationSession, workspaceId: wsMgr.id }
  const cMgr = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { hMgr.calls.push(request); return { accepted: true } } } },
    stateDir: hMgr.stateDir, debounceMs: 60000, validateItem: item => hoMgr.valid(item),
  })
  t.after(() => cMgr.dispose())
  const hoMgr = createIntegrationHandoff({ ...hMgr.options, coalesce: cMgr, workspaceRegistry: () => regMgr })
  await hoMgr.afterVerified({ verified: true, record: hMgr.records.at(-1) })
  hMgr.space.managerSessionId = 'manager-2'
  hMgr.root.mainSessionId = 'manager-2'
  await cMgr.flush()
  assert.equal(hMgr.calls.length, 0, 'unlinked manager switch fails closed under hasCoordinationStart')

  // Switching coordinationSession before flush invalidates queued handoff for the retired session.
  const h2 = setup(t)
  const ws2 = { id: 'ws-home-2', path: '/tmp/home-2', sessionIds: ['manager', 'coord-1', 'coord-2'] }
  const arch2 = new Set()
  const reg2 = { archivedSessionIds: arch2, get: id => id === ws2.id ? ws2 : undefined, list: () => [ws2] }
  h2.space.coordinationRepo = { ...h2.space.coordinationRepo, workspaceId: ws2.id, workspacePath: ws2.path }
  h2.root.coordinationSession = {
    version: 1, sessionId: 'coord-1', workspaceId: ws2.id, generation: 1,
    status: 'active', openedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', history: [],
  }
  const c2 = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { h2.calls.push(request); return { accepted: true } } } },
    stateDir: h2.stateDir, debounceMs: 60000, validateItem: item => ho2.valid(item),
  })
  t.after(() => c2.dispose())
  const ho2 = createIntegrationHandoff({ ...h2.options, coalesce: c2, workspaceRegistry: () => reg2 })
  await ho2.afterVerified({ verified: true, record: h2.records.at(-1) })
  h2.root.coordinationSession = {
    ...h2.root.coordinationSession, sessionId: 'coord-2', generation: 2,
    history: [{ sessionId: 'coord-1', generation: 1, replacedAt: '2026-12-25T01:00:00.000Z', reason: 'switched' }],
  }
  await c2.flush()
  assert.equal(h2.calls.length, 0, 'queued handoff for retired coord-1 must not deliver')
  await ho2.afterVerified({ verified: true, record: h2.records.at(-1) })
  await c2.flush()
  assert.equal(h2.calls.length, 1)
  assert.equal(h2.calls[0].sessionId, 'coord-2')

  // Archiving coord-2 before flush invalidates the queued item targeting coord-2.
  const h3 = setup(t)
  const ws3 = { id: 'ws-home-3', path: '/tmp/home-3', sessionIds: ['manager', 'coord-2'] }
  const arch3 = new Set()
  const reg3 = { archivedSessionIds: arch3, get: id => id === ws3.id ? ws3 : undefined, list: () => [ws3] }
  h3.space.coordinationRepo = { ...h3.space.coordinationRepo, workspaceId: ws3.id, workspacePath: ws3.path }
  h3.root.coordinationSession = {
    version: 1, sessionId: 'coord-2', workspaceId: ws3.id, generation: 1,
    status: 'active', openedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', history: [],
  }
  const c3 = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { h3.calls.push(request); return { accepted: true } } } },
    stateDir: h3.stateDir, debounceMs: 60000, validateItem: item => ho3.valid(item),
  })
  t.after(() => c3.dispose())
  const ho3 = createIntegrationHandoff({ ...h3.options, coalesce: c3, workspaceRegistry: () => reg3 })
  await ho3.afterVerified({ verified: true, record: h3.records.at(-1) })
  arch3.add('coord-2')
  await c3.flush()
  assert.equal(h3.calls.length, 0, 'queued handoff for archived coord-2 must be invalidated')
})

test('dual main issues keep receiving post-review integration handoffs after committed manager handover, while pending, broken, revoked, and late items stay blocked', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-handoff-dual-'))
  const calls = []
  const workspace = { id: 'ws-home', path: '/tmp/home', sessionIds: ['mgr-1', 'mgr-2', 'mgr-3', 'coord-100', 'coord-200'] }
  const registry = { archivedSessionIds: new Set(), get: id => id === workspace.id ? workspace : undefined, list: () => [workspace] }
  const repo = (name, extra = {}) => ({ remote: { host: 'github.com', owner: 'org', repo: name }, ...extra })
  const space = {
    id: 'space-dual', multiRepoMode: true, managerSessionId: 'mgr-1',
    coordinationRepo: repo('home', { workspaceId: workspace.id, workspacePath: workspace.path }),
    businessRepos: [repo('svc')],
  }
  const makeMain = (num, coordId) => {
    const mainKey = 'github.com/org/home#' + num
    const childKey = 'github.com/org/svc#' + (num + 1)
    const commit = (num === 100 ? 'a' : 'b').repeat(40)
    const root = {
      spaceId: space.id, mainSessionId: 'mgr-1', takeover: { state: 'taken-over' }, issueState: 'OPEN',
      role: 'root', coordinationOnly: true, repoKey: 'github.com/org/home', number: num,
      startIntent: { requested: false }, activity: [],
      coordinationSession: { version: 1, sessionId: coordId, workspaceId: workspace.id, generation: 1, status: 'active', openedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', history: [] },
      plan: { items: [
        { role: 'root', key: mainKey, repoKey: 'github.com/org/home', number: num, included: true, summary: true, authorization: { startRequested: true, sessionId: 'mgr-1', source: 'direct-takeover-user-turn', startSource: { userSeq: 5, turnSeq: 1, turn: 1 } } },
        { role: 'child', included: true, key: childKey, repoKey: 'github.com/org/svc', number: num + 1 },
      ] },
    }
    const child = {
      spaceId: space.id, mainSessionId: 'mgr-1', takeover: { state: 'taken-over' }, issueState: 'OPEN',
      role: 'child', repoKey: 'github.com/org/svc', number: num + 1, parentKey: mainKey, startIntent: { requested: true }, activity: [],
    }
    const job = { spaceId: space.id, id: 'exec-' + num, issueKey: childKey, status: 'settled', seats: [{ status: 'released' }] }
    const review = { id: 'rev-' + num, spaceId: space.id, issueKey: childKey, executionId: job.id, status: 'passed', currentCandidate: { commit }, rounds: [{ round: 1, verdict: 'pass', reviewerSessionId: 'reviewer-' + num, candidateCommit: commit }] }
    const records = [
      { issueKey: childKey, spaceId: space.id, status: 'verified', node: 'execution', role: 'execution', version: { commit }, source: { binding: { executionId: job.id } } },
      { issueKey: childKey, spaceId: space.id, status: 'verified', node: 'review', role: 'reviewer', createdBy: 'reviewer-' + num, source: { binding: { reviewId: review.id, candidateCommit: commit, verdict: 'pass', round: 1 } } },
    ]
    return { mainKey, childKey, root, child, job, review, records }
  }
  const m100 = makeMain(100, 'coord-100')
  const m200 = makeMain(200, 'coord-200')
  const intakes = [m100.root, m100.child, m200.root, m200.child]
  const jobs = [m100.job, m200.job]
  const reviews = [m100.review, m200.review]
  const records = [...m100.records, ...m200.records]

  const handoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  handoverStore.ensureBaseline({ spaceId: space.id, sessionId: 'mgr-1' })

  const coalesce = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } } },
    stateDir, debounceMs: 60000, validateItem: item => handoff.valid(item),
  })
  t.after(() => { coalesce.dispose(); fs.rmSync(stateDir, { recursive: true, force: true }) })
  const handoff = createIntegrationHandoff({
    coalesce,
    store: { getSpace: id => id === space.id ? space : null },
    intakeStore: { getTakeover: ref => intakes.find(r => r.repoKey === ref.repoKey && r.number === ref.number) },
    executionStore: { getByIssue: (repoKey, number) => jobs.find(r => r.issueKey === repoKey + '#' + number) },
    reviewStore: { getByExecution: id => reviews.find(r => r.executionId === id) },
    executionPrStore: { findByExecutionCandidate: () => null },
    workRecordStore: { list: ({ issueKey }) => records.filter(r => r.issueKey === issueKey) },
    authorizeManager: record => record.mainSessionId === space.managerSessionId,
    workspaceRegistry: () => registry,
    managerHandoverStore: handoverStore,
  })

  // 1) Queue pre-handover notice for #100, then start an uncommitted (pending) handover -> MUST block.
  await handoff.afterVerified({ verified: true, record: m100.records[1] })
  const pending1 = handoverStore.begin({ spaceId: space.id, fromSessionId: 'mgr-1', targetSessionId: 'mgr-2', reason: 'switch' })
  await coalesce.flush()
  assert.equal(calls.length, 0, 'pending uncommitted handover must block delivery')

  // 2) Commit & sync handover mgr-1 -> mgr-2 with intake main-handover activity on BOTH roots.
  //    Original proof (authorization.sessionId === 'mgr-1') stays UNMODIFIED.
  const committed1 = handoverStore.commit({ spaceId: space.id, id: pending1.id })
  handoverStore.markSynced({ spaceId: space.id, id: committed1.id })
  space.managerSessionId = 'mgr-2'
  for (const r of intakes) {
    r.mainSessionId = 'mgr-2'
    r.activity.push({ type: 'main-handover', fromSessionId: 'mgr-1', toSessionId: 'mgr-2', at: '2026-12-25T01:00:00.000Z' })
  }
  // Pre-handover stale queued item must be invalidated (not delivered as late item).
  await coalesce.flush()
  assert.equal(calls.length, 0, 'pre-handover queued item must be invalidated after manager switch')

  // 3) Commit second hop mgr-2 -> mgr-3 (2-hop continuous chain) ONLY recording transfer on m100 + m200.
  const pending2 = handoverStore.begin({ spaceId: space.id, fromSessionId: 'mgr-2', targetSessionId: 'mgr-3', reason: 'switch-2' })
  const committed2 = handoverStore.commit({ spaceId: space.id, id: pending2.id })
  handoverStore.markSynced({ spaceId: space.id, id: committed2.id })
  space.managerSessionId = 'mgr-3'
  for (const r of intakes) {
    r.mainSessionId = 'mgr-3'
    r.activity.push({ type: 'main-handover', fromSessionId: 'mgr-2', toSessionId: 'mgr-3', at: '2026-12-25T02:00:00.000Z' })
  }
  assert.equal(m100.root.plan.items[0].authorization.sessionId, 'mgr-1', 'original proof must remain untouched')
  assert.equal(m200.root.plan.items[0].authorization.sessionId, 'mgr-1', 'original proof must remain untouched')

  // Both main issues now deliver post-review integration notifications to their own active coordination sessions!
  await handoff.afterVerified({ verified: true, record: m100.records[1] })
  await handoff.afterVerified({ verified: true, record: m200.records[1] })
  await coalesce.flush()
  assert.equal(calls.length, 2)
  assert.equal(calls.filter(c => c.sessionId === 'coord-100' && /home#100/.test(c.content[0].text)).length, 1)
  assert.equal(calls.filter(c => c.sessionId === 'coord-200' && /home#200/.test(c.content[0].text)).length, 1)

  // 4) Broken chain: removing m200's intake main-handover hop blocks m200 without affecting m100.
  m200.root.activity = m200.root.activity.filter(e => e.toSessionId !== 'mgr-2')
  m200.review.rounds[0].round = 2
  m200.records[1].source.binding.round = 2
  await handoff.afterVerified({ verified: true, record: m200.records[1] })
  await coalesce.flush()
  assert.equal(calls.length, 2, 'broken handover ownership chain on m200 must block delivery')

  // 5) Revoked startIntent on m100 blocks delivery even with a valid handover chain.
  m100.root.startIntent.revoked = true
  m100.review.rounds[0].round = 2
  m100.records[1].source.binding.round = 2
  await handoff.afterVerified({ verified: true, record: m100.records[1] })
  await coalesce.flush()
  assert.equal(calls.length, 2, 'revoked main issue must block delivery')

  // 6) Different space's handover store cannot authorize this space.
  m100.root.startIntent.revoked = false
  const otherHandoverStore = openManagerHandoverStore(path.join(stateDir, 'other-handover.json'))
  otherHandoverStore.ensureBaseline({ spaceId: 'other-space', sessionId: 'mgr-1' })
  const otherCoalesce = createCoalesceService({
    ctx: { sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } } },
    stateDir: path.join(stateDir, 'other-coalesce'), debounceMs: 60000, validateItem: item => otherHandoff.valid(item),
  })
  t.after(() => otherCoalesce.dispose())
  const otherHandoff = createIntegrationHandoff({
    coalesce: otherCoalesce,
    store: { getSpace: id => id === space.id ? space : null },
    intakeStore: { getTakeover: ref => intakes.find(r => r.repoKey === ref.repoKey && r.number === ref.number) },
    executionStore: { getByIssue: (repoKey, number) => jobs.find(r => r.issueKey === repoKey + '#' + number) },
    reviewStore: { getByExecution: id => reviews.find(r => r.executionId === id) },
    executionPrStore: { findByExecutionCandidate: () => null },
    workRecordStore: { list: ({ issueKey }) => records.filter(r => r.issueKey === issueKey) },
    authorizeManager: record => record.mainSessionId === space.managerSessionId,
    workspaceRegistry: () => registry,
    managerHandoverStore: otherHandoverStore,
  })
  await otherHandoff.afterVerified({ verified: true, record: m100.records[1] })
  await otherCoalesce.flush()
  assert.equal(calls.length, 2, 'handover store from another space must not authorize delivery')
})
