import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../plugin/dsh-ghost-hive/index.js'

function createHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-model-route-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const dirs = {
    coord: path.join(root, 'coord'),
    alpha: path.join(root, 'alpha'),
    beta: path.join(root, 'beta'),
    local: path.join(root, 'local'),
    other: path.join(root, 'other'),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })

  const spacesDoc = {
    version: 1,
    spaces: [
      {
        id: 'space-multi',
        name: 'Conso',
        multiRepoMode: true,
        coordinationRepo: {
          workspaceId: 'ws-coord',
          workspacePath: dirs.coord,
          repoName: 'conso-coord',
          remote: { host: 'github.com', owner: 'Acme', repo: 'Conso-Coord' },
          devBranch: null,
          owner: null,
        },
        businessRepos: [
          {
            workspaceId: 'ws-alpha',
            workspacePath: dirs.alpha,
            repoName: 'Alpha',
            remote: { host: 'github.com', owner: 'Acme', repo: 'Alpha' },
            devBranch: { name: 'main' },
            owner: { id: 'owner-alpha' },
          },
          {
            workspaceId: 'ws-beta',
            workspacePath: dirs.beta,
            repoName: 'Beta',
            remote: { host: 'github.com', owner: 'acme', repo: 'beta' },
            devBranch: { name: 'main' },
            owner: { id: 'owner-beta' },
          },
          {
            workspaceId: 'ws-local',
            workspacePath: dirs.local,
            repoName: 'LocalTool',
            remote: null,
            devBranch: { name: 'main' },
            owner: { id: 'owner-local' },
          },
        ],
      },
      {
        id: 'space-other',
        name: 'Other',
        multiRepoMode: false,
        repo: {
          workspaceId: 'ws-other',
          workspacePath: dirs.other,
          repoName: 'other',
          remote: { host: 'github.com', owner: 'other', repo: 'repo' },
          devBranch: { name: 'main' },
          owner: { id: 'owner-other' },
        },
      },
    ],
  }
  fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(spacesDoc, null, 2))

  const wsMap = new Map([
    ['ws-coord', { id: 'ws-coord', path: dirs.coord, sessionIds: ['sess-coord'] }],
    ['ws-alpha', { id: 'ws-alpha', path: dirs.alpha, sessionIds: ['sess-alpha'] }],
    ['ws-beta', { id: 'ws-beta', path: dirs.beta, sessionIds: ['sess-beta'] }],
    ['ws-local', { id: 'ws-local', path: dirs.local, sessionIds: ['sess-local'] }],
    ['ws-other', { id: 'ws-other', path: dirs.other, sessionIds: ['sess-other'] }],
  ])
  const workspaceRegistry = {
    get: id => wsMap.get(id),
    list: () => [...wsMap.values()],
  }

  const catalog = [
    { provider: 'magpie-responses', id: 'codex/gpt-6.3-astra', name: 'Astra', efforts: ['low', 'medium'] },
    { provider: 'magpie-responses/codex', id: 'gpt-6.3-astra', name: 'Decoy', efforts: ['low'] },
  ]
  const llm = {
    listProviders: () => [
      { id: 'magpie-responses' },
      { id: 'magpie-responses/codex' },
    ],
    listModels: async providerId => catalog.filter(item => item.provider === providerId).map(item => ({ provider: item.provider, id: item.id, name: item.name })),
    resolveModelInfo: async (providerId, modelId) => {
      const hit = catalog.find(item => item.provider === providerId && item.id === modelId)
      return hit ? { reasoning: { efforts: hit.efforts.map(id => ({ id })) } } : null
    },
  }

  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm,
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    workspaceRegistry,
    llm,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const configure = captured.find(item => item.name === 'hive_configure_model')
  assert.ok(configure, 'hive_configure_model must be registered')

  const makeAgent = (sessionId, cwd, userText) => ({
    session: {
      id: sessionId,
      header: { cwd, origin: 'user', delegationDepth: 0 },
      readEvents: async () => [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } },
      ],
    },
  })

  const readModels = () => {
    const file = path.join(stateDir, 'models.json')
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  }

  return { configure, dirs, makeAgent, readModels }
}

