import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(rootDir, 'plugin/dsh-ghost-hive/client.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')

function loadFactory(options = {}) {
  let registration = null
  let captured = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(reg) { registration = reg } },
      __testCapture(value) { captured = value },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  }
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  const code = clientSource.replace(
    anchor,
    '    window.__testCapture({ BoardPage, TimelineCard, InboxPage, InspectionHistoryPage, AutomationPage, PagesFilterEmpty, PANEL_DICTS, PAGES_SCOPED_CSS })\n' + anchor,
  )
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false),
  })
  let hookQueue = []
  let hookIndex = 0
  let effects = []
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const idx = hookIndex++
      const fallback = typeof init === 'function' ? init() : init
      const targetQueue = hookQueue
      const value = idx < targetQueue.length && targetQueue[idx] !== undefined ? targetQueue[idx] : fallback
      return [value, next => { targetQueue[idx] = typeof next === 'function' ? next(targetQueue[idx]) : next }]
    },
    useEffect: (fn, deps) => { effects.push({ fn, deps }) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useId: () => 'test-id',
  }
  const plugin = registration.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected client require: ' + name)
  })
  plugin.apply({
    effect: fn => { fn() },
    locale: { register: () => {}, bind: () => key => String(key) },
    slots: { inject: (_name, fn) => fn(), register: () => {} },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    get: () => null,
  })
  const runWithStates = (states, fn) => {
    const prevQueue = hookQueue
    const prevIndex = hookIndex
    const prevEffects = effects
    hookQueue = states
    hookIndex = 0
    effects = []
    try { return { tree: fn(), effects } } finally {
      hookQueue = prevQueue
      hookIndex = prevIndex
      effects = prevEffects
    }
  }
  return { ...captured, runWithStates }
}

function walk(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  visit(node)
  if (Array.isArray(node.children)) for (const child of node.children) walk(child, visit)
}

function textContent(node) {
  const out = []
  walk(node, n => {
    for (const child of n.children ?? []) {
      if (typeof child === 'string' || typeof child === 'number') out.push(String(child))
    }
  })
  return out.join(' ')
}

function byId(tree, id) {
  let found = null
  walk(tree, n => { if (!found && n.props && n.props.id === id) found = n })
  return found
}

function allBy(tree, predicate) {
  const out = []
  walk(tree, n => { if (predicate(n)) out.push(n) })
  return out
}

const hasClass = (cls) => (n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)
const tKey = key => key

const boardRow = (over) => ({
  key: over.key, number: over.number, repoKey: over.repoKey, title: over.title,
  iteration: over.iteration ?? null, spaceId: over.spaceId, spaceName: over.spaceName,
  status: over.status ?? 'running', actionable: over.actionable ?? true, ...over,
})

