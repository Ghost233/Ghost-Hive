import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { analyzeModelConfigurationIntent } from '../plugin/dsh-ghost-hive/lib/intake.js'

const source = readFileSync(new URL('../plugin/dsh-ghost-hive/client.js', import.meta.url), 'utf8')
const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"

function loadSettings({ clipboard, nav, rpcCalls = [] } = {}) {
  let factory, settings
  const window = {
    __ModuleLoader__: { load(registration) { factory = registration.factory } },
    capture(value) { settings = value },
  }
  assert.ok(source.includes(anchor))
  vm.runInNewContext(source.replace(anchor, '    window.capture({ ModelSettingsSection, ServiceModelsSection, PANEL_DICTS, ROLES_CSS })\n' + anchor), { window, navigator: { clipboard } })
  let cursor = 0
  const state = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useEffect() {},
    useCallback: fn => fn,
    useId: () => 'test-id',
  }
  const plugin = factory(() => react)
  const render = props => {
    cursor = 0
    return settings.ModelSettingsSection(props)
  }
  const registered = []
  plugin.apply({
    effect: fn => fn(),
    locale: { register() {}, bind: () => key => key },
    slots: { inject: (_name, fn) => fn(), register: (slot, component) => registered.push({ slot, component }) },
    connection: { rpc: { call: async (...args) => { rpcCalls.push(args); return { ok: true, value: {} } } } },
    get: key => key === 'uiWorkspace' ? nav : undefined,
  })
  const main = registered.find(({ slot }) => slot.name === 'main')
  const renderService = props => { cursor = 0; return settings.ServiceModelsSection(props) }
  return { render, renderService, main, dicts: settings.PANEL_DICTS, rolesCss: settings.ROLES_CSS }
}

function find(node, predicate) {
  if (node == null || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = find(child, predicate)
    if (found) return found
  }
  return null
}

const repository = { workspaceId: 'ws-one', repoName: 'one' }
const payload = {
  spaces: [{ id: 'space-one', name: 'One', repo: repository }],
  models: { roles: [{ role: 'execution', label: '执行' }] },
  catalog: [{ provider: 'mock', id: 'alpha', reasoningEfforts: ['high'] }, { provider: 'mock', id: 'beta', reasoningEfforts: ['low'] }],
}

test('model settings drafts the selected catalog route and effort in the chosen workspace', async () => {
  const { render } = loadSettings()
  const opened = []
  const copied = []
  const props = { t: key => key, payload, startModelDraft: (...args) => opened.push(args), copyModelDraft: async text => copied.push(text) }
  const get = key => find(render(props), node => node.props?.id === key)
  const choose = (key, value) => get(key).props.onChange({ target: { value } })
  choose('modelSettingsModel', 'mock/alpha')
  choose('modelSettingsEffort', 'high')
  choose('modelSettingsScope', 'repository')
  const draft = get('modelSettingsDraft').props.value
  assert.equal(analyzeModelConfigurationIntent(draft, { role: 'execution', spaceId: 'space-one', provider: 'mock', model: 'alpha', reasoningEffort: 'high', boundRepositories: [repository] }).allowed, true)
  await get('modelSettingsOpen').props.onClick()
  await get('modelSettingsCopy').props.onClick()
  assert.deepEqual(opened, [['ws-one', draft]])
  assert.deepEqual(copied, [draft])
  choose('modelSettingsModel', 'mock/beta')
  assert.equal(get('modelSettingsEffort').props.value, '')
})

