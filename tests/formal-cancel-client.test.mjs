import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(rootDir, 'plugin/dsh-ghost-hive/client.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')

function loadFactory() {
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
    '    window.__testCapture({ BoardPage, CancelIssuesDialog, CancelResultBanner, CancelledHistorySection, IssueHive, PANEL_DICTS, PAGES_SCOPED_CSS })\n' + anchor,
  )
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false),
  })
  let states = []
  let stateIndex = 0
  let refs = []
  let refIndex = 0
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const i = stateIndex++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = next => { states[i] = typeof next === 'function' ? next(states[i]) : next }
      return [states[i], set]
    },
    useRef(init) {
      const i = refIndex++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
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
    refs = []
    refIndex = 0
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

const KEY = 'github.com/acme/alpha'

function makeRow(number, over = {}) {
  return {
    key: `${KEY}#${number}`,
    spaceId: 's1',
    spaceName: '空间一',
    repoKey: KEY,
    number,
    title: `工单 ${number}`,
    url: `https://github.com/acme/alpha/issues/${number}`,
    status: 'running',
    seat: 'held',
    sessionId: `sess-${number}`,
    actionable: false,
    iteration: null,
    members: { live: true, active: 1, total: 1 },
    controls: {
      stop: { allowed: true, reason: null },
      continue: { allowed: true, reason: null },
      cancel: { allowed: true, reason: null },
    },
    ...over,
  }
}

function makeBoard(over = {}) {
  return {
    spaces: [{ id: 's1', name: '空间一' }],
    metrics: { occupancy: { occupied: 1, capacity: 2 }, activeMembers: { active: 1, total: 1 }, queue: {}, pending: 0 },
    supervision: {},
    rows: [
      makeRow(101),
      makeRow(102, { manualGate: { active: true } }),
      makeRow(103, { controls: { stop: { allowed: true, reason: null }, cancel: { allowed: false, reason: '存在受保护变更' } } }),
    ],
    cancelledRows: [
      {
        ...makeRow(99, { manualGate: { active: true }, sessionId: 'sess-99' }),
        cancelledAt: '2026-12-30T08:00:00.000Z',
        cancelReason: '需求已废弃',
        github: 'closed',
      },
      {
        ...makeRow(98, { manualGate: { active: true }, sessionId: null }),
        cancelledAt: '2026-12-30T09:00:00.000Z',
        cancelReason: '',
        github: 'skipped',
      },
    ],
    ...over,
  }
}

function makeStates(board) {
  return [board, null, false, '', '', '', '', false, null, false, new Set(), null, '', '', false, '', null, null, null, new Set(), null, null]
}

function flush() {
  return new Promise(resolve => setImmediate(resolve))
}

test('single cancel opens native confirmation dialog with closeGitHub default false and sends confirmed payload', async () => {
  const { BoardPage, CancelIssuesDialog, CancelResultBanner, runWithStates } = loadFactory()
  const board = makeBoard()
  const refreshed = makeBoard({ rows: [board.rows[1], board.rows[2]], cancelledRows: [...board.cancelledRows, { ...board.rows[0], cancelledAt: '2026-12-30T10:00:00.000Z', cancelReason: '重复工单', github: 'skipped' }] })
  const calls = []
  const callRemote = async (method, args) => {
    calls.push([method, args])
    if (method === 'cancelIssues') return { items: [{ spaceId: 's1', repoKey: KEY, number: 101, status: 'cancelled', reason: '重复工单', github: 'skipped' }] }
    if (method === 'board') return refreshed
    return { ok: true, stopped: true }
  }
  const props = {
    t: k => k, callRemote, openSession: () => {}, startConsult: () => {},
    discuss: async () => ({ ok: true }), statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  }
  const states = makeStates(board)
  const tree1 = runWithStates(states, () => BoardPage(props)).tree

  const blockedBtn = allBy(tree1, n => n.props?.['data-hive-cancel-row'] === `${KEY}#103`)[0]
  assert.equal(blockedBtn.props.disabled, true, 'disallowed cancel button is disabled')
  assert.equal(blockedBtn.props.title, '存在受保护变更', 'disallowed cancel button shows reason')

  const rowBtn = allBy(tree1, n => n.props?.['data-hive-cancel-row'] === `${KEY}#101`)[0]
  assert.equal(rowBtn.props.disabled, false)
  rowBtn.props.onClick()
  assert.equal(calls.length, 0, 'opening confirm dialog never calls cancelIssues immediately')

  const tree2 = runWithStates(states, () => BoardPage(props)).tree
  const dialogEl = allBy(tree2, n => n.type === CancelIssuesDialog)[0]
  assert.ok(dialogEl, 'CancelIssuesDialog is mounted')
  const dialogTree = CancelIssuesDialog(dialogEl.props)
  assert.equal(dialogTree.type, 'dialog', 'uses native <dialog> element')
  assert.equal(dialogTree.props.role, undefined, 'native modal dialog omits redundant role')
  assert.equal(dialogTree.props['aria-modal'], undefined, 'native modal dialog omits redundant aria-modal')
  assert.equal(dialogTree.props['aria-labelledby'], 'hive-cancel-dialog-title')
  assert.ok(allBy(dialogTree, n => n.props?.['data-hive-cancel-target'] === `${KEY}#101`).length === 1)

  const keepBtn = allBy(dialogTree, n => n.type === 'button' && textOf(n).includes('cancelKeepBtn'))[0]
  assert.equal(keepBtn.props.autoFocus, true, 'destructive dialog focuses safe cancel button')

  const closeGh = allBy(dialogTree, n => n.props?.id === 'hive-cancel-close-gh')[0]
  assert.equal(closeGh.props.checked, false, 'closeGitHub defaults to false')

  const reasonBox = allBy(dialogTree, n => n.props?.id === 'hive-cancel-reason')[0]
  reasonBox.props.onChange({ target: { value: '  重复工单  ' } })
  const tree3 = runWithStates(states, () => BoardPage(props)).tree
  const confirmEl = allBy(tree3, n => n.type === CancelIssuesDialog)[0]
  const confirmTree = CancelIssuesDialog(confirmEl.props)
  const confirmBtn = allBy(confirmTree, n => n.props?.['data-hive-cancel-confirm'] === 'true')[0]
  confirmBtn.props.onClick()
  await flush()

  assert.equal(calls[0][0], 'cancelIssues')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1].input)), {
    targets: [{ spaceId: 's1', repoKey: KEY, number: 101 }],
    reason: '重复工单',
    closeGitHub: false,
    confirmed: true,
  })
  assert.equal(calls[1][0], 'board', 'board refreshes after cancel')
  assert.equal(states[20], null, 'clean success closes dialog')
  assert.ok(states[21]?.items?.length === 1, 'result report saved for banner')

  const tree4 = runWithStates(states, () => BoardPage(props)).tree
  const bannerEl = allBy(tree4, n => n.type === CancelResultBanner)[0]
  assert.ok(bannerEl, 'CancelResultBanner renders after success')
  assert.equal(states[0].rows.length, 2, 'board state refreshed to active rows only')
})

