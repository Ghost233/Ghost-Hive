import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SPACE_ID = 'sp-new-mgr'
const OTHER_SPACE_ID = 'sp-other'
const WS_ID = 'ws-coord'
const OLD_MANAGER_ID = 'session-old-mgr'
const NEW_MANAGER_ID = 'session-new-mgr'
const OTHER_MANAGER_ID = 'session-other-mgr'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function loadClientHarness({
  lang = 'zh',
  uiWorkspace = null,
  sessions = null,
  conversation = null,
  rpcCall = async () => ({ ok: true, value: {} }),
} = {}) {
  const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')
  const sandbox = { window: { __ModuleLoader__: { load(reg) { sandbox.registration = reg } } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ ManagerChat, SpaceDetail, PANEL_DICTS })\n' + anchor)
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
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return false
    }
    return true
  }

  function flushEffects() {
    for (let i = 0; i < effects.length; i++) {
      const slot = effects[i]
      if (!slot || !slot.pending) continue
      slot.pending = false
      if (typeof slot.cleanup === 'function') {
        slot.cleanup()
        slot.cleanup = undefined
      }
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
      const setValue = value => {
        stateVars[i] = typeof value === 'function' ? value(stateVars[i]) : value
      }
      return [stateVars[i], setValue]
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
    slots: {
      inject: (_name, fn) => fn(),
      register: desc => { if (desc?.name === 'main') registeredMain = desc },
    },
    connection: { rpc: { call: rpcCall } },
    get: key => (
      key === 'uiWorkspace' ? uiWorkspace
        : key === 'sessions' ? sessions
          : key === 'conversation' ? conversation
            : null
    ),
  })

  return {
    dicts,
    captured,
    mainInject: () => registeredMain.inject(),
    render(props) {
      stateIndex = 0
      refIndex = 0
      effectIndex = 0
      const tree = captured.ManagerChat(props)
      flushEffects()
      return tree
    },
    reset(props) {
      stateVars = []
      refVars = []
      effects = []
      return this.render(props)
    },
    unmount() {
      for (const slot of effects) {
        if (slot && typeof slot.cleanup === 'function') {
          slot.cleanup()
          slot.cleanup = undefined
        }
      }
    },
    renderSpaceDetail(props) {
      stateIndex = 0
      refIndex = 0
      effectIndex = 0
      const tree = captured.SpaceDetail(props)
      flushEffects()
      return tree
    },
  }
}

function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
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

function findButton(tree, label) {
  return findAll(tree, n => n.type === 'button' && textOf(n).includes(label))[0]
}

function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

function makeSpace(managerChat, { id = SPACE_ID, name = '测试空间', workspaceId = WS_ID } = {}) {
  return {
    id,
    name,
    multiRepoMode: true,
    coordinationRepo: { workspaceId },
    businessRepos: [],
    ...(managerChat !== undefined ? { managerChat } : {}),
  }
}

function makeRpcError(code, message, details) {
  const err = new Error(message)
  err.code = code
  if (details !== undefined) err.details = details
  return err
}

