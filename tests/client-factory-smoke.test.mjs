import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildTaskDetail } from '../plugin/dsh-ghost-hive/lib/task-detail.js'

const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')

function loadClientFactory() {
  execFileSync(process.execPath, ['--check', clientPath], { stdio: 'pipe' })
  let registration = null
  let captured = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(reg) { registration = reg } },
      __testCapture(value) { captured = value },
    },
  }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ TaskDetailDrawer, HivePanel, IssueHive, InspectionHistoryPage })\n' + anchor)
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  assert.ok(registration && registration.id === 'dsh-ghost-hive' && typeof registration.factory === 'function', 'ModuleLoader.load registered dsh-ghost-hive factory')

  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) })
  let hookQueue = []
  let hookIndex = 0
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const idx = hookIndex++
      const fallback = typeof init === 'function' ? init() : init
      const value = idx < hookQueue.length && hookQueue[idx] !== undefined ? hookQueue[idx] : fallback
      return [value, () => {}]
    },
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useId: () => 'test-id',
  }
  const plugin = registration.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected client require: ' + name)
  })
  assert.ok(plugin && typeof plugin.apply === 'function', 'factory returns plugin apply')
  const registered = []
  plugin.apply({
    effect: fn => { fn() },
    locale: { register: () => {}, bind: () => key => String(key) },
    slots: { inject: (_name, fn) => fn(), register: (desc, component) => { registered.push({ desc, component }) } },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    get: () => null,
  })
  const mainReg = registered.find(item => item.desc?.key === 'ghost-hive' || item.desc?.name === 'main')
  assert.ok(mainReg && typeof mainReg.component === 'function', 'apply registered main panel component')
  const runWithStates = (states, fn) => {
    const prevQueue = hookQueue, prevIndex = hookIndex
    hookQueue = states.slice(); hookIndex = 0
    try { return fn() } finally { hookQueue = prevQueue; hookIndex = prevIndex }
  }
  return { ...captured, runWithStates }
}

function allStrings(node, out = []) {
  if (node == null || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const item of node) allStrings(item, out); return out }
  if (typeof node === 'object') {
    if (node.props) {
      allStrings(node.props, out)
      allStrings(node.children, out)
      return out
    }
    for (const value of Object.values(node)) if (typeof value !== 'function') allStrings(value, out)
  }
  return out
}

test('honeycomb follows filtered issues, animates only running rows and opens by full key', () => {
  const { IssueHive, runWithStates } = loadClientFactory()
  const rows = ['running', 'blocked'].map((status, i) => ({ key: `org/r${i}#1`, repoKey: `org/r${i}`, number: 1, status, title: status }))
  let opened
  const render = (items, still) => runWithStates([still], () => IssueHive({ t: k => k, rows: items, onOpen: key => { opened = key } }))
  const view = render(rows, true)
  assert.equal(view.props['data-still'], true)
  const cells = view.children[1].children
  assert.equal(cells.length, 2)
  assert.deepEqual(cells.map(cell => cell.children.some(child => child.type === 'svg')), [true, false])
  cells[1].props.onClick()
  assert.equal(opened, 'org/r1#1')
  assert.equal(render(rows.slice(1), false).children[1].children.length, 1)
  assert.ok(allStrings(render([], false)).includes('swarmEmpty'))
})

