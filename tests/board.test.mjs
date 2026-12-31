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
test('userTodos includes only real user-decidable items, never fabricates impact/advice, and isolates spaces', () => {
  const waitingExec = heldExecution({
    issueKey: `${KEY}#21`, number: 21, sessionId: 'sess-21', status: 'waiting-input',
    waitReason: '确认是否启用灰度开关',
    seats: [{ id: 's-21', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-22T02:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0 }],
  })
  const blockedExec = {
    ...heldExecution({
      issueKey: `${KEY}#22`, number: 22, sessionId: 'sess-22', status: 'active',
      autoResendBlocked: true,
      seats: [{ id: 's-22', slotId: 'slot-2', status: 'released', acquiredAt: '2026-12-22T01:00:00.000Z', releasedAt: '2026-12-22T01:30:00.000Z', releaseReason: 'rejected', releaseCount: 1 }],
      deliveries: [{ id: 'd-22', status: 'rejected' }],
    }),
  }
  const board = buildBoardSnapshot({
    intakes: [
      intake({ id: 'i-21', spaceId: 'space-a', number: 21, title: '灰度开关', mainSessionId: 'sess-mgr', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr', model: null } }),
      intake({ id: 'i-22', spaceId: 'space-a', number: 22, title: '普通技术阻塞', mainSessionId: 'sess-mgr', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr', model: null } }),
      intake({ id: 'i-23', spaceId: 'space-a', number: 23, title: '未开工', mainSessionId: 'sess-mgr' }),
      intake({ id: 'i-24', spaceId: 'space-a', number: 24, title: '契约分歧越权', mainSessionId: 'sess-mgr' }),
      intake({ id: 'i-25', spaceId: 'space-a', number: 25, title: '原生审批', mainSessionId: 'sess-mgr' }),
      intake({ id: 'i-26', spaceId: 'space-b', number: 21, title: '异空间同号', mainSessionId: 'sess-mgr-b' }),
    ],
    executions: [waitingExec, blockedExec],
    pendingItems: [
      {
        id: 'exchange/space-a/ex-1/user-decision',
        spaceId: 'space-a',
        issueKey: `${KEY}#24`,
        type: 'contract-dispute-awaiting-user',
        major: { change: '契约分歧待用户决定：API 字段（a → b）' },
        sessionId: 'sess-dispute',
      },
      {
        id: 'approval/space-a/25',
        spaceId: 'space-a',
        issueKey: `${KEY}#25`,
        type: 'native-approval',
        nativeApproval: true,
        question: '确认执行数据库迁移',
        impact: '会锁定用户表约 20 秒',
        recommendation: '低峰期执行',
        sessionId: 'sess-approve',
      },
      { id: 'tech-1', spaceId: 'space-a', issueKey: `${KEY}#22`, type: 'delivery-rejected', major: { change: '投递拒绝' } },
      { id: 'tech-2', spaceId: 'space-a', issueKey: `${KEY}#22`, type: 'delivery-unknown', major: { change: '回执未知' } },
      { id: 'tech-3', spaceId: 'space-a', issueKey: `${KEY}#22`, type: 'auto-resend-blocked', major: { change: '自动重发拦截' } },
      { id: 'tech-4', spaceId: 'space-a', issueKey: `${KEY}#23`, type: 'contract-dispute-awaiting-team', major: { change: '团队协商中' } },
      { id: 'other-space', spaceId: 'space-other', issueKey: `${KEY}#23`, type: 'business-choice-awaiting-user', question: '异空间问题' },
      { id: 'dup-24', spaceId: 'space-a', issueKey: `${KEY}#24`, type: 'business-choice-awaiting-user', question: '同单重复待决' },
    ],
    reviews: [
      { id: 'rv-22', spaceId: 'space-a', issueKey: `${KEY}#22`, status: 'changes-requested', rounds: [{ round: 2, verdict: 'request-changes' }] },
      { id: 'rv-other-space', spaceId: 'space-other', issueKey: `${KEY}#21`, status: 'passed', rounds: [{ round: 1, verdict: 'pass' }] },
    ],
    nowMs: NOW,
  })
  assert.deepEqual(board.userTodos.map(item => `${item.spaceId}#${item.number}`), ['space-a#24', 'space-a#25', 'space-a#21'])
  assert.equal(board.todoSummary.userTodoCount, 3)
  assert.equal(board.metrics.pending, 6)
  const todo21 = board.userTodos.find(item => item.key === `${KEY}#21` && item.spaceId === 'space-a')
  assert.equal(todo21.classification, 'user-question')
  assert.equal(todo21.reason, '确认是否启用灰度开关')
  assert.equal(todo21.impact, null, 'missing impact stays null, never fabricated')
  assert.equal(todo21.recommendation, null, 'missing recommendation stays null, never fabricated')
  assert.equal(todo21.sessionId, 'sess-21')
  assert.equal(todo21.manager.sessionId, 'sess-mgr')
  assert.equal(todo21.review, null, 'review from another space never attaches')
  const todo24 = board.userTodos.find(item => item.key === `${KEY}#24`)
  assert.equal(todo24.classification, 'business-choice')
  assert.equal(todo24.source, 'inbox-pending')
  assert.equal(todo24.impact, null, 'missing impact on inbox pending stays null')
  assert.equal(todo24.recommendation, null, 'missing recommendation on inbox pending stays null')
  const todo25 = board.userTodos.find(item => item.key === `${KEY}#25`)
  assert.equal(todo25.classification, 'native-approval')
  assert.equal(todo25.impact, '会锁定用户表约 20 秒')
  assert.equal(todo25.recommendation, '低峰期执行')
  assert.ok(!board.userTodos.some(item => item.number === 22))
  assert.ok(!board.userTodos.some(item => item.number === 23))
  assert.ok(!board.userTodos.some(item => item.spaceId === 'space-b'))
  const row22 = board.rows.find(r => r.key === `${KEY}#22` && r.spaceId === 'space-a')
  assert.equal(row22.review.id, 'rv-22')
  assert.equal(row22.review.status, 'changes-requested')
  assert.equal(row22.review.round, 2)
  assert.equal(row22.review.verdict, 'request-changes')
})

test('resource queues suppress automatic waits without hiding independent decisions', () => {
  const wait = { active: true, kind: 'resource', requestId: 'rq', resourceIds: ['android:device'] }
  const participant = { spaceId: 'space-a', issueKey: `${KEY}#18`, assignments: [
    { assignmentId: 'a', status: 'active', waitState: 'waiting', resourceWait: wait },
  ] }
  const board = (execution, participations = [], pendingItems = []) => buildBoardSnapshot({
    intakes: [intake()], executions: [heldExecution(execution)], participations, pendingItems, nowMs: NOW,
  })
  const queued = board({ status: 'waiting-input', safeWait: wait })
  assert.equal(queued.todoSummary.suppressed.deviceQueue, 1)
  assert.equal(queued.userTodos.length, 0)
  assert.equal(board({}, [participant]).rows[0].suppressionReason, 'device-queue')
  assert.equal(board({}, [{ ...participant, spaceId: 'other' }]).todoSummary.suppressed.deviceQueue, 0)
  assert.equal(board({ status: 'waiting-input', safeWait: { ...wait, active: false } }).userTodos.length, 1)
  assert.equal(board({ status: 'waiting-input' }, [participant]).userTodos.length, 1)
  const decision = { id: 'ask', spaceId: 'space-a', issueKey: `${KEY}#18`, type: 'business-choice-awaiting-user', question: '发布范围？' }
  assert.equal(board({}, [participant], [decision]).userTodos.length, 1)
})

test('userTodos denoises queued, device-queued, internal rework and explicitly deferred items', () => {
  const deviceExec = heldExecution({
    issueKey: `${KEY}#31`, number: 31, sessionId: 'sess-31', status: 'waiting-device',
    deviceQueue: { waiting: true, device: 'iphone-16' },
  })
  const reworkExec = heldExecution({
    issueKey: `${KEY}#32`, number: 32, sessionId: 'sess-32', status: 'active',
    internalRework: true, autoResendBlocked: true,
    seats: [{ id: 's-32', slotId: 'slot-1', status: 'released', acquiredAt: '2026-12-22T01:00:00.000Z', releasedAt: '2026-12-22T01:30:00.000Z', releaseReason: 'rework', releaseCount: 1 }],
  })
  const deferredExec = heldExecution({
    issueKey: `${KEY}#33`, number: 33, sessionId: 'sess-33', status: 'waiting-input',
  })
  const realWaitExec = heldExecution({
    issueKey: `${KEY}#34`, number: 34, sessionId: 'sess-34', status: 'waiting-input',
    waitReason: '确认测试范围',
  })
  const board = buildBoardSnapshot({
    intakes: [
      intake({ id: 'i-30', number: 30, title: '普通排队', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null }, queue: { ready: true, blockers: [] } }),
      intake({ id: 'i-31', number: 31, title: '等待真机', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null }, queue: { ready: true, resource: 'device', hold: 'waiting-device', blockers: [] } }),
      intake({ id: 'i-32', number: 32, title: '内部返工', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null }, queue: { ready: true, rework: true, blockers: [] } }),
      intake({ id: 'i-33', number: 33, title: '明确暂缓', hold: { active: true, reason: '等待下周发版窗口' }, startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null } }),
      intake({ id: 'i-34', number: 34, title: '需要处理', mainSessionId: 'sess-mgr', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr', model: null } }),
      intake({ id: 'i-35', number: 35, title: '仅已接管未开工', mainSessionId: 'sess-mgr' }),
    ],
    executions: [deviceExec, reworkExec, deferredExec, realWaitExec],
    pendingItems: [
      { id: 'def-33', spaceId: 'space-a', issueKey: `${KEY}#33`, type: 'business-choice-awaiting-user', question: '暂缓中的业务问题' },
    ],
    nowMs: NOW,
  })
  assert.deepEqual(board.userTodos.map(item => item.number), [34])
  assert.equal(board.todoSummary.userTodoCount, 1)
  assert.deepEqual(board.todoSummary.suppressed, {
    deferred: 1,
    deviceQueue: 1,
    internalRework: 1,
    queued: 1,
  })
  assert.equal(board.todoSummary.suppressedTotal, 4)
  const byNum = new Map(board.rows.map(row => [row.number, row]))
  assert.equal(byNum.get(31).actionable, false)
  assert.equal(byNum.get(31).suppressionReason, 'device-queue')
  assert.equal(byNum.get(32).actionable, false)
  assert.equal(byNum.get(32).suppressionReason, 'internal-rework')
  assert.equal(byNum.get(33).actionable, false)
  assert.equal(byNum.get(33).suppressionReason, 'deferred')
  assert.equal(byNum.get(35).actionable, true, 'existing row actionable contract preserved for taken-over')
})

test('row and todo controls enforce authorization for pause and continue honestly', () => {
  const pausedExec = heldExecution({
    issueKey: `${KEY}#41`, number: 41, sessionId: 'sess-41', status: 'settled',
    manualGate: { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-22T02:00:00.000Z' },
    seats: [{ id: 's-41', slotId: 'slot-1', status: 'released', acquiredAt: '2026-12-22T01:00:00.000Z', releasedAt: '2026-12-22T02:00:00.000Z', releaseReason: 'stopped', releaseCount: 1 }],
  })
  const runningExec = heldExecution({
    issueKey: `${KEY}#42`, number: 42, sessionId: 'sess-42', status: 'active',
  })
  const boardAllowed = buildBoardSnapshot({
    intakes: [
      intake({ id: 'i-41', number: 41, title: '已暂停可继续', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null } }),
      intake({ id: 'i-42', number: 42, title: '运行中可暂停', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null } }),
      intake({ id: 'i-43', number: 43, title: '暂缓不可继续', hold: { active: true, reason: '暂缓' }, startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null } }),
    ],
    executions: [
      pausedExec,
      runningExec,
      { ...pausedExec, id: 'e-43', issueKey: `${KEY}#43`, number: 43, sessionId: 'sess-43' },
    ],
    canActSpace: spaceId => spaceId !== 'space-paused',
    nowMs: NOW,
  })
  const r41 = boardAllowed.rows.find(r => r.number === 41)
  const r42 = boardAllowed.rows.find(r => r.number === 42)
  const r43 = boardAllowed.rows.find(r => r.number === 43)
  assert.equal(r41.controls.continue.allowed, true)
  assert.equal(r41.controls.stop.allowed, false)
  assert.equal(r42.controls.stop.allowed, true)
  assert.equal(r42.controls.continue.allowed, false)
  assert.equal(r43.controls.continue.allowed, false)
  assert.ok(r43.controls.continue.reason.includes('暂缓'))

  const boardSpacePaused = buildBoardSnapshot({
    intakes: [intake({ id: 'i-41', spaceId: 'space-paused', number: 41, title: '空间已暂停', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null } })],
    executions: [{ ...pausedExec, spaceId: 'space-paused' }],
    canActSpace: () => false,
    nowMs: NOW,
  })
  assert.equal(boardSpacePaused.rows[0].controls.continue.allowed, false)
  assert.ok(boardSpacePaused.rows[0].controls.continue.reason.includes('暂停'))
})

