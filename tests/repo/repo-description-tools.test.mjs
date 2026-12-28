import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { REPO_NOTE_MARKER } from '../../plugin/dsh-ghost-hive/lib/owner/repo-note.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

function sampleNote(overrides = {}) {
  return {
    summary: '统一支付网关与对账服务，支撑多业务线收款、退款和日终资金核对。',
    responsibilities: '负责支付下单、渠道适配、退款、对账与结算单生成。',
    boundaries: '不管理用户账户余额，不承载前端页面与风控决策。',
    contracts: '对外提供 REST 支付与退款接口；渠道回调需验签并幂等。',
    keyBusiness: '收款、退款、分账与日终对账是核心业务链路。',
    resources: ['README.md：架构与启动说明'],
    ...overrides,
  }
}

const WEB_CONSOLE_NOTE = {
  summary: '面向运营团队的多租户管理控制台，提供订单查询、权限配置和报表导出。',
  responsibilities: '负责控制台页面、权限配置、报表导出与租户偏好设置。',
  boundaries: '不处理支付资金流，不修改核心交易数据。',
  contracts: '消费核心 REST 接口；向运营提供权限配置与报表导出能力。',
  keyBusiness: '订单查询、权限配置和报表导出。',
  resources: ['README.md：控制台开发与启动说明'],
}

function agent(sessionId, cwd, headerOverrides = {}) {
  return {
    id: sessionId,
    session: {
      id: sessionId,
      header: { cwd, parentSession: null, origin: 'user', delegationDepth: 0, ...headerOverrides },
    },
  }
}

function repoFacts(root, workspaceId, repoName) {
  return {
    gitRoot: path.join(root, workspaceId),
    repoName,
    remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function workspace(root, id, members) {
  return { id, title: id, path: path.join(root, id), sessionIds: members }
}

async function bootTools(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-repo-tools-'))
  const stateDir = path.join(root, 'state')
  const workspaces = new Map([
    ['ws-coord', workspace(root, 'ws-coord', new Set(['session-current-manager']))],
    ['ws-pay', workspace(root, 'ws-pay', new Set(['session-pay-dev']))],
    ['ws-web', workspace(root, 'ws-web', new Set(['session-web-dev']))],
    ['ws-other', workspace(root, 'ws-other', new Set(['session-other-member', 'session-old-manager']))],
    ...(options.extraWorkspace ? [['ws-new', workspace(root, 'ws-new', new Set(['session-new-dev']))]] : []),
  ])
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const hub = store.createSpace({ name: 'Hub', multiRepoMode: true })
  store.enableMultiRepo({ spaceId: hub.id, workspace: { id: 'ws-coord', title: 'coord', path: path.join(root, 'ws-coord') }, repoFacts: repoFacts(root, 'ws-coord', 'coordination-hub') })
  store.bindWorkspace({ spaceId: hub.id, workspace: { id: 'ws-pay', title: 'pay', path: path.join(root, 'ws-pay') }, repoFacts: repoFacts(root, 'ws-pay', 'payments') })
  store.bindWorkspace({ spaceId: hub.id, workspace: { id: 'ws-web', title: 'web', path: path.join(root, 'ws-web') }, repoFacts: repoFacts(root, 'ws-web', 'web-console') })
  store.setManagerSession({ spaceId: hub.id, sessionId: 'session-current-manager' })
  const other = store.createSpace({ name: 'Other' })
  store.bindWorkspace({ spaceId: other.id, workspace: { id: 'ws-other', title: 'other', path: path.join(root, 'ws-other') }, repoFacts: repoFacts(root, 'ws-other', 'other-repo') })
  store.setManagerSession({ spaceId: other.id, sessionId: 'session-ghost-manager' })

  // Test-only seam: manager handoff persistence is outside #134, so model the
  // replaced persisted manager pointer while the plugin still reads store.getSpace.
  let replacedManagerSessionId = null
  const readSpace = store.getSpace.bind(store)
  store.getSpace = spaceId => {
    const space = readSpace(spaceId)
    if (space && spaceId === hub.id && replacedManagerSessionId) space.managerSessionId = replacedManagerSessionId
    return space
  }

  // Historical intake row still names the previous manager; the space's current
  // managerSessionId must win for project-map read/write authorization.
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const repoKey = 'github.com/acme-org/payments'
  intakeStore.takeOver({
    space: hub,
    ref: { host: 'github.com', owner: 'acme-org', repo: 'payments', number: 1, repoKey, key: repoKey + '#1', url: 'https://' + repoKey + '/issues/1' },
    issue: { url: 'https://' + repoKey + '/issues/1', title: '历史工单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' },
    sessionId: 'session-old-manager',
    startRequested: false,
  })

  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const listeners = []
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId)?.push(event)
    for (const listener of [...listeners]) listener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    workspaceRegistry: {
      get(id) { const ws = workspaces.get(id); return ws ? { ...ws, sessionIds: [...ws.sessionIds] } : undefined },
      list() { return [...workspaces.values()].map(ws => ({ ...ws, sessionIds: [...ws.sessionIds] })) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const target = workspaces.get(workspaceId)
        if (!target) throw new Error('unknown workspace ' + workspaceId)
        const sessionId = 'session-owner-' + String(events.size + 1).padStart(3, '0')
        events.set(sessionId, [])
        target.sessionIds.add(sessionId)
        liveSessions.set(sessionId, {
          id: sessionId,
          append(type, data) { emit(sessionId, type, data) },
          snapshotEvents() { return events.get(sessionId) ?? [] },
        })
        agents.set(sessionId, {
          id: sessionId,
          status: 'idle',
          injected: [],
          inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) },
        })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: {
      get(sessionId) { return liveSessions.get(sessionId) },
      values() { return [...liveSessions.values()] },
    },
    permissionPresets: {
      set(session, preset) {
        calls.push({ type: 'preset', sessionId: session.id, preset })
        session.append('permission/preset', { preset })
        session.append('sandbox/mode', { mode: preset === 'read-only' ? 'read-only' : 'workspace-write' })
      },
    },
  }
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: ctx.logger,
    workspaceRegistry: ctx.workspaceRegistry,
    sessionController: ctx.sessionController,
    sessions: ctx.sessions,
    agents: ctx.agents,
    permissionPresets: ctx.permissionPresets,
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const host = {
    workspaceRegistry: ctx.workspaceRegistry,
    sessionController: ctx.sessionController,
    sessions: ctx.sessions,
    agents: ctx.agents,
    permissionPresets: ctx.permissionPresets,
    get: name => stubs[name],
    on: (name, fn) => {
      if (name !== 'session/event') return noop
      listeners.push(fn)
      return () => { const index = listeners.indexOf(fn); if (index >= 0) listeners.splice(index, 1) }
    },
    emit: noop,
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(host),
  }
  const { hiveRemote } = apply(host, { stateDir, ...options })
  const tool = name => captured.find(item => item.name === name)
  await waitForReconciliation(tool('hive_lifecycle'))
  await hiveRemote.changeScheduling('resume', await hiveRemote.schedulingStatus(), true)
  const flush = async () => { await new Promise(resolve => setTimeout(resolve, 15)) }
  const writeNote = (ownerSessionId, payload) => emit(ownerSessionId, 'assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: REPO_NOTE_MARKER + ' ' + JSON.stringify(payload) }] },
  })
  const exec = sessionAgent => ({ agent: sessionAgent, signal: new AbortController().signal })
  const cwd = id => path.join(root, id)
  return { root, stateDir, store, calls, captured, tool, flush, writeNote, exec, cwd, workspaces, dispose: () => { for (const fn of disposers.splice(0)) { try { fn() } catch { /* best-effort cleanup */ } } }, spaces: { hub, other }, replaceManager: sessionId => { replacedManagerSessionId = sessionId }, stateFiles: () => ({ descriptions: path.join(stateDir, 'repo-descriptions.json') }) }
}

