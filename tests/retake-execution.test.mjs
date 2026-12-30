import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openExecutionStore, ExecutionStoreError } from '../plugin/dsh-ghost-hive/lib/execution-store.js'

const REPO_KEY = 'github.com/acme-org/service'
const ISSUE_NUMBER = 28

function tempStorePath(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-retake-exec-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return path.join(root, 'executions.json')
}

function makeSpace(id = 'space-1', name = 'Alpha 空间') {
  return { id, name }
}

function makeIntake(overrides = {}) {
  return {
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: ISSUE_NUMBER,
    ...overrides,
  }
}

function makeSlot(intake, slotId = 'slot-1', spaceId = 'space-1') {
  return {
    slotId,
    status: 'granted',
    spaceId,
    issueKey: `${intake.repoKey}#${intake.number}`,
  }
}

function seedExecution(store, { spaceId = 'space-1', slotId = 'slot-1', sessionId = 'session-old-1', released = true, mutate = null } = {}) {
  const space = makeSpace(spaceId)
  const intake = makeIntake()
  const { record } = store.acquireSeat({ space, intake, slot: makeSlot(intake, slotId, spaceId) })
  store.update(record.id, next => {
    next.sessionId = sessionId
    next.originalSessionId = sessionId
    next.sessions = [{ sessionId, openedAt: '2026-12-20T00:00:00.000Z', reason: 'initial', replaces: null }]
    next.worktreeId = 'wt-old-1'
    next.worktreePath = '/tmp/nonexistent-old-wt'
    next.branch = 'issue/28-old'
    next.baseCommit = 'a'.repeat(40)
    next.status = 'waiting-input'
    if (mutate) mutate(next)
  })
  if (released) {
    store.releaseSeat(record.id, { reason: 'stopped:user-cancelled', evidence: { source: 'board-cancel' } })
  }
  return store.getById(record.id)
}

function completedDelivery(id, overrides = {}) {
  return {
    id,
    status: 'accepted',
    requestedAt: '2026-12-20T00:01:00.000Z',
    acceptedAt: '2026-12-20T00:01:01.000Z',
    endSeq: 42,
    endKind: 'completed',
    ...overrides,
  }
}

test('retireCancelledExecution archives full old record, clears active lookups, and lets reopen acquire an isolated execution', t => {
  const filePath = tempStorePath(t)
  const store = openExecutionStore(filePath)
  const old = seedExecution(store, {
    mutate(next) {
      next.manualGate = { active: true, reason: 'stopped', untilSeq: 42, updatedAt: '2026-12-20T00:05:00.000Z' }
      next.autoResendBlocked = true
      next.resume = { fingerprint: 'fp-old', attempts: 2, deliveryId: 'del-1', at: '2026-12-20T00:06:00.000Z', checkedCount: 3 }
      next.boardContinue = { gateStamp: 'g1', requestId: 'req-1', attempt: 1, status: 'superseded-by-stop', at: '2026-12-20T00:04:00.000Z', updatedAt: '2026-12-20T00:05:00.000Z' }
      next.handoffRecall = { status: 'resolved', fingerprint: 'hf-1', deliveryId: 'del-1', targetSessionId: 'session-old-1', attempts: 1, requestedAt: '2026-12-20T00:03:00.000Z' }
      next.authorizationStop = { active: true, stopped: true, phase: 'stopped' }
      next.registeredWait = { active: true, kind: 'external', condition: 'old wait', sessionId: 'session-old-1', registeredAt: '2026-12-20T00:02:00.000Z' }
      next.switchCheckpoint = { active: true, sessionId: 'session-old-1', switchedAt: '2026-12-20T00:02:00.000Z', progress: {}, uncommitted: { clean: true, files: [] }, nextEntry: {} }
      next.deliveries = [
        completedDelivery('del-1'),
        completedDelivery('del-2', { status: 'observed', endSeq: 50, endKind: 'interrupted' }),
        { id: 'del-3', status: 'rejected', requestedAt: '2026-12-20T00:02:00.000Z', endSeq: null, endKind: null },
        { id: 'del-4', status: 'accepted', requestedAt: '2026-12-20T00:02:00.000Z', endSeq: null, endKind: 'canceled' },
      ]
      next.seats[0].deliveryId = 'del-1'
    },
  })

  const res = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-retake-1' })
  assert.equal(res.retired, true)
  assert.equal(res.alreadyRetired, false)
  assert.equal(res.archived.adjustmentId, 'adj-retake-1')
  assert.equal(res.archived.reason, 'cancelled-retake')
  assert.equal(typeof res.archived.archivedAt, 'string')
  assert.deepEqual(res.archived.record, old)

  // Removed from all active lookups.
  assert.equal(store.getByIssue(REPO_KEY, ISSUE_NUMBER), undefined)
  assert.equal(store.getById(old.id), undefined)
  assert.equal(store.getBySession('session-old-1'), undefined)
  assert.equal(store.hasSession('session-old-1', { includeHistory: true }), false)
  assert.deepEqual(store.list(), [])

  // Full archived record survives pruneHistory and store reopen.
  store.pruneHistory({ nowMs: Date.now() + 365 * 24 * 60 * 60 * 1000 })
  const reopened = openExecutionStore(filePath)
  const archived = reopened.listArchived()
  assert.equal(archived.length, 1)
  assert.deepEqual(archived[0].record, old)

  // Reopen creates a completely independent execution registration.
  const intake = makeIntake()
  const acquired = reopened.acquireSeat({ space: makeSpace('space-1'), intake, slot: makeSlot(intake, 'slot-new-2', 'space-1') })
  assert.equal(acquired.created, true)
  assert.notEqual(acquired.record.id, old.id)
  assert.notEqual(acquired.record.dispatchId, old.dispatchId)
  assert.equal(acquired.record.seats.length, 1)
  assert.equal(acquired.record.seats[0].slotId, 'slot-new-2')
  assert.equal(acquired.record.seats[0].status, 'held')
  assert.deepEqual(acquired.record.deliveries, [])
  assert.equal(acquired.record.sessionId, null)
  assert.deepEqual(acquired.record.sessions, [])
  assert.equal(acquired.record.manualGate, undefined)
  assert.equal(acquired.record.authorizationStop, undefined)
  assert.equal(acquired.record.boardContinue, undefined)
  assert.equal(acquired.record.handoffRecall, undefined)
  assert.equal(acquired.record.registeredWait, undefined)
  assert.equal(acquired.record.switchCheckpoint, undefined)
  assert.equal(acquired.record.autoResendBlocked, false)
  assert.equal(acquired.record.resume, null)

  // Persisted JSON keeps both active and archived records readable.
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  assert.equal(raw.executions.length, 1)
  assert.equal(raw.archivedExecutions.length, 1)
  assert.equal(raw.executions[0].id, acquired.record.id)
  assert.equal(raw.archivedExecutions[0].record.id, old.id)
})