test('ManagerChat shows two-step confirmation with cancel and zh/en copy explaining fresh context and handoff', async () => {
  const expectedHints = {
    zh: '新会话将接任主管，接续在办工单。它使用全新上下文，不会复制原对话。旧会话的历史、草稿和归档状态保持不变，不会自动发送消息。',
    en: 'The new session will take over as manager and continue active tickets. It uses fresh context and does not copy the prior conversation. The old session history, draft, and archive state stay unchanged, and no message is sent automatically.',
  }
  for (const [lang, labels] of [
    ['zh', { chat: '与主管聊天', start: '发起新的主管对话', confirm: '确认发起', cancel: '取消', context: /全新上下文/, handoff: /接任主管/, history: /历史.*归档状态保持不变/, draft: /草稿.*不会自动发送消息/ }],
    ['en', { chat: 'Chat with manager', start: 'Start new manager chat', confirm: 'Confirm new chat', cancel: 'Cancel', context: /fresh context/i, handoff: /take over as manager/i, history: /history.*archive state stay unchanged/i, draft: /draft.*no message is sent automatically/i }],
  ]) {
    const calls = []
    const opened = []
    const harness = loadClientHarness({ lang })
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async (method, args) => { calls.push({ method, args }); return { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false } },
      refresh: async () => {},
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    const buttons = findAll(tree, n => n.type === 'button')
    assert.ok(textOf(buttons[0]).includes(labels.chat), lang + ': keeps chat button first')
    const startBtn = findButton(tree, labels.start)
    assert.ok(startBtn, lang + ': start new manager chat button rendered')
    assert.equal(Boolean(startBtn.props.disabled), false)

    // First click opens inline confirmation without calling RPC.
    startBtn.props.onClick()
    tree = harness.render(props)
    assert.deepEqual(calls, [], lang + ': first click must not call newManagerChat')
    assert.deepEqual(opened, [])

    const confirmBtn = findButton(tree, labels.confirm)
    const cancelBtn = findButton(tree, labels.cancel)
    assert.ok(confirmBtn, lang + ': confirm button rendered')
    assert.ok(cancelBtn, lang + ': cancel button rendered')

    const fullText = textOf(tree)
    assert.ok(fullText.includes(expectedHints[lang]), lang + ': displays exact simplified hint')
    assert.match(fullText, labels.context, lang + ': explains fresh context')
    assert.match(fullText, labels.handoff, lang + ': explains identity handoff')
    assert.match(fullText, labels.history, lang + ': explains history/archive preservation')
    assert.match(fullText, labels.draft, lang + ': explains draft/no auto-send')

    // Cancel dismisses confirmation cleanly with zero RPC/navigation.
    cancelBtn.props.onClick()
    tree = harness.render(props)
    assert.equal(findButton(tree, labels.confirm), undefined, lang + ': confirm hidden after cancel')
    assert.deepEqual(calls, [], lang + ': cancel sends no RPC')
    assert.deepEqual(opened, [])
  }
})

test('newManagerChat sends snapshot space.managerChat.sessionId (or empty string), refreshes, opens exact new ID, and never touches drafts or sends', async () => {
  const calls = []
  const opened = []
  const unarchived = []
  const draftCalls = []
  const started = []
  const events = []
  const harness = loadClientHarness({
    uiWorkspace: {
      openSession: async id => { events.push('open:' + id); opened.push(id) },
      unarchiveSession: async id => { unarchived.push(id) },
      startSession: (...args) => { started.push(args) },
    },
    sessions: {
      using: async () => { draftCalls.push('sessions.using') },
    },
    conversation: {
      input: {
        requestDraftInitialization: (...args) => { draftCalls.push(args) },
      },
    },
  })
  const injected = harness.mainInject()

  // With existing manager in snapshot
  const props = {
    t: injected.t,
    space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async (method, args) => {
      events.push('rpc:' + method)
      calls.push({ method, args })
      return { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false }
    },
    refresh: async () => { events.push('refresh') },
    openSession: injected.openSession,
    unarchiveSession: injected.unarchiveSession,
  }
  let tree = harness.reset(props)
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(props)
  await findButton(tree, '确认发起').props.onClick()
  tree = harness.render(props)

  assert.deepEqual(plain(calls), [{ method: 'newManagerChat', args: { spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID } }])
  assert.deepEqual(events, ['rpc:newManagerChat', 'refresh', 'open:' + NEW_MANAGER_ID])
  assert.deepEqual(opened, [NEW_MANAGER_ID])
  assert.deepEqual(unarchived, [])
  assert.deepEqual(draftCalls, [])
  assert.deepEqual(started, [])
  assert.equal(findButton(tree, '确认发起'), undefined)

  // Without current manager in snapshot -> expectedSessionId must be ''
  calls.length = 0
  opened.length = 0
  const noMgrProps = {
    ...props,
    space: makeSpace(undefined),
  }
  tree = harness.reset(noMgrProps)
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(noMgrProps)
  await findButton(tree, '确认发起').props.onClick()
  assert.deepEqual(plain(calls), [{ method: 'newManagerChat', args: { spaceId: SPACE_ID, expectedSessionId: '' } }])
  assert.deepEqual(opened, [NEW_MANAGER_ID])
})