test('client.js passes node --check, registers factory, applies slots and renders drawer delivery evidence without Chrome', () => {
  const { TaskDetailDrawer, HivePanel, runWithStates } = loadClientFactory()
  const t = key => key
  const panelTree = runWithStates([], () => HivePanel({ t, callRemote: async () => ({}), openSession: () => {}, startConsult: () => {}, prepareDraft: () => {} }))
  assert.ok(panelTree && typeof panelTree === 'object', 'HivePanel renders initial element tree without throwing')

  const rec103 = { spaceId: 'sp1', repoKey: 'github.com/acme-org/alpha', number: 103, parentKey: 'github.com/acme-org/alpha#100', title: '103', url: 'u', issueState: 'CLOSED' }
  const stores = {
    executionPrs: [{ id: 'epr-103', spaceId: 'sp1', issueKey: rec103.repoKey + '#' + rec103.number, status: 'created', branch: 'issue/103', candidateCommit: '3'.repeat(40), reviewId: 'rv-103', verification: { number: 1003, headSha: '3'.repeat(40) } }],
    reviews: [{ id: 'rv-103', spaceId: 'sp1', issueKey: rec103.repoKey + '#' + rec103.number, status: 'passed', currentCandidate: { commit: '3'.repeat(40) }, rounds: [{ round: 1, verdict: 'pass', candidateCommit: '3'.repeat(40), tests: [{ command: 'grep -q x module.js', exitCode: 0, summary: 'ok' }] }] }],
    integrationMerges: [{ id: 'im-103', spaceId: 'sp1', issueKey: rec103.repoKey + '#' + rec103.number, status: 'merged', executionPrId: 'epr-103', reviewId: 'rv-103', candidateCommit: '3'.repeat(40), merge: { commit: 'b28c48b626c8ee037533769f51416a464829ac0e' } }],
    finalCandidates: [{ id: 'fc-a', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: rec103.repoKey, status: 'prepared', headCommit: 'b28c48b626c8ee037533769f51416a464829ac0e', pr: { number: 1004, url: 'u' }, sources: [{ issueKey: rec103.repoKey + '#' + rec103.number, candidateCommit: '3'.repeat(40) }] }],
    mainDeliveries: [{ id: 'md-a', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: rec103.repoKey, status: 'delivered', approval: { candidateCommit: 'b28c48b626c8ee037533769f51416a464829ac0e', targetBranch: 'dev' }, delivery: { headBefore: 'd'.repeat(40), headAfter: 'e'.repeat(40) } }],
  }
  const detail = buildTaskDetail({ spaces: [], record: rec103, intakes: [rec103], executions: [], ...stores })
  const renderDrawer = detailArg => runWithStates([detailArg, null, ''], () => TaskDetailDrawer({
    t, callRemote: async () => detailArg, openSession: () => {}, startConsult: () => {}, issueKey: 'github.com/acme-org/alpha#103',
    row: { key: 'github.com/acme-org/alpha#103' }, open: true, closedSections: new Set(), onToggleSection: () => {}, onClose: () => {}, onOpenIssue: () => {},
  }))
  const textJoined = allStrings(renderDrawer(detail)).join(' | ')
  assert.ok(textJoined.includes('执行 PR #1003 · created'), 'drawer renders execution PR line')
  assert.ok(textJoined.includes('finalPrLabel') && textJoined.includes('#1004 · prepared'), 'drawer renders final PR evidence row')
  assert.ok(textJoined.includes('integrationLabel') && textJoined.includes('b28c48b626c8ee037533769f51416a464829ac0e'), 'drawer renders integration merge commit row')
  assert.ok(textJoined.includes('mainDeliveryLabel') && textJoined.includes('delivered'), 'drawer renders main delivery row')
  assert.ok(textJoined.includes('deliveryHintConnected'), 'drawer uses connected hint when delivery review evidence present')
  assert.ok(!textJoined.includes('[object Object]'), 'drawer never renders [object Object]')

  const rec105 = { spaceId: 'sp1', repoKey: 'github.com/acme-org/alpha', number: 105, parentKey: 'github.com/acme-org/alpha#100', title: '105', url: 'u', issueState: 'OPEN' }
  const failingDetail = buildTaskDetail({
    spaces: [], record: rec105, intakes: [rec105], executions: [],
    executionPrs: [{ id: 'epr-105', spaceId: 'sp1', issueKey: rec105.repoKey + '#105', status: 'created', candidateCommit: '1'.repeat(40), reviewId: 'rv-105', verification: { number: 1088, headSha: '1'.repeat(40) } }],
    reviews: [{ id: 'rv-105', spaceId: 'sp1', issueKey: rec105.repoKey + '#105', status: 'changes-requested', currentCandidate: { commit: '1'.repeat(40) }, rounds: [{ round: 1, verdict: 'request-changes', candidateCommit: '1'.repeat(40), tests: [{ command: 'node --test', exitCode: 1, summary: 'fail' }] }] }],
  })
  const failJoined = allStrings(renderDrawer(failingDetail)).join(' | ')
  assert.ok(failJoined.includes('测试未全通过') && failJoined.includes('request-changes'), 'drawer renders failed test ratio and real verdict')
  assert.ok(!failJoined.includes('审查通过'), 'drawer never renders 审查通过 for non-pass review')
  assert.ok(!failJoined.includes('#1004 · prepared'), 'unmerged child never claims main final PR')
})
test('InspectionHistoryPage renders retained cross-space rows, filters and raw-history actions without Chrome', () => {
  const { InspectionHistoryPage, runWithStates } = loadClientFactory()
  const t = key => key
  const snapshot = {
    available: true, capacity: 1000, total: 2, totalRetained: 2, pageLimit: 20, offset: 0,
    spaces: [{ id: 'space-a', name: '工作', retained: 1000, evicted: 1, capacity: 1000 }, { id: 'space-b', name: '个人', retained: 500, evicted: 0, capacity: 1000 }],
    records: [
      { id: 'inspection-102', seq: 102, at: '2026-12-21T12:00:00.000Z', spaceId: 'space-a', spaceName: '工作', issueKey: 'github.com/acme-org/alpha#22', role: 'executor', status: 'online', verdict: 'aligned', reason: null, advice: 'aligned advice', error: null, findings: [], sessionId: 'supervisor-a' },
      { id: 'inspection-101', seq: 101, at: '2026-12-21T11:00:00.000Z', spaceId: 'space-b', spaceName: '个人', issueKey: 'github.com/acme-org/beta#33', role: 'review', status: 'unavailable', verdict: 'unavailable', reason: 'supervisor-turn-timeout', advice: null, error: { code: 'timeout', message: 'timed out' }, findings: [], sessionId: 'supervisor-b' },
    ],
  }
  const states = [snapshot, false, null, '', '', '', '', '', 0, 0, null, null, 'idle', null, null, null]
  const tree = runWithStates(states, () => InspectionHistoryPage({ t, callRemote: async () => snapshot, openSession: () => {}, continueInspection: async () => ({ ok: true }) }))
  const text = allStrings(tree).join(' | ')
  assert.ok(text.includes('inspTitle'), 'title renders')
  assert.ok(text.includes('工作') && text.includes('个人'), 'both space summaries render')
  assert.ok(text.includes('1000 / 1000') && text.includes('500 / 1000'), 'retained and capacity per space render')
  assert.ok(text.includes('github.com/acme-org/alpha#22') && text.includes('github.com/acme-org/beta#33'), 'records from both spaces render')
  assert.ok(text.includes('inspOpenRaw') && text.includes('inspApply') && text.includes('inspReset'), 'raw-history and filter actions render')
  assert.ok(text.includes('inspColTime') && text.includes('inspColSpace') && text.includes('inspColResult'), 'semantic table headers render')
  assert.ok(!text.includes('[object Object]'), 'no object formatting leaks')
  assert.ok(!allStrings(tree).includes('undefined'), 'no undefined leak')
})

