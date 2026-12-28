import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SPACE_ID = 'sp-mgr-entry'
const OTHER_SPACE_ID = 'sp-mgr-other'
const WS_ID = 'ws-coord'
const OLD_MANAGER_ID = 'session-old-mgr-017'
const NEW_MANAGER_ID = 'session-new-mgr-017'
const OTHER_MANAGER_ID = 'session-other-mgr-017'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function plain(value) { return JSON.parse(JSON.stringify(value)) }

function loadClientHarness({ lang = 'zh' } = {}) {
  const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')
  const sandbox = { window: { __ModuleLoader__: { load(reg) { sandbox.registration = reg } } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ ManagerChat, PANEL_DICTS })\n' + anchor)
  let captured = null
  sandbox.window.__testCapture = value => { captured = value }
  vm.runInNewContext(code, sandbox, { filename: clientPath })

  let stateVars = []
  let refVars = []
  let effects = []
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let registeredMain = null
  const dicts = {}

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false
    return true
  }
  function flushEffects() {
    for (const slot of effects) {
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
      if (!prev || !depsEqual(prev.deps, deps)) effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'test-id',
  }

  const forbiddenEffects = []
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
    slots: {
      inject: (_name, fn) => fn(),
      register: desc => { if (desc?.name === 'main') registeredMain = desc },
    },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    get: key => {
      if (key === 'uiWorkspace') return { startSession: (...args) => { forbiddenEffects.push(['startSession', args]) } }
      if (key === 'sessions') return { using: async (...args) => { forbiddenEffects.push(['sessions.using', args]) } }
      if (key === 'conversation') return { input: { requestDraftInitialization: (...args) => { forbiddenEffects.push(['draft', args]) } } }
      return null
    },
  })

  return {
    captured,
    forbiddenEffects,
    injected: registeredMain.inject(),
    render(props) {
      stateIndex = 0; refIndex = 0; effectIndex = 0
      const tree = captured.ManagerChat(props)
      flushEffects()
      return tree
    },
    reset(props) { stateVars = []; refVars = []; effects = []; return this.render(props) },
    unmount() { for (const slot of effects) if (slot && typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined } },
  }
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
function findButton(tree, label) { return findAll(tree, n => n.type === 'button' && textOf(n).includes(label))[0] }
function makeSpace(managerChat, { id = SPACE_ID, name = '测试空间' } = {}) {
  return {
    id, name, multiRepoMode: true,
    coordinationRepo: { workspaceId: WS_ID }, businessRepos: [],
    ...(managerChat !== undefined ? { managerChat } : {}),
  }
}
function makeRpcError(code, message, details) {
  const err = new Error(message); err.code = code
  if (details !== undefined) err.details = details
  return err
}
function snapshotOf(id, sessionId, model = 'm-test') {
  return { spaces: [makeSpace(sessionId ? { sessionId, model, status: 'idle' } : undefined, { id })] }
}
function statusBoxes(tree) {
  return findAll(tree, n => (n.props?.role === 'alert' || n.props?.role === 'status') && (n.props.className === 'hive-warn-box' || n.props.className === 'hive-error'))
}

test('current manager entry shows prominent badge, exact session ID, and sidebar blank explanation in zh/en', () => {
  for (const [lang, badge, label, hintRe] of [
    ['zh', '现任主管', '会话 ID', /新会话.*切换后隐藏.*同一主管/],
    ['en', 'Current manager', 'Session ID', /New Session.*hide it from the sidebar.*same manager/i],
  ]) {
    const harness = loadClientHarness({ lang })
    const t = harness.injected.t
    let tree = harness.reset({
      t, space: makeSpace({ sessionId: OLD_MANAGER_ID, model: 'model-x', status: 'idle' }),
      callRemote: async () => { throw new Error('unexpected RPC on render') },
      openSession: () => {},
    })
    const card = findAll(tree, n => n.props?.className === 'hive-current-manager')[0]
    assert.ok(card, lang + ': current manager identity block rendered')
    assert.equal(card.props['data-session-id'], OLD_MANAGER_ID)
    assert.ok(textOf(card).includes(badge) && textOf(card).includes(label) && textOf(card).includes(OLD_MANAGER_ID))
    assert.match(textOf(card), hintRe, 'explains blank sidebar title/hiding and returning to same manager')
    const buttons = findAll(tree, n => n.type === 'button')
    assert.ok(textOf(buttons[0]).includes(lang === 'zh' ? '与主管聊天' : 'Chat with manager'))
    assert.ok(buttons[0].props.className.includes('hive-btn-primary'), 'chat with manager stays primary action')

    tree = harness.render({ t, space: makeSpace(undefined), callRemote: async () => ({}), openSession: () => {} })
    assert.equal(findAll(tree, n => n.props?.className === 'hive-current-manager').length, 0)
    assert.ok(textOf(tree).includes(lang === 'zh' ? '首次打开将创建专属会话' : 'First click creates a dedicated chat'))
    assert.deepEqual(harness.forbiddenEffects, [])
  }
})

