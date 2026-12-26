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

function boot(t) {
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
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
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
  assert.equal(result.wait.condition, '等待外部 CI 结果')
  const reread = openExecutionStore(h.file).getByIssue(REPO, 7)
  assert.equal(reread.registeredWait.sessionId, 'session-managed')
  assert.equal(reread.registeredWait.condition, '等待外部 CI 结果')
})