import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { HiveRemoteService } from '../plugin/dsh-ghost-hive/lib/service.js'

// Purely simulated identifiers — never use real environment session IDs.
const SPACE_ID = 'space-sim-archive'
const WS_ID = 'ws-sim-coord'
const OTHER_WS_ID = 'ws-sim-other'
const WS_PATH = '/sim/coord'
const MANAGER_ID = 'sim-manager-archived-1'
const ORDINARY_ID = 'sim-ordinary-existing'
const OTHER_MANAGER_ID = 'sim-manager-replaced-2'

function makeCtx({ archivedIds = [MANAGER_ID], archiveAsSet = false, managerInIntake = false, memberIds = [MANAGER_ID, ORDINARY_ID] } = {}) {
  const workspace = { id: WS_ID, path: WS_PATH, sessionIds: memberIds.slice() }
  const space = {
    id: SPACE_ID,
    name: '模拟空间',
    multiRepoMode: true,
    coordinationRepo: { workspaceId: WS_ID, workspacePath: WS_PATH },
    ...(managerInIntake ? {} : { managerSessionId: MANAGER_ID }),
  }
  const records = managerInIntake ? [{ spaceId: SPACE_ID, mainSessionId: MANAGER_ID }] : []
  const calls = { create: 0, rename: 0, inject: 0, setManagerSession: 0, listTakeovers: 0 }
  const ctx = {
    store: {
      getSpace: () => space,
      setManagerSession: ({ sessionId }) => { calls.setManagerSession++; space.managerSessionId = sessionId },
    },
    intakeStore: { listTakeovers: () => { calls.listTakeovers++; return records } },
    registry: {
      archivedSessionIds: archiveAsSet ? new Set(archivedIds) : archivedIds.slice(),
      list: () => [workspace],
      get: id => (id === WS_ID ? workspace : undefined),
    },
    ctx: {
      sessionController: {
        async create() { calls.create++; return { sessionId: 'sim-new-manager' } },
        async rename() { calls.rename++ },
        async resolveAgent() { return { agent: { inject() { calls.inject++ } } } },
      },
    },
  }
  return { ctx, space, workspace, calls }
}

const open = ctx => HiveRemoteService.prototype.managerChat.call(ctx, SPACE_ID)

test('managerChat refuses an archived manager with structured details and resolves claim once', async () => {
  const { ctx, space, calls } = makeCtx()
  await assert.rejects(open(ctx), error => {
    assert.equal(error.code, 'hive/manager-archived')
    assert.deepEqual(error.details, { sessionId: MANAGER_ID, workspaceId: WS_ID })
    assert.match(error.message, /已归档/)
    assert.match(error.message, /显示已归档/)
    assert.match(error.message, /取消归档/)
    assert.ok(error.message.includes(MANAGER_ID), 'error names the archived manager session id')
    assert.ok(!error.message.includes(ORDINARY_ID), 'never suggests another ordinary workspace session')
    return true
  })
  assert.deepEqual(calls, { create: 0, rename: 0, inject: 0, setManagerSession: 0, listTakeovers: 1 })
  assert.equal(space.managerSessionId, MANAGER_ID, 'manager binding stays untouched')
  assert.deepEqual(ctx.registry.archivedSessionIds, [MANAGER_ID], 'archive flag is not cleared')
})

test('managerChat refuses an archived manager claimed via intake stored as a Set', async () => {
  const { ctx, calls } = makeCtx({ managerInIntake: true, archiveAsSet: true })
  await assert.rejects(open(ctx), error => {
    assert.equal(error.code, 'hive/manager-archived')
    assert.deepEqual(error.details, { sessionId: MANAGER_ID, workspaceId: WS_ID })
    assert.match(error.message, /已归档/)
    return true
  })
  assert.deepEqual(calls, { create: 0, rename: 0, inject: 0, setManagerSession: 0, listTakeovers: 1 })
})

test('managerChat does not expose unarchive details when archived manager left the workspace', async () => {
  const { ctx, calls } = makeCtx({ memberIds: [ORDINARY_ID] })
  await assert.rejects(open(ctx), error => {
    assert.notEqual(error.code, 'hive/manager-archived')
    assert.match(error.message, /离开工作区|冲突/)
    return true
  })
  assert.deepEqual(calls, { create: 0, rename: 0, inject: 0, setManagerSession: 0, listTakeovers: 1 })
})

