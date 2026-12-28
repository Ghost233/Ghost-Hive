import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'

function linkPeerDependencies(nodeModulesDir) {
  const scopeDir = path.join(nodeModulesDir, '@deepseek-ai')
  fs.mkdirSync(scopeDir, { recursive: true })
  for (const name of ['dsh-tools', 'dsh-home-paths', 'dsh-typert-protocol']) {
    fs.symlinkSync(path.join(RESOURCES, 'node_modules', '@deepseek-ai', name), path.join(scopeDir, name))
  }
}

async function packAndUnpack() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-tr-pack-'))
  const packOut = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--cache', path.join(root, 'npm-cache'), '--json', '--pack-destination', root], {
    cwd: PLUGIN_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(packOut)
  const info = Array.isArray(parsed) ? parsed[0] : (parsed['dsh-ghost-hive'] ?? Object.values(parsed)[0])
  const pkgDir = path.join(root, 'app', 'node_modules', 'dsh-ghost-hive')
  fs.mkdirSync(pkgDir, { recursive: true })
  execFileSync('tar', ['-xzf', path.join(root, info.filename), '-C', pkgDir, '--strip-components=1'])
  linkPeerDependencies(path.join(root, 'app', 'node_modules'))
  return { root, pkgDir, files: info.files.map(f => f.path) }
}

function bindSpace(store, root, workspaceId, repoName) {
  const space = store.createSpace({ name: 'PackedAlpha' })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspaceId, title: 'Alpha WS', path: path.join(root, workspaceId) },
    repoFacts: {
      gitRoot: path.join(root, workspaceId), repoName,
      remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'sess-manager' })
  return store.getSpace(space.id)
}

function issue(number, title) {
  return { url: 'https://github.com/acme-org/service-a/issues/' + number, title, state: 'OPEN', labels: [], bodyExcerpt: '', updatedAt: '2026-12-26T00:00:00Z', closedAt: null }
}

function bootPackedPlugin(pkgDir, stateDir, wsDir) {
  const injected = []
  const agents = new Map()
  for (const id of ['sess-manager', 'sess-owner-b', 'sess-exec-a']) {
    const agent = { id, status: 'idle', injected: [], inject(message) { this.injected.push(message); injected.push({ sessionId: id, message }) } }
    agents.set(id, agent)
  }
  const tools = []
  const commands = new Map()
  let commandHandler = null
  const ctx = {
    get(name) { return this[name] },
    tools: { register(def) { tools.push(def) } },
    commands: { register(def) { commands.set(def.name, def.handler); commandHandler = def.handler } },
    userQuestions: { async ask(req) { return { answers: [{ id: req.questions[0].id, selected: req.questions[0].options[1].label ? ['确认清除 Hive 数据'] : [] }] } } },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    sessionController: {
      async resolveAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : null },
      async list() { return { items: [...agents.keys()].map(sessionId => ({ sessionId })) } },
      async prompt() { return { accepted: true } },
    },
    workspaceRegistry: {
      get: id => (id === 'ws-alpha' ? { id, path: wsDir, sessionIds: ['sess-manager', 'sess-owner-b'] } : undefined),
      list: () => [{ id: 'ws-alpha', path: wsDir, sessionIds: ['sess-manager', 'sess-owner-b'] }],
    },
    permissionPresets: { set() {} },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    jobs: {}, subagents: {}, sessions: {}, llm: {}, permission: {},
    on() {}, emit() {}, reflect: { provide() {} },
    effect(fn) { const cleanup = fn(); return cleanup ?? (() => {}) },
    inject(_deps, callback) { return callback(ctx) },
  }
  return { ctx, tools, commands, injected, agents }
}

