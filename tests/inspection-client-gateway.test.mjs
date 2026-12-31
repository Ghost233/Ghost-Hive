import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openInspectionHistoryStore } from '../plugin/dsh-ghost-hive/lib/inspection-history.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) }
      catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')
const { HiveDiagnosticsService, HIVE_DIAGNOSTICS_NAMESPACE } = await import('../plugin/dsh-ghost-hive/lib/diagnostics-service.js')
const { remoteMethods } = await import('@deepseek-ai/dsh-typert-protocol')
const { TypertGatewayService } = await import('@deepseek-ai/dsh-api-gateway')

function createRealGateway(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-insp-gw-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const issueKey = 'github.com/acme-org/alpha#42'
  const history = openInspectionHistoryStore(path.join(root, 'inspection-history.json'))
  history.append({
    spaceId: 'space-a',
    issueKey,
    role: 'executor',
    status: 'online',
    at: '2026-12-28T02:00:00.000Z',
    adviceFull: 'VERDICT=aligned',
    native: { status: 'aligned', verdict: 'aligned', findings: [], evidence: { found: ['client.js'], missing: [] }, sessionId: 'sup-1' },
  })
  const targets = new Map([
    [issueKey, { issueKey, spaceId: 'space-a', paused: false, inFlight: false, checkable: true, status: 'online' }],
  ])
  const supervision = {
    inspectionHistory: history,
    inspectionSessionIds: () => ['sup-1'],
    inspectionTargets: ({ allowedSpaceIds = null } = {}) => ({
      targets: [...targets.values()]
        .filter(item => allowedSpaceIds === null || allowedSpaceIds.includes(item.spaceId))
        .map(item => ({ ...item })),
      settings: { enabled: true, overallPaused: false, concurrency: 1, intervalMs: 60_000 },
    }),
    setTargetPaused: async (key, paused) => {
      const current = targets.get(key)
      if (!current) throw new Error('missing target')
      targets.set(key, { ...current, paused })
    },
    checkTargetNow: async key => ({
      checked: [{ issueKey: key, status: 'online' }],
      skipped: [],
    }),
  }
  const services = {}
  const baseCtx = {
    get: name => services[name],
    extend: () => baseCtx,
    on: () => () => {},
    emit: () => {},
    effect: fn => (typeof fn === 'function' ? fn() : undefined) ?? (() => {}),
    inject: (deps, cb) => { if (deps.every(d => services[d] !== undefined)) return cb(baseCtx) },
    reflect: { provide: (name, value) => { services[name] = value }, props: { hiveRemote: { type: 'service' } } },
    typert: { local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] }, contexts: { getHost: () => undefined } },
    remoteAccess: { decide: () => ({ kind: 'allow' }) },
  }
  const store = { listSpaces: () => [{ id: 'space-a', name: '空间A' }] }
  const remote = new HiveRemoteService(baseCtx, { store, workspaceRegistry: { list: () => [] }, supervision })
  services.hiveRemote = remote
  const gateway = new TypertGatewayService(baseCtx, {})
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  return { issueKey, gateway, peer, targets, baseCtx, services, root }
}