test('hive_configure_model sets slashed model and follows global for exact target repository', async (t) => {
  const { configure, dirs, makeAgent, readModels } = createHarness(t)

  const setResult = await configure.execute(
    { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
    { agent: makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low') },
  )
  assert.equal(setResult.roles.find(r => r.role === 'execution').source, 'repository')
  assert.equal(readModels().repositories['space-multi:github.com/acme/alpha'].roles.execution.provider, 'magpie-responses')
  assert.equal(readModels().repositories['space-multi:github.com/acme/alpha'].roles.execution.model, 'codex/gpt-6.3-astra')
  assert.equal(readModels().repositories['space-multi:github.com/acme/alpha'].roles.execution.reasoningEffort, 'low')

  await configure.execute(
    { role: 'execution', spaceId: 'space-multi', followGlobal: true },
    { agent: makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 跟随全局') },
  )
  assert.equal(readModels().repositories['space-multi:github.com/acme/alpha'].mode, 'follow')
  assert.equal(readModels().repositories['space-multi:github.com/acme/alpha'].roles.execution.model, 'codex/gpt-6.3-astra')

  await configure.execute(
    { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra' },
    { agent: makeAgent('sess-local', dirs.local, '角色 执行 · 范围 本仓 · 仓库 workspace:ws-local · 模型 magpie-responses/codex/gpt-6.3-astra') },
  )
  assert.equal(readModels().repositories['space-multi:workspace:ws-local'].roles.execution.model, 'codex/gpt-6.3-astra')
  assert.equal(readModels().repositories['space-multi:workspace:ws-local'].roles.execution.reasoningEffort, undefined)

  await configure.execute(
    { role: 'execution', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'medium' },
    { agent: makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 全局 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 medium') },
  )
  assert.equal(readModels().global.roles.execution.provider, 'magpie-responses')
  assert.equal(readModels().global.roles.execution.model, 'codex/gpt-6.3-astra')
  assert.equal(readModels().global.roles.execution.reasoningEffort, 'medium')
})

test('hive_configure_model rejects cross-repo, cross-space, omitted repo, global+repo, wrong slash split, and bad catalog values without writing', async (t) => {
  const { configure, dirs, makeAgent, readModels } = createHarness(t)

  const cases = [
    [
      'cross-repo in same space',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/beta · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      /授权目标仓库.*不一致/,
    ],
    [
      'cross-space call',
      { role: 'execution', spaceId: 'space-other', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/other/repo · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      { code: 'WORKSPACE_MISMATCH' },
    ],
    [
      'multi-repo omitting repo',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      /多仓请写/,
    ],
    [
      'global with repo clause',
      { role: 'execution', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 全局 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      /全局范围不能携带仓库子句/,
    ],
    [
      'uppercase GitHub repo key',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/Acme/Alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      /规范完整值/,
    ],
    [
      'wrong first-slash split against decoy provider',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses/codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low'),
      /与本次调用不一致/,
    ],
    [
      'model missing from catalog',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/not-real', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/not-real · 强度 low'),
      { code: 'MODEL_UNAVAILABLE' },
    ],
    [
      'unsupported reasoning effort',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'xhigh' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 xhigh'),
      { code: 'REASONING_EFFORT_UNAVAILABLE' },
    ],
    [
      'follow with trailing caveat',
      { role: 'execution', spaceId: 'space-multi', followGlobal: true },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 跟随全局，先不执行'),
      /无法识别|多余/,
    ],
    [
      'follow with example clause',
      { role: 'execution', spaceId: 'space-multi', followGlobal: true },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 跟随全局 · 以上仅是示例'),
      /无法识别|多余/,
    ],
    [
      'TOOL-CALL truncation bypass',
      { role: 'execution', spaceId: 'space-multi', followGlobal: true },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 跟随全局 TOOL-CALL 先不执行'),
      /TOOL-CALL/,
    ],
    [
      'multiline set with caveat',
      { role: 'execution', spaceId: 'space-multi', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' },
      makeAgent('sess-alpha', dirs.alpha, '角色 执行 · 范围 本仓 · 仓库 github.com/acme/alpha · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low\n先不执行'),
      /单行/,
    ],
  ]

  const before = readModels()
  for (const [label, args, agent, expected] of cases) {
    await assert.rejects(() => configure.execute(args, { agent }), expected, label)
    assert.deepEqual(readModels(), before, `must not mutate models.json for: ${label}`)
  }
})