test('newManagerChat stays available when old manager is archived and never unarchives or deletes history', async () => {
  const calls = []
  const opened = []
  const unarchived = []
  const harness = loadClientHarness({
    uiWorkspace: {
      openSession: id => opened.push(id),
      unarchiveSession: async id => { unarchived.push(id) },
    },
  })
  const injected = harness.mainInject()
  const props = {
    t: injected.t,
    space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async (method, args) => {
      calls.push({ method, args })
      if (method === 'managerChat') {
        throw makeRpcError('hive/manager-archived', '主管已归档', { sessionId: OLD_MANAGER_ID, workspaceId: WS_ID })
      }
      return { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false }
    },
    refresh: async () => {},
    openSession: injected.openSession,
    unarchiveSession: injected.unarchiveSession,
  }
  let tree = harness.reset(props)
  await findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(props)
  assert.ok(findButton(tree, '取消归档并打开原主管'), 'original unarchive action preserved')

  const startBtn = findButton(tree, '发起新的主管对话')
  assert.ok(startBtn && !startBtn.props.disabled, 'new manager chat enabled when archived')
  startBtn.props.onClick()
  tree = harness.render(props)
  await findButton(tree, '确认发起').props.onClick()
  tree = harness.render(props)

  assert.deepEqual(unarchived, [], 'must never unarchive old manager')
  assert.deepEqual(plain(calls), [
    { method: 'managerChat', args: { spaceId: SPACE_ID } },
    { method: 'newManagerChat', args: { spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID } },
  ])
  assert.deepEqual(opened, [NEW_MANAGER_ID])
  assert.equal(findAll(tree, n => n.props && n.props.role === 'alert').length, 0)
})

test('busy mutual exclusion prevents concurrent open, restore, or double-create', async () => {
  const deferred = createDeferred()
  const calls = []
  const harness = loadClientHarness({
    uiWorkspace: {
      openSession: () => {},
      unarchiveSession: async () => { calls.push('unarchive') },
    },
  })
  const injected = harness.mainInject()
  const props = {
    t: injected.t,
    space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: (method, args) => {
      calls.push({ method, args })
      if (method === 'newManagerChat') return deferred.promise
      return Promise.resolve({ sessionId: OLD_MANAGER_ID })
    },
    refresh: async () => {},
    openSession: injected.openSession,
    unarchiveSession: injected.unarchiveSession,
  }
  let tree = harness.reset(props)
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(props)

  // Start create and fire a second confirm click synchronously before render.
  const confirmBtn = findButton(tree, '确认发起')
  const p1 = confirmBtn.props.onClick()
  const p2 = confirmBtn.props.onClick()
  tree = harness.render(props)

  assert.equal(findButton(tree, '与主管聊天').props.disabled, true, 'chat button disabled while creating')
  const creatingButtons = findAll(tree, n => n.type === 'button' && textOf(n).includes('创建中…'))
  assert.equal(creatingButtons.length, 2, 'entry and confirm buttons show creating state')
  assert.ok(creatingButtons.every(b => b.props.disabled === true), 'both creating buttons disabled')
  assert.equal(findButton(tree, '取消').props.disabled, true, 'cancel button disabled while creating')
  assert.equal(calls.length, 1, 'duplicate click blocked synchronously')

  deferred.resolve({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false })
  await Promise.all([p1, p2])
  tree = harness.render(props)
  assert.equal(findButton(tree, '与主管聊天').props.disabled, false, 'chat button re-enabled after finish')
  assert.equal(findButton(tree, '发起新的主管对话').props.disabled, false, 'new chat button re-enabled after finish')

  // Reverse direction: open in flight disables new manager chat & blocks create.
  const openDeferred = createDeferred()
  const reverseProps = {
    ...props,
    callRemote: (method, args) => {
      calls.push({ method, args })
      if (method === 'managerChat') return openDeferred.promise
      return Promise.resolve({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false })
    },
  }
  calls.length = 0
  tree = harness.reset(reverseProps)
  const openPromise = findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(reverseProps)
  assert.equal(findButton(tree, '发起新的主管对话').props.disabled, true, 'new chat disabled while opening')
  assert.equal(findButton(tree, '打开中…').props.disabled, true, 'chat disabled while opening')
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = harness.render(reverseProps)
  assert.equal(findButton(tree, '确认发起'), undefined, 'cannot open confirm while opening')
  openDeferred.resolve({ sessionId: OLD_MANAGER_ID })
  await openPromise
  tree = harness.render(reverseProps)
  assert.equal(findButton(tree, '发起新的主管对话').props.disabled, false)

  // Restore in flight disables new manager chat & blocks create too.
  const unarchiveDeferred = createDeferred()
  const restoreHarness = loadClientHarness({
    uiWorkspace: {
      openSession: () => {},
      unarchiveSession: () => unarchiveDeferred.promise,
    },
  })
  const restoreInjected = restoreHarness.mainInject()
  const restoreCalls = []
  const restoreProps = {
    t: restoreInjected.t,
    space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async (method, args) => {
      restoreCalls.push({ method, args })
      if (method === 'managerChat' && restoreCalls.length === 1) {
        throw makeRpcError('hive/manager-archived', '主管已归档', { sessionId: OLD_MANAGER_ID, workspaceId: WS_ID })
      }
      return { sessionId: OLD_MANAGER_ID }
    },
    refresh: async () => {},
    openSession: restoreInjected.openSession,
    unarchiveSession: restoreInjected.unarchiveSession,
  }
  tree = restoreHarness.reset(restoreProps)
  await findButton(tree, '与主管聊天').props.onClick()
  tree = restoreHarness.render(restoreProps)
  const restorePromise = findButton(tree, '取消归档并打开原主管').props.onClick()
  tree = restoreHarness.render(restoreProps)
  assert.equal(findButton(tree, '发起新的主管对话').props.disabled, true, 'new chat disabled while restoring')
  assert.equal(findButton(tree, '与主管聊天').props.disabled, true, 'chat disabled while restoring')
  findButton(tree, '发起新的主管对话').props.onClick()
  tree = restoreHarness.render(restoreProps)
  assert.equal(findButton(tree, '确认发起'), undefined, 'cannot open confirm while restoring')
  unarchiveDeferred.resolve()
  await restorePromise
  tree = restoreHarness.render(restoreProps)
  assert.equal(findButton(tree, '发起新的主管对话').props.disabled, false)
})

