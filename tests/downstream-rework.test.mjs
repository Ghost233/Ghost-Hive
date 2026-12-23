import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  authorizeReopen,
  classifyInvalidation,
  completeIncrementalRepair,
  collectDownstreamResults,
  downstreamDeliveryGate,
  executeDownstreamRework,
  invalidateEvidence,
  parseIssueKey,
  planDownstreamRework,
  planReworkFromStores,
  reworkDeliveryGate,
  reworkEvidenceGate,
  selectReusableSession,
} from '../plugin/dsh-ghost-hive/lib/downstream-rework.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'

const REPO = 'github.com/acme-org/service-alpha'
const UP = REPO + '#100'
const DOWN_A = REPO + '#101'
const DOWN_B = REPO + '#102'
const DOWN_C = REPO + '#103'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-rework-test-'))
  return { dir, file: path.join(dir, 'rework.json'), store: openDownstreamReworkStore(path.join(dir, 'rework.json')) }
}

function ledger(records = {}) {
  return { getTakeover: ({ repoKey, number }) => records[repoKey + '#' + number] ?? undefined }
}

function trusted(number, overrides = {}) {
  return {
    spaceId: 'space-1',
    repoKey: REPO,
    number,
    parentKey: UP,
    takeover: { state: 'taken-over' },
    scope: { state: 'active' },
    plan: { items: [{ key: REPO + '#' + number, included: true, cancelled: false }] },
    ...overrides,
  }
}

function evidence(id, revision, overrides = {}) {
  return { id, kind: 'merge', commit: 'a'.repeat(40), mergeCommit: 'b'.repeat(40), requirementRevision: revision, paths: ['src/affected.mjs'], ...overrides }
}

function downstream(key, revision, overrides = {}) {
  return {
    issueKey: key,
    iterationKey: UP,
    status: 'merged',
    evidence: [evidence('ev-' + key.split('#')[1] + '-' + revision, revision)],
    execution: { originalSessionId: 'session-original', sessionId: 'session-current', status: 'idle', sessions: [{ sessionId: 'session-current', status: 'idle' }] },
    ...overrides,
  }
}

const PLAN = { items: [
  { key: UP, included: true },
  { key: DOWN_A, included: true, iterationKey: UP, dependencies: [UP] },
  { key: DOWN_B, included: true, dependencies: [DOWN_A] },
  { key: DOWN_C, included: true, dependencies: [UP] },
] }

test('parseIssueKey keeps the complete repository identity', () => {
  assert.deepEqual(parseIssueKey(UP), { key: UP, repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 100 })
  assert.equal(parseIssueKey('#100'), null)
  assert.equal(parseIssueKey(REPO + '#0'), null)
})

test('evidence invalidates by revision, never by issue number, and missing revision is old', () => {
  const target = { evidence: [evidence('old', 1), evidence('fresh', 3), { id: 'unknown' }] }
  const result = invalidateEvidence({ downstream: target, requiredRevision: 2 })
  assert.deepEqual(result.invalidated.map(item => item.id), ['old', 'unknown'])
  assert.deepEqual(result.preserved.map(item => item.id), ['fresh'])
})

test('classification: reopen for missed/unmet, linked issue for new requirement/defect, unknown blocks', () => {
  assert.equal(classifyInvalidation({ cause: 'missed-verification' }).decision, 'reopen-original')
  assert.equal(classifyInvalidation({ cause: 'unmet-original-requirement' }).decision, 'reopen-original')
  assert.equal(classifyInvalidation({ cause: 'new-requirement' }).decision, 'new-linked-issue')
  assert.equal(classifyInvalidation({ cause: 'post-delivery-defect' }).decision, 'new-linked-issue')
  assert.equal(classifyInvalidation({ cause: 'mystery' }).decision, 'blocked')
})

