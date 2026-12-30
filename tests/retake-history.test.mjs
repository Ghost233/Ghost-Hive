import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(rootDir, 'plugin/dsh-ghost-hive/client.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')

const SPACE_ID = 's1'
const REPO_KEY = 'github.com/acme/alpha'
const ISSUE_KEY = `${REPO_KEY}#28`

function makeSpace() {
  return { id: SPACE_ID, name: '空间一' }
}

function makeIntake(number, over = {}) {
  const key = `${REPO_KEY}#${number}`
  return {
    id: `intake-${number}`,
    spaceId: SPACE_ID,
    spaceName: '空间一',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme',
    repo: 'alpha',
    number,
    title: `工单 ${number}`,
    url: `https://github.com/acme/alpha/issues/${number}`,
    issueState: 'OPEN',
    mainSessionId: 'mgr-1',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-30T07:00:00.000Z' },
    startIntent: { requested: true },
    queue: { ready: true },
    activity: [{ id: 'a1', type: 'start-requested', at: '2026-12-30T10:00:00.000Z' }],
    key,
    ...over,
  }
}

function loadClient() {
  let captured = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load() {} },
      __testCapture(value) { captured = value },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    URL,
    console,
  }
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  const code = clientSource.replace(
    anchor,
    '    window.__testCapture({ BoardPage, CancelledHistorySection, TaskDetailDrawer, IssueHive, PANEL_DICTS })\n' + anchor,
  )
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false),
  })
  let states = []
  let stateIndex = 0
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const i = stateIndex++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = next => { states[i] = typeof next === 'function' ? next(states[i]) : next }
      return [states[i], set]
    },
    useRef: init => ({ current: init }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: () => {},
    useId: () => 'id-1',
  }
  let reg = null
  sandbox.window.__ModuleLoader__ = { load(r) { reg = r } }
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  reg.factory(name => (name === 'react' ? React : {}))
  const runWithStates = (initial, fn) => {
    states = initial
    stateIndex = 0
    return { tree: fn(), states }
  }
  return { ...captured, runWithStates }
}

function allBy(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) allBy(item, pred, out); return out }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) allBy(node.children, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node.children) return node.children.map(textOf).join(' ')
  return ''
}

function makeBoardStates(board, extra = {}) {
  const states = [board, null, false, '', '', '', '', false, null, false, new Set(), null, '', '', false, '', null, null, null, new Set(), null, null]
  if (extra.drawerKey !== undefined) states[8] = extra.drawerKey
  if (extra.drawerOpen !== undefined) states[9] = extra.drawerOpen
  return states
}

test('retaken issue stays active on board while cancellationHistory remains queryable without leaking new execution', () => {
  const record = makeIntake(28, {
    scope: { state: 'active', activatedAt: '2026-12-30T10:00:00.000Z', adjustmentId: 'adj-retake-1' },
    cancellationHistory: [
      {
        state: 'cancelled',
        adjustmentId: 'adj-cancel-1',
        cancelledAt: '2026-12-30T08:00:00.000Z',
        reason: '需求暂缓',
        github: 'failed',
        githubReason: '远端超时',
      },
    ],
  })
  const execution = {
    id: 'exec-new',
    spaceId: SPACE_ID,
    issueKey: ISSUE_KEY,
    sessionId: 'sess-new',
    status: 'running',
    createdAt: '2026-12-30T10:01:00.000Z',
    seats: [{ status: 'held', acquiredAt: '2026-12-30T10:01:00.000Z' }],
    sessions: [{ sessionId: 'sess-new' }],
    manualGate: { active: true },
    boardContinue: { status: 'requested' },
  }
  const sessionStates = new Map([['sess-new', { status: 'running', model: 'model-new' }]])
  const snapshot = buildBoardSnapshot({
    spaces: [makeSpace()],
    intakes: [record],
    executions: [execution],
    sessionStates,
    nowMs: Date.parse('2026-12-30T10:10:00.000Z'),
    reviews: [{ id: 'rev-new', spaceId: SPACE_ID, issueKey: ISSUE_KEY, status: 'changes_requested', rounds: [{ round: 1, verdict: 'changes_requested', findings: [{ id: 'f1' }] }] }],
    executionPrs: [{ spaceId: SPACE_ID, issueKey: ISSUE_KEY, status: 'created', pr: { number: 77, url: 'https://github.com/acme/alpha/pull/77' } }],
  })

  assert.equal(snapshot.rows.length, 1)
  assert.equal(snapshot.rows[0].key, ISSUE_KEY)
  assert.equal(snapshot.rows[0].status, 'running')
  assert.equal(snapshot.rows[0].sessionId, 'sess-new')
  assert.equal(snapshot.rows[0].model, 'model-new')
  assert.equal(snapshot.rows[0].controls.cancel.allowed, true)
  assert.equal(snapshot.metrics.completedToday, 0)

  assert.equal(snapshot.cancelledRows.length, 1)
  const hist = snapshot.cancelledRows[0]
  assert.equal(hist.key, ISSUE_KEY)
  assert.equal(hist.status, 'cancelled')
  assert.equal(hist.actionable, false)
  assert.deepEqual(hist.controls, {})
  assert.deepEqual(hist.currentWork, { code: 'cancelled' })
  assert.equal(hist.adjustmentId, 'adj-cancel-1')
  assert.equal(hist.cancelledAt, '2026-12-30T08:00:00.000Z')
  assert.equal(hist.cancelReason, '需求暂缓')
  assert.equal(hist.github, 'failed')
  assert.equal(hist.githubReason, '远端超时')
  assert.equal(hist.sessionId, null, 'historical cancellation must not expose new execution session')
  assert.equal(hist.model, null)
  assert.equal(hist.seat, null)
  assert.equal(hist.manualGate, null)
  assert.equal(hist.boardContinue, null)
  assert.equal(hist.runtime, null)
  assert.equal(hist.latestProgress, null)
  assert.equal(hist.delivery, null)
  assert.equal(hist.review, null)
  assert.equal(hist.participation, null)
  assert.deepEqual(hist.nextSteps, [])
  assert.deepEqual(hist.members, { total: 0, active: null, live: false })
})