test('handoff refuses an archived manager using the shared archive guard before draft append', async () => {
  const { ctx, space } = makeCtx()
  space.businessRepos = [{ workspaceId: 'ws-sim-biz', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' } }]
  const runHandoff = () => HiveRemoteService.prototype.handoff.call(ctx, SPACE_ID, 'acme-org/service#19')
  assert.throws(runHandoff, error => {
    assert.equal(error.code, 'hive/manager-archived')
    assert.deepEqual(error.details, { sessionId: MANAGER_ID, workspaceId: WS_ID })
    assert.match(error.message, /已归档/)
    assert.match(error.message, /显示已归档/)
    assert.match(error.message, /取消归档/)
    return true
  })

  // Set form also rejected, and client handoffUnclaimed never appends draft or opens session.
  ctx.registry.archivedSessionIds = new Set([MANAGER_ID])
  const opened = []
  const drafted = []
  const harness = loadClientHarness({
    uiWorkspace: { openSession: id => opened.push(id) },
    sessions: { using: async (target, _opts, fn) => fn({ binding: { target } }) },
    conversation: { input: { requestDraftInitialization: (binding, payload) => { drafted.push({ binding, payload }); return 'applied' } } },
    rpcCall: async (_api, method) => {
      assert.equal(method, 'hive/handoff')
      try {
        return { ok: true, value: runHandoff() }
      } catch (err) {
        return { ok: false, error: { code: err.code, message: err.message, details: err.details } }
      }
    },
  })
  const injected = harness.mainInject()
  const res = await injected.handoffUnclaimed(SPACE_ID, 'acme-org/service#19')
  assert.equal(res.ok, false)
  assert.match(res.message, /已归档/)
  assert.deepEqual(drafted, [])
  assert.deepEqual(opened, [])

  // After manual unarchive, handoff resolves the original manager again.
  ctx.registry.archivedSessionIds = []
  const ok = runHandoff()
  assert.equal(ok.ok, true)
  assert.equal(ok.managerSessionId, MANAGER_ID)
})

test('managerChat ignores archived non-manager roles and opens original manager after unarchive', async () => {
  const otherRole = makeCtx({ archivedIds: ['sim-owner-archived-other-role'] })
  otherRole.workspace.sessionIds.push('sim-manager-active')
  otherRole.space.managerSessionId = 'sim-manager-active'
  assert.deepEqual(await open(otherRole.ctx), { sessionId: 'sim-manager-active' })
  assert.equal(otherRole.calls.create, 0)
  assert.equal(otherRole.calls.listTakeovers, 1)
  assert.deepEqual(otherRole.ctx.registry.archivedSessionIds, ['sim-owner-archived-other-role'])

  const recovered = makeCtx()
  recovered.ctx.registry.archivedSessionIds = []
  assert.deepEqual(await open(recovered.ctx), { sessionId: MANAGER_ID })
  assert.equal(recovered.calls.create, 0)
  assert.equal(recovered.calls.listTakeovers, 1)
  assert.equal(recovered.space.managerSessionId, MANAGER_ID)
})

function loadClientHarness({ uiWorkspace = null, sessions = null, conversation = null, rpcCall = async () => ({ ok: true, value: {} }) } = {}) {
  const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')
  const sandbox = { window: { __ModuleLoader__: { load(reg) { sandbox.registration = reg } } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ ManagerChat })\n' + anchor)
  let captured = null
  sandbox.window.__testCapture = value => { captured = value }
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  let stateVars = []
  let index = 0
  let registeredMain = null
  const dicts = {}
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) })
  const React = {
    createElement: h, Fragment: 'react.fragment',
    useState(init) {
      const i = index++
      if (!(i in stateVars)) stateVars[i] = typeof init === 'function' ? init() : init
      const setValue = value => { stateVars[i] = typeof value === 'function' ? value(stateVars[i]) : value }
      return [stateVars[i], setValue]
    },
    useEffect: () => {}, useMemo: fn => fn(), useCallback: fn => fn, useRef: value => ({ current: value }), useId: () => 'test-id',
  }
  const plugin = sandbox.registration.factory(name => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
  plugin.apply({
    effect: fn => { fn() },
    locale: {
      register: (ns, map) => { dicts[ns] = map },
      bind: ns => key => dicts[ns]?.zh?.[key] ?? key,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: desc => { if (desc?.name === 'main') registeredMain = desc },
    },
    connection: { rpc: { call: rpcCall } },
    get: key => (key === 'uiWorkspace' ? uiWorkspace : key === 'sessions' ? sessions : key === 'conversation' ? conversation : null),
  })
  return {
    mainInject: () => registeredMain.inject(),
    reset(props) {
      stateVars = []
      index = 0
      return captured.ManagerChat(props)
    },
    render(props) {
      index = 0
      return captured.ManagerChat(props)
    },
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
function makeSpace(managerChat) {
  return { id: SPACE_ID, name: '模拟空间', multiRepoMode: true, coordinationRepo: { workspaceId: WS_ID }, ...(managerChat ? { managerChat } : {}) }
}
function makeRpcError(cause) {
  const err = new Error(cause.message)
  err.code = cause.code
  err.details = cause.details
  return err
}

test('main slot inject preserves RemoteError details and gates unarchiveSession on uiWorkspace', async () => {
  const unarchived = []
  const opened = []
  const withCap = loadClientHarness({
    uiWorkspace: {
      openSession: id => opened.push(id),
      unarchiveSession: async id => { unarchived.push(id) },
    },
    rpcCall: async () => ({ ok: false, error: { code: 'hive/manager-archived', message: '已归档', details: { sessionId: MANAGER_ID, workspaceId: WS_ID } } }),
  })
  const injected = withCap.mainInject()
  assert.equal(typeof injected.unarchiveSession, 'function')
  await assert.rejects(injected.callRemote('managerChat', { spaceId: SPACE_ID }), err => {
    assert.equal(err.code, 'hive/manager-archived')
    assert.deepEqual(err.details, { sessionId: MANAGER_ID, workspaceId: WS_ID })
    return true
  })
  assert.deepEqual(unarchived, [], 'injecting capability never unarchives automatically')
  await injected.unarchiveSession(MANAGER_ID)
  assert.deepEqual(unarchived, [MANAGER_ID])
  assert.deepEqual(opened, [])

  const withoutCap = loadClientHarness({ uiWorkspace: { openSession: id => opened.push(id) } })
  assert.equal(withoutCap.mainInject().unarchiveSession, undefined)
})

test('ManagerChat shows unarchive button only after click, never auto-unarchives, then verifies and opens original manager', async () => {
  const { ctx } = makeCtx()
  const opened = []
  const unarchived = []
  let remoteCalls = 0
  const harness = loadClientHarness({
    uiWorkspace: {
      openSession: id => opened.push(id),
      unarchiveSession: async id => {
        unarchived.push(id)
        ctx.registry.archivedSessionIds = []
      },
    },
  })
  const injected = harness.mainInject()
  const callRemote = async () => {
    remoteCalls++
    try { return await open(ctx) } catch (cause) { throw makeRpcError(cause) }
  }
  const props = {
    t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }),
    callRemote, openSession: injected.openSession, unarchiveSession: injected.unarchiveSession,
  }
  const tree = harness.reset(props)
  const chatBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('与主管聊天'))[0]
  assert.ok(chatBtn, 'chat button rendered')
  await chatBtn.props.onClick()
  const afterFail = harness.render(props)
  assert.deepEqual(opened, [], 'never opens archived or ordinary session')
  assert.deepEqual(unarchived, [], 'never unarchives before explicit user click')
  assert.equal(remoteCalls, 1)
  const alert = findAll(afterFail, n => n.props && n.props.role === 'alert')[0]
  assert.ok(alert, 'alert rendered')
  assert.match(textOf(alert), /已归档/)
  const restoreBtn = findAll(alert, n => n.type === 'button' && textOf(n).includes('取消归档并打开原主管'))[0]
  assert.ok(restoreBtn, 'explicit unarchive button rendered inside alert')

  await restoreBtn.props.onClick()
  assert.deepEqual(unarchived, [MANAGER_ID])
  assert.equal(remoteCalls, 2, 're-verifies same manager via backend before opening')
  assert.deepEqual(opened, [MANAGER_ID])
  const afterRestore = harness.render(props)
  assert.equal(findAll(afterRestore, n => n.props && n.props.role === 'alert').length, 0)
})

