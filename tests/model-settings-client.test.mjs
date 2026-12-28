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
  vm.runInNewContext(source.replace(anchor, '    window.capture({ ModelSettingsSection })\n' + anchor), { window, navigator: { clipboard } })
  let cursor = 0
  const state = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = value }]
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
  return { render, main }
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