test('owner can prepare rules without Auto and toggle only while connected', async t => {
  const { gateway, peer, baseCtx, services, root } = createRealGateway(t)
  const { registerRuleSettings } = await import('../plugin/dsh-ghost-hive/lib/approval-stats/settings.js')
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'ws', sessionIds: ['worker'] }] })
  ctx.provide('profileContext', { dir: root })
  const settings = services.hiveRuleSettings = registerRuleSettings(ctx, root, null)
  assert.ok(settings, 'Station registers rule management without an exported profile directory')
  baseCtx.reflect.props.hiveRuleSettings = { type: 'service' }
  baseCtx.extend = fields => ctx.extend(fields)
  assert.equal(gateway.claimsEndpoint('hiveRuleSettings/manage'), true)
  const rpc = (input, user = peer) => gateway.dispatchRpc('hiveRuleSettings/manage', { args: { input } }, new AbortController().signal, user)
  const list = await rpc({ action: 'list' })
  assert.ok(list.ok, list.error?.message)
  assert.equal(list.value.enabled, false)
  assert.equal(list.value.connected, false)
  const panel = mountClient({ rpcCall: (_api, endpoint, body) => gateway.dispatchRpc(endpoint, JSON.parse(JSON.stringify(body)), new AbortController().signal, peer) })
  const paint = async () => { panel.renderRoot(); await panel.flush(); panel.renderRoot() }
  await paint()
  panel.findButton('设置').props.onClick()
  await paint()
  panel.findButton('自动审核白名单').props.onClick()
  await paint()
  assert.match(panel.textOf(panel.getTree()), /未接入自动审核/)
  assert.ok(panel.findButton('预览授权范围'))
  const controls = () => panel.allNodes(panel.getTree()).find(n => n.props?.className?.includes('hive-rules'))
  const field = type => panel.allNodes(controls()).find(n => n.type === type)
  assert.equal(field('input').props.disabled, true)
  field('select').props.onChange({ target: { value: 'worker' } })
  await paint()
  field('textarea').props.onChange({ target: { value: 'git status' } })
  await paint()
  field('form').props.onSubmit({ preventDefault() {} })
  await paint()
  assert.equal(settings.store.list().length, 0)
  await panel.findButton('确认添加').props.onClick()
  await paint()
  assert.equal(settings.store.list()[0].scope, 'workspace')
  await panel.findButton('撤销').props.onClick()
  await paint()
  assert.equal(settings.store.list().length, 0)
  const toggle = { action: 'toggle', enabled: true }
  assert.equal((await rpc(toggle)).ok, false)
  const add = { action: 'add', sessionId: 'worker', workspaceId: 'ws', rule: { commands: ['git status'] } }
  const guest = { ...peer, principal: { kind: 'remote' } }
  assert.equal((await rpc(add, guest)).ok, false)
  const saved = await rpc(add)
  assert.equal(saved.value.rules.length, 1)
  settings.connected = true
  assert.equal((await rpc(toggle, guest)).ok, false)
  assert.equal((await rpc(toggle)).ok, true)
  assert.equal((await rpc({ action: 'list' })).value.enabled, true)
  assert.equal((await rpc({ action: 'remove', id: saved.value.rules[0].id })).value.rules.length, 0)
})