test('multi-round cancellations stay distinct, deduplicate same adjustmentId, keep order and isolate sessions', () => {
  const record = makeIntake(28, {
    scope: {
      state: 'cancelled',
      source: 'board',
      adjustmentId: 'adj-3',
      cancelledAt: '2026-12-30T12:00:00.000Z',
      reason: '第三轮取消',
      github: 'closed',
      githubReason: 'Hive 已取消，GitHub 已关闭。',
    },
    cancellationHistory: [
      {
        state: 'cancelled',
        adjustmentId: 'adj-1',
        cancelledAt: '2026-12-30T08:00:00.000Z',
        reason: '第一轮取消',
        github: 'skipped',
        githubReason: null,
        sessionId: 'sess-round-1',
      },
      {
        // Duplicate of current scope adjustmentId should be skipped.
        state: 'cancelled',
        adjustmentId: 'adj-3',
        cancelledAt: '2026-12-30T12:00:00.000Z',
        reason: '重复条目',
        github: 'closed',
      },
      {
        // Legacy entry without state or adjustmentId should still remain distinct.
        cancelledAt: '2026-12-30T09:00:00.000Z',
        reason: '第二轮取消',
        github: 'unknown',
        githubReason: '网络中断',
      },
      {
        // Same timestamp, also without adjustmentId.
        cancelledAt: '2026-12-30T09:00:00.000Z',
        reason: '第二轮补充',
        github: 'skipped',
      },
    ],
  })
  const execution = {
    id: 'exec-3',
    spaceId: SPACE_ID,
    issueKey: ISSUE_KEY,
    sessionId: 'sess-round-3',
    seats: [{ status: 'released' }],
  }
  const snapshot = buildBoardSnapshot({
    spaces: [makeSpace()],
    intakes: [record],
    executions: [execution],
  })

  assert.equal(snapshot.rows.length, 0)
  assert.equal(snapshot.cancelledRows.length, 4)
  assert.deepEqual(
    snapshot.cancelledRows.map(r => r.cancelReason),
    ['第三轮取消', '第二轮取消', '第二轮补充', '第一轮取消'],
  )
  const historyKeys = snapshot.cancelledRows.map(r => r.historyKey)
  assert.equal(new Set(historyKeys).size, 4, 'every cancellation row has a unique historyKey')
  assert.equal(snapshot.cancelledRows[0].sessionId, 'sess-round-3')
  assert.equal(snapshot.cancelledRows[1].sessionId, null, 'entry without own sessionId never leaks round-3 session')
  assert.equal(snapshot.cancelledRows[2].sessionId, null)
  assert.equal(snapshot.cancelledRows[3].sessionId, 'sess-round-1', 'explicit historical sessionId is preserved')
})

test('retaken parent unblocks retained child while keeping parent cancellation history visible', () => {
  const parent = makeIntake(10, {
    scope: { state: 'active', activatedAt: '2026-12-30T11:00:00.000Z', adjustmentId: 'adj-retake-10' },
    cancellationHistory: [
      { state: 'cancelled', adjustmentId: 'adj-cancel-10', cancelledAt: '2026-12-30T08:00:00.000Z', reason: '误取消', github: 'skipped', githubReason: null },
    ],
    plan: { version: 1, items: [{ key: `${REPO_KEY}#10`, role: 'root', included: true }, { key: `${REPO_KEY}#11`, role: 'child', included: true }] },
  })
  const child = makeIntake(11, {
    parentKey: `${REPO_KEY}#10`,
  })
  const snapshot = buildBoardSnapshot({
    spaces: [makeSpace()],
    intakes: [parent, child],
  })

  assert.deepEqual(snapshot.rows.map(r => r.number), [10, 11])
  assert.notEqual(snapshot.rows[1].currentWork.code, 'held')
  assert.equal(snapshot.cancelledRows.length, 1)
  assert.equal(snapshot.cancelledRows[0].number, 10)
  assert.equal(snapshot.cancelledRows[0].adjustmentId, 'adj-cancel-10')
})

