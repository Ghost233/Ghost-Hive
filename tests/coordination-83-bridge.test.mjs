import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService } from '../plugin/dsh-ghost-hive/lib/exchange.js'
import { deriveLedgerCloseReceipt, classifyTarget, classifyClose } from '../plugin/dsh-ghost-hive/lib/external-change.js'

const OWNER = 'acme-org'
const REPO_A = 'alpha'
const REPO_B = 'beta'
const REPO_A_KEY = `github.com/${OWNER}/${REPO_A}`
const REPO_B_KEY = `github.com/${OWNER}/${REPO_B}`
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-c83-bridge-'))

function makeRepoFixture() {
  const root = tempDir()
  const wsA = path.join(root, 'ws-a'), wsB = path.join(root, 'ws-b')
  fs.mkdirSync(wsA, { recursive: true }); fs.mkdirSync(wsB, { recursive: true })
  const repoOf = (workspaceId, workspacePath, name, ownerId, sessionId) => ({
    workspaceId, workspacePath, repoName: name, displayName: name,
    remote: { name: 'origin', url: `https://github.com/${OWNER}/${name}.git`, host: 'github.com', owner: OWNER, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `负责人${name}`, sessionId },
  })
  const repoA = repoOf('ws-a', wsA, REPO_A, 'owner-a', 'session-owner-a')
  const repoB = repoOf('ws-b', wsB, REPO_B, 'owner-b', 'session-owner-b')
  const space = { id: 'space-c83', name: 'C83 双仓空间', multiRepoMode: true, coordinationRepo: repoA, businessRepos: [repoB] }
  const store = { getSpace: id => (id === space.id ? space : null), listSpaces: () => [space] }
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const workspaceMembers = new Map([['ws-a', new Set(['session-owner-a', 'session-manager'])], ['ws-b', new Set(['session-owner-b', 'session-unrelated'])]])
  const workspacePaths = new Map([['ws-a', wsA], ['ws-b', wsB]])
  const events = new Map([['session-owner-a', []], ['session-owner-b', []], ['session-manager', []]])
  const calls = []
  let sessionListener = () => {}
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    sessionListener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const m = workspaceMembers.get(id); return m ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...m] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async prompt(request) {
        calls.push(structuredClone(request))
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, content: request.content })
        return { accepted: true }
      },
    },
    sessions: { get(sessionId) { const list = events.get(sessionId); return list ? { id: sessionId, snapshotEvents: () => list } : undefined } },
  }
  ctx.on = (name, listener) => { if (name === 'session/event') sessionListener = listener }
  const exchange = createExchangeService({ ctx, store, stateDir: path.join(root, 'exchange'), executionStore, intakeStore })
  // Root and two sub-issues taken over by the manager session.
  const refRoot = { repoKey: REPO_A_KEY, host: 'github.com', owner: OWNER, repo: REPO_A, number: 100, key: `${REPO_A_KEY}#100` }
  const refA1 = { repoKey: REPO_A_KEY, host: 'github.com', owner: OWNER, repo: REPO_A, number: 101, key: `${REPO_A_KEY}#101` }
  const refB1 = { repoKey: REPO_B_KEY, host: 'github.com', owner: OWNER, repo: REPO_B, number: 201, key: `${REPO_B_KEY}#201` }
  const issueOf = (ref, title) => ({ url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`, title, state: 'OPEN', labels: [], bodyExcerpt: title, bodyTruncated: false, updatedAt: '2026-12-22T10:00:00Z' })
  intakeStore.takeOver({ space, ref: refRoot, issue: issueOf(refRoot, '主单100'), sessionId: 'session-manager', startRequested: true, claimMainSession: true })
  intakeStore.takeOver({ space, ref: refA1, issue: issueOf(refA1, 'A子单101'), sessionId: 'session-manager', parentKey: refRoot.key, role: 'child', claimMainSession: false })
  intakeStore.takeOver({ space, ref: refB1, issue: issueOf(refB1, 'B子单201'), sessionId: 'session-manager', parentKey: refRoot.key, role: 'child', claimMainSession: false })
  intakeStore.refreshPlan({
    ref: refRoot, sessionId: 'session-manager', summary: null,
    plan: {
      version: 1,
      items: [
        { key: refRoot.key, repoKey: REPO_A_KEY, number: 100, title: '主单100', role: 'root', included: true, cancelled: false },
        { key: refA1.key, repoKey: REPO_A_KEY, number: 101, title: 'A子单101', role: 'child', included: true, cancelled: false, ownerIdentity: repoA.owner },
        { key: refB1.key, repoKey: REPO_B_KEY, number: 201, title: 'B子单201', role: 'child', included: true, cancelled: false, ownerIdentity: repoB.owner },
      ],
    },
  })
  return { root, space, repoA, repoB, store, intakeStore, exchange, calls, events, refRoot, refA1, refB1, ctx, emit }
}

test('Seam 1: scope notification reaches only affected owner with native request proof, idempotent and restart-persistent', async t => {
  const f = makeRepoFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const adj = f.intakeStore.adjustScope({
    space: f.space, rootRef: f.refRoot,
    changes: [{ action: 'cancel', ref: { repoKey: f.refA1.repoKey, number: 101, key: f.refA1.key } }],
    sessionId: 'session-manager',
  })
  const adjustmentId = adj.adjustments[0].id
  assert.equal(adj.adjustments[0].notification.delivered, false)
  assert.deepEqual(adj.adjustments[0].notification.intent.map(i => i.repoKey), [REPO_A_KEY])

  const first = await f.exchange.deliverScopeAdjustmentNotifications({ spaceId: f.space.id, rootRef: f.refRoot, adjustmentId })
  assert.equal(first.delivered, true)
  assert.equal(first.pending.length, 0)
  assert.equal(first.deliveries.length, 1)
  assert.equal(first.deliveries[0].repoKey, REPO_A_KEY)
  assert.equal(first.deliveries[0].sessionId, 'session-owner-a')
  assert.equal(f.calls.length, 1, 'exactly one native prompt to affected owner')
  assert.equal(f.calls[0].sessionId, 'session-owner-a')
  const requestId = f.calls[0].requestId
  const ownerAEvents = JSON.stringify(f.events.get('session-owner-a'))
  assert.ok(ownerAEvents.includes(requestId), 'native session log holds requestId')
  assert.ok(!JSON.stringify(f.events.get('session-owner-b')).includes(requestId), 'unrelated owner never sees the notice')
  assert.ok(!JSON.stringify(f.events.get('session-owner-b')).includes(adjustmentId), 'unrelated owner has no notice payload')

  const second = await f.exchange.deliverScopeAdjustmentNotifications({ spaceId: f.space.id, rootRef: f.refRoot, adjustmentId })
  assert.equal(second.delivered, true)
  assert.equal(f.calls.length, 1, 'repeat delivery reuses verified receipt without resending')

  // Persisted on disk and readable by a fresh store handle.
  const reopened = openIntakeStore(path.join(f.root, 'intakes.json'))
  const rootAfter = reopened.getTakeover({ repoKey: f.refRoot.repoKey, number: 100 })
  const persistedAdj = rootAfter.adjustments.find(a => a.id === adjustmentId)
  assert.equal(persistedAdj.notification.delivered, true)
  assert.equal(persistedAdj.notification.deliveries[0].exchangeId, first.deliveries[0].exchangeId)
  // Unrelated iteration ticket remains active and unaffected.
  const bItem = rootAfter.plan.items.find(i => i.number === 201)
  assert.equal(bItem.included, true); assert.equal(bItem.cancelled, false)
})

test('Seam 1 negative: unaffected owner receipt is refused and missing owner session stays pending-verification', async t => {
  const f = makeRepoFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const adjB = f.intakeStore.adjustScope({
    space: f.space, rootRef: f.refRoot,
    changes: [{ action: 'cancel', ref: { repoKey: f.refB1.repoKey, number: 201, key: f.refB1.key } }],
    sessionId: 'session-manager',
  })
  const adjustmentId = adjB.adjustments[0].id
  assert.throws(() => f.intakeStore.recordScopeNotificationDelivery({
    rootRef: f.refRoot, adjustmentId,
    delivery: { repoKey: REPO_A_KEY, ownerId: 'owner-a', sessionId: 'session-owner-a', exchangeId: 'forged-x', requestId: 'forged-r' },
  }), /不在调整/)

  f.repoB.owner.sessionId = null // owner B native session not established
  const res = await f.exchange.deliverScopeAdjustmentNotifications({ spaceId: f.space.id, rootRef: f.refRoot, adjustmentId })
  assert.equal(res.delivered, false)
  assert.deepEqual(res.pending.map(p => [p.repoKey, p.reason]), [[REPO_B_KEY, 'owner-session-missing']])
  assert.equal(f.calls.length, 0, 'nothing sent when owner session is missing')
  assert.equal(f.intakeStore.getTakeover({ repoKey: f.refRoot.repoKey, number: 100 }).adjustments.find(a => a.id === adjustmentId).notification.delivered, false)
})

test('A queued scope notice is recorded only after its native inbox splice', async t => {
  const f = makeRepoFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const { adjustments: [adjustment] } = f.intakeStore.adjustScope({
    space: f.space, rootRef: f.refRoot, sessionId: 'session-manager',
    changes: [{ action: 'cancel', ref: f.refA1 }],
  })
  let request
  let sent = 0
  f.ctx.sessionController.prompt = async value => { request = value; sent += 1; return { accepted: true } }
  const target = { spaceId: f.space.id, rootRef: f.refRoot, adjustmentId: adjustment.id }
  const pending = await f.exchange.deliverScopeAdjustmentNotifications(target)
  assert.equal(pending.delivered, false)
  assert.equal(pending.pending[0].reason, 'native-event-pending')
  const readNotification = () => f.intakeStore.getTakeover(f.refRoot).adjustments.at(-1).notification
  f.emit('session-owner-b', 'user/message', { source: { rpcId: request.requestId } })
  assert.equal(readNotification().delivered, false)
  f.emit('session-owner-a', 'agent/inbox/spliced', { inserted: [{ source: { rpcId: request.requestId } }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readNotification().delivered, true)
  assert.equal(readNotification().deliveries[0].requestId, request.requestId)
  assert.equal(sent, 1)
})

function closeFixture() {
  const key = `${REPO_A_KEY}#101`
  const closedAt = '2026-12-22T12:00:00Z'
  const settle = {
    id: 'integration-settle-1', status: 'closed', issueKey: key, repoKey: REPO_A_KEY, number: 101,
    spaceId: 'space-c83', iterationId: 'iteration-c83', executionPrId: 'pr-c83', candidateCommit: 'candidate-sha',
    integrationMergeId: 'integration-merge-1', mergeCommit: 'abc123def456', branch: 'hive/iteration/100',
    close: { state: 'closed', closedAt, readBackAt: closedAt, eventId: '900', actor: 'alice' },
  }
  const merge = {
    id: 'integration-merge-1', status: 'merged', issueKey: key, repoKey: REPO_A_KEY, number: 101,
    spaceId: settle.spaceId, iterationId: settle.iterationId, executionPrId: settle.executionPrId,
    candidateCommit: settle.candidateCommit, baseBranch: settle.branch, merge: { commit: settle.mergeCommit },
  }
  const record = {
    spaceId: settle.spaceId, repoKey: REPO_A_KEY, number: 101, title: 'A子单101', issueState: 'OPEN',
    baseline: { version: 1, capturedAt: '2026-12-22T10:00:00Z', title: 'A子单101', body: 'body', bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [], complete: true },
  }
  const current = { state: 'CLOSED', closedAt, title: 'A子单101', body: 'body', labels: [], subIssues: [], updatedAt: closedAt }
  const events = [{ id: '900', event: 'closed', actorLogin: 'alice', createdAt: closedAt }]
  return { key, closedAt, settle, merge, record, current, events }
}

test('Seam 2: ledger bridge derives close receipt from confirmed settle+merge ledgers and never writes record.closeReceipt', () => {
  const c = closeFixture()
  const receipt = deriveLedgerCloseReceipt({ record: c.record, integrationSettleStore: { list: () => [c.settle] }, integrationMergeStore: { list: () => [c.merge] } })
  assert.ok(receipt)
  assert.equal(receipt.source, 'hive')
  assert.equal(receipt.issueKey, c.key)
  assert.equal(receipt.eventId, '900')
  assert.ok(Array.isArray(receipt.evidence) && receipt.evidence.length > 0)
  const target = classifyTarget({ record: c.record, current: c.current, events: c.events, accountLogin: 'alice', closeReceipt: receipt })
  assert.equal(target.close.source, 'hive-receipt')
  assert.equal(target.hiveCloseAcknowledged, true)
  assert.notEqual(target.decision, 'pause-verify')
  assert.equal(c.record.closeReceipt, undefined, 'record itself is never mutated by bridge')

  // Without ledger stores the same-account close is NOT attributed as Hive.
  const noBridge = classifyTarget({ record: c.record, current: c.current, events: c.events, accountLogin: 'alice' })
  assert.equal(noBridge.close.source, 'same-account-manual')
  assert.equal(noBridge.decision, 'pause-verify')
})

test('Seam 2 negative: unsettled ledger, merge SHA drift, manual re-close or missing evidence all stay pending-verification', () => {
  const c = closeFixture()
  const derive = (s, m) => deriveLedgerCloseReceipt({ record: c.record, integrationSettleStore: { list: () => s ? [s] : [] }, integrationMergeStore: { list: () => m ? [m] : [] } })
  assert.equal(derive({ ...c.settle, status: 'pending-verification' }, c.merge), null)
  assert.equal(derive(c.settle, { ...c.merge, merge: { commit: 'different-sha' } }), null)
  assert.equal(derive(c.settle, { ...c.merge, iterationId: 'other-iteration' }), null)
  assert.equal(derive({ ...c.settle, spaceId: 'other-space' }, c.merge), null)
  assert.equal(derive({ ...c.settle, close: { ...c.settle.close, readBackAt: null } }, c.merge), null)
  assert.equal(derive({ ...c.settle, close: { ...c.settle.close, eventId: '' } }, c.merge), null)

  const receipt = derive(c.settle, c.merge)
  // Reopen then manual close again by same account -> latest close eventId no longer matches ledger receipt.
  const events = [...c.events, { id: 'evt-901', event: 'reopened', actorLogin: 'alice', createdAt: '2026-12-22T12:05:00Z' }, { id: 'evt-902', event: 'closed', actorLogin: 'alice', createdAt: '2026-12-22T12:10:00Z' }]
  const target = classifyTarget({ record: c.record, current: { ...c.current, closedAt: '2026-12-22T12:10:00Z' }, events, accountLogin: 'alice', closeReceipt: receipt })
  assert.equal(target.close.source, 'hive-receipt-mismatch')
  assert.equal(target.decision, 'pause-verify')
  assert.equal(target.hiveCloseAcknowledged, false)
})
test('Seam 2 manual reopen: latest state event is reopened rather than closed -> stays pending-verification', () => {
  const c = closeFixture()
  const res = classifyClose({ key: c.key, current: c.current, accountLogin: 'alice', events: [c.events[0], { id: 'evt-905', event: 'reopened', actorLogin: 'alice', createdAt: '2026-12-22T12:20:00Z' }] })
  assert.equal(res.severity, 'pause')
  assert.equal(res.source, 'unknown')
})
