import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'

const NOW = Date.parse('2026-12-22T03:00:00.000Z')
const KEY = 'github.com/acme-org/service-alpha'

function intake(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-a',
    spaceName: 'Alpha 空间',
    repoKey: KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service-alpha',
    number: 18,
    url: 'https://github.com/acme-org/service-alpha/issues/18',
    title: '示例工单',
    issueState: 'OPEN',
    issueUpdatedAt: '2026-12-22T01:00:00.000Z',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 'session-main', model: { model: 'manager-model' } },
    startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    activity: [{ type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 'session-main', model: { model: 'manager-model' } }],
    ...overrides,
  }
}

function heldExecution(overrides = {}) {
  return {
    id: 'execution-1', spaceId: 'space-a', repoKey: KEY, number: 18, issueKey: `${KEY}#18`,
    status: 'active', sessionId: 'session-exec-1', branch: 'hive/18-board', worktreePath: '/tmp/ws/.worktree/18',
    sessions: [{ sessionId: 'session-exec-1', reason: 'initial' }],
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-22T02:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0 }],
    deliveries: [{ id: 'd1', status: 'accepted' }],
    createdAt: '2026-12-22T02:00:00.000Z',
    ...overrides,
  }
}

test('an empty hive reports an empty board with unknown-free zeros, not invented data', () => {
  const board = buildBoardSnapshot({ spaces: [], intakes: [], executions: [], capacitySnapshot: null, sessionStates: null, nowMs: NOW })
  assert.deepEqual(board.rows, [])
  assert.equal(board.metrics.occupancy.occupied, 0)
  assert.equal(board.metrics.occupancy.capacity, null)
  assert.equal(board.metrics.activeMembers.active, null)
  assert.equal(board.metrics.activeMembers.live, false)
  assert.deepEqual(board.metrics.queue, { dispatchable: 0, waitingAuthorization: 0, held: 0 })
  assert.equal(board.metrics.pending, 0)
  assert.equal(board.metrics.completedToday, 0)
  assert.equal(board.metrics.supervision, 'unavailable')
})

test('a taken-over issue without start intent is actionable with honest unknowns; bookkeeping activity is not substantive progress', () => {
  const board = buildBoardSnapshot({ intakes: [intake()], nowMs: NOW })
  const row = board.rows[0]
  assert.equal(row.status, 'taken-over')
  assert.equal(row.actionable, true)
  assert.equal(row.currentWork.code, 'taken-over')
  assert.equal(row.progress, null)
  // The manager model from takeover/startIntent must never be shown as the execution model.
  assert.equal(row.model, null)
  assert.equal(row.iteration, null)
  assert.equal(row.latestProgress, null)
  assert.equal(board.metrics.pending, 1)
})

test('the execution model and active members come from native session state only', () => {
  const board = buildBoardSnapshot({
    intakes: [intake({ startIntent: { requested: true, requestedAt: '2026-12-22T01:30:00.000Z', sessionId: 'session-main', model: { model: 'manager-model' } } })],
    executions: [heldExecution()],
    capacitySnapshot: { capacity: 10, occupied: 1 },
    sessionStates: new Map([
      ['session-exec-1', { status: 'running', model: 'exec-model' }],
    ]),
    nowMs: NOW,
  })
  const row = board.rows[0]
  assert.equal(row.status, 'running')
  assert.equal(row.model, 'exec-model')
  assert.deepEqual(row.members, { total: 1, active: 1, live: true })
  assert.equal(board.metrics.activeMembers.active, 1)
  // An idle registered agent is present but never an active member.
  const idle = buildBoardSnapshot({
    intakes: [intake()],
    executions: [heldExecution()],
    sessionStates: new Map([['session-exec-1', { status: 'idle', model: 'exec-model' }]]),
    nowMs: NOW,
  })
  assert.equal(idle.rows[0].members.active, 0)
  assert.equal(idle.metrics.activeMembers.active, 0)
  // Unregistered lineage sessions (historical/unknown) count as members but not active.
  const gone = buildBoardSnapshot({ intakes: [intake()], executions: [heldExecution()], sessionStates: new Map(), nowMs: NOW })
  assert.equal(gone.rows[0].members.active, 0)
  assert.equal(gone.rows[0].model, null)
})

