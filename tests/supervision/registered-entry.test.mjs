import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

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

const REPO = 'github.com/acme-org/service-alpha'

function boot(t, getCwd = null) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-wait-entry-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const store = openExecutionStore(path.join(stateDir, 'executions.json'))
  const intake = { repoKey: REPO, number: 7, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const space = { id: 'space-a', name: '工作' }
  const { record } = store.acquireSeat({ space, intake, slot: { slotId: 'slot-7', status: 'granted', spaceId: space.id, issueKey: REPO + '#7' } })
  store.update(record.id, next => {
    next.sessionId = 'session-managed'; next.originalSessionId = 'session-managed'
    next.sessions = [{ sessionId: 'session-managed', replaces: null, reason: 'initial' }]
  })
  if (getCwd) {
    const other = store.acquireSeat({ space, intake: { ...intake, number: 8 },
      slot: { slotId: 'slot-8', status: 'granted', spaceId: space.id, issueKey: REPO + '#8' } }).record
    for (const item of [record, other]) store.update(item.id, next => {
      next.sessionId = next.originalSessionId = 'session-managed'
      next.sessions = [{ sessionId: next.sessionId, replaces: null, reason: 'initial' }]
      next.worktreePath = path.join(stateDir, String(item.number))
      fs.mkdirSync(next.worktreePath)
    })
  }
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    workingDirectory: { get: getCwd },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {},
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const tool = captured.find(item => item.name === 'hive_register_wait')
  const file = path.join(stateDir, 'executions.json')
  return { captured, tool, stateDir, file, store }
}

test('the production entry registers hive_register_wait under the real defineTool contract', (t) => {
  const h = boot(t)
  assert.ok(h.tool, 'hive_register_wait must be registered')
  assert.match(h.tool.name, /^hive_[a-z0-9_]+$/)
  assert.ok(h.tool.description.length > 0)
  assert.equal(typeof h.tool.execute, 'function')
  assert.equal(typeof h.tool.output?.render, 'function')
  assert.equal(typeof h.tool.parameters, 'object')
  const text = h.tool.output.render({}, { issueKey: REPO + '#7', sessionId: 'session-managed', wait: { condition: '等待外部 CI' } })
  assert.match(text[0].text, /已.*登记真实等待.*等待外部 CI/)
})

test('hive_register_wait accepts only the current managed session and writes the durable wait', async (t) => {
  const h = boot(t)
  const before = fs.readFileSync(h.file)
  await assert.rejects(h.tool.execute({ condition: '等待外部 CI' }, { agent: { session: { id: 'session-old' } } }), /当前登记的受管执行会话/)
  await assert.rejects(h.tool.execute({ condition: '   ' }, { agent: { session: { id: 'session-managed' } } }), /等待条件/)
  assert.deepEqual(fs.readFileSync(h.file), before, 'rejected calls must not modify execution state')
  const result = await h.tool.execute({ condition: '等待外部 CI 结果' }, { agent: { session: { id: 'session-managed' } } })
  assert.equal(result.issueKey, REPO + '#7')
  assert.equal(result.sessionId, 'session-managed')
  assert.equal(result.wait.active, true)
  assert.equal(Object.hasOwn(result, 'handoffRecall'), false, 'optional object fields cannot be null on the native gateway')
  assert.equal(result.wait.condition, '等待外部 CI 结果')
  const reread = openExecutionStore(h.file).getByIssue(REPO, 7)
  assert.equal(reread.registeredWait.sessionId, 'session-managed')
  assert.equal(reread.registeredWait.condition, '等待外部 CI 结果')
})

test('只解除当前任务本次登记的等待，过期回执不得覆盖下一次等待', async t => {
  const h = boot(t)
  const exec = { agent: { session: { id: 'session-managed' } } }
  const condition = '等待外部 CI 结果'
  const result = await h.tool.execute({ condition }, exec)
  const resolve = { condition, resolveRegisteredAt: result.wait.registeredAt, issueKey: result.issueKey }
  await assert.rejects(h.tool.execute({ condition: '等待上游发布' }, exec), /resolveRegisteredAt/)
  assert.deepEqual((await h.tool.execute({ condition }, exec)).wait, result.wait)
  assert.deepEqual(openExecutionStore(h.file).getByIssue(REPO, 7).registeredWait, result.wait)
  const before = fs.readFileSync(h.file)
  await assert.rejects(h.tool.execute({ ...resolve, issueKey: REPO + '#8' }, exec), /等待/)
  await assert.rejects(h.tool.execute({ ...resolve, resolveRegisteredAt: '' }, exec), /等待/)
  await assert.rejects(h.tool.execute({ ...resolve, condition: '另一项等待' }, exec), /等待/)
  assert.deepEqual(fs.readFileSync(h.file), before)
  const resolved = await h.tool.execute(resolve, exec)
  assert.equal(resolved.wait.active, false)
  assert.ok(resolved.wait.resolvedAt)
  assert.match(h.tool.output.render({}, resolved)[0].text, /已解除/)
  await h.tool.execute({ condition: '等待上游发布' }, exec)
  await assert.rejects(h.tool.execute(resolve, exec), /等待/)
  const current = openExecutionStore(h.file).getByIssue(REPO, 7).registeredWait
  assert.equal(current.active, true)
  assert.equal(current.condition, '等待上游发布')
})

test('同一执行会话按原生当前目录区分两张工单，切换后不解除上一单等待', async t => {
  let cwd = null
  const h = boot(t, () => cwd)
  const exec = { agent: { session: { id: 'session-managed' } } }
  const condition = '等待外部 CI'
  await assert.rejects(h.tool.execute({ condition }, exec), /工作树/)
  cwd = path.join(h.stateDir, '7')
  const first = await h.tool.execute({ condition }, exec)
  cwd = path.join(h.stateDir, '8')
  const second = await h.tool.execute({ condition }, exec)
  assert.equal(second.issueKey, REPO + '#8')
  await assert.rejects(h.tool.execute({ condition, issueKey: first.issueKey, resolveRegisteredAt: first.wait.registeredAt }, exec), /等待/)
  assert.equal(openExecutionStore(h.file).getByIssue(REPO, 7).registeredWait.active, true)
})
