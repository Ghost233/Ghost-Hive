import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const REPO_KEY = 'github.com/acme-org/user-service'
const MAIN_KEY = REPO_KEY + '#100'
const CHILD_KEY = REPO_KEY + '#101'
const STANDALONE_KEY = REPO_KEY + '#300'

function loadDrawerHarness({ lang = 'zh', callRemote, openSession } = {}) {
  const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')
  const sandbox = { window: { __ModuleLoader__: { load(reg) { sandbox.registration = reg } } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ TaskDetailDrawer, PANEL_DICTS })\n' + anchor)
  let captured = null
  sandbox.window.__testCapture = value => { captured = value }
  vm.runInNewContext(code, sandbox, { filename: clientPath })

  let stateVars = []
  let refVars = []
  let effects = []
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  const dicts = {}

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false
    return true
  }

  function flushEffects() {
    for (let i = 0; i < effects.length; i++) {
      const slot = effects[i]
      if (!slot || !slot.pending) continue
      slot.pending = false
      if (typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined }
      const ret = slot.fn()
      if (typeof ret === 'function') slot.cleanup = ret
    }
  }

  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false),
  })

  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const i = stateIndex++
      if (!(i in stateVars)) stateVars[i] = typeof init === 'function' ? init() : init
      return [stateVars[i], value => { stateVars[i] = typeof value === 'function' ? value(stateVars[i]) : value }]
    },
    useRef(init) {
      const i = refIndex++
      if (!(i in refVars)) refVars[i] = { current: init }
      return refVars[i]
    },
    useEffect(fn, deps) {
      const i = effectIndex++
      const prev = effects[i]
      if (!prev || !depsEqual(prev.deps, deps)) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true }
      }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'test-id',
  }

  const plugin = sandbox.registration.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require ' + name)
  })
  plugin.apply({
    effect: fn => { fn() },
    locale: {
      register: (ns, map) => { dicts[ns] = map },
      bind: ns => key => dicts[ns]?.[lang]?.[key] ?? dicts[ns]?.zh?.[key] ?? key,
    },
    slots: { inject: (_name, fn) => fn(), register: () => {} },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    get: () => null,
  })
  const t = key => captured.PANEL_DICTS?.[lang]?.[key] ?? captured.PANEL_DICTS?.zh?.[key] ?? key
  const { TaskDetailDrawer } = captured

  function render(props) {
    stateIndex = 0
    refIndex = 0
    effectIndex = 0
    const tree = TaskDetailDrawer({
      t,
      callRemote,
      openSession,
      startConsult: () => {},
      closedSections: new Set(),
      onToggleSection: () => {},
      onClose: () => {},
      onOpenIssue: () => {},
      onChanged: () => {},
      ...props,
    })
    flushEffects()
    return tree
  }

  async function settle(props) {
    render(props)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    return render(props)
  }

  return { render, settle, t }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) findNodes(item, pred, out); return out }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) findNodes(child, pred, out)
  return out
}

function allText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(allText).join(' ')
  if (typeof node === 'object') return (node.children ?? []).map(allText).join(' ')
  return ''
}

function baseDetail(overrides = {}) {
  return {
    key: MAIN_KEY,
    repoKey: REPO_KEY,
    number: 100,
    title: '用户登录主单',
    url: 'https://github.com/acme-org/user-service/issues/100',
    issueState: 'OPEN',
    labels: [],
    runtimeState: { issueState: 'OPEN' },
    document: { checklist: null, plan: null },
    requirement: null,
    checklist: null,
    plan: { items: [], truncated: false },
    blockers: { hasEvidence: false, items: [] },
    queue: { manualPriority: 0, ready: false },
    workspace: null,
    delivery: null,
    deliveryEvidence: null,
    participation: null,
    workRecords: [],
    nextSteps: [],
    countBasis: null,
    flow: [],
    collaborators: { live: false, entries: [] },
    parent: null,
    children: [],
    isMainIssueRoot: true,
    coordinationSession: null,
    consult: null,
    ...overrides,
  }
}

