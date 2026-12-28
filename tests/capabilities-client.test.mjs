import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

// Headless React-hook harness: loads the real browser client.js via its ModuleLoader
// wrapper, mounts HivePanel, clicks the Settings tab and Recheck button, and verifies
// rendered impact/remedy text without launching Chrome.
function createHarness({ rpcHandler, copyText = async () => {} }) {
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
    const children = renderNode(props?.children, keyPath + '/c')
    return { type, props, children }
  }

  let rootComp = null, rootProps = null, lastTree = null
  function renderRoot() {
    pendingEffects = []
    active = { hooks: [], cursor: 0 }
    // Root instance must also persist across renders:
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
    navigator: { clipboard: { writeText: copyText } },
    setTimeout: () => {},
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => { sandbox.__factory = factory },
      },
    },
  }
  const source = fs.readFileSync(path.resolve('plugin/dsh-ghost-hive/client.js'), 'utf8')
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mod = sandbox.__factory(specifier => { if (specifier === 'react') return React; throw new Error(`unexpected require: ${specifier}`) })
  const ctx = {
    effect: fn => { fn(); return () => {} },
    locale: { register: (ns, dicts) => registeredDicts.set(ns, dicts), bind: ns => key => registeredDicts.get(ns)?.zh[key] ?? key },
    slots: { inject: (slot, fn) => fn(), register: (opts, comp) => { if (opts.name === 'main') mainReg = { opts, comp }; return () => {} } },
    connection: { rpc: { call: async (apiPath, method, payload) => ({ ok: true, value: await rpcHandler(method, payload, apiPath) }) } },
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
  return { renderRoot, flush: async () => { for (let i = 0; i < 6; i += 1) await new Promise(r => setTimeout(r, 10)) }, getTree: () => lastTree, allNodes, textOf, findButton }
}