test('ManagerChat keeps manual path without capability and never parses error text for target ID', async () => {
  const harness = loadClientHarness()
  const injected = harness.mainInject()
  const opened = []
  const callRemote = async () => {
    const { ctx } = makeCtx()
    try { return await open(ctx) } catch (cause) { throw makeRpcError(cause) }
  }
  const props = { t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }), callRemote, openSession: id => opened.push(id), unarchiveSession: injected.unarchiveSession }
  let tree = harness.reset(props)
  await findAll(tree, n => n.type === 'button')[0].props.onClick()
  tree = harness.render(props)
  const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
  assert.ok(alert)
  assert.equal(findAll(alert, n => n.type === 'button').length, 0, 'no unarchive button without capability')
  assert.match(textOf(alert), /显示已归档/)
  assert.match(textOf(alert), /取消归档/)
  assert.deepEqual(opened, [])

  // Missing structured details, mismatched workspaceId, or mismatched manager sessionId must hide the button.
  const unarchived = []
  const unarchiveSession = async id => unarchived.push(id)
  for (const badDetails of [undefined, { sessionId: MANAGER_ID, workspaceId: OTHER_WS_ID }, { sessionId: OTHER_MANAGER_ID, workspaceId: WS_ID }]) {
    const badProps = {
      t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }),
      callRemote: async () => {
        const err = new Error(`主管会话已归档（${MANAGER_ID}）`)
        err.code = 'hive/manager-archived'
        if (badDetails) err.details = badDetails
        throw err
      },
      openSession: id => opened.push(id), unarchiveSession,
    }
    let t1 = harness.reset(badProps)
    await findAll(t1, n => n.type === 'button')[0].props.onClick()
    t1 = harness.render(badProps)
    const a1 = findAll(t1, n => n.props && n.props.role === 'alert')[0]
    assert.ok(a1)
    assert.equal(findAll(a1, n => n.type === 'button').length, 0, `no button for bad details ${JSON.stringify(badDetails)}`)
  }
  assert.deepEqual(unarchived, [])
  assert.deepEqual(opened, [])
})