function mountClient({ rpcCall }) {
  const registeredDicts = new Map()
  let mainReg = null
  const instances = new Map()
  let active = null
  let pendingEffects = []
  const Fragment = Symbol('Fragment')

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = {
    useState(init) {
      const i = active.cursor++
      const h = active.hooks[i] ?? { value: typeof init === 'function' ? init() : init }
      active.hooks[i] = h
      return [h.value, next => { h.value = typeof next === 'function' ? next(h.value) : next }]
    },
    useRef(init) { const i = active.cursor++; return active.hooks[i] ?? (active.hooks[i] = { current: init }) },
    useMemo(fn, deps) {
      const i = active.cursor++
      const prev = active.hooks[i]
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      active.hooks[i] = { value, deps }
      return value
    },
    useCallback(fn, deps) { return hooks.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const i = active.cursor++
      const prev = active.hooks[i]
      if (prev && sameDeps(prev.deps, deps)) return
      const slot = prev ?? { deps: null, cleanup: null }
      active.hooks[i] = slot
      pendingEffects.push({ slot, fn, deps })
    },
  }
  const React = {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }),
    ...hooks,
  }

  function renderNode(node, keyPath) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((child, idx) => renderNode(child, `${keyPath}[${idx}]`)).filter(v => v !== null)
    const { type, props } = node
    if (type === Fragment) return renderNode(props?.children, keyPath + '/frag')
    if (typeof type === 'function') {
      const id = `${keyPath}#${type.name || 'fn'}`
      const inst = instances.get(id) ?? { hooks: [], cursor: 0 }
      instances.set(id, inst)
      inst.cursor = 0
      const prevActive = active
      active = inst
      const out = type(props)
      active = prevActive
      return renderNode(out, keyPath + '/out')
    }
    return { type, props, children: renderNode(props?.children, keyPath + '/c') }
  }

  let rootComp = null, rootProps = null, lastTree = null
  function renderRoot() {
    pendingEffects = []
    const rootInst = instances.get('ROOT') ?? { hooks: [], cursor: 0 }
    instances.set('ROOT', rootInst)
    rootInst.cursor = 0
    active = rootInst
    const out = rootComp(rootProps)
    active = null
    const tree = renderNode(out, '$')
    for (const item of pendingEffects.splice(0)) {
      if (typeof item.slot.cleanup === 'function') item.slot.cleanup()
      const cleanup = item.fn()
      item.slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      item.slot.deps = item.deps
    }
    lastTree = tree
    return tree
  }

  const sandbox = {
    console,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => {},
    window: { __ModuleLoader__: { load: ({ factory }) => { sandbox.__factory = factory } } },
  }
  const source = fs.readFileSync(path.resolve('plugin/dsh-ghost-hive/client.js'), 'utf8')
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mod = sandbox.__factory(specifier => { if (specifier === 'react') return React; throw new Error(`unexpected require: ${specifier}`) })
  const ctx = {
    effect: fn => { fn(); return () => {} },
    locale: { register: (ns, dicts) => registeredDicts.set(ns, dicts), bind: ns => key => registeredDicts.get(ns)?.zh[key] ?? key },
    slots: { inject: (slot, fn) => fn(), register: (opts, comp) => { if (opts.name === 'main') mainReg = { opts, comp }; return () => {} } },
    connection: { rpc: { call: rpcCall } },
    get: () => undefined,
  }
  mod.apply(ctx)
  if (!mainReg) throw new Error('main slot component not registered')
  rootComp = mainReg.comp
  rootProps = mainReg.opts.inject()

  function allNodes(node, out = []) {
    if (node === null || node === undefined || typeof node === 'string') return out
    if (Array.isArray(node)) { node.forEach(n => allNodes(n, out)); return out }
    out.push(node)
    allNodes(node.children, out)
    return out
  }
  function textOf(node) {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string') return node
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.children)
  }
  const findButton = label => allNodes(lastTree).find(n => n.type === 'button' && textOf(n.children) === label)
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise(r => setTimeout(r, 10)) }
  return { renderRoot, flush, getTree: () => lastTree, allNodes, textOf, findButton }
}

