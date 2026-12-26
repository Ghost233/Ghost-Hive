import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')

function loadBannerParts() {
  let registration = null
  let captured = null
  const sandbox = { window: { __ModuleLoader__: { load(reg) { registration = reg } }, __testCapture(value) { captured = value } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ DiagnosisOutageBanner, BoardPage, InboxPage })\n' + anchor)
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) })
  let hookQueue = []
  let hookIndex = 0
  const React = {
    createElement: h, Fragment: 'react.fragment',
    useState(init) {
      const idx = hookIndex++
      const fallback = typeof init === 'function' ? init() : init
      const value = idx < hookQueue.length && hookQueue[idx] !== undefined ? hookQueue[idx] : fallback
      return [value, () => {}]
    },
    useEffect: () => {}, useMemo: fn => fn(), useCallback: fn => fn, useRef: value => ({ current: value }), useId: () => 'test-id',
  }
  const plugin = registration.factory(name => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
  plugin.apply({
    effect: fn => { fn() }, locale: { register: () => {}, bind: () => key => key },
    slots: { inject: (_name, fn) => fn(), register: () => {} }, connection: { rpc: { call: async () => ({ ok: true, value: {} }) } }, get: () => null,
  })
  const runWithStates = (states, fn) => { hookQueue = states.slice(); hookIndex = 0; try { return fn() } finally { hookQueue = []; hookIndex = 0 } }
  return { ...captured, runWithStates }
}

function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) findAll(item, predicate, out); return out }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}
function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return (node.children ?? []).map(textOf).join(' ')
}

test('central Sol outage banner shows reason and affected items even when Qwen4 supervision is online, and never when Sol is available', () => {
  const { DiagnosisOutageBanner, BoardPage, InboxPage, runWithStates } = loadBannerParts()
  const zh = {
    diagOutageTitle: '独立诊断模型不可用（Sol）', diagOutageBody: '待诊断请求与现场已保留并释放名额',
    diagOutageReason: '原因', diagOutageModel: '诊断模型', diagOutageSince: '首次发现', diagOutageAffected: '受影响项',
  }
  const t = key => zh[key] ?? key
  const outage = {
    status: 'unavailable', unavailable: true, reason: 'diagnosis-unavailable', code: 'HTTP_503',
    detail: 'local Sol gateway offline: 503 upstream unavailable', provider: 'sol-local', model: 'sol-diagnosis',
    since: '2026-12-26T02:00:00.000Z', affectedCount: 2, affectedIssueKeys: ['github.com/acme-org/service#71', 'github.com/acme-org/service#72'],
    affected: [
      { issueKey: 'github.com/acme-org/service#71', requestId: 'github.com/acme-org/service#71/diagnosis/1', status: 'awaiting-diagnosis' },
      { issueKey: 'github.com/acme-org/service#72', requestId: 'github.com/acme-org/service#72/diagnosis/1', status: 'awaiting-diagnosis' },
    ],
  }
  const tree = DiagnosisOutageBanner({ t, outage, onOpenIssue: () => {} })
  assert.equal(tree.props.role, 'status')
  assert.equal(tree.props['aria-live'], 'polite')
  assert.equal(tree.props['data-diagnosis-outage'], 'unavailable')
  const renderedText = textOf(tree)
  assert.ok(renderedText.includes('独立诊断模型不可用（Sol）'))
  assert.ok(renderedText.includes('local Sol gateway offline: 503 upstream unavailable'))
  assert.ok(renderedText.includes('sol-local/sol-diagnosis'))
  assert.ok(renderedText.includes('github.com/acme-org/service#71') && renderedText.includes('github.com/acme-org/service#72'))
  assert.equal(findAll(tree, node => node.type === 'button').length, 2)
  const opened = []
  const tree2 = DiagnosisOutageBanner({ t, outage, onOpenIssue: key => opened.push(key) })
  findAll(tree2, node => node.type === 'button').forEach(button => button.props.onClick())
  assert.deepEqual(opened, ['github.com/acme-org/service#71', 'github.com/acme-org/service#72'])

  // Sol available again -> banner disappears (Qwen4 status irrelevant).
  assert.equal(DiagnosisOutageBanner({ t, outage: { status: 'ok', unavailable: false }, onOpenIssue: () => {} }), null)
  assert.equal(DiagnosisOutageBanner({ t, outage: null, onOpenIssue: () => {} }), null)

  // Mounted on BoardPage even when local Qwen4 supervision itself reports online.
  const boardObj = {
    metrics: { spaces: 1, ready: 0, occupied: 0, capacity: 1, todayCompleted: 0 },
    supervision: { status: 'online', label: '在线', diagnosisOutage: outage },
    rows: [], spaces: [],
  }
  const boardTree = runWithStates([boardObj], () => BoardPage({ t, callRemote: async () => ({}), openSession: () => {}, startConsult: () => {}, prepareDraft: () => {} }))
  const boardBanners = findAll(boardTree, node => node.type === DiagnosisOutageBanner)
  assert.equal(boardBanners.length, 1, 'BoardPage renders the central banner')
  assert.equal(DiagnosisOutageBanner(boardBanners[0].props).props['data-diagnosis-outage'], 'unavailable')

  // Mounted on InboxPage as well.
  const inboxObj = {
    filters: { all: 0, action: 0, major: 0, delivery: 0, system: 0 }, events: [], timelines: [], reminders: [],
    supervision: { status: 'online', label: '在线', diagnosisOutage: outage },
  }
  const inboxTree = runWithStates([inboxObj], () => InboxPage({ t, callRemote: async () => ({}), locateTask: () => {}, openSession: () => {}, discuss: () => {}, prepareDraft: () => {} }))
  const inboxBanners = findAll(inboxTree, node => node.type === DiagnosisOutageBanner)
  assert.equal(inboxBanners.length, 1, 'InboxPage renders the same central banner')
  assert.equal(DiagnosisOutageBanner(inboxBanners[0].props).props['data-diagnosis-outage'], 'unavailable')
})