test('batch selection skips disallowed rows, supports closeGitHub=true, handles partial failure and keeps failed selection', async () => {
  const { BoardPage, CancelIssuesDialog, runWithStates } = loadFactory()
  const board = makeBoard()
  const calls = []
  const callRemote = async (method, args) => {
    calls.push([method, args])
    if (method === 'cancelIssues') {
      return {
        items: [
          { spaceId: 's1', repoKey: KEY, number: 101, status: 'cancelled', reason: '已完成替代', github: 'closed' },
          { spaceId: 's1', repoKey: KEY, number: 102, status: 'blocked', reason: '仍有活动合并', github: 'failed' },
        ],
      }
    }
    if (method === 'board') return makeBoard({ rows: [board.rows[1], board.rows[2]] })
    return { ok: true }
  }
  const props = {
    t: k => k, callRemote, openSession: () => {}, startConsult: () => {},
    discuss: async () => ({ ok: true }), statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  }
  const states = makeStates(board)
  const tree1 = runWithStates(states, () => BoardPage(props)).tree

  const blockedCheck = allBy(tree1, n => n.props?.['data-hive-cancel-check'] === `${KEY}#103`)[0]
  assert.equal(blockedCheck.props.disabled, true, 'disallowed checkbox is disabled')

  const selectAll = allBy(tree1, n => n.props?.id === 'hive-pages-cancel-select-all')[0]
  selectAll.props.onChange({ target: { checked: true } })
  assert.deepEqual([...states[19]].sort(), [`${KEY}#101`, `${KEY}#102`], 'select-all only selects allowed rows')

  const tree2 = runWithStates(states, () => BoardPage(props)).tree
  const batchBtn = allBy(tree2, n => n.props?.['data-hive-cancel-batch'] === 'true')[0]
  assert.ok(batchBtn, 'batch cancel button shown when rows selected')
  batchBtn.props.onClick()

  const tree3 = runWithStates(states, () => BoardPage(props)).tree
  const dialogEl = allBy(tree3, n => n.type === CancelIssuesDialog)[0]
  const dialogTree = CancelIssuesDialog(dialogEl.props)
  allBy(dialogTree, n => n.props?.id === 'hive-cancel-close-gh')[0].props.onChange({ target: { checked: true } })
  allBy(dialogTree, n => n.props?.id === 'hive-cancel-reason')[0].props.onChange({ target: { value: '清理旧单' } })

  const tree4 = runWithStates(states, () => BoardPage(props)).tree
  const confirmEl = allBy(tree4, n => n.type === CancelIssuesDialog)[0]
  const confirmTree = CancelIssuesDialog(confirmEl.props)
  allBy(confirmTree, n => n.props?.['data-hive-cancel-confirm'] === 'true')[0].props.onClick()
  await flush()

  assert.equal(calls[0][1].input.closeGitHub, true)
  assert.equal(calls[0][1].input.confirmed, true)
  assert.equal(calls[0][1].input.targets.length, 2)
  assert.deepEqual([...states[19]], [`${KEY}#102`], 'cancelled row cleared from selection while blocked row stays selected')
  assert.ok(Array.isArray(states[20]?.results) && states[20].results.length === 2, 'partial failure keeps dialog open with per-item results')

  const tree5 = runWithStates(states, () => BoardPage(props)).tree
  const resultEl = allBy(tree5, n => n.type === CancelIssuesDialog)[0]
  const resultTree = CancelIssuesDialog(resultEl.props)
  const resultListEl = allBy(resultTree, n => typeof n.type === 'function')[0]
  assert.ok(resultListEl, 'CancelResultList rendered inside dialog')
  const resultText = textOf(resultListEl.type(resultListEl.props))
  assert.ok(resultText.includes('cancelResultPartialHint'), 'partial failure warning rendered')
  assert.ok(resultText.includes('cancelStatusCancelled'), 'shows cancelled item status')
  assert.ok(resultText.includes('cancelStatusBlocked'), 'shows blocked item status')
  assert.ok(resultText.includes('cancelGithubClosed'), 'shows github closed status')
  assert.ok(resultText.includes('cancelGithubFailed'), 'shows github failed status')
  assert.ok(resultText.includes('仍有活动合并'), 'shows backend reason')
  assert.equal(allBy(resultTree, n => n.props?.['data-hive-cancel-confirm'] === 'true').length, 0, 'confirm button replaced by close after submission')
  const doneBtn = allBy(resultTree, n => n.type === 'button' && textOf(n).includes('cancelDoneCloseBtn'))[0]
  assert.ok(doneBtn, 'close button shown after partial failure results')
})