test('stale response after unmount or space switch does not navigate or mutate state', async () => {
  // 1. Unmount while newManagerChat is in flight
  {
    const deferred = createDeferred()
    const opened = []
    let refreshed = 0
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: () => deferred.promise,
      refresh: async () => { refreshed++ },
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    const pending = findButton(tree, '确认发起').props.onClick()
    harness.unmount()
    deferred.resolve({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: true })
    await pending
    assert.equal(refreshed, 0, 'unmounted response must not refresh')
    assert.deepEqual(opened, [], 'unmounted response must not navigate')
  }

  // 2. Switch space while newManagerChat is in flight
  {
    const deferred = createDeferred()
    const opened = []
    let refreshed = 0
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const space1Props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }, { id: SPACE_ID, name: '空间一' }),
      callRemote: () => deferred.promise,
      refresh: async () => { refreshed++ },
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(space1Props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(space1Props)
    const pending = findButton(tree, '确认发起').props.onClick()

    const space2Props = {
      ...space1Props,
      space: makeSpace({ sessionId: OTHER_MANAGER_ID }, { id: OTHER_SPACE_ID, name: '空间二' }),
    }
    tree = harness.render(space2Props)
    assert.equal(findButton(tree, '确认发起'), undefined, 'confirm cleared on space switch')
    assert.equal(findButton(tree, '发起新的主管对话').props.disabled, false, 'new space is not stuck busy')

    deferred.resolve({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: true })
    await pending
    tree = harness.render(space2Props)
    assert.equal(refreshed, 0, 'stale space response must not refresh')
    assert.deepEqual(opened, [], 'stale space response must not open wrong space session')
    assert.equal(findAll(tree, n => n.props && (n.props.role === 'alert' || n.props.role === 'status')).length, 0)
  }
})