test('pages-ux dictionaries and scoped CSS stay consistent and hive-pages- prefixed', () => {
  const { PANEL_DICTS, PAGES_SCOPED_CSS } = loadFactory()
  const zhKeys = Object.keys(PANEL_DICTS.zh).sort()
  const enKeys = Object.keys(PANEL_DICTS.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries have identical keys')
  const referenced = new Set()
  for (const match of clientSource.matchAll(/t\('((?:pages|inspTargets)[A-Za-z0-9]*)'\)/g)) referenced.add(match[1])
  referenced.add('inspViewTargetHistory')
  for (const key of referenced) {
    assert.ok(key in PANEL_DICTS.zh, 'zh key present: ' + key)
    assert.ok(key in PANEL_DICTS.en, 'en key present: ' + key)
  }
  const lines = PAGES_SCOPED_CSS.split('\n').map(line => line.trim()).filter(Boolean)
  assert.ok(lines.length >= 20, 'scoped stylesheet populated')
  for (const line of lines) {
    if (line.startsWith('@') || line.startsWith('}')) continue
    const selector = line.split('{')[0]
    assert.ok(selector.includes('.hive-pages-'), 'every scoped selector uses hive-pages- prefix: ' + selector.slice(0, 60))
  }
  assert.ok(PAGES_SCOPED_CSS.includes('box-sizing: border-box'), 'input box-sizing guard included')
  assert.ok(/\.hive-pages-decision-actions[^\n]*min-width: 0/.test(PAGES_SCOPED_CSS), 'decision actions min-width override present')
  assert.ok(/\.hive-pages-pending-actions[^\n]*min-width: 0/.test(PAGES_SCOPED_CSS), 'pending actions min-width override present')
})

test('BoardPage unified filter bar, removable chips, handoff form and filtered empty reset work', async () => {
  const { BoardPage, PagesFilterEmpty, runWithStates } = loadFactory()
  const board = {
    rows: [
      boardRow({ key: 'org/a#1', number: 1, repoKey: 'org/a', title: '修复登录跳转', iteration: 'v1', spaceId: 's1', spaceName: '空间一', status: 'running', actionable: true }),
      boardRow({ key: 'org/b#2', number: 2, repoKey: 'org/b', title: '支付回调重试', iteration: 'v2', spaceId: 's2', spaceName: '空间二', status: 'blocked', actionable: false }),
      boardRow({ key: 'org/a#3', number: 3, repoKey: 'org/a', title: '登录态过期提示', spaceId: 's1', spaceName: '空间一', status: 'running', actionable: true }),
    ],
    spaces: [{ id: 's1', name: '空间一' }, { id: 's2', name: '空间二' }],
    metrics: { total: 3 }, supervision: {},
  }
  const handoffCalls = []
  const baseProps = {
    t: tKey, callRemote: async () => ({}), openSession: () => {}, startConsult: () => {},
    discuss: async () => ({ ok: true }), statusStore: { get: () => null },
    handoffUnclaimed: async (spaceId, ref) => { handoffCalls.push([spaceId, ref]); return { ok: true } },
  }
  const makeStates = (over = {}) => {
    const s = [board, null, false, '', '', '', '', false, null, false, undefined, null, 's1', 'org/new#9', false, '', null, null, null]
    Object.assign(s, over)
    return s
  }

  const initialStates = makeStates()
  const initial = runWithStates(initialStates, () => BoardPage(baseProps)).tree
  assert.ok(initial.props.className.includes('hive-pages-board'))
  assert.ok(byId(initial, 'hive-pages-board-search'), 'board search input exists')
  assert.equal(allBy(initial, n => n.type === 'label' && n.props.htmlFor === 'hive-pages-board-search').length, 1, 'board search has accessible label')
  const handoffDetails = allBy(initial, hasClass('hive-pages-details'))[0]
  assert.ok(handoffDetails && handoffDetails.type === 'details', 'handoff form wrapped in details')
  assert.ok(byId(handoffDetails, 'hive-handoff-space') && byId(handoffDetails, 'hive-handoff-ref'), 'handoff inputs stay mounted')
  const handoffFields = allBy(handoffDetails, hasClass('hive-pages-handoff-field'))
  assert.equal(handoffFields.length, 2)
  for (const field of handoffFields) assert.equal(field.props.style?.minWidth, undefined, 'handoff field drops inline minWidth for narrow panels')
  const submitBtn = allBy(handoffDetails, n => n.type === 'button' && textContent(n).includes('handoffUnclaimedSubmit'))[0]
  submitBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(handoffCalls, [['s1', 'org/new#9']], 'handoff submit still invokes handoffUnclaimed')

  const search = byId(initial, 'hive-pages-board-search')
  search.props.onChange({ target: { value: '登录' } })
  assert.equal(initialStates[15], '登录', 'search state updated via input onChange')
  const afterQuery = runWithStates(initialStates, () => BoardPage(baseProps)).tree
  const issueHive = allBy(afterQuery, n => n.props && Array.isArray(n.props.rows) && typeof n.props.onOpen === 'function')[0]
  assert.equal(issueHive.props.rows.length, 2, 'query filters board rows')
  assert.equal(allBy(afterQuery, hasClass('hive-pages-filter-chip')).length, 1, 'active query shown as removable chip')

  byId(afterQuery, 'hive-filter-status').props.onChange({ target: { value: 'blocked' } })
  const noMatch = runWithStates(initialStates, () => BoardPage(baseProps)).tree
  const filterEmpty = allBy(noMatch, n => n.type === PagesFilterEmpty)[0]
  assert.ok(filterEmpty, 'filtered empty renders PagesFilterEmpty instead of blank board')
  filterEmpty.props.onReset()
  for (const idx of [3, 4, 5, 6]) assert.equal(initialStates[idx], '', 'reset clears dropdown filter ' + idx)
  assert.equal(initialStates[7], false)
  assert.equal(initialStates[15], '')
  const afterReset = runWithStates(initialStates, () => BoardPage(baseProps)).tree
  assert.equal(allBy(afterReset, n => n.props && Array.isArray(n.props.rows) && typeof n.props.onOpen === 'function')[0].props.rows.length, 3)

  initialStates[3] = 's1'
  const withSpace = runWithStates(initialStates, () => BoardPage(baseProps)).tree
  allBy(withSpace, hasClass('hive-pages-filter-chip'))[0].props.onClick()
  assert.equal(initialStates[3], '', 'clicking chip clears its own filter dimension')

  const emptyBoard = { ...board, rows: [] }
  const emptyStates = makeStates()
  emptyStates[0] = emptyBoard
  const emptyTree = runWithStates(emptyStates, () => BoardPage(baseProps)).tree
  assert.ok(textContent(emptyTree).includes('emptyBoardHint'), 'unfiltered empty board keeps original guidance hint')
  assert.equal(allBy(emptyTree, n => n.type === PagesFilterEmpty).length, 0, 'no filter empty state without active filters')
})

test('InboxPage search, unread-only, batch expand/collapse signal and TimelineCard effect work', () => {
  const { TimelineCard, InboxPage, runWithStates } = loadFactory()
  const inbox = {
    filters: { all: 2, action: 1, major: 0, delivery: 1, system: 0 },
    timelines: [
      { issueKey: 'org/a#1', number: 1, title: 'Alpha 审批', repoKey: 'org/a', materialUnread: true, unread: true, latestAt: '2026-01-02', entries: [{ id: 'e1', issueKey: 'org/a#1', number: 1, title: '需要审批 Alpha', type: 'approval', lane: 'action', read: false }] },
      { issueKey: 'org/b#2', number: 2, title: 'Beta 交付', repoKey: 'org/b', materialUnread: false, unread: false, latestAt: '2026-01-01', entries: [{ id: 'e2', issueKey: 'org/b#2', number: 2, title: '普通完成 Beta', type: 'done', lane: 'delivery', read: true }] },
    ],
    events: [], pending: [], reminders: [], notifications: [],
    reminderSummary: { delivered: 0, pending: 0, unverified: 0, unavailable: 0, unsupported: 0, total: 0 },
    delivery: { items: [], counts: { awaiting: 0, approved: 0, delivered: 0 } },
  }
  const props = { t: tKey, callRemote: async () => ({}), locateTask: () => {}, openSession: () => {}, discuss: async () => ({ ok: true }), prepareDraft: async () => ({}) }
  const makeStates = () => [inbox, null, false, 'all', null, null, {}, null, null, null, null, {}, null, null, '', false, { expand: null, seq: 0 }]

  const states = makeStates()
  const view = runWithStates(states, () => InboxPage(props)).tree
  assert.ok(view.props.className.includes('hive-pages-inbox'))
  const cardNodes = tree => allBy(tree, n => n.props && n.props.timeline && n.props.onLocate)
  assert.equal(cardNodes(view).length, 2)
  assert.ok(byId(view, 'hive-pages-inbox-search') && byId(view, 'hive-pages-inbox-unread'))

  byId(view, 'hive-pages-inbox-search').props.onChange({ target: { value: 'beta' } })
  assert.equal(states[14], 'beta')
  assert.deepEqual(cardNodes(runWithStates(states, () => InboxPage(props)).tree).map(n => n.props.timeline.issueKey), ['org/b#2'], 'query narrows timelines case-insensitively')

  byId(view, 'hive-pages-inbox-search').props.onChange({ target: { value: '' } })
  byId(view, 'hive-pages-inbox-unread').props.onChange({ target: { checked: true } })
  const unreadView = runWithStates(states, () => InboxPage(props)).tree
  assert.deepEqual(cardNodes(unreadView).map(n => n.props.timeline.issueKey), ['org/a#1'], 'unread-only keeps unread timeline')

  const batchButtons = allBy(unreadView, n => n.type === 'button' && (textContent(n).includes('pagesInboxExpandAll') || textContent(n).includes('pagesInboxCollapseAll') || textContent(n) === 'pagesClearFilters'))
  assert.equal(batchButtons.length, 3)
  batchButtons[0].props.onClick()
  assert.equal(states[16].expand, true)
  assert.equal(states[16].seq, 1)
  batchButtons[1].props.onClick()
  assert.equal(states[16].expand, false)
  assert.equal(states[16].seq, 2)
  batchButtons[2].props.onClick()
  assert.equal(states[14], '')
  assert.equal(states[15], false)
  assert.equal(states[3], 'all', 'clear resets lane back to all')

  const tlStates = []
  const tl = inbox.timelines[0]
  const tcProps = { t: tKey, timeline: tl, entries: tl.entries, onLocate: () => {}, onMarkRead: () => {}, onDecide: () => {}, onRead: () => {}, onDiscuss: () => {}, onOpenSession: () => {} }
  const renderCard = toggleSignal => {
    const view = runWithStates(tlStates, () => TimelineCard({ ...tcProps, toggleSignal }))
    for (const effect of view.effects) effect.fn()
    return allBy(view.tree, n => n.type === 'details')[0].props.open
  }
  assert.equal(renderCard(null), false, 'history starts collapsed')
  assert.equal(renderCard(null), false, 'unread status does not expand history')
  renderCard({ expand: true, seq: 1 })
  assert.equal(renderCard(null), true, 'explicit expand opens history')
  renderCard({ expand: false, seq: 2 })
  assert.equal(renderCard(null), false, 'explicit collapse closes history')
})

test('InspectionHistoryPage target filters, history link, dirty hint and narrow scope classes', () => {
  const { InspectionHistoryPage, PagesFilterEmpty, runWithStates } = loadFactory()
  const snapshot = { available: true, spaces: [], records: [], total: 0, totalRetained: 0, capacity: 50, pageLimit: 20, offset: 0 }
  const targets = { available: true, targets: [
    { issueKey: 'org/r#1', spaceName: '空间A', paused: false, checkable: true, reason: 'ok', status: 'completed' },
    { issueKey: 'org/r#2', spaceName: '空间B', paused: true, checkable: false, reason: 'manual', status: 'failed' },
  ] }
  const makeStates = () => [snapshot, false, null, '', '', '', '', '', 0, 0, null, null, 'idle', null, null, null, targets, false, null, null, null, '', 'all']
  const props = { t: tKey, callRemote: async () => ({}), openSession: () => {}, continueInspection: () => {} }

  const states = makeStates()
  const view = runWithStates(states, () => InspectionHistoryPage(props)).tree
  assert.ok(view.props.className.includes('hive-pages-inspection'))
  const items = tree => allBy(tree, n => n.type === 'li' && n.props['data-target-issue'])
  assert.equal(items(view).length, 2)

  const group = allBy(view, n => n.props?.role === 'group' && n.props['aria-label'] === 'inspTargetsFilterLabel')[0]
  assert.ok(group, 'target status segments group accessible label')
  group.children[2].props.onClick()
  assert.equal(states[22], 'paused')
  assert.deepEqual(items(runWithStates(states, () => InspectionHistoryPage(props)).tree).map(n => n.props['data-target-issue']), ['org/r#2'])

  states[22] = 'all'
  byId(runWithStates(states, () => InspectionHistoryPage(props)).tree, 'hive-pages-target-search').props.onChange({ target: { value: '不存在' } })
  const emptyView = runWithStates(states, () => InspectionHistoryPage(props)).tree
  assert.equal(items(emptyView).length, 0)
  const emptyComp = allBy(emptyView, n => n.type === PagesFilterEmpty)[0]
  assert.ok(emptyComp && emptyComp.props.title === 'inspTargetsNoMatch')
  emptyComp.props.onReset()
  assert.equal(states[21], '')
  assert.equal(states[22], 'all')

  const listView = runWithStates(states, () => InspectionHistoryPage(props)).tree
  const secondItem = items(listView).find(n => n.props['data-target-issue'] === 'org/r#2')
  const historyBtn = allBy(secondItem, n => n.type === 'button' && !n.props['data-target-action'])[0]
  historyBtn.props.onClick()
  assert.equal(states[6], 'org/r#2')
  assert.equal(states[7], 'org/r#2')
  assert.equal(states[8], 0)

  states[6] = 'org/r#3'
  const dirtyView = runWithStates(states, () => InspectionHistoryPage(props)).tree
  assert.equal(allBy(dirtyView, hasClass('hive-pages-dirty-hint')).length, 1, 'unapplied keyword change surfaces hint')
})

test('AutomationPage collapsible long forms stay mounted, filters and empty create actions work', () => {
  const { AutomationPage, PagesFilterEmpty, runWithStates } = loadFactory()
  const snapshot = {
    spaces: [{ id: 's1', name: '空间一' }],
    rules: [
      { id: 't1', title: '晨间检查', message: '检查进度 alpha', kind: 'recurring', intervalMinutes: 60, enabled: true, spaceId: 's1' },
      { id: 't2', title: '暂停提醒', message: 'paused beta', kind: 'once', startAt: '2026-12-30T08:00:00.000Z', enabled: false, spaceId: 's1' },
    ],
    eventRules: [
      { id: 'e1', title: '评论唤醒', message: 'wake msg', eventTypes: ['comment'], enabled: true, deliveryMode: 'wake', spaceId: 's1', targetKind: 'session' },
      { id: 'e2', title: '停用事件', message: 'off', eventTypes: ['all'], enabled: false, deliveryMode: 'notice', spaceId: 's1' },
    ],
    deliveries: [], eventDeliveries: [],
  }
  const makeStates = (snap = snapshot) => [snap, null, null, null, null, '', '', 'once', '2026-12-29T09:00', '60', '', 'reminder', '', 'session', 'manager', '', '', null, null, '', '', ['comment'], '', '', 'notice', '', '', null, '', '', '', false, false, 'all', '', 'all', '']
  const props = { t: tKey, callRemote: async () => ({}) }

  const states = makeStates()
  const view = runWithStates(states, () => AutomationPage(props)).tree
  assert.ok(view.props.className.includes('hive-pages-automation'))
  const formDetails = allBy(view, n => n.type === 'details' && hasClass('hive-pages-form')(n))
  assert.equal(formDetails.length, 2, 'both long forms live in collapsible details')
  for (const det of formDetails) {
    assert.equal(det.props.open, false)
    assert.equal(typeof det.props.onToggle, 'function', 'controlled details syncs user toggle')
    assert.ok(allBy(det, n => n.type === 'form').length >= 1, 'form fields remain mounted when collapsed')
  }
  formDetails[0].props.onToggle({ currentTarget: { open: true } })
  assert.equal(states[31], true, 'event form toggle updates open state')

  const cards = (tree, attr) => allBy(tree, n => n.props && typeof n.props[attr] === 'string')
  byId(view, 'test-id-event-search').props.onChange({ target: { value: '评论' } })
  assert.equal(states[34], '评论')
  assert.deepEqual(cards(runWithStates(states, () => AutomationPage(props)).tree, 'data-hive-event-rule').map(n => n.props['data-hive-event-rule']), ['e1'])

  const segGroup = allBy(view, n => n.props?.role === 'group' && n.props['aria-label'] === 'pagesRuleStatusFilterLabel')[0]
  segGroup.children[2].props.onClick()
  assert.equal(states[33], 'inactive')
  const eventNoMatch = runWithStates(states, () => AutomationPage(props)).tree
  const resetBtnComp = allBy(eventNoMatch, n => n.type === PagesFilterEmpty)[0]
  assert.ok(resetBtnComp, 'no matching event rules renders filter empty reset')
  resetBtnComp.props.onReset()
  assert.equal(states[33], 'all')
  assert.equal(states[34], '')

  byId(view, 'test-id-timed-search').props.onChange({ target: { value: 'beta' } })
  assert.equal(states[36], 'beta')
  const mixed = runWithStates(states, () => AutomationPage(props)).tree
  assert.deepEqual(cards(mixed, 'data-hive-rule').map(n => n.props['data-hive-rule']), ['t2'])
  assert.equal(cards(mixed, 'data-hive-event-rule').length, 2, 'timed rule filter leaves event rules untouched')

  // Edit button on a rule opens the corresponding form details.
  states[36] = ''
  const listView = runWithStates(states, () => AutomationPage(props)).tree
  const firstEventCard = cards(listView, 'data-hive-event-rule').find(n => n.props['data-hive-event-rule'] === 'e1')
  const editBtn = allBy(firstEventCard, n => n.type === 'button' && textContent(n).includes('eventRuleEditAction'))[0]
  editBtn.props.onClick()
  assert.equal(states[18], 'e1')
  assert.equal(states[31], true, 'editing a rule expands its long form')
  assert.equal(states[19], '评论唤醒')

  // Completely empty lists show create CTA that expands the right form.
  const emptyStates = makeStates({ ...snapshot, rules: [], eventRules: [] })
  const emptyTree = runWithStates(emptyStates, () => AutomationPage(props)).tree
  const createBtns = allBy(emptyTree, n => n.type === 'button' && (textContent(n) === 'eventRuleNew' || textContent(n) === 'reminderRuleNew'))
  assert.ok(createBtns.length >= 2, 'empty lists keep create CTAs')
  const emptyEventCta = createBtns.find(n => textContent(n) === 'eventRuleNew')
  emptyEventCta.props.onClick()
  assert.equal(emptyStates[31], true, 'event empty CTA opens event form')
})