test('reopen authorization comes from the trusted ledger, not from parameters', () => {
  const store = ledger({ [DOWN_A]: trusted(101) })
  assert.equal(authorizeReopen({ intakeStore: store, spaceId: 'space-1', issueKey: DOWN_A, originKey: UP }).authorized, true)
  assert.equal(authorizeReopen({ intakeStore: ledger(), spaceId: 'space-1', issueKey: DOWN_A, originKey: UP }).code, 'SCOPE_NOT_TRUSTED')
  assert.equal(authorizeReopen({ intakeStore: ledger({ [DOWN_A]: trusted(101, { spaceId: 'other' }) }), spaceId: 'space-1', issueKey: DOWN_A, originKey: UP }).code, 'SCOPE_DRIFT')
  assert.equal(authorizeReopen({ intakeStore: ledger({ [DOWN_A]: trusted(101, { takeover: { state: 'cancelled' } }) }), spaceId: 'space-1', issueKey: DOWN_A, originKey: UP }).code, 'SCOPE_CANCELLED')
  assert.equal(authorizeReopen({ intakeStore: ledger({ [DOWN_A]: trusted(101, { plan: { items: [{ key: DOWN_A, included: false }] } }) }), spaceId: 'space-1', issueKey: DOWN_A, originKey: UP }).code, 'SCOPE_CANCELLED')
  assert.equal(authorizeReopen({ intakeStore: store, spaceId: 'space-1', issueKey: DOWN_A, originKey: DOWN_A }).code, 'SELF_ORIGIN')
})

test('session reuse prefers a usable declared session, then the execution lineage, and never guesses', () => {
  assert.equal(selectReusableSession({ declared: { id: 's-declared', status: 'idle' }, execution: { sessionId: 's-exec', status: 'idle' } }).sessionId, 's-declared')
  assert.equal(selectReusableSession({ declared: { id: 's-declared', status: 'closed' }, execution: { sessionId: 's-exec', status: 'idle' } }).sessionId, 's-exec')
  assert.equal(selectReusableSession({ execution: { sessionId: null, sessions: [{ sessionId: 's-old', status: 'idle' }] } }).sessionId, 's-old')
  const none = selectReusableSession({ declared: { id: 's-x', status: 'closed' }, execution: { sessionId: null, sessions: [] } })
  assert.equal(none.reused, false)
  assert.equal(none.sessionId, null)
  assert.equal(none.originalSessionId, 's-x')
})

test('an upstream revision reopens merged downstream, reuses its session, preserves fresh evidence and blocks delivery', () => {
  const intakeStore = ledger({ [DOWN_A]: trusted(101), [DOWN_B]: trusted(102), [DOWN_C]: trusted(103) })
  const plan = planDownstreamRework({
    spaceId: 'space-1',
    origin: { issueKey: UP, revision: 2 },
    plan: PLAN,
    intakeStore,
    downstream: [
      downstream(DOWN_A, 1),
      downstream(DOWN_B, 1, { evidence: [evidence('b-fresh', 2)] }),
      downstream(DOWN_C, 1, { execution: { originalSessionId: 'c-old', sessionId: 'c-current', status: 'active', sessions: [{ sessionId: 'c-current', status: 'active' }] } }),
    ],
    findings: [{ downstreamKey: DOWN_A, cause: 'missed-verification', summary: '漏跑回归' }],
    now: '2026-12-22T00:00:00.000Z',
  })
  assert.deepEqual(plan.closure.sort(), [DOWN_A, DOWN_B, DOWN_C].sort())
  const a = plan.entries.find(item => item.downstreamKey === DOWN_A)
  assert.equal(a.decision, 'reopen-original')
  assert.equal(a.status, 'pending-reopen')
  assert.deepEqual(a.invalidatedEvidence.map(item => item.id), ['ev-101-1'])
  assert.equal(a.session.sessionId, 'session-current')
  assert.equal(a.session.reused, true)
  assert.equal(a.repair.mode, 'incremental')
  const b = plan.preserved.find(item => item.issueKey === DOWN_B)
  assert.deepEqual(b.evidence, ['b-fresh'])
  const c = plan.entries.find(item => item.downstreamKey === DOWN_C)
  assert.equal(c.session.sessionId, 'c-current')
  assert.equal(plan.deliveryGate.allowed, false)
  assert.ok(plan.deliveryGate.reasons.some(text => text.includes(DOWN_A)))
})