test('ManagerChat handles unarchive failure, silent noop, and changed manager without opening wrong session', async () => {
  // 1. unarchiveSession throws
  {
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const opened = []
    const { ctx } = makeCtx()
    const props = {
      t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }),
      callRemote: async () => { try { return await open(ctx) } catch (cause) { throw makeRpcError(cause) } },
      openSession: id => opened.push(id),
      unarchiveSession: async () => { throw new Error('宿主拒绝') },
    }
    let tree = harness.reset(props)
    await findAll(tree, n => n.type === 'button')[0].props.onClick()
    tree = harness.render(props)
    await findAll(tree, n => n.type === 'button' && textOf(n).includes('取消归档并打开原主管'))[0].props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [])
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.match(textOf(alert), /宿主拒绝/)
  }

  // 2. unarchiveSession resolves without removing archive flag (DSH swallows non-ok result)
  {
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const opened = []
    const { ctx } = makeCtx()
    const props = {
      t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }),
      callRemote: async () => { try { return await open(ctx) } catch (cause) { throw makeRpcError(cause) } },
      openSession: id => opened.push(id),
      unarchiveSession: async () => {},
    }
    let tree = harness.reset(props)
    await findAll(tree, n => n.type === 'button')[0].props.onClick()
    tree = harness.render(props)
    await findAll(tree, n => n.type === 'button' && textOf(n).includes('取消归档并打开原主管'))[0].props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [])
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.match(textOf(alert), /取消归档未完成/)
  }

  // 3. backend re-verify returns a different session (must never open ordinary/other session)
  {
    const harness = loadClientHarness()
    const injected = harness.mainInject()
    const opened = []
    const { ctx, space } = makeCtx()
    const props = {
      t: injected.t, space: makeSpace({ sessionId: MANAGER_ID }),
      callRemote: async () => { try { return await open(ctx) } catch (cause) { throw makeRpcError(cause) } },
      openSession: id => opened.push(id),
      unarchiveSession: async () => {
        ctx.registry.archivedSessionIds = []
        space.managerSessionId = ORDINARY_ID
      },
    }
    let tree = harness.reset(props)
    await findAll(tree, n => n.type === 'button')[0].props.onClick()
    tree = harness.render(props)
    await findAll(tree, n => n.type === 'button' && textOf(n).includes('取消归档并打开原主管'))[0].props.onClick()
    tree = harness.render(props)
    assert.deepEqual(opened, [])
    const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
    assert.match(textOf(alert), /绑定已变更/)
  }
})