test('离线 npm pack 打包嵌套 lib/task-return，解包导入并从真实 index.js 完成回传、去重与清除', async t => {
  const packed = await packAndUnpack()
  try {
    assert.ok(packed.files.includes('lib/task-return/index.js'), 'npm pack files 必须包含 lib/task-return/index.js')
    const entryMod = await import(pathToFileURL(path.join(packed.pkgDir, 'index.js')).href)
    const trMod = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/task-return/index.js')).href)
    assert.equal(typeof entryMod.apply, 'function')
    assert.equal(typeof trMod.createTaskReturnService, 'function')

    const stateDir = path.join(packed.root, 'state')
    const wsDir = path.join(packed.root, 'ws-alpha')
    fs.mkdirSync(wsDir, { recursive: true })

    const { openHiveStore } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/store.js')).href)
    const { openIntakeStore } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/intake-store.js')).href)
    const { openExecutionStore } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/execution-store.js')).href)
    const { parseIssueReference } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/github-issue.js')).href)
    const store = openHiveStore(path.join(stateDir, 'spaces.json'))
    const space = bindSpace(store, packed.root, 'ws-alpha', 'service-a')
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))

    const refA = parseIssueReference('acme-org/service-a#10')
    const a = intakeStore.takeOver({ space, ref: refA, issue: issue(10, '业务独立单'), sessionId: 'sess-owner-b', startRequested: true, claimMainSession: false }).record
    const refB = parseIssueReference('acme-org/service-a#11')
    intakeStore.takeOver({ space, ref: refB, issue: issue(11, '协调主任务'), sessionId: 'sess-manager', startRequested: true, claimMainSession: true })
    const seat = executionStore.acquireSeat({ space, intake: a, slot: { status: 'granted', slotId: 'slot-10', issueKey: a.repoKey + '#10', spaceId: space.id, resources: [] } })
    executionStore.update(seat.record.id, next => { next.sessionId = 'sess-exec-a'; next.originalSessionId = 'sess-exec-a'; next.sessions = [{ sessionId: 'sess-exec-a', reason: 'initial', replaces: null }] })

    const booted = bootPackedPlugin(packed.pkgDir, stateDir, wsDir)
    const { openLifecycleGate } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/lifecycle-gate.js')).href)
    const { RETENTION_SWEEP_MS } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/retention.js')).href)
    const intervals = t.mock.method(globalThis, 'setInterval')
    entryMod.apply(booted.ctx, { stateDir })
    const gate = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
    gate.beginDisable({ reason: 'settings' })
    gate.recordReconciliation({ report: { entries: [] } })
    const sweep = intervals.mock.calls.find(call => call.arguments[1] === RETENTION_SWEEP_MS).arguments[0]
    const original = fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')
    const future = Date.now() + 32 * 86400000
    const clock = t.mock.method(Date, 'now', () => future)
    sweep()
    assert.equal(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'), original, '管理暂停期间不清理过期记录')
    clock.mock.restore()
    gate.manualResume()
    const tool = name => booted.tools.find(t => t.name === name)
    assert.ok(tool('hive_return_task_result'), '真实入口必须登记 hive_return_task_result')
    assert.ok(tool('hive_task_return_batch'), '真实入口必须登记 hive_task_return_batch')

    const r1 = await tool('hive_return_task_result').execute({ reference: 'acme-org/service-a#10', summary: '业务单已交付', evidence: ['https://github.com/acme-org/service-a/pull/101'] }, { agent: { id: 'sess-exec-a' } })
    assert.equal(r1.delivery.recipientSessionId, 'sess-owner-b')
    assert.equal(r1.delivery.route, 'requester')
    const r2 = await tool('hive_return_task_result').execute({ reference: 'acme-org/service-a#11', summary: '主任务已交付', evidence: ['commit:' + 'a'.repeat(40)] }, { agent: { id: 'sess-manager' } })
    assert.equal(r2.delivery.recipientSessionId, 'sess-manager')
    assert.equal(r2.batch.returnedCount, 2)

    const dup = await tool('hive_return_task_result').execute({ reference: 'acme-org/service-a#10', receiptId: r1.delivery.receiptId, summary: '重复回执不应重计', evidence: ['ev-other'] }, { agent: { id: 'sess-exec-a' } })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.batch.returnedCount, 2)
    const { toolReceiptsInRound } = await import(pathToFileURL(path.join(packed.pkgDir, 'lib/supervision/handoff.js')).href)
    const count = value => {
      const name = 'hive_return_task_result', args = { reference: 'acme-org/service-a#10' }
      const content = tool(name).output.render(args, value)
      return toolReceiptsInRound([
        { type: 'tool/call', seq: 2, data: { name, callId: 'return', arguments: JSON.stringify(args) } },
        { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'return', isError: false, content } } },
      ], { userSeq: 1, endSeq: 4 }, r1.delivery.issueKey).count
    }
    assert.equal(count(r1), 1)
    assert.equal(count(dup), 0)
    assert.equal(count(r2), 0)
    const statusToOwner = booted.agents.get('sess-owner-b').injected.filter(m => m.source?.kind === 'hive-status')
    assert.equal(statusToOwner.length, 1, '重复回执不得再次向发起方注入状态')
    const mgrBatch = booted.agents.get('sess-manager').injected.filter(m => m.source?.kind === 'hive-status' && String(m.content[0].text).includes('批次汇总'))
    assert.equal(mgrBatch.length, 2, '两次有效回传各产生一次批次汇总，重复回执不触发新批次汇总')

    const summary = await tool('hive_task_return_batch').execute({ spaceId: space.id }, { agent: { id: 'sess-manager' } })
    assert.equal(summary.totalManaged, 2)
    assert.equal(summary.returnedCount, 2)
    await assert.rejects(
      tool('hive_task_return_batch').execute({ spaceId: space.id }, { agent: { id: 'sess-external-stranger', session: { id: 'sess-external-stranger', header: { id: 'sess-external-stranger' } } } }),
      e => e.code === 'SPACE_ACCESS_DENIED' || e.code === 'UNAUTHORIZED_SESSION',
    )
    await assert.rejects(
      tool('hive_task_return_batch').execute({ spaceId: space.id }, { agent: { id: 'sess-manager', session: { id: 'sess-manager', header: { id: 'sess-manager', parentSession: 'p', origin: 'subagent' } } } }),
      e => e.code === 'UNAUTHORIZED_SESSION' || e.code === 'SPACE_ACCESS_DENIED',
    )
    await assert.rejects(
      tool('hive_task_return_batch').execute({ spaceId: 'missing-space-id' }, { agent: { id: 'sess-manager', session: { id: 'sess-manager', header: { id: 'sess-manager' } } } }),
      e => e.code === 'SPACE_NOT_FOUND',
    )

    const clearHandler = booted.commands.get('hive-clear-data')
    assert.equal(typeof clearHandler, 'function')
    const cleared = await clearHandler({ rawInput: '', agent: { id: 'sess-manager' }, signal: new AbortController().signal })
    assert.equal(cleared.kind, 'success')
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-return.json'), 'utf8'))
    assert.deepEqual(onDisk.byIssue, {})
    assert.deepEqual(onDisk.receipts, {})
  } finally {
    fs.rmSync(packed.root, { recursive: true, force: true })
  }
})