test('a new requirement or post-delivery defect only creates a linked-issue hint and keeps existing evidence', () => {
  const plan = planDownstreamRework({
    spaceId: 'space-1',
    origin: { issueKey: UP, revision: 2 },
    plan: PLAN,
    intakeStore: ledger({ [DOWN_A]: trusted(101) }),
    downstream: [downstream(DOWN_A, 1)],
    findings: [{ downstreamKey: DOWN_A, cause: 'new-requirement', summary: '希望支持导出' }],
  })
  const a = plan.entries[0]
  assert.equal(a.decision, 'new-linked-issue')
  assert.equal(a.status, 'pending-new-issue')
  assert.equal(a.reopen, null)
  assert.deepEqual(a.invalidatedEvidence, [])
  assert.deepEqual(a.preservedEvidence.map(item => item.id), ['ev-101-1'])
  assert.equal(a.linkedIssue.doNotReopen, DOWN_A)
  assert.equal(plan.deliveryGate.allowed, true)

  const defect = planDownstreamRework({
    spaceId: 'space-1', origin: { issueKey: UP, revision: 2 }, plan: PLAN,
    downstream: [downstream(DOWN_A, 1)],
    findings: [{ downstreamKey: DOWN_A, cause: 'post-delivery-defect', summary: '交付后发现空指针' }],
  })
  assert.equal(defect.entries[0].decision, 'new-linked-issue')
  assert.equal(defect.entries[0].linkedIssue.title.startsWith('交付后缺陷'), true)
})

test('same-number work in another iteration is isolated by plan identity', () => {
  const otherIteration = { issueKey: DOWN_A, iterationKey: REPO + '#900', status: 'merged', evidence: [evidence('other-iteration', 2)] }
  const plan = planDownstreamRework({
    spaceId: 'space-1', origin: { issueKey: UP, revision: 2 }, plan: PLAN,
    intakeStore: ledger({ [DOWN_A]: trusted(101) }),
    downstream: [otherIteration, downstream(DOWN_A, 1)],
  })
  assert.equal(plan.entries.length, 1)
  assert.equal(plan.entries[0].iterationKey, UP)
  assert.deepEqual(plan.entries[0].invalidatedEvidence.map(item => item.id), ['ev-101-1'])
  assert.equal(plan.entries.flatMap(item => item.invalidatedEvidence.map(ev => ev.id)).includes('other-iteration'), false)
})

test('unknown cause blocks instead of reopening', () => {
  const plan = planDownstreamRework({
    spaceId: 'space-1', origin: { issueKey: UP, revision: 2 }, plan: PLAN,
    intakeStore: ledger({ [DOWN_A]: trusted(101) }),
    downstream: [downstream(DOWN_A, 1)],
    findings: [{ downstreamKey: DOWN_A, cause: 'mystery', summary: '???' }],
  })
  assert.equal(plan.entries[0].status, 'blocked')
  assert.equal(plan.entries[0].decision, 'blocked')
  assert.equal(plan.deliveryGate.allowed, false)
})