test('board distinguishes runtime state from document declarations, exposes countBasis, and isolates participant/work-record data by space', () => {
  const snap = buildBoardSnapshot({
    intakes: [intake({
      id: 'i-273',
      spaceId: 'sp-a',
      number: 273,
      title: '看板工单',
      bodyExcerpt: '## 验收标准\n- [x] 步骤 A\n- [x] 步骤 B\n- [ ] 步骤 C\n',
      plan: { generatedAt: '2026-12-22T01:00:00.000Z', items: [{ key: `${KEY}#273`, repoKey: KEY, number: 273, included: true, executableScope: 'ready' }] },
    })],
    executions: [heldExecution({ issueKey: `${KEY}#273`, number: 273, spaceId: 'sp-a', sessionId: 'exec-1' })],
    sessionStates: new Map([['exec-1', { status: 'running', model: 'm-exec' }], ['part-1', { status: 'running', model: 'm-part' }]]),
    participations: [
      {
        issueKey: `${KEY}#273`, spaceId: 'sp-a', primaryExecutorSessionId: 'exec-1',
        assignments: [
          { assignmentId: 'a1', kind: 'participant', sessionId: 'part-1', label: '联调', stepIds: ['s1'], status: 'assigned', delivery: { status: 'delivered' }, lastReport: null },
          { assignmentId: 'a2', kind: 'participant', sessionId: 'part-2', label: '未知投递', stepIds: ['s2'], status: 'dispatch-unknown', delivery: { status: 'delivery-unknown' }, lastReport: null },
          { assignmentId: 'a3', kind: 'temporary_helper', sessionId: null, label: '临时检索', stepIds: ['s3'], status: 'assigned', delivery: { status: 'lead-managed' }, lastReport: null },
        ],
      },
      {
        issueKey: `${KEY}#273`, spaceId: 'sp-other', primaryExecutorSessionId: 'exec-other',
        assignments: [
          { assignmentId: 'other-1', kind: 'participant', sessionId: 'part-other', label: '他空间', stepIds: ['sx'], status: 'assigned', delivery: { status: 'delivered' }, lastReport: null },
        ],
      },
    ],
    workRecords: [
      { workKey: 'wr-1', issueKey: `${KEY}#273`, spaceId: 'sp-a', status: 'verified', nextSteps: ['补齐真机证据'], updatedAt: '2026-12-22T02:00:00.000Z' },
      { workKey: 'wr-2', issueKey: `${KEY}#273`, spaceId: 'sp-other', status: 'verified', nextSteps: ['OTHER_SPACE_STEP'], updatedAt: '2026-12-22T03:00:00.000Z' },
    ],
    nowMs: NOW,
  })
  const row = snap.rows[0]
  assert.equal(row.document.checklist.checkedCount, 2)
  assert.equal(row.document.checklist.totalCount, 3)
  assert.equal(row.document.checklist.source, 'document-declaration')
  assert.equal(row.document.checklist.representsCompletion, false)
  assert.equal(row.participation.formalTotal, 2)
  assert.equal(row.participation.activeLive, 1, 'only live running formal participant counts as activeLive; dispatch-unknown never assumed running')
  assert.equal(row.participation.dispatchUnknown, 1)
  assert.equal(row.participation.temporaryHelpers, 1)
  assert.ok(!row.participation.participants.some(p => p.sessionId === 'part-other'))
  assert.ok(row.nextSteps.some(s => s.text === '补齐真机证据' && s.source === 'work-record'))
  assert.ok(row.nextSteps.some(s => s.source === 'participation' && s.text.includes('s1')))
  assert.ok(snap.countBasis && snap.countBasis.progress && snap.countBasis.checklist)
})