test('chat with manager returns to the exact same bound manager and never auto-sends or creates', async () => {
  const opened = []
  const calls = []
  const harness = loadClientHarness()
  const t = harness.injected.t
  const callRemote = async method => { calls.push(method); return { sessionId: OLD_MANAGER_ID } }
  let props = { t, space: makeSpace(undefined), callRemote, openSession: id => opened.push(id) }
  let tree = harness.reset(props)
  await findButton(tree, '与主管聊天').props.onClick()
  assert.deepEqual(opened, [OLD_MANAGER_ID])
  props = { ...props, space: makeSpace({ sessionId: OLD_MANAGER_ID }) }
  tree = harness.render(props)
  await findButton(tree, '与主管聊天').props.onClick()
  assert.deepEqual(opened, [OLD_MANAGER_ID, OLD_MANAGER_ID])
  assert.deepEqual(calls, ['managerChat', 'managerChat'], 'never calls newManagerChat or repeats requests')
  assert.deepEqual(harness.forbiddenEffects, [], 'never drafts or sends messages')
})

test('managerChat 502 / network code reconciles once via refresh() and asks user to re-verify without auto-open', async () => {
  const transportCases = [
    new Error('transport failure for /api/hive/managerChat: HTTP 502'),
    new Error('502 Bad Gateway'),
    Object.assign(new TypeError('socket closed'), { code: 'ECONNRESET' }),
  ]
  for (const transportErr of transportCases) {
    const opened = []
    const remoteCalls = []
    let refreshCalls = 0
    let chatAttempts = 0
    const harness = loadClientHarness()
    const t = harness.injected.t
    const callRemote = async (method, args) => {
      remoteCalls.push({ method, args })
      if (method === 'managerChat') { chatAttempts++; throw transportErr }
      throw new Error('refresh() must be reused instead of second snapshot RPC: ' + method)
    }
    const refresh = async () => { refreshCalls++; return snapshotOf(SPACE_ID, OLD_MANAGER_ID) }
    const props = { t, space: makeSpace({ sessionId: OTHER_MANAGER_ID }), callRemote, refresh, openSession: id => opened.push(id) }
    let tree = harness.reset(props)
    await findButton(tree, '与主管聊天').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [], 'never auto-opens session from snapshot identity')
    assert.deepEqual(remoteCalls.map(c => c.method), ['managerChat'], 'only one managerChat call, no direct snapshot double-read')
    assert.equal(refreshCalls, 1, 'reuses single refresh() snapshot read')
    const boxes = statusBoxes(tree)
    assert.equal(boxes.length, 1)
    assert.ok(textOf(boxes[0]).includes(OLD_MANAGER_ID), 'shows reconciled manager ID for user to verify')
    assert.match(textOf(boxes[0]), /与主管聊天|Chat with manager/)
    assert.equal(findButton(tree, '打开新主管对话'), undefined, 'no direct-open button bypassing managerChat check')

  }
})

test('managerChat 502 when snapshot manager is archived never bypasses archive guard on re-verify', async () => {
  const opened = []
  const unarchived = []
  const harness = loadClientHarness()
  const t = harness.injected.t
  let attempt = 0
  const callRemote = async method => {
    if (method === 'managerChat') {
      attempt++
      if (attempt === 1) throw new Error('502 Bad Gateway')
      throw makeRpcError('hive/manager-archived', '主管已归档', { sessionId: OLD_MANAGER_ID, workspaceId: WS_ID })
    }
    throw new Error('unexpected RPC ' + method)
  }
  const props = {
    t, space: makeSpace({ sessionId: OLD_MANAGER_ID }), callRemote,
    refresh: async () => snapshotOf(SPACE_ID, OLD_MANAGER_ID), // snapshot still contains archived manager
    openSession: id => opened.push(id),
    unarchiveSession: async id => { unarchived.push(id) },
  }
  let tree = harness.reset(props)
  await findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(props)
  assert.deepEqual(opened, [], 'archived manager from snapshot is never auto-opened')
  assert.deepEqual(unarchived, [], 'never auto-unarchives')

  await findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(props)
  assert.deepEqual(opened, [], 're-verify goes through server managerChat which blocks archived manager')
  assert.deepEqual(unarchived, [])
  assert.ok(findButton(tree, '取消归档并打开原主管'), 'surfaces explicit unarchive action only after server check')
})