test('final delivery cannot cite invalidated evidence until real replacement evidence supersedes it', async () => {
  const { store } = tempStore()
  const plan = planDownstreamRework({
    spaceId: 'space-1', origin: { issueKey: UP, revision: 2 }, plan: PLAN,
    intakeStore: ledger({ [DOWN_A]: trusted(101) }),
    downstream: [downstream(DOWN_A, 1)],
  })
  const entry = plan.entries[0]
  assert.equal(downstreamDeliveryGate({ entries: [entry], finalEvidenceIds: ['ev-101-1'] }).allowed, false)
  assert.equal(downstreamDeliveryGate({ entries: [entry], finalEvidenceIds: ['unrelated'] }).allowed, false, 'pending reopen blocks regardless')
  const { record } = store.register(entry)
  store.update(record.id, next => { next.status = 'reopened' })
  assert.throws(() => completeIncrementalRepair({ store, id: record.id, evidence: [] }), /真实替代证据/)
  const repaired = completeIncrementalRepair({ store, id: record.id, evidence: [{ id: 'new-round', commit: 'c'.repeat(40), supersedes: 'ev-101-1', requirementRevision: 2 }] })
  assert.equal(repaired.status, 'repaired')
  assert.equal(downstreamDeliveryGate({ entries: [repaired], finalEvidenceIds: ['new-round'] }).allowed, true)
  assert.equal(downstreamDeliveryGate({ entries: [repaired], finalEvidenceIds: ['ev-101-1'] }).allowed, false)
  assert.equal(reworkEvidenceGate(repaired).usable, true)
})

test('execution records honest reopen receipts and refuses mismatched ones', async () => {
  const { store } = tempStore()
  const mk = () => planDownstreamRework({
    spaceId: 'space-1', origin: { issueKey: UP, revision: 2 }, plan: PLAN,
    intakeStore: ledger({ [DOWN_A]: trusted(101) }), downstream: [downstream(DOWN_A, 1)],
  })
  const mismatch = await executeDownstreamRework({ store, plan: mk(), adapter: { reopenIssue: async () => ({ issueKey: REPO + '#999', state: 'open' }) } })
  assert.equal(mismatch.entries[0].status, 'blocked')
  assert.equal(mismatch.deliveryGate.allowed, false)

  const calls = []
  const ok = await executeDownstreamRework({
    store,
    plan: planDownstreamRework({
      spaceId: 'space-1', origin: { issueKey: UP, revision: 3 }, plan: PLAN,
      intakeStore: ledger({ [DOWN_A]: trusted(101) }), downstream: [downstream(DOWN_A, 1)],
    }),
    adapter: { reopenIssue: async args => { calls.push(args); return { issueKey: args.issueKey, state: 'open', reopenedAt: '2026-12-22T00:00:00Z', eventId: '42' } } },
  })
  assert.equal(ok.entries[0].status, 'reopened')
  assert.equal(calls[0].sessionId, 'session-current')
  assert.deepEqual(calls[0].keepEvidence, [])
})

test('store persists atomic records, is idempotent on identity, and rejects malformed records', () => {
  const { file, store } = tempStore()
  const record = {
    originKey: UP, originRevision: 2, downstreamKey: DOWN_A, spaceId: 'space-1',
    cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'ev-1' }], preservedEvidence: [], replacementEvidence: [],
  }
  const first = store.register(record)
  assert.equal(first.created, true)
  assert.equal(store.register(record).created, false)
  store.update(first.record.id, next => { next.status = 'reopened' })
  const reopened = openDownstreamReworkStore(file)
  assert.equal(reopened.list().length, 1)
  assert.equal(reopened.list()[0].status, 'reopened')
  assert.equal(reopened.get(first.record.id).invalidatedEvidence[0].id, 'ev-1')
  assert.throws(() => store.update(first.record.id, next => { next.status = 'nonsense' }), /invalid downstream rework store/)
})