test('retireCancelledExecution is idempotent per adjustmentId even after a new execution is created, and supports no-op when absent', t => {
  const filePath = tempStorePath(t)
  let writes = 0
  const store = openExecutionStore(filePath, { beforeWrite: () => { writes += 1 } })

  // No existing execution -> no-op, no write.
  const empty = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-none' })
  assert.deepEqual(empty, { retired: false, alreadyRetired: false, archived: null })
  assert.equal(writes, 0)

  const old1 = seedExecution(store, { slotId: 'slot-1', sessionId: 'session-1' })
  const writesBeforeRetire = writes
  const first = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-1' })
  assert.equal(first.retired, true)
  assert.equal(writes, writesBeforeRetire + 1)

  // Repeat with same adjustmentId -> no rewrite.
  const second = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-1' })
  assert.equal(second.retired, false)
  assert.equal(second.alreadyRetired, true)
  assert.equal(second.archived.record.id, old1.id)
  assert.equal(writes, writesBeforeRetire + 1)

  // Acquire a new active round (seat held).
  const old2 = seedExecution(store, { slotId: 'slot-2', sessionId: 'session-2', released: false })
  const writesAfterRound2 = writes

  // Replaying adj-1 must still return the archived round 1 without touching or rejecting active round 2.
  const replay = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-1' })
  assert.equal(replay.retired, false)
  assert.equal(replay.alreadyRetired, true)
  assert.equal(replay.archived.record.id, old1.id)
  assert.equal(writes, writesAfterRound2)
  assert.equal(store.getByIssue(REPO_KEY, ISSUE_NUMBER)?.id, old2.id)

  // After round 2 is released, a new adjustmentId archives round 2 alongside round 1.
  store.releaseSeat(old2.id, { reason: 'stopped:user-cancelled-again' })
  const third = store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-2' })
  assert.equal(third.retired, true)
  assert.equal(third.archived.record.id, old2.id)
  assert.deepEqual(store.listArchived().map(entry => entry.record.id), [old1.id, old2.id])
})