test('CancelledHistorySection avoids duplicate keys, keeps read-only history controls, and guides retake command in zh/en', () => {
  const { BoardPage, CancelledHistorySection, TaskDetailDrawer, PANEL_DICTS, runWithStates } = loadClient()
  assert.deepEqual(Object.keys(PANEL_DICTS.zh).sort(), Object.keys(PANEL_DICTS.en).sort())

  assert.match(PANEL_DICTS.zh.cancelHistoryHint, /owner\/repo#编号/)
  assert.match(PANEL_DICTS.zh.cancelHistoryHint, /重新接管并开工/)
  assert.match(PANEL_DICTS.zh.cancelHistoryHint, /原主管|所属主会话/)
  assert.match(PANEL_DICTS.zh.cancelHistoryHint, /不自动恢复/)
  assert.match(PANEL_DICTS.en.cancelHistoryHint, /owner\/repo#number/)
  assert.match(PANEL_DICTS.en.cancelHistoryHint, /重新接管并开工/)
  assert.match(PANEL_DICTS.en.cancelHistoryHint, /original manager|owning main session/)
  assert.match(PANEL_DICTS.en.cancelHistoryHint, /never auto-revive/i)

  const record = makeIntake(28, {
    scope: { state: 'active', activatedAt: '2026-12-30T10:00:00.000Z', adjustmentId: 'adj-retake' },
    cancellationHistory: [
      { state: 'cancelled', adjustmentId: 'adj-1', cancelledAt: '2026-12-30T08:00:00.000Z', reason: '旧取消一', github: 'skipped', githubReason: null },
      { state: 'cancelled', adjustmentId: 'adj-2', cancelledAt: '2026-12-30T09:00:00.000Z', reason: '旧取消二', github: 'closed', githubReason: '已关闭' },
    ],
  })
  const execution = {
    id: 'exec-new',
    spaceId: SPACE_ID,
    issueKey: ISSUE_KEY,
    sessionId: 'sess-new',
    status: 'running',
    seats: [{ status: 'held', acquiredAt: '2026-12-30T10:01:00.000Z' }],
    sessions: [{ sessionId: 'sess-new' }],
  }
  const board = buildBoardSnapshot({
    spaces: [makeSpace()],
    intakes: [record],
    executions: [execution],
  })
  // Also ensure client fallback disambiguates rows missing historyKey/adjustmentId.
  const rowsWithDuplicateFallback = [
    ...board.cancelledRows,
    { ...board.cancelledRows[0], historyKey: undefined, adjustmentId: undefined, sessionId: '   ' },
    { ...board.cancelledRows[0], historyKey: undefined, adjustmentId: undefined, sessionId: 'sess-old-explicit' },
  ]
  const opened = []
  const histTree = CancelledHistorySection({
    t: k => PANEL_DICTS.zh[k] ?? k,
    rows: rowsWithDuplicateFallback,
    onOpenIssue: () => {},
    onLocateSession: id => opened.push(id),
  })
  const trNodes = allBy(histTree, n => n.type === 'tr' && n.props?.['data-hive-cancelled-row'] === ISSUE_KEY)
  assert.equal(trNodes.length, 4)
  assert.equal(new Set(trNodes.map(n => n.props.key)).size, 4, 'React tr keys never collide across rounds')
  assert.ok(trNodes.every(n => n.props.className === 'hive-issue-row'), 'rows opt into container stacked layout styling')
  assert.equal(trNodes[0].props['data-hive-cancelled-adjustment'], 'adj-2')
  assert.equal(trNodes[1].props['data-hive-cancelled-adjustment'], 'adj-1')

  const buttons = allBy(histTree, n => n.type === 'button')
  const locateButtons = buttons.filter(b => textOf(b).includes(PANEL_DICTS.zh.todoLocateSession))
  assert.equal(locateButtons.length, 1, 'only explicit non-empty historical sessionId gets locate button')
  locateButtons[0].props.onClick()
  assert.deepEqual(opened, ['sess-old-explicit'])

  const histText = textOf(histTree)
  assert.ok(histText.includes('重新接管并开工'))
  assert.ok(!buttons.some(b => textOf(b).includes('继续') || textOf(b).includes('派发') || textOf(b).includes('重新接管')))
  assert.equal(allBy(histTree, n => n.props?.type === 'checkbox').length, 0)

  // Opening drawer for a retaken issue resolves to the active row instead of cancelled history.
  const states = makeBoardStates(board, { drawerKey: ISSUE_KEY, drawerOpen: true })
  const pageTree = runWithStates(states, () => BoardPage({
    t: k => k,
    callRemote: async () => board,
    openSession: () => {},
    startConsult: () => {},
    discuss: async () => ({ ok: true }),
    statusStore: { get: () => null },
    handoffUnclaimed: async () => ({ ok: true }),
  })).tree
  const drawerEl = allBy(pageTree, n => n.type === TaskDetailDrawer)[0]
  assert.ok(drawerEl)
  assert.equal(drawerEl.props.row.status, 'running')
  assert.equal(drawerEl.props.row.sessionId, 'sess-new')
})