test('cancelIssues rejection shows honest error alert inside dialog without refreshing fake success', async () => {
  const { BoardPage, CancelIssuesDialog, runWithStates } = loadFactory()
  const board = makeBoard()
  const states = makeStates(board)
  const props = {
    t: k => k,
    callRemote: async method => { if (method === 'cancelIssues') throw new Error('远端不可用'); return board },
    openSession: () => {}, startConsult: () => {}, discuss: async () => ({ ok: true }),
    statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  }
  const tree1 = runWithStates(states, () => BoardPage(props)).tree
  allBy(tree1, n => n.props?.['data-hive-cancel-row'] === `${KEY}#101`)[0].props.onClick()
  const tree2 = runWithStates(states, () => BoardPage(props)).tree
  const dialogTree = CancelIssuesDialog(allBy(tree2, n => n.type === CancelIssuesDialog)[0].props)
  allBy(dialogTree, n => n.props?.['data-hive-cancel-confirm'] === 'true')[0].props.onClick()
  await flush()

  assert.equal(states[20].busy, false)
  assert.equal(states[20].error, '远端不可用')
  assert.equal(states[21], null, 'no fake report created on thrown error')
})

test('CancelledHistorySection displays history fields without continue/stop/cancel controls and stays isolated from active board', async () => {
  const { BoardPage, CancelledHistorySection, IssueHive, runWithStates } = loadFactory()
  const board = makeBoard()
  const calls = []
  const opened = []
  const states = makeStates(board)
  const props = {
    t: k => k,
    callRemote: async (method, args) => { calls.push([method, args]); return { ok: true, stopped: true } },
    openSession: id => opened.push(id), startConsult: () => {}, discuss: async () => ({ ok: true }),
    statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  }
  const tree = runWithStates(states, () => BoardPage(props)).tree
  const hiveEl = allBy(tree, n => n.type === IssueHive)[0]
  assert.equal(hiveEl.props.rows.length, 3, 'IssueHive receives active rows only')

  const histEl = allBy(tree, n => n.type === CancelledHistorySection)[0]
  assert.ok(histEl, 'CancelledHistorySection mounted when cancelledRows non-empty')
  const histTree = CancelledHistorySection(histEl.props)
  const histText = textOf(histTree)
  assert.ok(histText.includes('#99'), 'shows cancelled row 99')
  assert.ok(histText.includes('需求已废弃'), 'shows cancel reason')
  assert.ok(histText.includes('cancelGithubClosed'), 'shows github closed badge')
  assert.ok(histText.includes('todoNotRecorded'), 'shows honest marker when reason missing')
  assert.ok(histText.includes('cancelGithubSkipped'), 'shows github skipped badge')
  assert.ok(!histText.includes('actionContinue'), 'cancelled history never shows continue button')
  assert.ok(!histText.includes('actionStop'), 'cancelled history never shows stop button')
  assert.ok(!histText.includes('actionCancel'), 'cancelled history never shows cancel button')
  assert.equal(allBy(histTree, n => n.props?.type === 'checkbox').length, 0, 'cancelled history has no selection checkboxes')

  const locate = allBy(histTree, n => n.type === 'button' && textOf(n).includes('todoLocateSession'))[0]
  locate.props.onClick()
  assert.deepEqual(opened, ['sess-99'])

  const stopBtn = allBy(tree, n => n.type === 'button' && textOf(n).includes('actionStop'))[0]
  stopBtn.props.onClick()
  await flush()
  assert.equal(calls[0][0], 'stopIssue', 'existing stop session control stays compatible')
  assert.equal(calls[0][1].number, 101)
})

test('cancel dialog CSS preserves scroll containment and dictionary parity', () => {
  const { PANEL_DICTS, PAGES_SCOPED_CSS } = loadFactory()
  assert.deepEqual(Object.keys(PANEL_DICTS.zh).sort(), Object.keys(PANEL_DICTS.en).sort())
  assert.ok(PAGES_SCOPED_CSS.includes('.hive-pages-cancel-dialog:modal { overscroll-behavior: contain; }'))
  assert.ok(PAGES_SCOPED_CSS.includes('.hive-pages-cancel-dialog::backdrop { overflow: hidden; overscroll-behavior: contain;'))
})