test('retireCancelledExecution rejects invalid input, cross-space records, held seats, and active/unconfirmed deliveries', t => {
  const cases = [
    {
      name: 'missing adjustmentId',
      setup: () => ({ args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: '  ' } }),
      code: 'INVALID_RETIRE_TARGET',
    },
    {
      name: 'cross-space ownership conflict',
      setup: store => {
        seedExecution(store, { spaceId: 'space-other' })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'EXECUTION_OWNERSHIP_CONFLICT',
    },
    {
      name: 'held seat',
      setup: store => {
        seedExecution(store, { released: false })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'SEAT_STILL_HELD',
    },
    {
      name: 'pending authorizationStop',
      setup: store => {
        seedExecution(store, { mutate: next => { next.authorizationStop = { active: true, stopped: false, phase: 'stopping' } } })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'AUTHORIZATION_STOP_PENDING',
    },
    ...['requested', 'delivered', 'unknown'].map(status => ({
      name: `boardContinue ${status}`,
      setup: store => {
        seedExecution(store, { mutate: next => { next.boardContinue = { status, requestId: 'r1' } } })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'ACTIVE_DELIVERY_PRESENT',
    })),
    ...['requested', 'delivered'].map(status => ({
      name: `handoffRecall ${status}`,
      setup: store => {
        seedExecution(store, {
          mutate: next => {
            next.handoffRecall = { status, fingerprint: 'f1', deliveryId: 'd1', targetSessionId: 'session-old-1', attempts: 1, requestedAt: '2026-12-20T00:00:00.000Z' }
          },
        })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'ACTIVE_DELIVERY_PRESENT',
    })),
    ...[
      ['requested delivery', { id: 'd-req', status: 'requested', endSeq: null, endKind: null }],
      ['unknown delivery', { id: 'd-unk', status: 'unknown', endSeq: 12, endKind: 'completed' }],
      ['accepted delivery without end', { id: 'd-acc', status: 'accepted', endSeq: null, endKind: null }],
      ['observed delivery without end', { id: 'd-obs', status: 'observed', endSeq: null, endKind: null }],
    ].map(([label, delivery]) => ({
      name: label,
      setup: store => {
        seedExecution(store, { mutate: next => { next.deliveries = [delivery] } })
        return { args: { spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-x' } }
      },
      code: 'ACTIVE_DELIVERY_PRESENT',
    })),
  ]

  for (const scenario of cases) {
    const filePath = tempStorePath(t)
    const store = openExecutionStore(filePath)
    const { args } = scenario.setup(store)
    const before = store.list()
    assert.throws(
      () => store.retireCancelledExecution(args),
      error => error instanceof ExecutionStoreError && error.code === scenario.code,
      scenario.name,
    )
    assert.deepEqual(store.list(), before, `${scenario.name} must not mutate active executions`)
    assert.deepEqual(store.listArchived(), [], `${scenario.name} must not archive anything`)
  }
})

test('validateDocument preserves legacy files, rejects duplicate ids across active and archived, and keeps state on write failure', t => {
  const filePath = tempStorePath(t)
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, executions: [] }, null, 2) + '\n')
  const legacy = openExecutionStore(filePath)
  assert.deepEqual(legacy.listArchived(), [])

  let failNext = false
  const store = openExecutionStore(filePath, {
    beforeWrite: () => { if (failNext) throw new Error('disk full') },
  })
  const old = seedExecution(store)
  failNext = true
  assert.throws(() => store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-fail' }), /disk full/)
  assert.equal(store.getByIssue(REPO_KEY, ISSUE_NUMBER)?.id, old.id)
  assert.deepEqual(store.listArchived(), [])

  failNext = false
  store.retireCancelledExecution({ spaceId: 'space-1', repoKey: REPO_KEY, number: ISSUE_NUMBER, adjustmentId: 'adj-ok' })
  assert.equal(store.listArchived().length, 1)

  // Duplicate id or dispatchId across active and archived must fail validation on reopen.
  const dupIdPath = tempStorePath(t)
  const dupId = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  dupId.executions.push(structuredClone(dupId.archivedExecutions[0].record))
  fs.writeFileSync(dupIdPath, JSON.stringify(dupId, null, 2) + '\n')
  assert.throws(() => openExecutionStore(dupIdPath), /duplicate id/)

  const dupDispatchPath = tempStorePath(t)
  const dupDispatch = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  dupDispatch.executions.push({ ...structuredClone(dupDispatch.archivedExecutions[0].record), id: 'execution-different' })
  fs.writeFileSync(dupDispatchPath, JSON.stringify(dupDispatch, null, 2) + '\n')
  assert.throws(() => openExecutionStore(dupDispatchPath), /duplicate dispatch id/)

  // clearAll clears both active and archived.
  store.clearAll()
  assert.deepEqual(store.list(), [])
  assert.deepEqual(store.listArchived(), [])
})
