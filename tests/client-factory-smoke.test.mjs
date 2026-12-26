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