test('Settings tab renders capability impact and remedy from hive/capabilities and supports recheck', async () => {
  let report = {
    version: 1, checkedAt: '2026-12-22T10:00:00.000Z', overall: 'degraded', summary: '受影响能力：执行模型',
    capabilities: [
      { id: 'executionModel', label: '执行模型', status: 'degraded', impact: '空间 B 执行模型不可用；空间 A 不受影响', remedy: '使用 hive_configure_model 改选可用模型', affectedActions: ['派单'], unaffectedActions: ['看板'], detail: 'B 模型不在目录', spaces: [{ spaceId: 'a', spaceName: '空间A', status: 'ok', detail: 'ok' }, { spaceId: 'b', spaceName: '空间B', status: 'unavailable', detail: '缺失模型' }] },
      { id: 'supervision', label: '监督', status: 'unavailable', impact: '仅监督建议不可用', remedy: '配置可用监督模型', affectedActions: ['监督复核'], unaffectedActions: ['基础执行'], detail: '503', spaces: [] },
    ],
  }
  const methods = []
  const h = createHarness({
    rpcHandler: async method => {
      methods.push(method)
      if (method === 'hive/onboarding') return { state: { status: 'completed' } }
      if (method === 'hive/capabilities') return report
      if (method === 'hive/capacity') return { settings: { defaultCapacity: 8, configuredCapacity: 7, effectiveCapacity: 0, paused: true, overrideCapacity: 7, occupied: 0, free: 0, review: { defaultCapacity: 2, configuredCapacity: 0, capacity: 0, overrideCapacity: 0 } } }
      if (method === 'hive/board') return { rows: [] }
      return {}
    },
  })
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  assert.ok(h.findButton('设置'), 'settings tab button exists')
  const tabs = h.allNodes(h.getTree()).filter(n => n.props?.role === 'tab')
  assert.equal(tabs.length, 6)
  let focused = -1
  const children = tabs.map((_, i) => ({ focus: () => { focused = i } }))
  tabs[0].props.onKeyDown({ key: 'ArrowLeft', preventDefault() {}, currentTarget: { parentElement: { children } } })
  assert.equal(focused, 5)
  h.renderRoot()
  assert.equal(h.findButton('设置').props.tabIndex, 0)
  h.findButton('设置').props.onClick()
  await h.flush()
  h.renderRoot()
  await h.flush()
  h.renderRoot()

  assert.ok(!methods.includes('hive/capabilities'), 'Role view does not probe external services')
  const groups = () => h.allNodes(h.getTree()).filter(node => node.props?.["data-settings-section"])
  const visible = () => groups().filter(node => !node.props.hidden).map(node => node.props["data-settings-section"])
  assert.deepEqual(visible(), ['roles'])
  for (const [name, section] of [['巡检模型', 'services'], ['自动调度', 'scheduling'], ['并发名额', 'capacity'], ['外部能力', 'capabilities']]) {
    h.findButton(name).props.onClick()
    h.renderRoot()
    assert.deepEqual(visible(), [section])
    assert.equal(h.findButton(name).props['aria-pressed'], true)
  }
  await h.flush()
  h.renderRoot()
  assert.equal(methods.filter(method => method === 'hive/capabilities').length, 1)
  const field = id => h.allNodes(h.getTree()).find(n => n.props?.id === id).props
  assert.equal(field('hive-capacity-custom').value, '7')
  assert.equal(field('hive-review-capacity-custom').value, '0')
  h.findButton('并发名额').props.onClick()
  h.renderRoot()
  field('hive-capacity-custom').onChange({ target: { value: '9' } })
  h.findButton('外部能力').props.onClick()
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  assert.equal(field('hive-capacity-custom').value, '9')
  assert.ok(!methods.some(name => name.startsWith('hive/set')))
  const before = h.textOf(h.getTree())
  assert.ok(before.includes('外部能力状态与局部降级'))
  assert.ok(before.includes('空间 B 执行模型不可用'))
  assert.ok(before.includes('hive_configure_model'))
  assert.ok(before.includes('仅监督建议不可用'))
  const execCard = h.allNodes(h.getTree()).find(n => n.props?.['data-capability-id'] === 'executionModel')
  assert.equal(execCard.props['data-capability-status'], 'degraded')

  report = { ...report, overall: 'ok', summary: '', capabilities: report.capabilities.map(c => ({ ...c, status: 'ok' })) }
  const callsBefore = methods.filter(m => m === 'hive/capabilities').length
  h.findButton('重新检查').props.onClick()
  await h.flush()
  h.renderRoot()
  assert.ok(methods.filter(m => m === 'hive/capabilities').length > callsBefore, 'Recheck triggers a new remote read')
  assert.ok(h.textOf(h.getTree()).includes('外部能力检查均正常'))
})

test('Inbox copies the exact delivery approval instruction', async () => {
  const command = '批准交付 main=github.com/acme/main#8 repo=github.com/acme/service candidate=' + '1'.repeat(40)
  const clipboard = []
  const h = createHarness({
    copyText: async text => { clipboard.push(text) },
    rpcHandler: async method => {
      if (method === 'hive/onboarding') return { state: { status: 'completed' } }
      if (method === 'hive/board') return { rows: [] }
      if (method !== 'hive/inbox') return {}
      return {
        filters: { all: 0, action: 0, major: 0, delivery: 0, system: 0 },
        delivery: {
          counts: { awaiting: 1, approved: 0, delivered: 0 },
          items: [{ id: 'service#8', mainIssueKey: 'github.com/acme/main#8', repoKey: 'github.com/acme/service', status: 'awaiting-approval', approvalCommand: command }],
        },
      }
    },
  })
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  h.findButton('收件箱').props.onClick()
  h.renderRoot()
  await h.flush()
  h.renderRoot()
  const copy = h.findButton('复制指令')
  assert.ok(copy)
  await copy.props.onClick()
  h.renderRoot()
  assert.deepEqual(clipboard, [command])
  assert.ok(h.findButton('已复制'))
})