test('warns on briefPending and reports created session ID when navigation or refresh fails', async () => {
  // 1. briefPending: true stays visible with alert and explicit open button (no silent navigate away)
  {
    const opened = []
    const calls = []
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async (method, args) => {
        calls.push({ method, args })
        return { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: true }
      },
      refresh: async () => {},
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [], 'must not auto-navigate away before user sees briefPending warning')
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, 'renders role=alert warning for briefPending')
    const alertText = textOf(alert)
    assert.match(alertText, /摘要/, 'warns about pending handoff summary')
    assert.match(alertText, new RegExp(NEW_MANAGER_ID), 'shows exact created session ID')
    const openNewBtn = findButton(tree, '打开新主管对话')
    assert.ok(openNewBtn, 'renders explicit button to open the new manager chat')
    await openNewBtn.props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [NEW_MANAGER_ID], 'explicit button opens exact new session ID')
    assert.equal(calls.length, 1, 'explicit open must not call newManagerChat again')
  }

  // 1b. Clicking explicit open button when openSession fails keeps alert, briefPending warning, and button
  {
    let attempts = 0
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async () => ({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: true }),
      refresh: async () => {},
      openSession: async () => {
        attempts++
        throw new Error('open failed')
      },
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '打开新主管对话').props.onClick()
    tree = harness.render(props)
    assert.equal(attempts, 1)
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, 'keeps alert after explicit open failure')
    const alertText = textOf(alert)
    assert.match(alertText, new RegExp(NEW_MANAGER_ID))
    assert.match(alertText, /摘要/)
    assert.match(alertText, /open failed/)
    assert.ok(findButton(tree, '打开新主管对话'), 'keeps explicit open button for retry')
  }

  // 2. briefPending + refreshFailed keeps alert without auto-navigating; briefPending=false + navFailed shows alert + open button
  {
    const opened = []
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async () => ({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: true }),
      refresh: async () => { throw new Error('snapshot down') },
      openSession: async id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [], 'does not auto-navigate on briefPending even when refresh fails')
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, 'alert shown on briefPending + refresh failure')
    const alertText = textOf(alert)
    assert.match(alertText, new RegExp(NEW_MANAGER_ID), 'includes exact created sessionId')
    assert.match(alertText, /摘要/, 'preserves briefPending warning')
    assert.match(alertText, /刷新/, 'reports refresh failure too')
    assert.ok(findButton(tree, '打开新主管对话'), 'offers explicit open button')
  }

  // 2b. Navigation fails after creation (briefPending=false) -> shows alert with exact new ID and retry open button
  {
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async () => ({ sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false }),
      refresh: async () => { throw new Error('snapshot down') },
      openSession: async () => { throw new Error('nav failed') },
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, 'alert shown on navigation failure')
    const alertText = textOf(alert)
    assert.match(alertText, new RegExp(NEW_MANAGER_ID), 'includes exact created sessionId')
    assert.match(alertText, /已创建/, 'states session was already created')
    assert.match(alertText, /刷新/, 'reports refresh failure too')
    assert.ok(findButton(tree, '打开新主管对话'), 'offers explicit open button when nav fails')
  }

  // 3. Invalid result without sessionId must not open or refresh
  {
    const opened = []
    let refreshed = 0
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const props = {
      t: injected.t,
      space: makeSpace({ sessionId: OLD_MANAGER_ID }),
      callRemote: async () => ({ sessionId: '', previousSessionId: OLD_MANAGER_ID, briefPending: false }),
      refresh: async () => { refreshed++ },
      openSession: id => opened.push(id),
    }
    let tree = harness.reset(props)
    findButton(tree, '发起新的主管对话').props.onClick()
    tree = harness.render(props)
    await findButton(tree, '确认发起').props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [])
    assert.equal(refreshed, 0)
    assert.ok(findAll(tree, n => n.props && n.props.role === 'alert')[0], 'shows alert on invalid response')
  }
})