test('已注册 hive_read_project_map 校验当前主管和空间内合法来源，拒绝猜测 spaceId 读取其他空间资料', async () => {
  const h = await bootTools()
  try {
    // 生成本空间有效说明，确保“详情”不是空数据下被拒绝。
    const generated = await h.tool('hive_generate_repo_description').execute(
      { spaceId: h.spaces.hub.id, repository: 'payments' },
      h.exec(agent('session-current-manager', h.cwd('ws-coord'))),
    )
    assert.equal(generated.status, 'pending')
    h.writeNote(generated.ownerSessionId, { requestId: generated.requestId, description: sampleNote() })
    await h.flush()

    const read = (spaceId, agentArg, repository) => h.tool('hive_read_project_map').execute(
      repository ? { spaceId, repository } : { spaceId },
      h.exec(agentArg),
    )
    // 现任主管可读概览与详情。
    const managerOverview = await read(h.spaces.hub.id, agent('session-current-manager', h.cwd('ws-coord')))
    assert.equal(managerOverview.map.repositories.find(item => item.repoName === 'payments').summary, sampleNote().summary)
    const managerDetail = await read(h.spaces.hub.id, agent('session-current-manager', h.cwd('ws-coord')), 'payments')
    assert.equal(managerDetail.map.repository.description.keyBusiness, sampleNote().keyBusiness)
    // 绑定工作区内合法来源可读。
    const memberDetail = await read(h.spaces.hub.id, agent('session-pay-dev', h.cwd('ws-pay')), 'payments')
    assert.equal(memberDetail.map.repository.repoName, 'payments')
    // 其他空间的会话即使知道 spaceId 和仓库名，也不能读取本空间概览或详情。
    const outsider = agent('session-other-member', h.cwd('ws-other'))
    await assert.rejects(read(h.spaces.hub.id, outsider), error => error.code === 'SPACE_ACCESS_DENIED')
    await assert.rejects(read(h.spaces.hub.id, outsider, 'payments'), error => error.code === 'SPACE_ACCESS_DENIED')
    // 历史 intake mainSessionId 不再是现任主管：旧会话不在本空间绑定工作区，必须拒绝。
    const historical = agent('session-old-manager', h.cwd('ws-other'))
    await assert.rejects(read(h.spaces.hub.id, historical), error => error.code === 'SPACE_ACCESS_DENIED')
    await assert.rejects(read(h.spaces.hub.id, historical, 'payments'), error => error.code === 'SPACE_ACCESS_DENIED')
    // 登记的 managerSessionId 若已不在主管工作区成员中，也不得据此放行。
    const ghostManager = agent('session-ghost-manager', h.cwd('ws-other'))
    await assert.rejects(read(h.spaces.other.id, ghostManager), error => error.code === 'SPACE_ACCESS_DENIED')
    // 子代理/侧会话拒绝。
    const subagent = agent('session-current-manager', h.cwd('ws-coord'), { parentSession: 'session-parent', origin: 'subagent', delegationDepth: 1 })
    await assert.rejects(read(h.spaces.hub.id, subagent), error => error.code === 'MAIN_SESSION_REQUIRED')
    await assert.rejects(read(h.spaces.hub.id, subagent, 'payments'), error => error.code === 'MAIN_SESSION_REQUIRED')
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
function currentUserTurn(text) {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
}

function nativeAgent(sessionId, cwd, readEvents) {
  const value = agent(sessionId, cwd)
  if (readEvents !== undefined) value.session.readEvents = typeof readEvents === 'function' ? readEvents : async () => readEvents
  return value
}

test('已注册 hive_initialize_repo_descriptions 只在当前原生用户回合明确要求时唤醒：否定、讨论、条件与外部来源全部零副作用', async () => {
  const h = await bootTools()
  try {
    const args = { spaceId: h.spaces.hub.id, repositories: ['payments', 'web-console'], requesterLabel: 'user' }
    const turn = (text, source = { kind: 'user' }) => [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source, content: [{ type: 'text', text }] } },
    ]
    const cases = [
      ['明确否定', currentUserTurn('只读取项目地图，不要初始化仓库说明'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['暂不执行', currentUserTurn('暂时不需要初始化 payments 和 web-console 的仓库说明'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['不初始化', currentUserTurn('不初始化 payments 和 web-console 的仓库说明'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['不想初始化', currentUserTurn('我不想初始化 payments 和 web-console 的仓库说明'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['请求后反悔以后再说', currentUserTurn('请初始化 payments 和 web-console 的仓库说明，以后再说'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['请求后反悔不用了', currentUserTurn('请初始化 payments 和 web-console 的仓库说明，不用了'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['把字句否定', currentUserTurn('别把 payments 和 web-console 的仓库说明初始化了'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['英文否定', currentUserTurn("Please don't initialize payments and web-console descriptions"), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['仅讨论', currentUserTurn('先讨论一下是否初始化 payments 和 web-console 的仓库说明'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['询问影响', currentUserTurn('如果初始化 payments 和 web-console 的仓库说明会怎样？'), 'USER_INITIALIZATION_NOT_REQUESTED'],
      ['外部通知', turn('请初始化 payments 和 web-console 的仓库说明', { kind: 'rpc', rpcId: 'hive:notice:1' }), 'USER_REQUEST_REQUIRED'],
      ['伪装成用户来源的 Hive 回执', turn('请初始化 payments 和 web-console 的仓库说明', { kind: 'user', rpcId: 'hive:notice:1' }), 'USER_REQUEST_REQUIRED'],
      ['无事件来源', undefined, 'USER_REQUEST_REQUIRED'],
      ['空事件流', async () => [], 'USER_REQUEST_REQUIRED'],
      ['仅模型自述', async () => [{ seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '请初始化 payments 和 web-console' }] } } }], 'USER_REQUEST_REQUIRED'],
    ]
    for (const [label, readEvents, code] of cases) {
      const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), readEvents)
      await assert.rejects(
        h.tool('hive_initialize_repo_descriptions').execute(args, h.exec(manager)),
        error => error.code === code,
        label,
      )
      assert.equal(h.calls.filter(call => call.type === 'create' || call.type === 'prompt').length, 0, label + '：拒绝前不得唤醒任何负责人')
    }
    const space = h.store.getSpace(h.spaces.hub.id)
    assert.ok(space.businessRepos.every(repo => repo.owner.sessionId === null), '负例不得留下负责人会话')
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    // 当前原生用户原话只选 payments：参数夹带 web-console 不得越界唤醒。
    const onlyPay = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn('仅初始化 payments 的仓库说明'))
    const limited = await h.tool('hive_initialize_repo_descriptions').execute(args, h.exec(onlyPay))
    assert.deepEqual(limited.items.map(item => item.repoName), ['payments'])
    assert.deepEqual(limited.skipped, [])
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-pay'])
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1)
    const afterLimited = h.store.getSpace(h.spaces.hub.id)
    assert.equal(afterLimited.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null, '未被用户选择的 web-console 不得被唤醒')
    assert.equal(afterLimited.coordinationRepo.owner.sessionId, null)
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册 hive_initialize_repo_descriptions 按当前用户明确选择处理多仓与别名去重，跳过协调仓，参数不能扩权到未选仓库', async () => {
  const h = await bootTools()
  try {
    // 用户只选 payments；即使模型只传 web-console，也不能借单仓参数越权唤醒。
    const onlyPay = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn('仅初始化 payments 的仓库说明'))
    await assert.rejects(
      h.tool('hive_initialize_repo_descriptions').execute({ spaceId: h.spaces.hub.id, repositories: ['web-console'], requesterLabel: '用户已同意' }, h.exec(onlyPay)),
      error => error.code === 'USER_REQUEST_SCOPE_MISMATCH',
    )
    assert.equal(h.calls.filter(call => call.type === 'create' || call.type === 'prompt').length, 0)

    // 明确选择多仓（含协调仓与三种别名写法）：逐仓去重，协调仓跳过，只唤醒两个业务仓。
    const multiText = '请批量初始化仓库说明：coordination-hub、payments、acme-org/payments、ws-web 和 web-console。'
    const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn(multiText))
    const result = await h.tool('hive_initialize_repo_descriptions').execute({
      spaceId: h.spaces.hub.id,
      repositories: ['coordination-hub', 'payments', 'ws-pay', 'acme-org/payments', 'web-console'],
    }, h.exec(manager))
    assert.deepEqual(result.items.map(item => item.repoName), ['payments', 'web-console'])
    assert.deepEqual(result.skipped.map(item => item.repoName), ['coordination-hub'])
    assert.ok(result.items.every(item => item.status === 'pending' && item.created === true && item.delivered === true))
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId).sort(), ['ws-pay', 'ws-web'])
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 2)
    const space = h.store.getSpace(h.spaces.hub.id)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    // 两仓各自交回对应说明，可分别读到名称、简介与详情。
    h.writeNote(result.items[0].ownerSessionId, { requestId: result.items[0].requestId, description: sampleNote() })
    h.writeNote(result.items[1].ownerSessionId, { requestId: result.items[1].requestId, description: { ...sampleNote(), summary: '多租户运营控制台，提供订单查询、权限配置和报表导出。' } })
    await h.flush()
    const overview = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(manager))
    assert.equal(overview.map.repositories.find(item => item.repoName === 'payments').summary, sampleNote().summary)
    assert.equal(overview.map.repositories.find(item => item.repoName === 'web-console').summary, '多租户运营控制台，提供订单查询、权限配置和报表导出。')
    const detail = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id, repository: 'web-console' }, h.exec(manager))
    assert.equal(detail.map.repository.repoName, 'web-console')
    assert.equal(detail.map.repository.description.summary, '多租户运营控制台，提供订单查询、权限配置和报表导出。')
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})


test('已注册 hive_initialize_repo_descriptions 只授权初始化动作实际指向的仓库，不把查询等其他动作当作裸列表延续', async () => {
  const args = h => ({ spaceId: h.spaces.hub.id, repositories: ['payments', 'web-console'], requesterLabel: 'user' })
  const createWorkspaces = h => h.calls.filter(call => call.type === 'create').map(call => call.workspaceId).sort()
  const limitedCases = [
    ['初始化 payments 的仓库说明，web-console 只查看现有简介', ['ws-pay']],
    ['给 payments 初始化说明，顺便看看 web-console 的进度', ['ws-pay']],
    ['web-console 只查看现有简介，初始化 payments 的仓库说明', ['ws-pay']],
    ['先看看 web-console 的进度，再给 payments 初始化仓库说明', ['ws-pay']],
    ['初始化 payments 的仓库说明并查看 web-console 的简介', ['ws-pay']],
    ['请初始化 payments 和 acme-org/payments 的仓库说明，不要初始化 web-console', ['ws-pay']],
  ]
  for (const [text, expected] of limitedCases) {
    const h = await bootTools()
    try {
      const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn(text))
      const result = await h.tool('hive_initialize_repo_descriptions').execute(args(h), h.exec(manager))
      assert.deepEqual(createWorkspaces(h), expected, text)
      assert.deepEqual(result.items.map(item => item.repoName), expected.map(workspace => workspace === 'ws-pay' ? 'payments' : 'web-console'), text)
      const space = h.store.getSpace(h.spaces.hub.id)
      assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null, text + '：仅查询的仓库不得被唤醒')
      assert.equal(h.calls.filter(call => call.type === 'prompt').length, expected.length, text)
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }

  // 前面的查询没有初始化对象，后面的初始化动作也没有点名仓库：范围不清，保守拒绝。
  for (const text of ['web-console 只查看现有简介，初始化仓库说明', '先看看 payments 的进度，再初始化仓库说明']) {
    const h = await bootTools()
    try {
      const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn(text))
      await assert.rejects(
        h.tool('hive_initialize_repo_descriptions').execute(args(h), h.exec(manager)),
        error => error.code === 'USER_SELECTION_REQUIRED',
        text,
      )
      assert.equal(h.calls.filter(call => call.type === 'create' || call.type === 'prompt').length, 0, text)
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }

  // 真正的并列、多仓列表、别名与查询后明确初始化两个仓仍全部授权。
  const multiCases = [
    ['请初始化 payments 和 web-console 的仓库说明', ['ws-pay', 'ws-web']],
    ['payments 和 web-console 的仓库说明，请初始化', ['ws-pay', 'ws-web']],
    ['请初始化 payments，另外 web-console 也一起', ['ws-pay', 'ws-web']],
    ['先看看 payments 的进度，再初始化 payments、ws-web 和 acme-org/payments 的仓库说明', ['ws-pay', 'ws-web']],
  ]
  for (const [text, expected] of multiCases) {
    const h = await bootTools()
    try {
      const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn(text))
      const result = await h.tool('hive_initialize_repo_descriptions').execute(args(h), h.exec(manager))
      assert.deepEqual(createWorkspaces(h), expected, text)
      assert.deepEqual(result.items.map(item => item.repoName).sort(), ['payments', 'web-console'], text)
      assert.equal(h.calls.filter(call => call.type === 'prompt').length, 2, text)
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }
})

test('已注册 hive_initialize_repo_descriptions 仅按显式多仓选择逐仓初始化，绑定不触发，可分别读到名称、简介和详情', async () => {
  const h = await bootTools()
  try {
    const batchTool = h.tool('hive_initialize_repo_descriptions')
    assert.ok(batchTool, '应注册批量初始化仓库说明工具')
    const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn('请批量初始化仓库说明：coordination-hub、payments、ws-web。'))
    const before = h.calls.length
    const initial = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(manager))
    assert.deepEqual(initial.map.repositories.map(item => item.repoName), ['payments', 'web-console'])
    assert.ok(initial.map.repositories.every(item => item.status === 'missing' && item.summary === null))
    assert.equal(h.calls.length, before, '仅绑定并读取项目地图不得创建负责人、修改权限或投递')

    const result = await batchTool.execute({
      spaceId: h.spaces.hub.id,
      repositories: ['coordination-hub', 'payments', 'ws-web', 'payments'],
      requesterLabel: '空间主管',
    }, h.exec(manager))
    assert.equal(result.spaceId, h.spaces.hub.id)
    assert.deepEqual(result.items.map(item => item.repoName), ['payments', 'web-console'])
    assert.deepEqual(result.skipped.map(item => item.repoName), ['coordination-hub'])
    assert.equal(result.skipped[0].status, 'skipped')
    assert.ok(result.items.every(item => item.status === 'pending' && item.created === true && item.delivered === true && item.createdSession === true))
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId).sort(), ['ws-pay', 'ws-web'])
    assert.equal(new Set(result.items.map(item => item.ownerSessionId)).size, 2)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 2)
    assert.match(batchTool.output.render({}, result)[0].text, /批量初始化仓库说明/)
    const space = h.store.getSpace(h.spaces.hub.id)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    assert.equal(h.calls.some(call => call.type === 'create' && call.workspaceId === 'ws-other'), false, '不得影响其他空间的负责人')

    const pay = result.items.find(item => item.repoName === 'payments')
    const web = result.items.find(item => item.repoName === 'web-console')
    const payPrompt = h.calls.find(call => call.type === 'prompt' && call.request.sessionId === pay.ownerSessionId).request.content[0].text
    const webPrompt = h.calls.find(call => call.type === 'prompt' && call.request.sessionId === web.ownerSessionId).request.content[0].text
    assert.match(payPrompt, /payments/)
    assert.doesNotMatch(payPrompt, /web-console/)
    assert.match(webPrompt, /web-console/)
    assert.doesNotMatch(webPrompt, /payments/)
    h.writeNote(pay.ownerSessionId, { requestId: pay.requestId, description: sampleNote() })
    h.writeNote(web.ownerSessionId, { requestId: web.requestId, description: WEB_CONSOLE_NOTE })
    await h.flush()

    const overview = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(manager))
    assert.equal(overview.map.repositories.find(item => item.repoName === 'payments').summary, sampleNote().summary)
    assert.equal(overview.map.repositories.find(item => item.repoName === 'web-console').summary, WEB_CONSOLE_NOTE.summary)
    const payDetail = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id, repository: 'payments' }, h.exec(manager))
    const webDetail = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id, repository: 'web-console' }, h.exec(manager))
    assert.equal(payDetail.map.repository.repoName, 'payments')
    assert.equal(payDetail.map.repository.description.keyBusiness, sampleNote().keyBusiness)
    assert.equal(webDetail.map.repository.repoName, 'web-console')
    assert.equal(webDetail.map.repository.description.keyBusiness, WEB_CONSOLE_NOTE.keyBusiness)
    assert.notEqual(payDetail.map.repository.description.keyBusiness, webDetail.map.repository.description.keyBusiness)

    // 已就绪的两个仓库再次批量提交，只读复用，不产生任何唤醒或权限操作。
    const beforeRepeat = h.calls.length
    const repeat = await batchTool.execute({ spaceId: h.spaces.hub.id, repositories: ['payments', 'web-console'] }, h.exec(manager))
    assert.ok(repeat.items.every(item => item.status === 'ready' && item.reused === true && item.created === false && item.delivered === false))
    assert.equal(h.calls.length, beforeRepeat)
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册 hive_initialize_repo_descriptions 拒绝越权混合选择与空选择，整批不唤醒任何负责人', async () => {
  const h = await bootTools()
  try {
    const batchTool = h.tool('hive_initialize_repo_descriptions')
    assert.ok(batchTool)
    const callBatch = (repositories, sessionAgent) => batchTool.execute({ spaceId: h.spaces.hub.id, repositories }, h.exec(sessionAgent))
    // payments 成员夹带 web-console：整批拒绝，不能先唤醒 payments。
    await assert.rejects(
      callBatch(['payments', 'web-console'], nativeAgent('session-pay-dev', h.cwd('ws-pay'), async () => currentUserTurn('请初始化 payments 和 web-console 的仓库说明'))),
      error => error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    await assert.rejects(callBatch([], agent('session-current-manager', h.cwd('ws-coord'))), error => error.code === 'REPOSITORIES_REQUIRED')
    await assert.rejects(callBatch(undefined, agent('session-current-manager', h.cwd('ws-coord'))), error => error.name === 'ToolArgsError' && /repositories/.test(error.message))
    await assert.rejects(callBatch(['payments', 12], agent('session-current-manager', h.cwd('ws-coord'))), error => error.name === 'ToolArgsError' && /repositories|string/.test(error.message))
    assert.equal(h.calls.length, 0)
    const overview = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.ok(overview.map.repositories.every(item => item.status === 'missing' && item.owner.sessionId === undefined))
    const space = h.store.getSpace(h.spaces.hub.id)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    assert.ok(space.businessRepos.every(repo => repo.owner.sessionId === null))
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})


