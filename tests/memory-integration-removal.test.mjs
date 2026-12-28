import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')

// Issue #131: Hive must neither integrate nor probe external memory, whether or
// not an independent OpenViking memory plugin is mounted in the host. These tests
// exercise the real apply() entry and a real owner consultation in an isolated
// stateDir / workspace, asserting zero service lookups, zero policy writes, zero
// prompt injection, zero capability diagnostics and zero config/data mutation.
async function bootWithExternalMemory(present) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-mem-'))
  const stateDir = path.join(root, 'hive-state')
  const workspacePath = path.join(root, 'ws-alpha')
  const ovConfigDir = path.join(workspacePath, '.openviking')
  fs.mkdirSync(ovConfigDir, { recursive: true })
  fs.mkdirSync(path.join(workspacePath, '.git'), { recursive: true })
  const ovConfigs = {
    [path.join(ovConfigDir, 'config.json')]: JSON.stringify({ version: 1, peer: { id: 'shared-root-peer' }, recall: { peer_scope: 'all' } }) + '\n',
    [path.join(ovConfigDir, 'config.local.json')]: JSON.stringify({ version: 1, recall: { enabled: false } }) + '\n',
  }
  for (const [file, text] of Object.entries(ovConfigs)) fs.writeFileSync(file, text)
  const externalPluginDir = path.join(root, 'independent-memory-plugin-data')
  fs.mkdirSync(externalPluginDir, { recursive: true })
  const externalDataFile = path.join(externalPluginDir, 'policies.json')
  const externalDataText = JSON.stringify({ overrides: { 'session-owner-001': 'normal' } }) + '\n'
  fs.writeFileSync(externalDataFile, externalDataText)

  const memoryTouches = []
  const memoryService = new Proxy({
    getSessionPolicy: () => 'normal',
    setSessionPolicy: () => 'off',
    registerPolicyResolver: () => () => {},
  }, {
    get(target, prop, receiver) { memoryTouches.push(`get:${String(prop)}`); return Reflect.get(target, prop, receiver) },
    apply(target, thisArg, args) { memoryTouches.push('apply'); return Reflect.apply(target, thisArg, args) },
  })

  const ctxGetCalls = []
  const listeners = new Map()
  const disposers = []
  const tools = []
  const commands = []
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const members = new Set(['session-caller'])
  let seq = 0
  const workspaceRecord = () => ({ id: 'ws-alpha', title: 'Alpha', path: workspacePath, sessionIds: [...members] })
  const workspaceRegistry = {
    get: id => id === 'ws-alpha' ? workspaceRecord() : undefined,
    list: () => [workspaceRecord()],
  }
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const fn of listeners.get('session/event') ?? []) fn({ id: sessionId }, event)
  }
  const sessionController = {
    async create({ workspaceId }) {
      const sessionId = 'session-owner-001'
      events.set(sessionId, [])
      if (workspaceId === 'ws-alpha') members.add(sessionId)
      liveSessions.set(sessionId, { id: sessionId, append(type, data) { emit(sessionId, type, data) }, snapshotEvents() { return events.get(sessionId) ?? [] } })
      agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
      return { sessionId }
    },
    async rename({ sessionId, title }) { return { sessionId, title, seq: 1 } },
    async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
    async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
    async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
  }
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: { get: sessionId => liveSessions.get(sessionId) },
    agents: { get: sessionId => agents.get(sessionId) },
    permissionPresets: { set() {} },
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: def => commands.push(def) },
    userQuestions: {},
  }
  const ctx = {
    get(name) {
      ctxGetCalls.push(name)
      if (name === 'openvikingMemory') return present ? memoryService : undefined
      return stubs[name]
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== fn))
    },
    emit: noop,
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    logger: stubs.logger,
    workspaceRegistry,
    sessionController,
    sessions: stubs.sessions,
    agents: stubs.agents,
    permissionPresets: stubs.permissionPresets,
    inject(_deps, callback) { return callback(ctx) },
  }

  const fetchCalls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (...args) => { fetchCalls.push(String(args[0])); return Promise.reject(new Error('network disabled in isolated test')) }
  try {
    // Even a stale legacy memoryAdapter config key must be completely ignored.
    apply(ctx, { stateDir, memoryAdapter: { endpoint: 'http://127.0.0.1:1', adminKey: 'sentinel-admin-key', enabled: true } })
    const entry = getHostEntry('dsh-ghost-hive')
    const space = entry.store.createSpace({ name: 'Alpha' })
    entry.store.bindWorkspace({
      spaceId: space.id,
      workspace: { id: 'ws-alpha', title: 'Alpha 工作区', path: workspacePath },
      repoFacts: {
        gitRoot: workspacePath, repoName: 'service-alpha',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
        devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })

    entry.store.setManagerSession({ spaceId: space.id, sessionId: 'session-caller' })
    await resumeManagement(tools.find(t => t.name === 'hive_lifecycle'), 'session-caller', workspacePath)
    // Fire every non-session lifecycle hook the plugin registered.
    for (const fn of listeners.get('agent/created') ?? []) await fn({ agent: { session: { id: 'session-owner-001' } } })
    let preStepResult = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '直接发言' }] }] }
    for (const fn of listeners.get('agent/pre-step') ?? []) {
      preStepResult = await fn({ agent: { session: { id: 'session-owner-001' } }, messages: preStepResult.messages }, async () => preStepResult)
    }

    const capReport = await entry.hiveRemote.capabilities()
    const consultResult = await entry.consult.submitConsultation({
      spaceId: space.id, consultId: 'consult-isolated-1', question: '模块边界是什么？', fromSessionId: 'session-caller', fromLabel: '总管',
    })
    assert.equal(consultResult.delivered, true)
    const status = entry.consult.getStatus(space.id)
    const persistedLedger = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
    const ownerInjects = [...agents.values()].flatMap(a => a.injected).map(m => JSON.stringify(m))
    const prompts = calls.filter(c => c.type === 'prompt').map(c => JSON.stringify(c.request))
    const preStepText = JSON.stringify(preStepResult)

    const result = {
      toolNames: tools.map(t => t.name),
      toolText: JSON.stringify(tools.map(t => ({ name: t.name, description: t.description }))),
      ctxGetCalls,
      memoryTouches,
      fetchCalls,
      preStepListenerCount: (listeners.get('agent/pre-step') ?? []).length,
      preStepText,
      capReport,
      status,
      persistedLedger,
      ownerInjects,
      prompts,
      commandText: JSON.stringify(commands),
    }
    // Snapshot external files before disposers so disposal is checked too.
    for (const dispose of disposers.splice(0)) dispose()
    assert.equal(memoryTouches.length, 0, '插件销毁也不得触碰 openvikingMemory')
    for (const [file, text] of Object.entries(ovConfigs)) assert.equal(fs.readFileSync(file, 'utf8'), text, '不得改写工作区 .openviking 配置')
    assert.equal(fs.readFileSync(externalDataFile, 'utf8'), externalDataText, '不得改写独立记忆插件数据')
    assert.equal(fs.existsSync(path.join(stateDir, 'memory-bindings.json')), false, '不得创建记忆绑定账本')
    return result
  } finally {
    globalThis.fetch = originalFetch
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('独立记忆插件缺席时：真实 apply() 不注册记忆工具、不探测、不注入、不诊断记忆', async () => {
  const r = await bootWithExternalMemory(false)
  assert.equal(r.toolNames.includes('hive_space_memory_search'), false)
  assert.doesNotMatch(r.toolText, /memoryAdapter|openvikingMemory|hive-memory|外部记忆|记忆检索|memory integration/i)
  assert.equal(r.ctxGetCalls.filter(n => n === 'openvikingMemory').length, 0, '不得查找 openvikingMemory 服务')
  assert.deepEqual(r.memoryTouches, [])
  assert.deepEqual(r.fetchCalls, [], '不得发起外部记忆网络请求')
  assert.equal(r.preStepListenerCount, 0, '不得注册记忆召回 pre-step 钩子')
  assert.ok(!r.preStepText.includes('<hive-memory-context>') && !r.preStepText.includes('<openviking-context>'))
  assert.deepEqual(r.capReport.capabilities.map(c => c.id), ['externalSkills', 'githubAuth', 'executionModel', 'workspace', 'supervision'])
  assert.doesNotMatch(JSON.stringify(r.capReport), /OpenViking|memoryAdapter|外部记忆|hive-memory/)
  assert.ok(!('memory' in r.status), '咨询状态不得包含 memory 段')
  assert.ok(r.status.consults.every(c => !('memory' in c)), '咨询记录不得写入 memory 结果')
  assert.ok(!('memory' in r.persistedLedger), 'consults.json 不得写入 memory 账本段')
  for (const text of [...r.ownerInjects, ...r.prompts]) {
    assert.doesNotMatch(text, /外部长期记忆|<hive-memory-context>|openvikingMemory|memoryEnvelope|记忆策略/)
  }
  for (const raw of r.ownerInjects) {
    if (!raw.includes('[HIVE-OWNER-CHARTER] ')) continue
    const line = JSON.parse(raw).content?.[0]?.text ?? ''
    const charterLine = line.split('\n').find(l => l.startsWith('[HIVE-OWNER-CHARTER] '))
    const charter = JSON.parse(charterLine.slice('[HIVE-OWNER-CHARTER] '.length))
    assert.equal('memory' in charter, false, '负责人章程不得携带 memory 字段')
  }
  for (const p of r.prompts) {
    const text = JSON.parse(p).request?.content?.[0]?.text ?? JSON.parse(p).content?.[0]?.text ?? ''
    if (!text.startsWith('[HIVE-CONSULT-REQUEST] ')) continue
    const envelope = JSON.parse(text.slice('[HIVE-CONSULT-REQUEST] '.length))
    assert.equal('memory' in envelope, false, '咨询信封不得携带 memory 字段')
  }
  assert.doesNotMatch(r.commandText, /memoryAdapter|外部记忆/)
})

test('独立记忆插件存在时：真实 apply() 同样零调用、零策略改写、零注入、零诊断', async () => {
  const r = await bootWithExternalMemory(true)
  assert.equal(r.toolNames.includes('hive_space_memory_search'), false)
  assert.equal(r.ctxGetCalls.filter(n => n === 'openvikingMemory').length, 0, '不得探测或读取 openvikingMemory 服务')
  assert.deepEqual(r.memoryTouches, [], 'openvikingMemory 任何方法/属性都不得被访问')
  assert.deepEqual(r.fetchCalls, [])
  assert.equal(r.preStepListenerCount, 0)
  assert.deepEqual(r.capReport.capabilities.map(c => c.id), ['externalSkills', 'githubAuth', 'executionModel', 'workspace', 'supervision'])
  assert.ok(!('memory' in r.status))
  assert.ok(!('memory' in r.persistedLedger))
  for (const text of [...r.ownerInjects, ...r.prompts]) {
    assert.doesNotMatch(text, /外部长期记忆|<hive-memory-context>|openvikingMemory|记忆策略|memoryEnvelope/)
  }
})

test('外部记忆适配器、专用脚本、专用测试已删除，客户端文案无外部记忆入口', () => {
  const removed = [
    'lib/memory.js',
    'lib/memory-adapter.js',
  ]
  for (const rel of removed) assert.equal(fs.existsSync(path.join(PLUGIN_DIR, rel)), false, `仍存在 ${rel}`)
  for (const rel of [
    'tests/memory.test.mjs', 'tests/memory-adapter.test.mjs', 'tests/capabilities-memory.test.mjs',
    'scripts/run-memory-check.mjs', 'scripts/run-memory-diagnostics-check.mjs', 'scripts/fixtures/memory-e2e-model.mjs',
  ]) assert.equal(fs.existsSync(path.join(REPO, rel)), false, `仍存在 ${rel}`)
  assert.equal(fs.existsSync(path.join(REPO, 'scripts/fixtures/driver-plugin')), false, '仍存在记忆 E2E driver-plugin 目录')
  const clientSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8')
  assert.doesNotMatch(clientSrc, /外部记忆|external memory|memoryAdapter|openvikingMemory/i)
})