test('formal #36/#40/#41/#42 records join into downstream evidence with a fail-closed revision', () => {
  const plan = { items: [{ key: UP, included: true, role: 'root' }, { key: DOWN_A, included: true, iterationKey: UP }] }
  const executionStore = { list: () => [{
    id: 'execution-1', issueKey: DOWN_A, sessionId: 'session-current', originalSessionId: 'session-original', status: 'idle', sessions: [],
    deliveries: [
      { id: 'delivery-1', requestedAt: '2026-12-20T00:00:00Z', iteration: { iterationKey: UP, revision: 1 } },
      { id: 'delivery-2', requestedAt: '2026-12-21T00:00:00Z', iteration: { iterationKey: UP, revision: 2 } },
      { id: 'delivery-other-iteration', requestedAt: '2026-12-20T13:30:00Z', iteration: { iterationKey: REPO + '#900', revision: 5 } },
    ],
  }] }
  const reviewStore = { list: () => [{ id: 'review-1', issueKey: DOWN_A, executionId: 'execution-1', status: 'passed', currentCandidate: { commit: 'c'.repeat(40) }, createdAt: '2026-12-20T12:00:00Z' }] }
  const mergeStore = { list: () => [{ id: 'merge-1', issueKey: DOWN_A, status: 'merged', executionPrId: 'pr-1', candidateCommit: 'c'.repeat(40), merge: { commit: 'd'.repeat(40) }, createdAt: '2026-12-20T13:00:00Z' }] }
  const settleStore = { list: () => [{ id: 'settle-1', issueKey: DOWN_A, status: 'closed', candidateCommit: 'c'.repeat(40), mergeCommit: 'd'.repeat(40), createdAt: '2026-12-20T14:00:00Z' }] }
  const prStore = { list: () => [{ id: 'pr-1', executionId: 'execution-1', issueKey: DOWN_A, candidateCommit: 'c'.repeat(40) }] }
  const result = collectDownstreamResults({ plan, executionStore, reviewStore, mergeStore, settleStore, prStore })
  const record = result.find(item => item.issueKey === DOWN_A)
  assert.equal(record.status, 'closed')
  assert.equal(record.execution.originalSessionId, 'session-original')
  const settle = record.evidence.find(item => item.kind === 'settle')
  assert.equal(settle.requirementRevision, 1, 'record written before revision 2 must stay at revision 1')
  const delivery = record.evidence.find(item => item.deliveryId === 'delivery-2')
  assert.equal(delivery.requirementRevision, 2)
})

test('revision inference never borrows from another iteration or from unreadable times', () => {
  const plan = { items: [{ key: UP, included: true, role: 'root' }, { key: DOWN_A, included: true, iterationKey: UP }] }
  const executionStore = { list: () => [{
    id: 'execution-1', issueKey: DOWN_A, sessionId: null, originalSessionId: null, status: 'settled', sessions: [],
    deliveries: [
      { id: 'unreadable-time', requestedAt: 'not-a-date', iteration: { iterationKey: UP, revision: 3 } },
      { id: 'other-iteration', requestedAt: '2026-12-20T13:30:00Z', iteration: { iterationKey: REPO + '#900', revision: 5 } },
      { id: 'same-iteration-old', requestedAt: '2026-12-20T00:00:00Z', iteration: { iterationKey: UP, revision: 1 } },
    ],
  }] }
  const settleStore = { list: () => [{ id: 'settle-1', issueKey: DOWN_A, status: 'closed', candidateCommit: 'c'.repeat(40), mergeCommit: 'd'.repeat(40), createdAt: '2026-12-20T14:00:00Z' }] }
  const record = collectDownstreamResults({ plan, executionStore, settleStore }).find(item => item.issueKey === DOWN_A)
  assert.equal(record.evidence[0].requirementRevision, 1, 'other iteration or unreadable delivery must not lend a revision')

  const noTime = { list: () => [{ id: 'settle-2', issueKey: DOWN_A, status: 'closed', candidateCommit: 'c'.repeat(40), mergeCommit: 'd'.repeat(40) }] }
  const unknownRecordTime = collectDownstreamResults({ plan, executionStore, settleStore: noTime }).find(item => item.issueKey === DOWN_A)
  assert.equal(unknownRecordTime.evidence[0].requirementRevision, 1, 'unknown record time stays old')
})