test('InspectionHistoryPage renders per-target patrol controls and wires pause, resume and immediate check', async () => {
  const { InspectionHistoryPage, runWithStates } = loadClientFactory()
  const t = key => key
  const snapshot = { available: true, capacity: 1000, total: 0, totalRetained: 0, pageLimit: 20, offset: 0, spaces: [{ id: 'space-a', name: '工作', retained: 0, evicted: 0, capacity: 1000 }], records: [] }
  const targetA = { issueKey: 'github.com/acme-org/alpha#22', role: 'executor', spaceId: 'space-a', spaceName: '工作', paused: false, enabled: true, checkable: true, inFlight: false, state: 'active', reason: null, status: 'online' }
  const targetB = { issueKey: 'github.com/acme-org/beta#33', role: 'executor', spaceId: 'space-a', spaceName: '工作', paused: true, enabled: false, checkable: false, inFlight: false, state: 'paused', reason: 'paused', status: 'disabled' }
  const controls = { available: true, settings: { enabled: true, overallPaused: false, concurrency: 1, intervalMs: 300000 }, targets: [targetA, targetB] }
  const calls = []
  const callRemote = async (method, args) => {
    calls.push({ method, args })
    if (method === 'inspectionSetTargetPaused') {
      const target = controls.targets.find(item => item.issueKey === args.input.issueKey)
      return { ok: true, target: { ...target, paused: args.input.paused, enabled: !args.input.paused, checkable: !args.input.paused, state: args.input.paused ? 'paused' : 'active' } }
    }
    if (method === 'inspectionCheckNow') return { ok: true, started: true, checked: { issueKey: args.input.issueKey, status: 'online' }, skipped: null, target: targetA }
    return snapshot
  }
  const states = [snapshot, false, null, '', '', '', '', '', 0, 0, null, null, 'idle', null, null, null, controls, false, null, null, null]
  const tree = runWithStates(states, () => InspectionHistoryPage({ t, callRemote, openSession: () => {}, continueInspection: async () => ({ ok: true }) }))
  const text = allStrings(tree).join(' | ')
  assert.ok(text.includes('inspTargetsTitle') && text.includes('inspTargetsHint'), 'target control heading and explanation render')
  assert.ok(text.includes('github.com/acme-org/alpha#22') && text.includes('github.com/acme-org/beta#33'), 'both managed targets render')
  assert.ok(text.includes('inspTargetActiveLabel') && text.includes('inspTargetPausedLabel'), 'per-target patrol states render')
  assert.ok(text.includes('inspPause') && text.includes('inspResume') && text.includes('inspCheckNow'), 'pause, resume and immediate actions render')
  assert.ok(!text.includes('[object Object]') && !allStrings(tree).includes('undefined'), 'no object or undefined leaks')
  const buttons = []
  const walk = node => {
    if (node == null || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node.props && node.props['data-target-action']) buttons.push(node)
    if (node.children) walk(node.children)
  }
  walk(tree)
  assert.equal(buttons.length, 4, 'two actions per target')
  const rowOf = issueKey => {
    let found = null
    const visit = node => {
      if (found || node == null || typeof node !== 'object') return
      if (Array.isArray(node)) { for (const item of node) visit(item); return }
      if (node.props && node.props['data-target-issue'] === issueKey) { found = node; return }
      if (node.children) visit(node.children)
    }
    visit(tree)
    return found
  }
  const activeRow = rowOf(targetA.issueKey)
  const pausedRow = rowOf(targetB.issueKey)
  assert.ok(activeRow && pausedRow, 'target rows carry their issue key')
  const activeControls = []
  const pausedControls = []
  const controlWalk = (node, out) => { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { for (const item of node) controlWalk(item, out); return } if (node.props?.['data-target-action']) out.push(node); if (node.children) controlWalk(node.children, out) }
  controlWalk(activeRow, activeControls)
  controlWalk(pausedRow, pausedControls)
  const activeToggle = activeControls.find(button => button.props['data-target-action'] === 'toggle')
  const activeCheck = activeControls.find(button => button.props['data-target-action'] === 'check-now')
  const pausedToggle = pausedControls.find(button => button.props['data-target-action'] === 'toggle')
  const pausedCheck = pausedControls.find(button => button.props['data-target-action'] === 'check-now')
  assert.equal(activeToggle.children.includes('inspPause'), true)
  assert.equal(activeToggle.props['data-issue-key'], targetA.issueKey)
  assert.equal(pausedToggle.children.includes('inspResume'), true)
  assert.equal(pausedToggle.props['data-issue-key'], targetB.issueKey)
  assert.equal(activeCheck.props.disabled, false)
  assert.equal(pausedCheck.props.disabled, true, 'immediate check is disabled while that target is paused')
  await activeToggle.props.onClick()
  await pausedToggle.props.onClick()
  await activeCheck.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(call => call.method === 'inspectionSetTargetPaused').map(call => call.args.input))), [
    { issueKey: targetA.issueKey, paused: true },
    { issueKey: targetB.issueKey, paused: false },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(call => call.method === 'inspectionCheckNow').map(call => call.args.input))), [{ issueKey: targetA.issueKey }])
})