test('drawer opens, re-verifies on repeat click, handles switched and archived sessions without using stale cache', async () => {
  const remoteCalls = []
  const openedSessions = []
  let serverDetail = baseDetail()
  let nextChatResult = { sessionId: 'sess-gen-1', rootKey: MAIN_KEY, generation: 1, workspaceId: 'ws-1', created: true, reused: false, guidancePending: false }
  let nextChatError = null

  const harness = loadDrawerHarness({
    callRemote: async (method, args) => {
      remoteCalls.push({ method, args })
      if (method === 'taskDetail') return structuredClone(serverDetail)
      if (method === 'mainIssueChat') {
        if (nextChatError) throw nextChatError
        return nextChatResult
      }
      throw new Error('unexpected remote ' + method)
    },
    openSession: async id => { openedSessions.push(id) },
  })

  const props = { issueKey: MAIN_KEY, open: true, row: { number: 100, title: '用户登录主单', status: 'taken-over' } }
  let tree = await harness.settle(props)
  const findOpenBtn = root => findNodes(root, n => n.type === 'button' && allText(n).includes('打开主单会话'))[0]

  // 1) Legacy main issue (isMainIssueRoot=true, no coordinationSession yet) renders button and opens via Remote.
  let btn = findOpenBtn(tree)
  assert.ok(btn, 'legacy main issue renders open button')
  await btn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(remoteCalls.filter(c => c.method === 'mainIssueChat'))), [{ method: 'mainIssueChat', args: { repoKey: REPO_KEY, number: 100 } }])
  assert.deepEqual(openedSessions, ['sess-gen-1'])

  // 2) Cached session exists on drawer, but second click STILL goes through Remote (never opens cached ID directly).
  serverDetail = baseDetail({
    coordinationSession: { rootKey: MAIN_KEY, sessionId: 'sess-gen-1', generation: 1, status: 'active', workspaceId: 'ws-1' },
  })
  nextChatResult = { sessionId: 'sess-gen-2', rootKey: MAIN_KEY, generation: 2, workspaceId: 'ws-1', created: false, reused: true, guidancePending: false }
  tree = await harness.settle(props)
  btn = findOpenBtn(tree)
  assert.ok(btn)
  await btn.props.onClick()
  assert.equal(remoteCalls.filter(c => c.method === 'mainIssueChat').length, 2, 'must re-verify cached session via Remote')
  assert.deepEqual(openedSessions, ['sess-gen-1', 'sess-gen-2'], 'must navigate to server-verified gen-2 instead of stale cached gen-1')

  // 3) Archived session refuses navigation, shows explicit error + hint, and does not create a replacement.
  serverDetail = baseDetail({
    coordinationSession: { rootKey: MAIN_KEY, sessionId: 'sess-gen-2', generation: 2, status: 'active', workspaceId: 'ws-1' },
  })
  nextChatError = Object.assign(new Error('主单会话已归档（sess-gen-2）。'), { code: 'hive/main-issue-session-archived' })
  tree = await harness.settle(props)
  btn = findOpenBtn(tree)
  await btn.props.onClick()
  tree = harness.render(props)
  assert.deepEqual(openedSessions, ['sess-gen-1', 'sess-gen-2'], 'archived session must not call openSession')
  const txt = allText(tree)
  assert.match(txt, /已归档/)
  assert.match(txt, /不会自动另建会话/)
})

test('drawer surfaces guidancePending clearly, recovers on retry without duplicate creation, hides button on standalone issues, and routes children via rootKey', async () => {
  const remoteCalls = []
  const openedSessions = []
  let serverDetail = baseDetail({
    coordinationSession: { rootKey: MAIN_KEY, sessionId: 'sess-gp-1', generation: 1, status: 'guidance-pending', workspaceId: 'ws-1' },
  })
  let chatResp = { sessionId: 'sess-gp-1', rootKey: MAIN_KEY, generation: 1, workspaceId: 'ws-1', reused: true, created: false, guidancePending: true, guidanceRetried: true }

  const harness = loadDrawerHarness({
    callRemote: async (method, args) => {
      remoteCalls.push({ method, args })
      if (method === 'taskDetail') return structuredClone(serverDetail)
      if (method === 'mainIssueChat') return chatResp
      throw new Error('unexpected remote ' + method)
    },
    openSession: async id => { openedSessions.push(id) },
  })

  // 1) Drawer shows guidancePending banner before click and after still-pending retry.
  const mainProps = { issueKey: MAIN_KEY, open: true, row: { number: 100, title: '主单', status: 'taken-over' } }
  let tree = await harness.settle(mainProps)
  assert.match(allText(tree), /尚未注入成功/)
  const findOpenBtn = root => findNodes(root, n => n.type === 'button' && allText(n).includes('打开主单会话'))[0]
  await findOpenBtn(tree).props.onClick()
  tree = harness.render(mainProps)
  assert.match(allText(tree), /尚未注入成功/)

  // 2) Recovery succeeds on the existing session without creating a new session.
  chatResp = { sessionId: 'sess-gp-1', rootKey: MAIN_KEY, generation: 1, workspaceId: 'ws-1', reused: true, created: false, guidancePending: false, guidanceRetried: true }
  serverDetail = baseDetail({
    coordinationSession: { rootKey: MAIN_KEY, sessionId: 'sess-gp-1', generation: 1, status: 'active', workspaceId: 'ws-1' },
  })
  await findOpenBtn(tree).props.onClick()
  tree = harness.render(mainProps)
  assert.match(allText(tree), /已.*补发职责说明/)
  assert.deepEqual(openedSessions, ['sess-gp-1', 'sess-gp-1'])

  // 3) Ordinary standalone issue (even with plan object!) has NO main-issue-session button.
  serverDetail = baseDetail({
    key: STANDALONE_KEY,
    number: 300,
    title: '普通独立单',
    isMainIssueRoot: false,
    coordinationSession: null,
    plan: { items: [{ key: STANDALONE_KEY, role: 'root', blockers: [] }], truncated: false },
  })
  tree = await harness.settle({ issueKey: STANDALONE_KEY, open: true, row: { number: 300, title: '普通独立单', status: 'taken-over' } })
  assert.equal(findOpenBtn(tree), undefined, 'standalone issue must not show main-issue-session button even if plan is present')

  // 4) Child inheriting coordinationSession routes mainIssueChat through rootKey (#100), not child (#101).
  serverDetail = baseDetail({
    key: CHILD_KEY,
    number: 101,
    title: '登录子单',
    isMainIssueRoot: false,
    parent: { key: MAIN_KEY, number: 100, title: '主单' },
    coordinationSession: { rootKey: MAIN_KEY, sessionId: 'sess-gp-1', generation: 1, status: 'active', workspaceId: 'ws-1', inherited: true },
  })
  tree = await harness.settle({ issueKey: CHILD_KEY, open: true, row: { number: 101, title: '登录子单', status: 'running' } })
  const childBtn = findOpenBtn(tree)
  assert.ok(childBtn, 'child with inherited root session shows button')
  remoteCalls.length = 0
  await childBtn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(remoteCalls.filter(c => c.method === 'mainIssueChat'))), [{ method: 'mainIssueChat', args: { repoKey: REPO_KEY, number: 100 } }])
})