test('start intent with a dispatchable queue entry yields a queued row with its real rank', () => {
  const record = intake({
    startIntent: { requested: true, requestedAt: '2026-12-22T01:30:00.000Z', sessionId: 'session-main', model: null },
    queue: { ready: true, readyAt: '2026-12-22T01:30:00.000Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    activity: [
      { type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 'session-main' },
      { type: 'start-requested', at: '2026-12-22T01:30:00.000Z', sessionId: 'session-main' },
    ],
  })
  const board = buildBoardSnapshot({ intakes: [record], nowMs: NOW })
  const row = board.rows[0]
  assert.equal(row.status, 'queued')
  assert.equal(row.currentWork.code, 'queued')
  assert.equal(row.currentWork.rank, 1)
  assert.equal(row.latestProgress.type, 'start-requested')
  assert.equal(row.actionable, false)
  assert.equal(board.metrics.queue.dispatchable, 1)
})

test('held queue entries show as held, not as queued with a rank', () => {
  const record = intake({
    number: 40,
    startIntent: { requested: true, requestedAt: '2026-12-22T01:30:00.000Z', sessionId: 'session-main', model: null },
    queue: { ready: true, readyAt: '2026-12-22T01:30:00.000Z', blockers: [], manualPriority: 5, unlockCount: 0, resume: false, hold: 'external-blocked' },
  })
  const board = buildBoardSnapshot({ intakes: [record], nowMs: NOW })
  const row = board.rows[0]
  assert.equal(row.status, 'queued')
  assert.equal(row.currentWork.code, 'held')
  assert.equal(row.currentWork.rank ?? null, null)
  assert.equal(row.queuePartition, 'held')
  assert.equal(board.metrics.queue.held, 1)
  assert.equal(board.metrics.queue.dispatchable, 0)
})

test('a released seat after a delivered round settles but never counts toward 今日完成', () => {
  const record = intake({
    queue: { ready: true, blockers: [] },
    startIntent: { requested: true, requestedAt: '2026-12-22T00:30:00.000Z', sessionId: 'session-main', model: null },
  })
  const execution = {
    ...heldExecution({ status: 'settled' }),
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', acquiredAt: '2026-12-22T01:00:00.000Z', releasedAt: '2026-12-22T02:30:00.000Z', releaseReason: 'delivered', releaseCount: 1 }],
    deliveries: [{ id: 'd1', status: 'observed' }],
  }
  const board = buildBoardSnapshot({ intakes: [record], executions: [execution], nowMs: NOW })
  const row = board.rows[0]
  assert.equal(row.status, 'settled')
  assert.equal(row.runtime.ms, 90 * 60 * 1000)
  assert.equal(board.metrics.completedToday, 0)
  assert.equal(board.metrics.queue.dispatchable, 0)
  assert.equal(row.queueRank, null)
  const running = buildBoardSnapshot({ intakes: [record], executions: [heldExecution()], nowMs: NOW })
  assert.equal(running.metrics.queue.dispatchable, 0)
  assert.equal(running.rows[0].queueRank, null)
})

test('今日完成 only counts verifiably closed issues with todays occurrence time', () => {
  const localMidnight = new Date(2026, 11, 22).getTime()
  const today = new Date(localMidnight + 1).toISOString()
  const yesterday = new Date(localMidnight - 1).toISOString()
  const closedToday = intake({ issueState: 'CLOSED', issueClosedAt: today })
  const closedYesterday = intake({ id: 'intake-2', number: 19, issueState: 'CLOSED', issueClosedAt: yesterday, issueUpdatedAt: today })
  const board = buildBoardSnapshot({ intakes: [closedToday, closedYesterday], nowMs: localMidnight + 60_000 })
  assert.equal(board.metrics.completedToday, 1)
  assert.equal(board.rows[0].status, 'closed')
  assert.equal(board.rows[0].actionable, false)
  const unknown = buildBoardSnapshot({ intakes: [intake({ issueState: 'CLOSED', issueUpdatedAt: closedToday.issueClosedAt })], nowMs: NOW })
  assert.equal(unknown.metrics.completedToday, null)
})