test('巡检页通过真实 TypertGatewayService 请求 hive/inspectionTargets 与控制接口', async t => {
  const { issueKey, gateway, peer } = createRealGateway(t)
  // 反向契约：真实网关拒绝旧载荷 { input: {} }。
  const bad = await gateway.dispatchRpc('hive/inspectionTargets', { args: { input: {} } }, new AbortController().signal, peer)
  assert.equal(bad.ok, false)
  assert.match(bad.error.message, /unexpected "input"/)

  const calls = []
  const h = mountClient({
    rpcCall: async (_apiPath, endpoint, payload) => {
      const wirePayload = JSON.parse(JSON.stringify(payload))
      const result = await gateway.dispatchRpc(endpoint, wirePayload, new AbortController().signal, peer)
      calls.push({ endpoint, payload: wirePayload, ok: result.ok, error: result.ok ? null : result.error.message })
      return result
    },
  })

  h.renderRoot()
  await h.flush()
  h.renderRoot()
  const tabButton = h.findButton('巡检结果')
  assert.ok(tabButton, '巡检结果导航按钮存在')
  tabButton.props.onClick()
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  await h.flush()
  h.renderRoot()

  const targetCalls = calls.filter(c => c.endpoint === 'hive/inspectionTargets')
  assert.ok(targetCalls.length > 0, '挂载巡检页应请求 hive/inspectionTargets')
  assert.deepEqual(targetCalls[0].payload, { args: {} }, '无参数接口 hive/inspectionTargets 必须传空对象 {}')
  assert.equal(targetCalls[0].ok, true, `hive/inspectionTargets 应通过真实网关校验，实际错误: ${targetCalls[0].error}`)
  assert.ok(h.textOf(h.getTree()).includes(issueKey), '页面应渲染返回的受管目标')
  assert.equal(h.allNodes(h.getTree()).some(n => n.props?.role === 'alert'), false, '巡检页不应出现错误提示')

  const historyCalls = calls.filter(c => c.endpoint === 'hive/inspectionHistory')
  assert.ok(historyCalls.length > 0 && historyCalls[0].ok, 'hive/inspectionHistory 应通过真实网关校验')

  const pauseBtn = h.allNodes(h.getTree()).find(n => n.type === 'button' && n.props?.['data-target-action'] === 'toggle')
  assert.ok(pauseBtn, '目标暂停按钮存在')
  await pauseBtn.props.onClick()
  await h.flush()
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  const pauseCalls = calls.filter(c => c.endpoint === 'hive/inspectionSetTargetPaused')
  assert.equal(pauseCalls.length, 1)
  assert.equal(pauseCalls[0].ok, true, `inspectionSetTargetPaused 失败: ${pauseCalls[0].error}`)
  assert.deepEqual(pauseCalls[0].payload, { args: { input: { issueKey, paused: true } } })

  const resumeBtn = h.allNodes(h.getTree()).find(n => n.type === 'button' && n.props?.['data-target-action'] === 'toggle')
  await resumeBtn.props.onClick()
  await h.flush()
  h.renderRoot()
  await h.flush()
  h.renderRoot()

  const checkBtn = h.allNodes(h.getTree()).find(n => n.type === 'button' && n.props?.['data-target-action'] === 'check-now')
  assert.ok(checkBtn, '立即巡检按钮存在')
  await checkBtn.props.onClick()
  await h.flush()
  h.renderRoot()
  const checkCalls = calls.filter(c => c.endpoint === 'hive/inspectionCheckNow')
  assert.equal(checkCalls.length, 1)
  assert.equal(checkCalls[0].ok, true, `inspectionCheckNow 失败: ${checkCalls[0].error}`)
  assert.deepEqual(checkCalls[0].payload, { args: { input: { issueKey } } })
})

test('client.js 所有字面量无参数 Remote 调用均符合真实网关 srcDescriptor', () => {
  const gateway = Object.assign(Object.create(TypertGatewayService.prototype), {
    ctx: { typert: { lookups: { definitions: () => [] }, contexts: { getHost: () => undefined } } },
  })
  const noArgMethods = new Set()
  for (const [proto, serviceKey, namespace] of [
    [HiveRemoteService.prototype, 'hiveRemote', 'hive'],
    [HiveDiagnosticsService.prototype, 'hiveDiagnostics', HIVE_DIAGNOSTICS_NAMESPACE],
  ]) {
    const service = Object.create(proto)
    const binding = { service, serviceKey, namespace }
    for (const marker of remoteMethods(service)) {
      const descriptor = gateway.srcDescriptor(binding, marker, marker.method, `${namespace}/${marker.method}`)
      if (descriptor.parameters.length === 0) noArgMethods.add(marker.method)
    }
  }
  const source = fs.readFileSync(path.resolve('plugin/dsh-ghost-hive/client.js'), 'utf8')
  const re = /callRemote\(\s*(['"])([a-zA-Z0-9_]+)\1\s*,\s*(\{[^)]*\})/g
  const violations = []
  let checked = 0
  let match
  while ((match = re.exec(source))) {
    const method = match[2]
    if (!noArgMethods.has(method)) continue
    checked += 1
    const body = match[3].trim()
    if (body !== '{}') {
      const line = source.slice(0, match.index).split('\n').length
      violations.push({ line, method, body })
    }
  }
  assert.ok(checked > 0, '至少应校验到无参数客户端调用')
  assert.deepEqual(violations, [], `无参数 Remote 方法不得传入多余字段: ${JSON.stringify(violations)}`)
})