test('managerChat 502 with failed refresh() never reports success or opens sessions', async () => {
  const methods = []
  const opened = []
  const harness = loadClientHarness()
  let refreshed = 0
  const props = {
    t: harness.injected.t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async method => { methods.push(method); throw new Error('HTTP 502') },
    refresh: async () => { refreshed++; throw new Error('snapshot down') },
    openSession: id => opened.push(id),
  }
  let tree = harness.reset(props)
  await findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(props)
  assert.deepEqual(methods, ['managerChat'])
  assert.equal(refreshed, 1, 'no duplicate snapshot read after failed refresh')
  assert.deepEqual(opened, [])
  const alert = findAll(tree, n => n.props?.role === 'alert')[0]
  assert.ok(alert && /HTTP 502/.test(textOf(alert)) && /未重复创建/.test(textOf(alert)))
})

test('newManagerChat 502 with reconciled changed binding warns once and never opens without Chat with manager check', async () => {
  for (const [lang, startLabel, confirmLabel, chatLabel] of [
    ['zh', '发起新的主管对话', '确认发起', '与主管聊天'],
    ['en', 'Start new manager chat', 'Confirm new chat', 'Chat with manager'],
  ]) {
    const remoteCalls = []
    const opened = []
    const harness = loadClientHarness({ lang })
    const t = harness.injected.t
    let refreshCalls = 0
    const props = {
      t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async (method, args) => {
        remoteCalls.push({ method, args })
        if (method === 'newManagerChat') throw new Error('502 Bad Gateway')
        if (method === 'managerChat') return { sessionId: NEW_MANAGER_ID }
        throw new Error('unexpected ' + method)
      },
      refresh: async () => { refreshCalls++; return snapshotOf(SPACE_ID, NEW_MANAGER_ID) },
      openSession: async id => { opened.push(id) },
    }
    let tree = harness.reset(props)
    findButton(tree, startLabel).props.onClick()
    tree = harness.render(props)
    await findButton(tree, confirmLabel).props.onClick()
    tree = harness.render(props)

    assert.deepEqual(plain(remoteCalls.map(r => r.args)), [{ spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID }])
    assert.deepEqual(remoteCalls.map(r => r.method), ['newManagerChat'], lang + ': single create attempt, refresh() reused')
    assert.equal(refreshCalls, 1)
    assert.deepEqual(opened, [], lang + ': never auto-opens after 502')
    const boxes = statusBoxes(tree)
    assert.equal(boxes.length, 1)
    assert.equal(boxes[0].props.role, 'status', 'warn status, never error or plain success')
    const msg = textOf(boxes[0])
    assert.ok(msg.includes(NEW_MANAGER_ID) && msg.includes(OLD_MANAGER_ID) && msg.includes('HTTP 502'))
    assert.ok(!msg.includes(t('newManagerChatCreated').replace('{id}', NEW_MANAGER_ID)), 'never misreports clean success')
    assert.equal(findButton(tree, t('openNewManagerChat')), undefined, 'no direct open button from snapshot')

    // User returns to verified Chat with manager -> server resolves current manager and opens exact ID.
    await findButton(tree, chatLabel).props.onClick()
    assert.deepEqual(opened, [NEW_MANAGER_ID])
    assert.deepEqual(remoteCalls.map(r => r.method), ['newManagerChat', 'managerChat'])
    assert.deepEqual(harness.forbiddenEffects, [])
  }
})