test('T43b hand-off targets only the space manager claimed at takeover; #31 repository owner sessions are never targets', () => {
  const space = {
    id: 'space-a', name: 'Alpha 空间', multiRepoMode: false,
    repo: { workspaceId: 'ws-a', owner: { id: 'owner-a', sessionId: 'session-owner-a' } },
  }
  // mainSessionId on the intake record is the one trusted manager identity.
  const withMain = buildBoardSnapshot({ spaces: [space], intakes: [intake({ mainSessionId: 'session-main' })], nowMs: NOW })
  assert.deepEqual(withMain.rows[0].manager, { sessionId: 'session-main', source: 'main-session' })
  // Without a claimed main session the repository owner session (#31) must NOT
  // become a hand-off target: it is the repository owner, not the space manager.
  const withOwnerOnly = buildBoardSnapshot({ spaces: [space], intakes: [intake()], nowMs: NOW })
  assert.equal(withOwnerOnly.rows[0].manager, null)
  // multi-repo spaces: neither coordination nor business repository owner sessions qualify.
  const homeSpace = {
    id: 'space-h', name: 'Home 空间', multiRepoMode: true,
    coordinationRepo: { workspaceId: 'ws-h', owner: { id: 'owner-h', sessionId: 'session-owner-h' } },
    businessRepos: [{ workspaceId: 'ws-b', owner: { id: 'owner-b', sessionId: 'session-owner-b' } }],
  }
  const home = buildBoardSnapshot({
    spaces: [homeSpace],
    intakes: [intake({ id: 'intake-h', spaceId: 'space-h', number: 21 })],
    nowMs: NOW,
  })
  assert.equal(home.rows[0].manager, null)
  // No trusted target at all: the row still renders and reports a null manager.
  const orphan = buildBoardSnapshot({ spaces: [], intakes: [intake({ spaceId: 'space-x' })], nowMs: NOW })
  assert.equal(orphan.rows[0].manager, null)
})

test('a parent plan roots the iteration group; children join by trusted parentKey; standalone issues stay unassigned', () => {
  const plan = {
    version: 1,
    items: [
      { key: `${KEY}#30`, repoKey: KEY, number: 30, included: true, role: 'root', executableScope: 'ready' },
      { key: `${KEY}#31`, repoKey: KEY, number: 31, included: true, role: 'child', executableScope: 'takeover-blocked' },
    ],
  }
  const parent = intake({ id: 'intake-30', number: 30, title: '父单', plan, activity: [{ type: 'start-requested', at: '2026-12-22T01:30:00.000Z', sessionId: 's' }] })
  const child = intake({ id: 'intake-31', number: 31, title: '子单', parentKey: `${KEY}#30`, activity: [{ type: 'start-requested', at: '2026-12-22T01:31:00.000Z', sessionId: 's' }] })
  const solo = intake({ id: 'intake-18', number: 18, title: '独立单' })
  const board = buildBoardSnapshot({ intakes: [parent, child, solo], nowMs: NOW })
  const byNumber = new Map(board.rows.map(row => [row.number, row]))
  assert.equal(byNumber.get(30).iteration, `${KEY}#30`)
  assert.equal(byNumber.get(31).iteration, `${KEY}#30`)
  assert.equal(byNumber.get(18).iteration, null)
  assert.deepEqual(byNumber.get(30).progress, { included: 2, ready: 1 })
  // Same number in another repository never joins the group (full key identity).
  const other = intake({ id: 'intake-x', number: 30, title: '同号异仓', repoKey: 'github.com/other/service-alpha', repo: 'service-alpha', owner: 'other' })
  const board2 = buildBoardSnapshot({ intakes: [parent, other], nowMs: NOW })
  const rows2 = new Map(board2.rows.map(row => [row.key, row]))
  assert.equal(rows2.get(`${KEY}#30`).iteration, `${KEY}#30`)
  assert.equal(rows2.get('github.com/other/service-alpha#30').iteration, null)
})