test('已注册 hive_generate_repo_description 拒绝历史 mainSessionId 越权，允许现任主管按需生成且不唤醒其他负责人', async () => {
  const h = await bootTools()
  try {
    const generate = (spaceId, sessionAgent, repository) => h.tool('hive_generate_repo_description').execute(
      { spaceId, repository },
      h.exec(sessionAgent),
    )
    const before = h.calls.length
    // 历史 mainSessionId 虽留在 intake 记录中，但现任主管已变更，不得再授权生成。
    await assert.rejects(
      generate(h.spaces.hub.id, agent('session-old-manager', h.cwd('ws-other')), 'payments'),
      error => error.code === 'SOURCE_WORKSPACE_MISMATCH' || error.code === 'INVALID_SOURCE' || error.code === 'COORDINATOR_SESSION_REQUIRED',
    )
    assert.equal(h.calls.slice(before).filter(call => call.type === 'create' || call.type === 'prompt').length, 0, '被拒绝的生成不得创建会话或投递')
    // 现任主管（协调工作区）可为目标业务仓生成，只唤醒 payments 负责人。
    const generated = await generate(h.spaces.hub.id, agent('session-current-manager', h.cwd('ws-coord')), 'payments')
    assert.equal(generated.status, 'pending')
    assert.equal(generated.created, true)
    assert.equal(h.calls.slice(before).filter(call => call.type === 'create').length, 1)
    assert.equal(h.calls.slice(before).find(call => call.type === 'create').workspaceId, 'ws-pay')
    assert.equal(h.calls.slice(before).filter(call => call.type === 'prompt').length, 1)
    const space = h.store.getSpace(h.spaces.hub.id)
    assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    h.writeNote(generated.ownerSessionId, { requestId: generated.requestId, description: sampleNote() })
    await h.flush()
    // 生成并持久化后，其他空间成员仍不能读取详情。
    await assert.rejects(
      h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id, repository: 'payments' }, h.exec(agent('session-other-member', h.cwd('ws-other')))),
      error => error.code === 'SPACE_ACCESS_DENIED',
    )
    const detail = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id, repository: 'payments' }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.equal(detail.map.repository.description.summary, sampleNote().summary)
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册 hive_generate_repo_description 支持显式刷新：普通请求复用，目标仓用户与接任主管可刷新并读到新边界，无权限来源不唤醒负责人', async () => {
  const h = await bootTools()
  try {
    const generate = (sessionAgent, extra = {}) => h.tool('hive_generate_repo_description').execute(
      { spaceId: h.spaces.hub.id, repository: 'payments', ...extra },
      h.exec(sessionAgent),
    )
    const promptCount = () => h.calls.filter(call => call.type === 'prompt').length
    const createCount = () => h.calls.filter(call => call.type === 'create').length
    const presetCount = () => h.calls.filter(call => call.type === 'preset').length

    const managerA = agent('session-current-manager', h.cwd('ws-coord'))
    const first = await generate(managerA)
    assert.equal(first.status, 'pending')
    assert.equal(first.refresh, false)
    h.writeNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    await h.flush()

    const basePrompts = promptCount()
    const baseCreates = createCount()
    const basePresets = presetCount()
    const reused = await generate(managerA)
    assert.equal(reused.status, 'ready')
    assert.equal(reused.reused, true)
    assert.equal(reused.refresh, false)
    assert.equal(promptCount(), basePrompts, '未指定刷新时普通请求复用有效说明，不唤醒负责人')
    assert.match(h.tool('hive_generate_repo_description').output.render({}, reused)[0].text, /复用/)

    // 目标业务仓工作区里的真实用户会话可显式刷新，复用原负责人会话。
    const payDev = agent('session-pay-dev', h.cwd('ws-pay'))
    const byUser = await generate(payDev, { refresh: true, requesterLabel: '业务仓用户' })
    assert.equal(byUser.status, 'pending')
    assert.equal(byUser.created, true)
    assert.equal(byUser.refresh, true)
    assert.equal(byUser.baseRevision, 1)
    assert.equal(byUser.ownerSessionId, first.ownerSessionId)
    assert.equal(createCount(), baseCreates, '刷新不新建负责人会话')
    assert.equal(presetCount(), basePresets, '刷新不重设负责人只读权限')
    assert.equal(promptCount(), basePrompts + 1)
    const refreshPrompt = h.calls.filter(call => call.type === 'prompt').at(-1).request
    assert.equal(refreshPrompt.sessionId, first.ownerSessionId)
    assert.match(refreshPrompt.content[0].text, /显式刷新/)
    assert.match(refreshPrompt.content[0].text, /只读/)
    const pendingRender = h.tool('hive_generate_repo_description').output.render({}, byUser)[0].text
    assert.match(pendingRender, /刷新/)
    assert.match(pendingRender, /保留|基准版本/)

    const refreshed = sampleNote({
      summary: '统一支付、退款与分账规则服务，支撑多业务线收款和日终资金核对。',
      responsibilities: '负责支付下单、渠道适配、退款、对账、结算单生成以及新增的分账规则配置。',
      boundaries: '不管理用户账户余额，不承载前端页面、风控决策与营销活动；分账规则仅由支付域维护。',
      keyBusiness: '收款、退款、分账规则配置与日终对账是核心业务链路。',
    })
    h.writeNote(first.ownerSessionId, { requestId: byUser.requestId, description: refreshed })
    await h.flush()

    // 主管更替：旧主管会话已不在空间主工作区成员中，接任主管会话接任并可刷新。
    h.replaceManager('session-new-manager')
    h.workspaces.get('ws-coord').sessionIds.delete('session-current-manager')
    h.workspaces.get('ws-coord').sessionIds.add('session-new-manager')
    const oldManager = agent('session-current-manager', h.cwd('ws-coord'))
    const newManager = agent('session-new-manager', h.cwd('ws-coord'))
    const outsider = agent('session-other-member', h.cwd('ws-other'))
    const subagent = agent('session-subagent', h.cwd('ws-pay'), { parentSession: 'session-pay-dev', origin: 'subagent', delegationDepth: 1 })
    const beforeRejected = promptCount()
    const beforeRejectedCreates = createCount()
    await assert.rejects(generate(oldManager, { refresh: true }), error => error.code === 'SOURCE_WORKSPACE_MISMATCH' || error.code === 'INVALID_SOURCE')
    await assert.rejects(generate(outsider, { refresh: true }), error => error.code === 'SOURCE_WORKSPACE_MISMATCH' || error.code === 'INVALID_SOURCE')
    await assert.rejects(generate(subagent, { refresh: true }), error => error.code === 'SOURCE_WORKSPACE_MISMATCH' || error.code === 'INVALID_SOURCE')
    assert.equal(promptCount(), beforeRejected, '无权限来源不得唤醒负责人')
    assert.equal(createCount(), beforeRejectedCreates, '无权限来源不得创建或重置负责人会话')

    const byNewManager = await generate(newManager, { refresh: true, requesterLabel: '接任主管' })
    assert.equal(byNewManager.status, 'pending')
    assert.equal(byNewManager.refresh, true)
    assert.equal(byNewManager.ownerSessionId, first.ownerSessionId, '接任主管刷新仍复用唯一负责人会话')
    assert.equal(byNewManager.baseRevision, 2)
    assert.equal(createCount(), beforeRejectedCreates)
    assert.equal(presetCount(), basePresets)
    assert.equal(promptCount(), beforeRejected + 1)

    const finalNote = sampleNote({
      summary: '支付、退款与分账规则服务，支撑多业务线收款及日终资金核对。',
      boundaries: '不管理用户账户余额、风控决策与营销活动；分账规则由支付域维护。',
    })
    h.writeNote(first.ownerSessionId, { requestId: byNewManager.requestId, description: finalNote })
    await h.flush()

    const read = (sessionAgent, repository) => h.tool('hive_read_project_map').execute(
      repository ? { spaceId: h.spaces.hub.id, repository } : { spaceId: h.spaces.hub.id },
      h.exec(sessionAgent),
    )
    const overview = await read(newManager)
    const item = overview.map.repositories.find(repo => repo.repoName === 'payments')
    assert.equal(item.status, 'ready')
    assert.equal(item.summary, finalNote.summary)
    assert.equal(item.revision, 3)
    const detail = await read(newManager, 'payments')
    assert.equal(detail.map.repository.description.boundaries, finalNote.boundaries)
    assert.equal(detail.map.repository.description.summary, finalNote.summary)
    assert.equal(detail.map.repository.source.ownerSessionId, first.ownerSessionId)
    assert.ok(h.tool('hive_read_project_map').output.render({}, detail)[0].text.includes(finalNote.boundaries), '接任主管可读到更新的职责边界')
    await assert.rejects(read(oldManager), error => error.code === 'SPACE_ACCESS_DENIED')
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册配置与状态工具及插件轮询：默认每天、间隔可调、无变化零模型、有变化只唤醒一次、停用后不唤醒且释放即停止', async () => {
  let current = Date.parse('2026-12-25T00:00:00.000Z')
  let version = 'a'.repeat(40)
  const h = await bootTools({ repoCheckPollMs: 20, repoCheckNow: () => current, repoCheckReadVersion: () => ({ ok: true, commit: version }) })
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error('等待插件轮询条件超时')
  }
  try {
    const managerAgent = agent('session-current-manager', h.cwd('ws-coord'))
    let currentUserText = '将空间 ' + h.spaces.hub.id + ' 的仓库说明定时检查间隔设为 5 分钟。'
    managerAgent.session.readEvents = async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: currentUserText }] } }]
    const manager = h.exec(managerAgent)
    const status = await h.tool('hive_read_repo_check_status').execute({ spaceId: h.spaces.hub.id }, manager)
    assert.equal(status.enabled, true)
    assert.equal(status.intervalMinutes, 1440)
    const configured = await h.tool('hive_configure_repo_checks').execute({ spaceId: h.spaces.hub.id, intervalMinutes: 5 }, manager)
    assert.equal(configured.intervalMinutes, 5)
    assert.equal(configured.enabled, true)
    const generated = await h.tool('hive_generate_repo_description').execute({ spaceId: h.spaces.hub.id, repository: 'payments' }, manager)
    h.writeNote(generated.ownerSessionId, { requestId: generated.requestId, description: sampleNote() })
    await h.flush()
    const prompts = () => h.calls.filter(call => call.type === 'prompt').length
    const payments = async () => (await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, manager)).map.repositories.find(repo => repo.repoName === 'payments')
    await waitFor(async () => (await payments()).version === version)
    assert.equal(prompts(), 1, '轮询记录基线不唤醒负责人')
    version = 'b'.repeat(40)
    current += 5 * 60_000
    await waitFor(() => prompts() >= 2)
    assert.equal(prompts(), 2, '版本变动只唤醒一次')
    const checkPrompt = h.calls.filter(call => call.type === 'prompt')[1].request.content[0].text
    assert.match(checkPrompt, new RegExp('a'.repeat(40)))
    assert.match(checkPrompt, new RegExp('b'.repeat(40)))
    assert.match(checkPrompt, /unchanged/)
    assert.equal((await payments()).version, 'a'.repeat(40), '负责人回复前基线不提前推进')
    currentUserText = '关闭空间 ' + h.spaces.hub.id + ' 的仓库说明定时检查。'
    const off = await h.tool('hive_configure_repo_checks').execute({ spaceId: h.spaces.hub.id, enabled: false }, manager)
    assert.equal(off.enabled, false)
    version = 'c'.repeat(40)
    current += 5 * 60_000
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(prompts(), 2, '停用后轮询不再检查或唤醒')
    const readStatus = await h.tool('hive_read_repo_check_status').execute({ spaceId: h.spaces.hub.id }, manager)
    assert.equal(readStatus.enabled, false)
    assert.equal(readStatus.intervalMinutes, 5)
  } finally {
    h.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册刷新失败时概览与详情仍读有效说明并显示原因，重试刷新成功后清除失败标记', async () => {
  const h = await bootTools()
  try {
    const manager = agent('session-current-manager', h.cwd('ws-coord'))
    const generate = extra => h.tool('hive_generate_repo_description').execute(
      { spaceId: h.spaces.hub.id, repository: 'payments', ...extra },
      h.exec(manager),
    )
    const first = await generate({})
    h.writeNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    await h.flush()
    const refresh = await generate({ refresh: true })
    assert.equal(refresh.refresh, true)
    h.writeNote(first.ownerSessionId, {
      requestId: refresh.requestId,
      description: sampleNote({ responsibilities: '   ', boundaries: '失败刷新不应写入的新边界' }),
    })
    await h.flush()

    const read = repository => h.tool('hive_read_project_map').execute(
      repository ? { spaceId: h.spaces.hub.id, repository } : { spaceId: h.spaces.hub.id },
      h.exec(manager),
    )
    const overview = await read()
    const item = overview.map.repositories.find(repo => repo.repoName === 'payments')
    assert.equal(item.status, 'ready')
    assert.equal(item.summary, sampleNote().summary)
    assert.match(item.failure.reason, /职责/)
    const overviewText = h.tool('hive_read_project_map').output.render({}, overview)[0].text
    assert.ok(overviewText.includes(sampleNote().summary), '概览仍显示有效简介')
    assert.ok(overviewText.includes(item.failure.reason), '概览应标明刷新失败原因')
    assert.match(overviewText, /最近刷新失败|仍保留/)

    const detail = await read('payments')
    assert.deepEqual(detail.map.repository.description, sampleNote())
    assert.match(detail.map.repository.failure.reason, /职责/)
    const detailText = h.tool('hive_read_project_map').output.render({}, detail)[0].text
    assert.ok(detailText.includes(sampleNote().responsibilities), '详情仍保留原文职责')
    assert.ok(detailText.includes(sampleNote().boundaries), '详情仍保留原文边界')
    assert.ok(!detailText.includes('失败刷新不应写入的新边界'), '失败结果不得写入详情')
    assert.ok(detailText.includes(detail.map.repository.failure.reason), '详情应标明失败原因')
    assert.match(detailText, /最近刷新失败|仍保留/)

    const retry = await generate({ refresh: true })
    assert.equal(retry.refresh, true)
    assert.equal(retry.baseRevision, 1)
    const refreshed = sampleNote({
      summary: '支付、退款与分账规则服务，支撑多业务线收款及日终资金核对。',
      boundaries: '不管理用户账户余额、风控决策与营销活动；分账规则由支付域维护。',
    })
    h.writeNote(first.ownerSessionId, { requestId: retry.requestId, description: refreshed })
    await h.flush()
    const done = await read()
    const doneItem = done.map.repositories.find(repo => repo.repoName === 'payments')
    assert.equal(doneItem.summary, refreshed.summary)
    assert.equal(doneItem.failure, null)
    assert.equal(doneItem.revision, 2)
    const doneText = h.tool('hive_read_project_map').output.render({}, done)[0].text
    assert.ok(doneText.includes(refreshed.summary))
    assert.doesNotMatch(doneText, /最近刷新失败/, '重试成功后不再显示失败原因')
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
test('检查配置权限：未注册会话/普通成员不可读全局或写入，写配置需主管且直接真实用户消息，拒绝全局、子代理、外部来源和参数不一致', async () => {
  const h = await bootTools()
  try {
    const hubId = h.spaces.hub.id
    const outsider = agent('unregistered-session', h.root)
    const member = agent('session-pay-dev', h.cwd('ws-pay'))
    member.session.readEvents = async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '关闭空间 ' + hubId + ' 的仓库说明定时检查。' }] } }]
    const manager = agent('session-current-manager', h.cwd('ws-coord'))
    const setUserText = text => { manager.session.readEvents = async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }] }
    const readStatus = async (args, who) => h.tool('hive_read_repo_check_status').execute(args, h.exec(who))
    const configure = async (args, who) => h.tool('hive_configure_repo_checks').execute(args, h.exec(who))
    const statusReject = (who, args, code) => assert.rejects(() => readStatus(args, who), error => error.code === code)
    // The registered tool schema also refuses an omitted required spaceId before
    // execute runs; both layers close the model-callable global-write path.
    const writeReject = (who, args, code) => assert.rejects(() => configure(args, who), error => error.code === code || (code === 'SPACE_ID_REQUIRED' && error.name === 'ToolArgsError'))

    await statusReject(outsider, {}, 'SPACE_ACCESS_DENIED')
    await statusReject(outsider, { spaceId: hubId }, 'SPACE_ACCESS_DENIED')
    await writeReject(outsider, { enabled: false }, 'SPACE_ID_REQUIRED')
    await writeReject(outsider, { spaceId: hubId, enabled: false }, 'WRITE_ACCESS_DENIED')

    assert.equal((await readStatus({ spaceId: hubId }, member)).enabled, true, '绑定工作区成员可读本空间状态')
    await writeReject(member, { spaceId: hubId, enabled: false }, 'WRITE_ACCESS_DENIED')
    const managerStatus = await readStatus({}, manager)
    assert.equal(managerStatus.enabled, true)
    assert.deepEqual(managerStatus.spaces, {}, '尚无覆盖时只返回默认值，不泄露其他空间设置')

    const validText = '关闭空间 ' + hubId + ' 的仓库说明定时检查。'
    await writeReject(manager, { spaceId: hubId, enabled: false }, 'EXPLICIT_USER_REQUIRED')
    setUserText(validText)
    await writeReject(manager, { enabled: false }, 'SPACE_ID_REQUIRED')
    await writeReject(manager, { spaceId: hubId, enabled: true }, 'ARG_MISMATCH')
    setUserText('要不要关闭空间 ' + hubId + ' 的仓库说明定时检查？')
    await writeReject(manager, { spaceId: hubId, enabled: false }, 'EXPLICIT_USER_REQUIRED')
    setUserText('不要关闭空间 ' + hubId + ' 的仓库说明定时检查。')
    await writeReject(manager, { spaceId: hubId, enabled: false }, 'EXPLICIT_USER_REQUIRED')

    setUserText(validText)
    manager.session.readEvents = async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'cron' }, content: [{ type: 'text', text: validText }] } }]
    await writeReject(manager, { spaceId: hubId, enabled: false }, 'EXPLICIT_USER_REQUIRED')
    manager.session.readEvents = async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: validText }] } }, { type: 'turn/end', data: {} }]
    await writeReject(manager, { spaceId: hubId, enabled: false }, 'EXPLICIT_USER_REQUIRED')

    const subagent = agent('session-child', h.cwd('ws-coord'), { parentSession: 'session-current-manager', origin: 'subagent', delegationDepth: 1 })
    subagent.session.readEvents = manager.session.readEvents
    await writeReject(subagent, { spaceId: hubId, enabled: false }, 'SUBAGENT_FORBIDDEN')
    const external = agent('session-external', h.cwd('ws-coord'), { origin: 'external' })
    setUserText(validText)
    external.session.readEvents = manager.session.readEvents
    await writeReject(external, { spaceId: hubId, enabled: false }, 'EXTERNAL_SOURCE_FORBIDDEN')

    assert.equal(fs.existsSync(path.join(h.stateDir, 'repo-description-checks.json')), false, '所有拒绝均零写入')
    assert.equal((await readStatus({ spaceId: hubId }, manager)).enabled, true)

    setUserText(validText)
    const saved = await configure({ spaceId: hubId, enabled: false }, manager)
    assert.equal(saved.enabled, false)
    assert.equal(saved.intervalMinutes, 1440)
    assert.equal((await readStatus({ spaceId: hubId }, manager)).enabled, false)
    assert.deepEqual(Object.keys((await readStatus({}, manager)).spaces), [hubId], '无 spaceId 的读取只包含调用者有权访问的空间覆盖')
  } finally {
    h.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('已注册绑定初始化开关只接受当前原生用户明确指定空间的开启或关闭，模型参数不能代替授权且切换不唤醒', async () => {
  const h = await bootTools()
  try {
    const persisted = () => openHiveStore(path.join(h.stateDir, 'spaces.json')).getSpace(h.spaces.hub.id)
    const setTool = h.tool('hive_set_repo_description_bind_init')
    assert.ok(setTool, '应注册可信用户绑定初始化开关工具')
    const manager = (text, source) => nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn(text).map(event => source && event.type === 'user/message' ? { ...event, data: { ...event.data, source } } : event))
    const args = { spaceId: h.spaces.hub.id, enabled: true }
    assert.equal(persisted().repoDescriptionInitOnBind, false, '默认关闭')
    const rejected = [
      ['模型参数自述开启', args, agent('session-current-manager', h.cwd('ws-coord')), /USER_SETTING_REQUEST_REQUIRED/],
      ['外部 Hive 通知', args, manager('请为空间 Hub 开启绑定业务仓自动生成仓库说明。', { kind: 'user', rpcId: 'hive:notice:9' }), /USER_SETTING_REQUEST_REQUIRED/],
      ['仅询问', args, manager('可以开启 Hub 空间的绑定自动生成仓库说明吗？'), /USER_SETTING_NOT_EXPLICIT/],
      ['讨论', args, manager('先讨论一下是否开启 Hub 的绑定自动仓库说明。'), /USER_SETTING_NOT_EXPLICIT/],
      ['条件假设', args, manager('如果开启 Hub 的绑定时自动生成仓库说明会怎样？'), /USER_SETTING_NOT_EXPLICIT/],
      ['否定开启却传 true', args, manager('不要开启 Hub 空间的绑定时自动生成仓库说明。'), /USER_SETTING_NOT_EXPLICIT|USER_SETTING_SCOPE_MISMATCH/],
      ['开启却传 false', { spaceId: h.spaces.hub.id, enabled: false }, manager('请为空间 Hub 开启绑定时自动生成仓库说明。'), /USER_SETTING_SCOPE_MISMATCH/],
      ['借开启指定其他空间', args, manager('请为空间 Other 开启绑定时自动生成仓库说明。'), /USER_SETTING_SCOPE_MISMATCH/],
      ['夹带关闭与开启', args, manager('请关闭 Hub 的绑定自动生成仓库说明，不不，请开启它。'), /USER_SETTING_NOT_EXPLICIT|USER_SETTING_SCOPE_MISMATCH/],
    ]
    for (const [label, payload, caller, code] of rejected) {
      let seenError = null
      await assert.rejects(setTool.execute(payload, h.exec(caller)), error => { seenError = error; return code.test(error.code ?? '') }, label)
      // diagnostic retained by assertion when rejected
      assert.equal(persisted().repoDescriptionInitOnBind, false, label + '：未授权时保持关闭')
    }
    assert.equal(h.calls.length, 0, '任何开关尝试都不得唤醒负责人')
    const before = h.calls.length
    const enabled = await setTool.execute(args, h.exec(manager('请为空间 Hub 开启新绑定业务仓时自动生成仓库说明的开关。')))
    assert.equal(enabled.enabled, true)
    assert.equal(persisted().repoDescriptionInitOnBind, true)
    assert.equal(h.calls.length, before, '开启开关只写配置，不回溯唤醒已绑定仓库')
    const map = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.ok(map.map.repositories.every(item => item.status === 'missing' && item.owner.sessionId === undefined), '既有仓库仍按需生成')
    const englishOff = await setTool.execute({ spaceId: h.spaces.hub.id, enabled: false }, h.exec(manager('Please turn off automatic repository description generation when binding repos in Hub.')))
    assert.equal(englishOff.enabled, false)
    assert.equal(persisted().repoDescriptionInitOnBind, false)
    assert.equal(h.calls.length, before, '关闭开关也不得调用模型或负责人')
    const enabledAgain = await setTool.execute(args, h.exec(manager('请启用空间 Hub 的绑定生成仓库说明。')))
    assert.equal(enabledAgain.enabled, true)
    assert.equal(persisted().repoDescriptionInitOnBind, true)
    assert.equal(h.calls.length, before)
    assert.match(setTool.output.render({}, enabledAgain)[0].text, /开启/)
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

function makeNativeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Fixture'])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  execFileSync('git', ['-C', dir, 'add', 'README.md'])
  execFileSync('git', ['-C', dir, 'commit', '-m', 'fixture'])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme-org/native-service.git'])
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD'])
  execFileSync('git', ['-C', dir, 'branch', 'dev'])
}

test('原生绑定入口：多仓空间显式开启后真实绑定只唤醒新绑定的目标业务仓一次，重启保留同一说明，重复绑定和关闭均不再唤醒', async () => {
  const h = await bootTools({ extraWorkspace: true })
  try {
    makeNativeRepo(path.join(h.root, 'ws-new'))
    const setTool = h.tool('hive_set_repo_description_bind_init')
    const bindTool = h.tool('hive_bind_workspace')
    const manager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn('请为空间 Hub 开启新绑定业务仓时自动生成仓库说明的开关。'))
    await setTool.execute({ spaceId: h.spaces.hub.id, enabled: true }, h.exec(manager))
    assert.equal(openHiveStore(path.join(h.stateDir, 'spaces.json')).getSpace(h.spaces.hub.id).repoDescriptionInitOnBind, true)
    assert.equal(h.calls.length, 0, '切换开关本身不唤醒任何负责人')

    const bound = await bindTool.execute({ spaceId: h.spaces.hub.id, workspaceId: 'ws-new', devBranch: 'dev' }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.equal(bound.repository.workspaceId, 'ws-new')
    assert.equal(bound.initialization.updated, false, '负责人尚未回复，不能把已投递写成说明已更新')
    assert.equal(bound.initialization.created, true)
    assert.equal(bound.initialization.delivered, true)
    assert.equal(bound.initialization.status, 'pending')
    const bindText = bindTool.output.render({}, bound)[0].text
    assert.match(bindText, /等待负责人回复，尚未更新说明/, '绑定回执不得把已投递写成说明已生成')
    assert.doesNotMatch(bindText, /已按空间开关唤醒目标仓库负责人生成仓库说明/)
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-new'])
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1)
    const prompt = h.calls.find(call => call.type === 'prompt').request.content[0].text
    assert.match(prompt, /只读/)
    assert.match(prompt, /native-service/)
    const persistedSpace = openHiveStore(path.join(h.stateDir, 'spaces.json')).getSpace(h.spaces.hub.id)
    assert.equal(persistedSpace.businessRepos.find(repo => repo.workspaceId === 'ws-new').repoName, 'native-service')
    h.writeNote(bound.initialization.ownerSessionId, { requestId: bound.initialization.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1, '负责人回执只结算说明，不追加第二次唤醒')

    const read = (payload) => h.tool('hive_read_project_map').execute(payload, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    const overview = await read({ spaceId: h.spaces.hub.id })
    const brief = overview.map.repositories.find(item => item.workspaceId === 'ws-new')
    assert.equal(brief.summary, sampleNote().summary, '主管先看到简短职责')
    assert.equal(brief.revision, 1)
    const detail = await read({ spaceId: h.spaces.hub.id, repository: 'ws-new' })
    assert.equal(detail.map.repository.description.keyBusiness, sampleNote().keyBusiness, '按需展开同一版本详情')
    assert.equal(detail.map.repository.revision, brief.revision)

    const callsBeforeRepeat = h.calls.length
    await assert.rejects(bindTool.execute({ spaceId: h.spaces.hub.id, workspaceId: 'ws-new', devBranch: 'dev' }, h.exec(agent('session-current-manager', h.cwd('ws-coord')))), /同一远端仓库只能绑定一次|同一空间内的仓库|同一工作区同时只能绑定一个空间|只能绑定一次|不允许重复绑定/)
    assert.equal(h.calls.length, callsBeforeRepeat, '重复绑定不生成第二份说明、不再唤醒')

    // 重新打开持久化文件相当于宿主重启：开关和新主管读取的同一说明都还在。
    const reopened = openHiveStore(path.join(h.stateDir, 'spaces.json'))
    assert.equal(reopened.getSpace(h.spaces.hub.id).repoDescriptionInitOnBind, true)
    const raw = fs.readFileSync(h.stateFiles().descriptions, 'utf8')
    const records = JSON.parse(raw)
    const persisted = Object.values(records.records).filter(item => item.spaceId === h.spaces.hub.id && item.workspaceId === 'ws-new')
    assert.equal(persisted.length, 1, '只保存一份说明')
    assert.deepEqual(Object.keys(records).sort(), ['pending', 'records', 'version'], '没有第二份简介或额外记录')
    assert.equal(persisted[0].description.summary, sampleNote().summary)

    const offManager = nativeAgent('session-current-manager', h.cwd('ws-coord'), async () => currentUserTurn('请关闭空间 Hub 的绑定生成仓库说明。'))
    const off = await setTool.execute({ spaceId: h.spaces.hub.id, enabled: false }, h.exec(offManager))
    assert.equal(off.enabled, false)
    assert.equal(openHiveStore(path.join(h.stateDir, 'spaces.json')).getSpace(h.spaces.hub.id).repoDescriptionInitOnBind, false)
    assert.equal(h.calls.length, callsBeforeRepeat, '关闭只改配置，不再唤醒')
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('原生绑定入口：默认关闭时真实绑定不创建负责人、不投递，也不生成说明记录', async () => {
  const h = await bootTools({ extraWorkspace: true })
  try {
    const repoDir = path.join(h.root, 'ws-new')
    makeNativeRepo(repoDir)
    execFileSync('git', ['-C', repoDir, 'remote', 'set-url', 'origin', 'https://github.com/acme-org/disabled-service.git'])
    const bound = await h.tool('hive_bind_workspace').execute({ spaceId: h.spaces.hub.id, workspaceId: 'ws-new', devBranch: 'dev' }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.equal(bound.repository.workspaceId, 'ws-new')
    assert.equal(bound.initialization.status, 'skipped')
    assert.equal(bound.initialization.skipped, true)
    assert.equal(bound.initialization.updated, false)
    assert.equal(bound.initialization.delivered, false)
    assert.equal(h.calls.length, 0, '默认关闭时不创建负责人、不改权限、不投递')
    assert.equal(openHiveStore(path.join(h.stateDir, 'spaces.json')).getSpace(h.spaces.hub.id).repoDescriptionInitOnBind, false)
    assert.equal(fs.existsSync(h.stateFiles().descriptions), false, '没有说明记录，也没有第二份简介')
    const map = await h.tool('hive_read_project_map').execute({ spaceId: h.spaces.hub.id }, h.exec(agent('session-current-manager', h.cwd('ws-coord'))))
    assert.equal(map.map.repositories.find(item => item.workspaceId === 'ws-new').status, 'missing')
    assert.equal(h.calls.length, 0)
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})