test('InspectionHistoryPage exposes per-target pause, resume and immediate check controls', () => {
  const { InspectionHistoryPage, runWithStates } = loadClientFactory()
  const t = key => key
  const snapshot = {
    available: true, capacity: 1000, total: 0, totalRetained: 0, pageLimit: 20, offset: 0, spaces: [], records: [],
  }
  const controls = {
    available: true,
    targets: [
      { issueKey: 'github.com/acme-org/alpha#22', spaceId: 'space-a', spaceName: '工作', role: 'executor', title: 'Alpha', paused: false, enabled: true, inFlight: false, checkable: true, state: 'active', status: 'online', lastCheckedAt: null, nextDueAt: null },
      { issueKey: 'github.com/acme-org/beta#33', spaceId: 'space-b', spaceName: '个人', role: 'review', title: 'Beta', paused: true, enabled: false, inFlight: false, checkable: false, state: 'paused', status: 'disabled', lastCheckedAt: null, nextDueAt: null },
    ],
  }
  const calls = []
  const callRemote = async (name, payload) => {
    calls.push({ name, payload })
    if (name === 'inspectionTargets') return controls
    return snapshot
  }
  const states = [snapshot, false, null, '', '', '', '', '', 0, 0, null, null, 'idle', null, null, null, controls, null, null]
  const tree = runWithStates(states, () => InspectionHistoryPage({ t, callRemote, openSession: () => {}, continueInspection: async () => ({ ok: true }) }))
  const text = allStrings(tree).join(' | ')
  assert.ok(text.includes('inspTargetsTitle'), 'target control section renders')
  assert.ok(text.includes('github.com/acme-org/alpha#22') && text.includes('github.com/acme-org/beta#33'), 'both managed targets render')
  assert.ok(text.includes('inspPause') && text.includes('inspResume'), 'pause and resume controls render for the matching states')
  assert.ok(text.includes('inspCheckNow'), 'immediate check control renders')
  assert.ok(!text.includes('[object Object]'), 'no object formatting leaks')
  const findButtons = (node, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const item of node) findButtons(item, out); return out }
    if (node.type === 'button') out.push(node)
    if (node.children) findButtons(node.children, out)
    return out
  }
  const buttons = findButtons(tree)
  const inspectAlpha = buttons.find(button => allStrings(button).includes('inspCheckNow') && button.props['data-issue-key'] === 'github.com/acme-org/alpha#22')
  assert.ok(inspectAlpha, 'immediate check button is bound to its target key')
  inspectAlpha.props.onClick()
  assert.ok(calls.some(call => call.name === 'inspectionCheckNow' && call.payload?.input?.issueKey === 'github.com/acme-org/alpha#22'), 'clicking immediate check calls the bound target endpoint')
  const resumeBeta = buttons.find(button => allStrings(button).includes('inspResume') && button.props['data-issue-key'] === 'github.com/acme-org/beta#33')
  assert.ok(resumeBeta, 'resume button is bound to its target key')
  resumeBeta.props.onClick()
  assert.ok(calls.some(call => call.name === 'inspectionSetTargetPaused' && call.payload?.input?.issueKey === 'github.com/acme-org/beta#33' && call.payload?.input?.paused === false), 'clicking resume calls the pause endpoint with paused=false')
})