test('multi-repo settings includes the canonical repository key and preserves model ID slashes', async () => {
  const { render } = loadSettings()
  const opened = []
  const props = {
    t: key => key,
    payload: {
      ...payload,
      spaces: [...payload.spaces, { id: 'two', repo: { workspaceId: 'ws-two', remote: { host: 'GitHub.com', owner: 'Acme', repo: 'Beta' } } }],
      catalog: [{ provider: 'magpie-responses', id: 'codex/gpt-6.3-astra', reasoningEfforts: ['low'] }],
    },
    startModelDraft: (...args) => opened.push(args),
  }
  const get = key => find(render(props), node => node.props?.id === key)
  const choose = (key, value) => get(key).props.onChange({ target: { value } })
  const workspace = find(get('modelSettingsWorkspace'), node => node.type === 'option' && node.children.some(text => typeof text === 'string' && text.includes('Acme/Beta')))
  choose('modelSettingsWorkspace', workspace.props.value)
  choose('modelSettingsScope', 'repository')
  choose('modelSettingsModel', 'magpie-responses/codex/gpt-6.3-astra')
  choose('modelSettingsEffort', 'low')
  const draft = '角色 执行 · 范围 本仓 · 仓库 github.com/acme/beta · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'
  assert.equal(get('modelSettingsDraft').props.value, draft)
  await get('modelSettingsOpen').props.onClick()
  assert.deepEqual(opened, [['ws-two', draft]])
  choose('modelSettingsAction', 'follow')
  assert.equal(get('modelSettingsDraft').props.value, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/beta · 跟随全局')
})

test('the registered Hive panel uses native draft initialization and clipboard without a configuration RPC', async () => {
  const calls = []
  const copies = []
  const rpcCalls = []
  const { main } = loadSettings({
    nav: { startSession: (workspaceId, { prompt, whenDraftExists }) => calls.push({ workspaceId, prompt, whenDraftExists }) },
    clipboard: { writeText: async text => { copies.push(text) } },
    rpcCalls,
  })
  assert.ok(main)
  const { startModelDraft, copyModelDraft } = main.slot.inject()
  const prompt = '角色 执行 · 范围 全局 · 模型 mock/alpha'
  startModelDraft('ws-one', prompt)
  await copyModelDraft(prompt)
  assert.deepEqual(calls, [{ workspaceId: 'ws-one', prompt, whenDraftExists: 'keep' }])
  assert.deepEqual(copies, [prompt])
  assert.deepEqual(rpcCalls, [])
})

function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

function textOf(node) {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

test('role overview shows all five effective models, efforts and sources and card click preselects editor', async () => {
  const { render, dicts, rolesCss } = loadSettings()
  const t = key => dicts.zh[key] ?? key
  const opened = []
  const globalRoles = [
    { role: 'space-manager', label: '空间总管', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
    { role: 'repo-owner', label: '仓库负责人', source: 'global', selection: { provider: 'mock', model: 'alpha' } },
    { role: 'execution', label: '执行', source: 'role-default', selection: { provider: 'mock', model: 'beta', reasoningEffort: 'low' } },
    { role: 'review', label: '独立审查', source: 'global', selection: { provider: 'mock', model: 'alpha' } },
    { role: 'arbitration', label: '技术裁定', source: 'host-default', selection: null },
  ]
  const richPayload = {
    spaces: [{ id: 'space-one', name: 'One', repo: { ...repository, remote: { host: 'github.com', owner: 'acme', repo: 'one' } } }],
    models: { global: {}, repository: null, roles: globalRoles },
    catalog: [
      { provider: 'mock', id: 'alpha', name: 'Alpha', reasoningEfforts: ['low', 'high'] },
      { provider: 'mock', id: 'beta', name: 'Beta', reasoningEfforts: ['low'] },
    ],
  }
  const props = { t, payload: richPayload, startModelDraft: (...args) => opened.push(args) }
  const get = key => find(render(props), node => node.props?.id === key)
  const cards = findAll(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))
  assert.equal(cards.length, 5)
  assert.ok(textOf(cards[2]).includes('mock/beta'))
  assert.ok(textOf(cards[2]).includes('low'))
  assert.ok(textOf(cards[2]).includes(t('wizSourceRoleDefault')))
  assert.ok(textOf(cards[4]).includes(t('modelSettingsHostModel')))
  assert.ok(rolesCss.includes('.hive-page .hive-roles-card'))
  assert.ok(!/\.hive-btn(?![a-z-])/.test(rolesCss))

  cards[2].props.onClick()
  assert.equal(get('modelSettingsRole').props.value, 'execution')
  assert.equal(get('modelSettingsModel').props.value, 'mock/beta')
  assert.equal(get('modelSettingsEffort').props.value, 'low')
  const draft = get('modelSettingsDraft').props.value
  assert.equal(draft, '角色 执行 · 范围 全局 · 模型 mock/beta · 强度 low')
  await get('modelSettingsOpen').props.onClick()
  assert.deepEqual(opened, [['ws-one', draft]])
})

test('repository scope switches effective roles and repo keys accurately between independent and follow repositories', () => {
  const { render, dicts } = loadSettings()
  const t = key => dicts.zh[key] ?? key
  const spaceA = { id: 'sa', name: 'A', repo: { workspaceId: 'ws-a', remote: { host: 'github.com', owner: 'Acme', repo: 'One' } } }
  const spaceB = { id: 'sb', name: 'B', repo: { workspaceId: 'ws-b', remote: { host: 'github.com', owner: 'acme', repo: 'two' } } }
  const globalRoles = [
    { role: 'space-manager', label: '空间总管', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
    { role: 'execution', label: '执行', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
  ]
  const byRepository = [
    { spaceId: 'sa', repoKey: 'github.com/acme/one', workspaceId: 'ws-a', mode: 'independent', roles: [
      { role: 'space-manager', label: '空间总管', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
      { role: 'execution', label: '执行', source: 'repository', selection: { provider: 'mock', model: 'beta', reasoningEffort: 'low' } },
    ] },
    { spaceId: 'sb', repoKey: 'github.com/acme/two', workspaceId: 'ws-b', mode: 'follow', roles: [
      { role: 'space-manager', label: '空间总管', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
      { role: 'execution', label: '执行', source: 'global', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'high' } },
    ] },
  ]
  const repoPayload = {
    spaces: [spaceA, spaceB],
    models: { global: {}, repository: null, roles: globalRoles, byRepository },
    catalog: [{ provider: 'mock', id: 'alpha', reasoningEfforts: ['low', 'high'] }, { provider: 'mock', id: 'beta', reasoningEfforts: ['low'] }],
  }
  const { render: rerender } = loadSettings()
  void rerender
  const props = { t, payload: repoPayload }
  const get = key => find(render(props), node => node.props?.id === key)
  const choose = (key, value) => get(key).props.onChange({ target: { value } })
  const overviewText = () => textOf(find(render(props), node => node.props?.className?.split(' ').includes('hive-roles-overview')))
  assert.ok(overviewText().includes(t('modelSettingsGlobal')))

  choose('modelSettingsScope', 'repository')
  assert.ok(overviewText().includes('mock/beta'), 'repository A shows independent execution model')
  assert.ok(overviewText().includes(t('modelSettingsRepoModeIndependent')))
  findAll(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))[1].props.onClick()
  assert.equal(get('modelSettingsDraft').props.value, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/one · 模型 mock/beta · 强度 low')

  choose('modelSettingsWorkspace', JSON.stringify(['sb', 'ws-b']))
  assert.ok(!overviewText().includes('mock/beta'), 'repository B must not show repository A independent model')
  assert.ok(overviewText().includes(t('modelSettingsRepoModeFollow')))
  assert.equal(get('modelSettingsDraft'), null, 'switching repository must not carry repository A draft model into repository B')
  choose('modelSettingsAction', 'follow')
  assert.equal(get('modelSettingsDraft').props.value, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/two · 跟随全局')
  const cards = findAll(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))
  cards[0].props.onClick()
  assert.equal(get('modelSettingsAction').props.value, 'set')
  assert.equal(get('modelSettingsRole').props.value, 'space-manager')
  assert.equal(get('modelSettingsDraft').props.value, '角色 空间总管 · 范围 本仓 · 仓库 github.com/acme/two · 模型 mock/alpha · 强度 high')
  choose('modelSettingsAction', 'follow')
  choose('modelSettingsWorkspace', JSON.stringify(['sa', 'ws-a']))
  assert.equal(get('modelSettingsAction').props.value, 'set')
  assert.equal(get('modelSettingsDraft'), null)
  choose('modelSettingsRole', 'execution')
  assert.equal(get('modelSettingsModel').props.value, 'mock/beta')
})

test('english labels localize roles and sources without changing canonical draft clauses', () => {
  const { render, dicts } = loadSettings()
  const t = key => dicts.en[key] ?? key
  const enPayload = {
    spaces: [{ id: 'space-one', name: 'One', repo: { ...repository, remote: { host: 'github.com', owner: 'acme', repo: 'one' } } }],
    models: { roles: [{ role: 'execution', label: '执行', source: 'role-default', selection: { provider: 'mock', model: 'alpha' } }] },
    catalog: [{ provider: 'mock', id: 'alpha' }],
  }
  const props = { t, payload: enPayload }
  const card = find(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))
  assert.ok(textOf(card).includes('Execution'))
  assert.ok(textOf(card).includes('Role default'))
  find(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card')).props.onClick()
  assert.equal(find(render(props), node => node.props?.id === 'modelSettingsDraft').props.value, '角色 执行 · 范围 全局 · 模型 mock/alpha')
})

test('stale prefilled model or unsupported effort never produces an invalid command draft', () => {
  const { render, dicts } = loadSettings()
  const t = key => dicts.zh[key] ?? key
  const stalePayload = {
    spaces: [{ id: 'space-one', name: 'One', repo: repository }],
    models: { roles: [
      { role: 'space-manager', label: '空间总管', source: 'repository', selection: { provider: 'mock', model: 'retired', reasoningEffort: 'high' } },
      { role: 'execution', label: '执行', source: 'repository', selection: { provider: 'mock', model: 'alpha', reasoningEffort: 'ultra' } },
    ] },
    catalog: [{ provider: 'mock', id: 'alpha', reasoningEfforts: ['high'] }],
  }
  const props = { t, payload: stalePayload }
  const get = key => find(render(props), node => node.props?.id === key)
  findAll(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))[0].props.onClick()
  assert.equal(get('modelSettingsModel').props.value, '')
  assert.equal(get('modelSettingsDraft'), null)
  assert.equal(get('modelSettingsOpen'), null)
  assert.ok(find(render(props), node => node.props?.className === 'hive-roles-warning'))

  findAll(render(props), node => node.props?.className?.split(' ').includes('hive-roles-card'))[1].props.onClick()
  assert.equal(get('modelSettingsModel').props.value, 'mock/alpha')
  assert.equal(get('modelSettingsEffort').props.value, '')
  assert.equal(get('modelSettingsDraft').props.value, '角色 执行 · 范围 全局 · 模型 mock/alpha')
})

test('patrol models edit effort independently, reset on model switch and allow returning to default', async () => {
  const { renderService, dicts } = loadSettings()
  const saved = { provider: 'mock', model: 'a', reasoningEffort: 'high' }
  const payload = { catalog: [{ provider: 'mock', id: 'a', reasoningEfforts: ['low','high'] }, { provider: 'mock', id: 'b', reasoningEfforts: [] }],
    serviceModels: { supervision: { selection: saved, saved }, diagnosis: { selection: saved, saved } } }
  const requests = []
  const props = { payload, t: key => dicts.zh[key] ?? key, callRemote: async (_, args) => { requests.push(args.input); return { effective: args.input } } }
  const get = id => find(renderService(props), node => node.props?.id === 'serviceModel' + id)
  const change = (id, value) => get(id).props.onChange({ target: { value } })
  assert.equal(get('Effort-supervision').props.value, 'high')
  assert.equal(get('Save-supervision').props.disabled, true)
  change('Effort-supervision', 'low')
  assert.equal(get('Save-supervision').props.disabled, false)
  assert.equal(get('Effort-diagnosis').props.value, 'high')
  await get('Save-supervision').props.onClick()
  assert.equal(requests[0].selection.reasoningEffort, 'low')
  change('Select-diagnosis', 'mock/b')
  assert.equal(get('Effort-diagnosis').props.disabled, true)
  assert.equal(get('Effort-diagnosis').props.value, '')
  change('Select-diagnosis', 'mock/a')
  assert.equal(get('Effort-diagnosis').props.value, '')
  await get('Save-diagnosis').props.onClick()
  assert.equal(Object.hasOwn(requests[1].selection, 'reasoningEffort'), false)
})

test('ServiceModelsSection never auto-selects, saves/clears independently, and reports errors clearly', async () => {
  const { renderService, dicts } = loadSettings()
  const t = key => dicts.zh[key] ?? key
  const rpcCalls = []
  let nextError = null
  const callRemote = async (method, args) => {
    rpcCalls.push({ method, args })
    if (nextError) throw nextError
    if (args.input.selection === null) {
      return {
        ok: true,
        service: args.input.service,
        effective: { id: args.input.service, configured: false, selection: null, source: 'none', saved: null, inCatalog: null },
      }
    }
    return {
      ok: true,
      service: args.input.service,
      effective: { id: args.input.service, configured: true, selection: args.input.selection, source: 'saved', saved: args.input.selection, inCatalog: true },
    }
  }
  const savedEvents = []
  const basePayload = {
    catalog: [
      { provider: 'mock', id: 'codex/luna', name: 'Luna' },
      { provider: 'mock', id: 'codex/sol', name: 'Sol' },
    ],
    serviceModels: {
      supervision: { id: 'supervision', configured: false, selection: null, source: 'none', saved: null, inCatalog: null, enabled: true },
      diagnosis: { id: 'diagnosis', configured: true, selection: { provider: 'mock', model: 'removed' }, source: 'saved', saved: { provider: 'mock', model: 'removed' }, inCatalog: false, enabled: true },
    },
  }
  const props = { t, payload: basePayload, callRemote, onSaved: result => savedEvents.push(result) }
  const get = id => find(renderService(props), node => node.props?.id === id)

  // Unconfigured supervision does not auto-select and keeps Save disabled.
  assert.equal(get('serviceModelSelect-supervision').props.value, '')
  assert.equal(get('serviceModelSave-supervision').props.disabled, true)
  assert.equal(get('serviceModelClear-supervision'), null)
  // Stale diagnosis model warns and stays clearable without falling back to supervision.
  assert.equal(get('serviceModelSelect-diagnosis').props.value, '')
  assert.ok(textOf(renderService(props)).includes('不在当前目录'))
  assert.ok(get('serviceModelClear-diagnosis'))

  // Select supervision model and save.
  get('serviceModelSelect-supervision').props.onChange({ target: { value: 'mock/codex/luna' } })
  assert.equal(get('serviceModelSave-supervision').props.disabled, false)
  await get('serviceModelSave-supervision').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(rpcCalls[0])), { method: 'setServiceModel', args: { input: { service: 'supervision', selection: { provider: 'mock', model: 'codex/luna' } } } })
  assert.equal(savedEvents.length, 1)
  assert.match(textOf(find(renderService(props), node => node.props?.['data-service-feedback'] === 'supervision')), /已保存并生效：mock\/codex\/luna/)

  // Error from RPC surfaces as alert without claiming success.
  nextError = new Error('模型不可用')
  get('serviceModelSelect-diagnosis').props.onChange({ target: { value: 'mock/codex/sol' } })
  await get('serviceModelSave-diagnosis').props.onClick()
  const diagFeedback = find(renderService(props), node => node.props?.['data-service-feedback'] === 'diagnosis')
  assert.equal(diagFeedback.props.role, 'alert')
  assert.match(textOf(diagFeedback), /模型不可用/)

  // Clear saved diagnosis choice.
  nextError = null
  await get('serviceModelClear-diagnosis').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(rpcCalls.at(-1))), { method: 'setServiceModel', args: { input: { service: 'diagnosis', selection: null } } })
  assert.match(textOf(find(renderService(props), node => node.props?.['data-service-feedback'] === 'diagnosis')), /已清除已保存配置/)

  // Empty catalog disables selection and save.
  const emptyProps = { t, payload: { catalog: [], serviceModels: basePayload.serviceModels }, callRemote }
  const emptyTree = renderService(emptyProps)
  assert.equal(find(emptyTree, node => node.props?.id === 'serviceModelSelect-supervision').props.disabled, true)
  assert.equal(find(emptyTree, node => node.props?.id === 'serviceModelSave-supervision').props.disabled, true)
  assert.match(textOf(emptyTree), /宿主模型目录暂不可用/)
})