test('two iterations with the same origin/downstream/revision keep separate rework records', () => {
  const { store } = tempStore()
  const baseRecord = {
    originKey: UP, originRevision: 2, downstreamKey: DOWN_A, spaceId: 'space-1',
    cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'old' }], preservedEvidence: [], replacementEvidence: [],
  }
  const first = store.register({ ...baseRecord, rootKey: REPO + '#100' })
  const second = store.register({ ...baseRecord, rootKey: REPO + '#900' })
  assert.equal(first.created, true)
  assert.equal(second.created, true)
  assert.notEqual(first.record.id, second.record.id)
  assert.equal(store.list().length, 2)
  // A legacy record without rootKey is adopted once, never shared by two iterations.
  const legacy = store.register({ ...baseRecord, originRevision: 3 })
  assert.equal(legacy.created, true)
  assert.equal(legacy.record.rootKey, undefined)
  const adopted = store.register({ ...baseRecord, originRevision: 3, rootKey: REPO + '#100' })
  assert.equal(adopted.adopted, true)
  assert.equal(adopted.record.id, legacy.record.id)
  const other = store.register({ ...baseRecord, originRevision: 3, rootKey: REPO + '#900' })
  assert.equal(other.created, true)
  assert.notEqual(other.record.id, legacy.record.id)
  assert.equal(store.list().length, 4)
})

test('the native planning entry persists records, is idempotent and reports the persistent gate', () => {
  const { store } = tempStore()
  const intakeStore = ledger({ [DOWN_A]: trusted(101) })
  const executionStore = { list: () => [{ id: 'execution-1', issueKey: DOWN_A, sessionId: 'session-current', originalSessionId: 'session-original', status: 'idle', sessions: [], deliveries: [{ id: 'delivery-1', requestedAt: '2026-12-20T00:00:00Z', iteration: { iterationKey: UP, revision: 1 } }] }] }
  const settleStore = { list: () => [{ id: 'settle-1', issueKey: DOWN_A, status: 'closed', candidateCommit: 'c'.repeat(40), mergeCommit: 'd'.repeat(40), createdAt: '2026-12-20T14:00:00Z' }] }
  const plan = { items: [{ key: UP, included: true, role: 'root', requirementRevision: 2 }, { key: DOWN_A, included: true, iterationKey: UP, requirementRevision: 1, dependencies: [UP] }] }
  const args = { spaceId: 'space-1', rootKey: UP, plan, originKeys: [UP], intakeStore, executionStore, settleStore, reworkStore: store }
  const first = planReworkFromStores(args)
  assert.equal(first.planned, true)
  assert.equal(first.readOnly, true)
  assert.equal(first.adapter, 'missing-approved-adapter')
  assert.equal(first.entries.length, 1)
  assert.equal(first.entries[0].status, 'pending-reopen')
  assert.equal(first.deliveryGate.allowed, false)
  const second = planReworkFromStores(args)
  assert.equal(store.list().length, 1, 'replanning the same identity must not duplicate')
  assert.equal(second.deliveryGate.allowed, false)
  assert.equal(planReworkFromStores({ ...args, originKeys: [] }).planned, false)
})

test('the persistent gate blocks pending rework and only accepts replacement evidence', () => {
  const { store } = tempStore()
  const { record } = store.register({
    originKey: UP, originRevision: 2, downstreamKey: DOWN_A, spaceId: 'space-1',
    cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'old-merge' }], preservedEvidence: [], replacementEvidence: [],
  })
  assert.equal(reworkDeliveryGate({ store, issueKey: DOWN_A, finalEvidenceIds: ['new-candidate'] }).allowed, false)
  store.update(record.id, next => {
    next.status = 'repaired'
    next.replacementEvidence = [{ id: 'new-merge', supersedes: 'old-merge', requirementRevision: 2 }]
  })
  assert.equal(reworkDeliveryGate({ store, issueKey: DOWN_A, finalEvidenceIds: ['new-merge'] }).allowed, true)
  assert.equal(reworkDeliveryGate({ store, issueKey: DOWN_A, finalEvidenceIds: ['old-merge'] }).allowed, false)
  assert.equal(reworkDeliveryGate({ store, issueKey: REPO + '#999' }).records, 0)
})