test('newManagerChat network code / unchanged binding / failed refresh never falsely succeeds or repeats create', async () => {
  // 1. Unchanged binding after network code error
  {
    const methods = []
    const opened = []
    const harness = loadClientHarness()
    const props = {
      t: harness.injected.t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async method => {
        methods.push(method)
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      },
      refresh: async () => snapshotOf(SPACE_ID, OLD_MANAGER_ID),
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(methods, ['newManagerChat'])
    assert.deepEqual(opened, [])
    assert.equal(findButton(tree, '确认发起'), undefined)
    const alert = findAll(tree, n => n.props?.role === 'alert')[0]
    assert.ok(alert)
    assert.match(textOf(alert), /网络异常/)
    assert.ok(textOf(alert).includes(OLD_MANAGER_ID))
    assert.match(textOf(alert), /不会自动重复创建/)
  }
  // 2. Numeric code 502 on first-create space, still unbound in refreshed snapshot
  {
    const methods = []
    const harness = loadClientHarness()
    const props = {
      t: harness.injected.t, space: makeSpace(undefined),
      callRemote: async method => { methods.push(method); throw Object.assign(new Error('Bad Gateway'), { code: 502 }) },
      refresh: async () => ({ spaces: [makeSpace(undefined)] }),
      openSession: () => { throw new Error('must not open') },
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(methods, ['newManagerChat'])
    assert.match(textOf(tree), /HTTP 502/)
    assert.match(textOf(tree), /此前未绑定主管/)
  }
  // 3. Failed refresh() -> unconfirmed alert, zero auto-create/open
  {
    const methods = []
    const opened = []
    const harness = loadClientHarness()
    const props = {
      t: harness.injected.t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async method => { methods.push(method); throw new Error('503 Service Unavailable') },
      refresh: async () => { throw new Error('network offline') },
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(methods, ['newManagerChat'])
    assert.deepEqual(opened, [])
    const alert = findAll(tree, n => n.props?.role === 'alert')[0]
    assert.ok(alert)
    assert.match(textOf(alert), /HTTP 503/)
    assert.match(textOf(alert), /无法确认是否已创建/)
    assert.match(textOf(alert), /请勿立即重复创建/)
    assert.ok(!textOf(tree).includes('已发起新的主管对话'))
    assert.deepEqual(harness.forbiddenEffects, [])
  }
})

test('expired/stale expectedSessionId conflict refreshes once and never reconciles into opening another session', async () => {
  const methods = []
  const opened = []
  let refreshed = 0
  const harness = loadClientHarness()
  const props = {
    t: harness.injected.t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async method => {
      methods.push(method)
      throw makeRpcError('hive/manager-changed', '主管会话已变更，请刷新后重试。', { expectedSessionId: OLD_MANAGER_ID, currentSessionId: OTHER_MANAGER_ID })
    },
    refresh: async () => { refreshed++; return snapshotOf(SPACE_ID, OTHER_MANAGER_ID) },
    openSession: id => opened.push(id),
  }
  let tree = harness.reset(props)
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(props)
  await findButton(tree, '确认发起').props.onClick()
  tree = harness.render(props)
  assert.deepEqual(methods, ['newManagerChat'])
  assert.equal(refreshed, 1)
  assert.deepEqual(opened, [], 'never opens currentSessionId from conflict error details')
  assert.ok(textOf(tree).includes('主管会话已变更'))
  assert.deepEqual(harness.forbiddenEffects, [])
})

test('stale reconciliation response after space switch never refreshes or mutates new space', async () => {
  const snapDeferred = createDeferred()
  const harness = loadClientHarness()
  let refreshSettled = 0
  const props1 = {
    t: harness.injected.t, space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async method => { if (method === 'newManagerChat') throw new Error('HTTP 502'); return {} },
    refresh: async () => { await snapDeferred.promise; refreshSettled++; return snapshotOf(SPACE_ID, NEW_MANAGER_ID) },
    openSession: () => { throw new Error('must not open') },
  }
  let tree = harness.reset(props1)
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(props1)
  const pending = findButton(tree, '确认发起').props.onClick()
  await new Promise(r => setTimeout(r, 0))

  const props2 = { ...props1, space: makeSpace({ sessionId: OTHER_MANAGER_ID }, { id: OTHER_SPACE_ID, name: '另一空间' }) }
  tree = harness.render(props2)
  snapDeferred.resolve(true)
  await pending
  tree = harness.render(props2)
  assert.equal(refreshSettled, 1)
  assert.equal(statusBoxes(tree).length, 0, 'no stale feedback leaked into other space')
  assert.deepEqual(harness.forbiddenEffects, [])
})

test('ManagerChat source contains no message-send, draft, or startSession paths and i18n keys match zh/en', () => {
  const wd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const src = fs.readFileSync(path.join(wd, 'plugin/dsh-ghost-hive/client.js'), 'utf8')
  const start = src.indexOf('    function ManagerChat(')
  const end = src.indexOf('\n    function ', start + 10)
  assert.ok(start > 0 && end > start)
  const body = src.slice(start, end)
  for (const banned of ['requestDraftInitialization', 'startSession(', 'appendDraft', '.prompt(']) {
    assert.ok(!body.includes(banned), 'ManagerChat must not contain ' + banned)
  }
  const harness = loadClientHarness()
  for (const key of [
    'currentManagerBadge', 'currentManagerBindingNote', 'currentManagerIdLabel', 'currentManagerHint',
    'managerChatNoSession', 'managerChatReconciledVerify', 'managerChatReconciledFailed',
    'noPreviousManager', 'networkErrorLabel', 'newManagerChatReconcileChanged', 'newManagerChatReconcileUnchanged', 'newManagerChatReconcileFailed',
  ]) {
    assert.ok(harness.captured.PANEL_DICTS.zh[key], 'zh has ' + key)
    assert.ok(harness.captured.PANEL_DICTS.en[key], 'en has ' + key)
  }
})
