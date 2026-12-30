import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

function createPool() {
  return { stateVars: [], refVars: [], effects: [], stateIndex: 0, refIndex: 0, effectIndex: 0 }
}

function loadHarness({ lang = 'zh', rpcCall } = {}) {
  const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/dsh-ghost-hive/client.js')
  const sandbox = { setTimeout: () => 0, clearTimeout: () => {}, window: { __ModuleLoader__: { load(reg) { sandbox.registration = reg } } } }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ SpaceDetail, SpacesPage, RepoCard, DeleteSpace, OwnerAsyncPanel, repoMatchesFilter, repoListOf })\n' + anchor)
  let captured = null
  sandbox.window.__testCapture = value => { captured = value }
  vm.runInNewContext(code, sandbox, { filename: clientPath })

  const dicts = {}
  const pools = { detail: createPool(), page: createPool(), card: createPool() }
  let active = pools.detail
  let idSeq = 0

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return false
    return true
  }
  function flushEffects(pool) {
    for (const slot of pool.effects) {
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
      const i = active.stateIndex++
      if (!(i in active.stateVars)) active.stateVars[i] = typeof init === 'function' ? init() : init
      const setValue = value => { active.stateVars[i] = typeof value === 'function' ? value(active.stateVars[i]) : value }
      return [active.stateVars[i], setValue]
    },
    useRef(init) {
      const i = active.refIndex++
      if (!(i in active.refVars)) active.refVars[i] = { current: init }
      return active.refVars[i]
    },
    useEffect(fn, deps) {
      const i = active.effectIndex++
      const prev = active.effects[i]
      if (!prev || !depsEqual(prev.deps, deps)) active.effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'test-id-' + (++idSeq),
  }

  const plugin = sandbox.registration.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require ' + name)
  })
  let registeredMain = null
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
    connection: { rpc: { call: rpcCall ?? (async () => ({ ok: true, value: {} })) } },
    get: () => null,
  })

  const renderWith = (pool, fn, props) => {
    active = pool
    pool.stateIndex = 0
    pool.refIndex = 0
    pool.effectIndex = 0
    idSeq = 0
    const tree = fn(props)
    flushEffects(pool)
    return tree
  }

  const injected = registeredMain.inject()
  return {
    captured,
    t: injected.t,
    callRemote: injected.callRemote,
    renderDetail: props => renderWith(pools.detail, captured.SpaceDetail, props),
    renderPage: props => renderWith(pools.page, captured.SpacesPage, props),
    renderCard: props => renderWith(pools.card, captured.RepoCard, props),
    renderAsync: props => renderWith(pools.card, captured.OwnerAsyncPanel, props),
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
function hasClass(n, cls) { return String(n.props?.className ?? '').split(/\s+/).includes(cls) }
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

function makeRepo(index, spaceId = 'sp-61') {
  const isCoord = index === 0
  return {
    workspaceId: 'ws-' + String(index).padStart(3, '0'),
    repoName: isCoord ? 'coord-hub' : (index === 7 ? 'alpha-engine' : 'repo-' + index),
    displayName: isCoord ? '协调主仓' : (index === 7 ? 'Alpha 引擎仓' : '仓库' + index),
    workspaceTitle: '工作区 ' + index,
    workspacePath: '/work/' + (isCoord ? 'coord-hub' : 'repo-' + index),
    multiRepoMode: true,
    devBranch: { name: isCoord ? 'dev' : 'dev-b' + index, source: 'local' },
    remote: { owner: 'org', repo: isCoord ? 'coord-hub' : 'repo-' + index, url: 'https://github.com/org/repo-' + index },
    owner: { id: 'owner-' + index, displayName: '负责人' + index, sessionId: 'sess-' + index },
    account: null,
  }
}

function makeMultiSpace() {
  const coord = makeRepo(0)
  const businessRepos = Array.from({ length: 60 }, (_, i) => makeRepo(i + 1))
  return {
    id: 'sp-61',
    name: '61仓空间',
    multiRepoMode: true,
    coordinationRepo: coord,
    businessRepos,
    color: '#4176e6',
    icon: 'hive',
  }
}

test('repoMatchesFilter supports multi-token AND across name/path/branch/owner/remote and role filter', () => {
  const { captured } = loadHarness()
  const { repoMatchesFilter } = captured
  const repo = makeRepo(7)
  assert.equal(repoMatchesFilter(repo, 'business', 'Alpha ENGINE', 'all'), true)
  assert.equal(repoMatchesFilter(repo, 'business', 'alpha dev-b7', 'business'), true)
  assert.equal(repoMatchesFilter(repo, 'business', 'alpha 负责人7', 'business'), true)
  assert.equal(repoMatchesFilter(repo, 'business', 'github.com/org alpha', 'business'), true)
  assert.equal(repoMatchesFilter(repo, 'business', 'alpha nonexistent', 'business'), false)
  assert.equal(repoMatchesFilter(repo, 'business', 'alpha', 'coord'), false)
  assert.equal(repoMatchesFilter(makeRepo(0), 'coord', 'coord', 'coord'), true)
})

for (const lang of ['zh', 'en']) {
  test('61-repo SpaceDetail localizes all new controls without raw dictionary keys (' + lang + ')', () => {
    const h = loadHarness({ lang })
    const space = makeMultiSpace()
    const tree = h.renderDetail({
      t: h.t, space, snapshot: { spaces: [space], workspaces: [], options: { colors: [], icons: [] } },
      callRemote: h.callRemote, refresh: async () => {}, notify: () => {}, openSession: () => {}, unarchiveSession: async () => {}, startConsult: () => {},
    })
    const cards = findAll(tree, n => n.type === h.captured.RepoCard)
    assert.equal(cards.length, 61, 'all 61 RepoCards mounted')
    assert.equal(cards.filter(c => c.props.hidden).length, 0, 'all cards visible without filter')
    const labels = {
      expand: lang === 'zh' ? '展开匹配项' : 'Expand matches',
      collapse: lang === 'zh' ? '收起匹配项' : 'Collapse matches',
      coord: lang === 'zh' ? '协调仓' : 'Coordination',
      business: lang === 'zh' ? '业务仓' : 'Business',
    }
    const expandBtn = findAll(tree, n => n.props?.['data-hive-action'] === 'expand-matches')[0]
    const collapseBtn = findAll(tree, n => n.props?.['data-hive-action'] === 'collapse-matches')[0]
    assert.equal(textOf(expandBtn), labels.expand)
    assert.equal(textOf(collapseBtn), labels.collapse)
    for (const role of ['all', 'coord', 'business']) {
      const btn = findAll(tree, n => n.props?.['data-hive-role-filter'] === role)[0]
      assert.ok(btn, 'filter button ' + role)
      assert.equal(btn.props['aria-pressed'], role === 'all' ? 'true' : 'false')
    }
    const filterGroupText = textOf(findAll(tree, n => hasClass(n, 'hive-repos-role-filter'))[0])
    assert.ok(filterGroupText.includes(labels.coord) && filterGroupText.includes(labels.business))
    assert.equal(filterGroupText.includes('filterCoord'), false)
    assert.equal(filterGroupText.includes('filterBusiness'), false)

    for (const target of ['manager', 'info', 'coord', 'repos', 'danger']) {
      assert.ok(findAll(tree, n => n.props?.['data-hive-jump'] === target).length === 1, 'quicknav target ' + target)
    }
    const dangerZones = findAll(tree, n => hasClass(n, 'hive-repos-danger'))
    assert.equal(dangerZones.length, 1)
    assert.ok(findAll(dangerZones[0], n => n.type === h.captured.DeleteSpace).length === 1, 'DeleteSpace lives inside danger zone')
  })
}

test('61-repo search and role filter keep non-matching RepoCards mounted and expand/collapse matches works', () => {
  const h = loadHarness({ lang: 'zh' })
  const space = makeMultiSpace()
  const props = {
    t: h.t, space, snapshot: { spaces: [space], workspaces: [], options: { colors: [], icons: [] } },
    callRemote: h.callRemote, refresh: async () => {}, notify: () => {}, openSession: () => {}, unarchiveSession: async () => {}, startConsult: () => {},
  }
  let tree = h.renderDetail(props)
  const searchInput = findAll(tree, n => n.type === 'input' && n.props.type === 'search' && hasClass(n, 'hive-repos-search-input'))[0]
  assert.ok(searchInput, 'repo search input exists')
  searchInput.props.onChange({ target: { value: 'alpha dev-b7' } })
  tree = h.renderDetail(props)
  let cards = findAll(tree, n => n.type === h.captured.RepoCard)
  assert.equal(cards.length, 61, 'filtered-out cards stay mounted (draft preservation)')
  assert.equal(cards.filter(c => !c.props.hidden).length, 1, 'only matching card visible')
  assert.equal(cards.find(c => !c.props.hidden).props.repo.workspaceId, 'ws-007')
  assert.ok(textOf(findAll(tree, n => hasClass(n, 'hive-repos-result-count'))[0]).includes('1 / 61'))

  const locateOptions = findAll(tree, n => n.type === 'option').filter(o => o.props.value)
  assert.equal(locateOptions.length, 1, 'jump-to select lists only matching repos')

  // Role filter to coord while search still active -> no coord matches alpha, empty state shown
  findAll(tree, n => n.props?.['data-hive-role-filter'] === 'coord')[0].props.onClick()
  tree = h.renderDetail(props)
  assert.ok(findAll(tree, n => n.props?.['data-hive-repo-empty'] === 'true').length === 1, 'no-match status shown')
  assert.equal(findAll(tree, n => n.type === h.captured.RepoCard && !n.props.hidden).length, 0)
  assert.ok(findAll(tree, n => hasClass(n, 'hive-repos-section')).every(s => s.props.hidden === true), 'sections with zero visible cards are hidden')

  // Clear search via clear button -> role filter coord remains and shows only coordinator repo
  findAll(tree, n => n.props?.['data-hive-action'] === 'clear-repo-search')[0].props.onClick()
  tree = h.renderDetail(props)
  cards = findAll(tree, n => n.type === h.captured.RepoCard)
  assert.equal(cards.filter(c => !c.props.hidden).length, 1)
  assert.equal(cards.find(c => !c.props.hidden).props.repo.workspaceId, 'ws-000')

  // Switch back to all and expand matches
  findAll(tree, n => n.props?.['data-hive-role-filter'] === 'all')[0].props.onClick()
  tree = h.renderDetail(props)
  findAll(tree, n => n.props?.['data-hive-action'] === 'expand-matches')[0].props.onClick()
  tree = h.renderDetail(props)
  assert.equal(findAll(tree, n => n.type === h.captured.RepoCard).filter(c => c.props.open === true).length, 61)

  findAll(tree, n => n.props?.['data-hive-action'] === 'collapse-matches')[0].props.onClick()
  tree = h.renderDetail(props)
  assert.equal(findAll(tree, n => n.type === h.captured.RepoCard).filter(c => c.props.open === false).length, 61)
})

test('account check uses the bound workspace only on demand and rejects origin drift', async () => {
  const h = loadHarness()
  const space = makeMultiSpace(), repo = space.businessRepos[0]
  repo.remote.host = 'github.com'
  const calls = []
  let remote = repo.remote
  const callRemote = async (method, args) => {
    calls.push([method, args.workspaceId])
    return { remote, account: { status: 'verified', login: 'fixture' } }
  }
  const draw = () => h.renderCard({ t: h.t, space, repo, open: true, callRemote })
  const check = () => findAll(draw(), item => item.props?.['data-hive-action'] === 'check-account')[0].props.onClick()
  draw()
  assert.equal(calls.length, 0)
  await check()
  assert.deepEqual(calls, [['inspectWorkspace', repo.workspaceId]])
  const badge = () => findAll(draw(), item => item.props?.account)[0]?.props.account
  assert.equal(badge().login, 'fixture')
  remote = { ...remote, repo: 'unrelated' }
  await check()
  assert.notEqual(badge()?.login, 'fixture')
  assert.match(textOf(draw()), /远端.*不一致/)
})

test('RepoCard keeps edit form mounted and preserves draft across collapse and SpaceDetail search filtering', async () => {
  const h = loadHarness({ lang: 'zh', rpcCall: async (_api, method) => {
    if (method === 'hive/branches') return { ok: true, value: { branches: [{ name: 'dev-b7' }, { name: 'feature-x' }] } }
    return { ok: true, value: {} }
  } })
  const space = makeMultiSpace()
  const repo = space.businessRepos[6] // ws-007 alpha
  const saved = []
  const baseProps = {
    t: h.t, space, repo, busy: false, callRemote: h.callRemote, openSession: () => {}, startConsult: () => {},
    onSave: async args => { saved.push(args) },
  }
  // Initially collapsed and open controlled false
  let cardTree = h.renderCard({ ...baseProps, open: false, onOpenChange: () => {} })
  assert.ok(findAll(cardTree, n => hasClass(n, 'hive-repos-card-body')).length === 1)
  assert.equal(findAll(cardTree, n => hasClass(n, 'hive-repos-card-body'))[0].props.hidden, true, 'collapsed body uses hidden, stays mounted')

  findAll(cardTree, n => n.props?.['data-hive-action'] === 'edit-repo')[0].props.onClick()
  await tick()
  cardTree = h.renderCard({ ...baseProps, open: true, onOpenChange: () => {} })
  const nameInput = findAll(cardTree, n => n.props?.name === 'displayName')[0]
  assert.ok(nameInput, 'edit form rendered')
  nameInput.props.onChange({ target: { value: '我的未保存草稿' } })

  // Collapse via parent -> draft input value still preserved and draft badge visible
  cardTree = h.renderCard({ ...baseProps, open: false, onOpenChange: () => {} })
  assert.equal(findAll(cardTree, n => n.props?.name === 'displayName')[0].props.value, '我的未保存草稿')
  assert.equal(findAll(cardTree, n => hasClass(n, 'hive-repos-card-body'))[0].props.hidden, true)
  assert.equal(findAll(cardTree, n => n.props?.['data-hive-draft'] === 'true').length, 1, 'draft indicator badge shown while collapsed')

  // Now integrate with SpaceDetail: search away so card is hidden=true, then come back
  const detailProps = {
    t: h.t, space, snapshot: { spaces: [space], workspaces: [], options: { colors: [], icons: [] } },
    callRemote: h.callRemote, refresh: async () => {}, notify: () => {}, openSession: () => {}, unarchiveSession: async () => {}, startConsult: () => {},
  }
  let detailTree = h.renderDetail(detailProps)
  const repoCardNode = findAll(detailTree, n => n.type === h.captured.RepoCard).find(c => c.props.repo.workspaceId === repo.workspaceId)
  assert.equal(repoCardNode.props.hidden, false)
  // Simulate card's openEditor through its own tree via onSave-independent state: verify hidden card keeps mounted
  findAll(detailTree, n => n.type === 'input' && hasClass(n, 'hive-repos-search-input'))[0].props.onChange({ target: { value: 'coord-hub' } })
  detailTree = h.renderDetail(detailProps)
  const hiddenCard = findAll(detailTree, n => n.type === h.captured.RepoCard).find(c => c.props.repo.workspaceId === repo.workspaceId)
  assert.equal(hiddenCard.props.hidden, true, 'non-matching repo card receives hidden prop rather than unmounting')
  assert.equal(saved.length, 0)
})

test('SpacesPage provides space/repo filter when many spaces and narrows sidebar items', async () => {
  const spaces = Array.from({ length: 10 }, (_, i) => ({
    id: 'sp-' + i, name: '空间' + i, multiRepoMode: i % 2 === 1,
    coordinationRepo: i % 2 === 1 ? { workspaceId: 'ws-c' + i, repoName: 'proj' + i } : undefined,
    businessRepos: i % 2 === 1 ? [{ workspaceId: 'ws-b' + i, repoName: 'special-needle-' + i }] : [],
    repo: i % 2 === 0 ? { workspaceId: 'ws-s' + i, repoName: 'single' + i } : undefined,
  }))
  const snapshot = { spaces, workspaces: [], options: { colors: [], icons: [] } }
  const h = loadHarness({ lang: 'zh', rpcCall: async (_api, method) => {
    if (method === 'hive/snapshot') return { ok: true, value: snapshot }
    return { ok: true, value: {} }
  } })
  const props = { t: h.t, callRemote: h.callRemote, openSession: () => {}, unarchiveSession: async () => {}, startConsult: () => {} }
  let tree = h.renderPage(props)
  await tick()
  tree = h.renderPage(props)
  const items = () => findAll(tree, n => hasClass(n, 'hive-space-item'))
  assert.equal(items().length, 10)
  const filterInput = findAll(tree, n => n.type === 'input' && n.props.type === 'search')[0]
  assert.ok(filterInput, 'space filter input rendered for >6 spaces')
  filterInput.props.onChange({ target: { value: 'needle-3' } })
  tree = h.renderPage(props)
  assert.equal(items().length, 1, 'matches repository name inside space')
  assert.ok(textOf(items()[0]).includes('空间3'))
})

test('OwnerAsyncPanel shows delegated session IDs with openSession jump and keeps legacy host-maintenance records honest', async () => {
  const space = { id: 'sp-async', name: '异步空间', multiRepoMode: true, businessRepos: [makeRepo(1, 'sp-async')] }
  const data = {
    counts: { total: 3 },
    items: [
      { taskId: 'ot-new', displayName: 'org/repo-1', operation: 'worktree-ignore', status: 'succeeded', readiness: 'blocked', verification: { ignoreActive: true, accountFixed: true, remoteVerified: false }, source: 'delegated-session', delegate: { sessionId: 'exec-sess-1' } },
      { taskId: 'ot-rcpt', displayName: 'org/repo-2', operation: 'check-status', status: 'running', source: 'delegated-session', sessionId: 'exec-sess-2' },
      { taskId: 'ot-old', displayName: 'org/repo-old', operation: 'account-pin', status: 'succeeded', source: 'host-maintenance', delegate: null },
    ],
  }
  const opened = []
  const h = loadHarness({ lang: 'zh', rpcCall: async (_api, method) => method === 'hive/ownerTasks' ? { ok: true, value: data } : { ok: true, value: {} } })
  const props = { t: h.t, space, callRemote: h.callRemote, openSession: id => opened.push(id) }
  let tree = h.renderAsync(props)
  await tick()
  tree = h.renderAsync(props)
  const fullText = textOf(tree)
  assert.ok(fullText.includes('会话检查全部仓库') && !fullText.includes('后台检查全部仓库'))
  assert.ok(fullText.includes('单独创建 DSH 会话'))
  assert.ok(fullText.includes('exec-sess-1') && fullText.includes('exec-sess-2'))
  assert.ok(fullText.includes('历史宿主维护'))
  assert.match(fullText, /受阻.*开发分支读取失败/)
  const jumpButtons = findAll(tree, n => n.type === 'button' && textOf(n).includes('打开会话'))
  assert.equal(jumpButtons.length, 2, 'only tasks with an execution sessionId show openSession jump')
  jumpButtons[0].props.onClick()
  jumpButtons[1].props.onClick()
  assert.deepEqual(opened, ['exec-sess-1', 'exec-sess-2'])
})