test('occupancy fallback reuses formal participants and device holds with global deduplication, unknown fail-closed, and snapshot priority', () => {
  const visibleSpace = { id: 'sp-a', name: 'Alpha', multiRepoMode: false }
  const execVisible = heldExecution({ spaceId: 'sp-a', sessionId: 'sess-shared' })
  const execHidden = heldExecution({ id: 'exec-h', spaceId: 'sp-hidden', repoKey: 'github.com/acme/secret', number: 99, issueKey: 'github.com/acme/secret#99', sessionId: 'sess-hidden-exec', seats: [{ id: 's-h', slotId: 'slot-h', status: 'held', acquiredAt: '2026-12-22T02:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0 }] })
  const seatParticipations = [
    {
      issueKey: 'github.com/acme/service-alpha#18', spaceId: 'sp-a',
      assignments: [
        { assignmentId: 'pa-dup', kind: 'participant', sessionId: 'sess-shared', status: 'assigned' },
        { assignmentId: 'pa-dev', kind: 'participant', sessionId: 'sess-dev-a', status: 'reported' },
      ],
    },
    {
      issueKey: 'github.com/acme/secret#99', spaceId: 'sp-hidden',
      assignments: [
        { assignmentId: 'pa-h-act', kind: 'participant', sessionId: 'sess-hidden-part', status: 'assigned' },
        { assignmentId: 'pa-h-unk', kind: 'participant', sessionId: 'sess-hidden-unk', status: 'reported', resourceWakeReceipts: { 'hive-resource-x': { status: 'unknown' } } },
        { assignmentId: 'pa-helper', kind: 'temporary_helper', sessionId: 'sess-helper', status: 'assigned' },
      ],
    },
  ]
  const resourceStore = {
    listActive: () => [
      { status: 'held', holdState: 'manual-hold', spaceId: 'sp-a', issueKey: 'github.com/acme/service-alpha#18', sessionId: 'sess-dev-a', ownerKind: 'participant', assignmentId: 'pa-dev', resourceIds: ['android:secret-dev'] },
    ],
  }
  const fallback = buildBoardSnapshot({
    spaces: [visibleSpace],
    intakes: [intake({ spaceId: 'sp-a' })],
    executions: [execVisible],
    seatExecutions: [execVisible, execHidden],
    seatParticipations,
    exclusiveResourceStore: resourceStore,
    capacitySnapshot: null,
    nowMs: NOW,
  })
  // Unique sessions: sess-shared (dedup exec+part), sess-dev-a (manual-hold), sess-hidden-exec, sess-hidden-part, sess-hidden-unk => 5
  assert.equal(fallback.metrics.occupancy.source, 'seats')
  assert.equal(fallback.metrics.occupancy.occupied, 5)
  assert.equal(fallback.metrics.occupancy.capacity, null)
  assert.equal(fallback.rows.length, 1)
  assert.doesNotMatch(JSON.stringify(fallback), /sp-hidden|sess-hidden|secret-dev|acme\/secret/)

  // Unreadable resource store fails closed to unknown (never reports held seats as free).
  const unreadable = buildBoardSnapshot({
    spaces: [visibleSpace],
    intakes: [intake({ spaceId: 'sp-a' })],
    executions: [execVisible],
    seatExecutions: [execVisible, execHidden],
    seatParticipations,
    exclusiveResourceStore: { listActive() { throw new Error('disk unreadable') } },
    capacitySnapshot: null,
    nowMs: NOW,
  })
  assert.equal(unreadable.metrics.occupancy.source, 'unknown')
  assert.equal(unreadable.metrics.occupancy.occupied, null)

  // Valid capacity snapshot always takes priority over seat fallback.
  const preferred = buildBoardSnapshot({
    spaces: [visibleSpace],
    intakes: [intake({ spaceId: 'sp-a' })],
    executions: [execVisible],
    seatExecutions: [execVisible, execHidden],
    seatParticipations,
    exclusiveResourceStore: { listActive() { throw new Error('must not be called') } },
    capacitySnapshot: { capacity: 8, occupied: 2, paused: true },
    nowMs: NOW,
  })
  assert.deepEqual(preferred.metrics.occupancy, { occupied: 2, capacity: 8, paused: true, source: 'capacity' })
})
test('stopped execution keeps continue available and distinguishes a new tested commit from the failed candidate', () => {
  const candidate = 'a'.repeat(40)
  const execution = heldExecution({ status: 'settled', seats: [], manualGate: { active: true, reason: 'stopped' },
    deliveries: [{ status: 'observed', endKind: 'aborted' }] })
  const review = { spaceId: execution.spaceId, issueKey: execution.issueKey, executionId: execution.id, status: 'fix-requested',
    currentCandidate: { commit: candidate }, rounds: [{ verdict: 'fail', candidateCommit: candidate }] }
  const snapshot = () => buildBoardSnapshot({ intakes: [intake({ startIntent: { requested: true } })], executions: [execution], reviews: [review] })
  const run = { sessionId: execution.sessionId, branch: execution.branch, cwd: execution.worktreePath, head: 'b'.repeat(40), exitCode: 0 }
  execution.testRuns = [run]
  assert.equal(snapshot().rows[0].currentWork.code, 'fix-requested')
  execution.testRuns.unshift({ ...run, head: candidate })
  const row = snapshot().rows[0]
  assert.equal(row.status, 'stopped')
  assert.equal(row.currentWork.code, 'awaiting-resubmission')
  assert.equal(row.controls.continue.allowed, true)
  assert.equal(snapshot().metrics.completedToday, 0)
  run.head = candidate
  assert.equal(snapshot().rows[0].currentWork.code, 'fix-requested')
  execution.manualGate.active = false
  assert.equal(snapshot().rows[0].status, 'aborted')
  execution.deliveries[0].endKind = 'completed'
  for (const status of ['fix-requested', 'in-review', 'passed']) {
    review.status = status
    assert.equal(snapshot().rows[0].currentWork.code, status)
  }
  review.executionId = 'previous'
  assert.equal(snapshot().rows[0].currentWork.code, 'settled')
  execution.deliveries.push({ status: 'accepted' })
  assert.equal(snapshot().rows[0].status, 'waiting-verification')
  execution.deliveries.push({ status: 'unknown' })
  assert.equal(snapshot().rows[0].status, 'blocked')
})

test('only a still-blocking prerequisite explains a pending row', () => {
  const after = 'github.com/acme-org/other#42'
  const queue = { ready: false, after, blockers: [`等待 ${after} 成功交付并通过独立审查`] }
  const snapshot = () => buildBoardSnapshot({ intakes: [intake({ startIntent: { requested: true }, queue })] }).rows[0]
  assert.equal(snapshot().status, 'waiting-dependency')
  assert.equal(snapshot().currentWork.after, after)
  queue.blockers = ['other']
  assert.equal(snapshot().status, 'pending')
})