test('SpaceDetail wires refresh into ManagerChat and rpc callRemote preserves hive/newManagerChat args and errors', async () => {
  const rpcCalls = []
  const harness = loadClientHarness({
    rpcCall: async (pathArg, method, payload) => {
      rpcCalls.push({ pathArg, method, payload })
      return { ok: true, value: { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false } }
    },
  })
  const injected = harness.mainInject()
  const result = await injected.callRemote('newManagerChat', { spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID })
  assert.deepEqual(plain(result), { sessionId: NEW_MANAGER_ID, previousSessionId: OLD_MANAGER_ID, briefPending: false })
  assert.deepEqual(plain(rpcCalls), [{
    pathArg: '/api',
    method: 'hive/newManagerChat',
    payload: { args: { spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID } },
  }])

  const refreshFn = async () => {}
  const space = makeSpace({ sessionId: OLD_MANAGER_ID })
  const detailTree = harness.renderSpaceDetail({
    t: injected.t,
    space,
    snapshot: { spaces: [space], workspaces: [], options: { colors: [], icons: [] } },
    callRemote: injected.callRemote,
    refresh: refreshFn,
    notify: () => {},
    openSession: () => {},
    unarchiveSession: async () => {},
    startConsult: () => {},
  })
  const managerNode = findAll(detailTree, n => n.type === harness.captured.ManagerChat)[0]
  assert.ok(managerNode, 'SpaceDetail renders ManagerChat')
  assert.equal(managerNode.props.refresh, refreshFn, 'SpaceDetail passes refresh to ManagerChat')
})

test('expectedSessionId stays pinned to confirmation snapshot and create error preserves existing archived unarchive action', async () => {
  const calls = []
  const opened = []
  const harness = loadClientHarness({
    uiWorkspace: {
      openSession: id => opened.push(id),
      unarchiveSession: async () => {},
    },
  })
  const injected = harness.mainInject()
  const propsV1 = {
    t: injected.t,
    space: makeSpace({ sessionId: OLD_MANAGER_ID }),
    callRemote: async (method, args) => {
      calls.push({ method, args })
      if (method === 'managerChat') {
        throw makeRpcError('hive/manager-archived', '主管已归档', { sessionId: OLD_MANAGER_ID, workspaceId: WS_ID })
      }
      throw makeRpcError('hive/manager-conflict', '现任主管已变更')
    },
    refresh: async () => {},
    openSession: injected.openSession,
    unarchiveSession: injected.unarchiveSession,
  }
  let tree = harness.reset(propsV1)
  await findButton(tree, '与主管聊天').props.onClick()
  tree = harness.render(propsV1)
  findButton(tree, '发起新的主管对话').props.onClick()

  // Snapshot changes before user clicks confirm.
  const propsV2 = { ...propsV1, space: makeSpace({ sessionId: OTHER_MANAGER_ID }) }
  tree = harness.render(propsV2)
  await findButton(tree, '确认发起').props.onClick()
  tree = harness.render(propsV2)

  assert.deepEqual(plain(calls[1]), { method: 'newManagerChat', args: { spaceId: SPACE_ID, expectedSessionId: OLD_MANAGER_ID } })
  assert.deepEqual(opened, [])
  assert.ok(findAll(tree, n => n.props && n.props.role === 'alert').some(n => /现任主管已变更/.test(textOf(n))), 'shows conflict alert')
  assert.ok(findButton(tree, '取消归档并打开原主管'), 'archived unarchive button kept intact after create error')
})

test('PANEL_DICTS defines matching zh and en entries for new manager chat keys', () => {
  const harness = loadClientHarness()
  const keys = [
    'newManagerChat',
    'creatingNewManager',
    'confirmNewManagerChat',
    'newManagerChatConfirmHint',
    'newManagerChatBriefPending',
    'newManagerChatNavFailed',
    'newManagerChatRefreshFailed',
    'newManagerChatFailed',
    'newManagerChatCreated',
    'newManagerChatInvalidResult',
    'openNewManagerChat',
  ]
  for (const key of keys) {
    assert.equal(typeof harness.captured.PANEL_DICTS.zh[key], 'string', 'zh has ' + key)
    assert.ok(harness.captured.PANEL_DICTS.zh[key].trim().length > 0)
    assert.equal(typeof harness.captured.PANEL_DICTS.en[key], 'string', 'en has ' + key)
    assert.ok(harness.captured.PANEL_DICTS.en[key].trim().length > 0)
  }
})
