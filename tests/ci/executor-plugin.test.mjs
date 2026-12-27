// Real plugin entry check for #171: isolated activation constructs the durable
// one-shot follow-up ledger/service and registers the executor scheduling tool.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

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

function boot(stateDir, config = {}) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const disposers = []
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: fn => { disposers.push(fn) }, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
  const returned = apply(ctx, { stateDir, ...config })
  return { captured, returned, disposers }
}

test('plugin apply constructs one-shot follow-up ledger/service, registers its tool and exposes clear wiring', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-followup-plugin-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { captured, returned, disposers } = boot(dir, { capacity: 4 })
  assert.ok(returned, 'apply returns internal services')
  assert.equal(typeof returned.executorFollowUps.schedule, 'function')
  assert.equal(typeof returned.executorFollowUps.evidenceFor, 'function')
  assert.equal(typeof returned.executorFollowUps.onCiObserved, 'function')
  assert.equal(typeof returned.executorFollowUps.noteResumeDelivered, 'function')
  assert.equal(typeof returned.executorFollowUps.start, 'function')
  assert.equal(typeof returned.executorFollowUps.dispose, 'function')
  assert.equal(typeof returned.followUpStore.clearAll, 'function')
  assert.ok(fs.existsSync(path.join(dir, 'follow-ups.json')), 'follow-up ledger is created under isolated state dir')
  const tool = captured.find(def => def.name === 'hive_schedule_followup')
  assert.ok(tool, 'hive_schedule_followup tool is registered')
  assert.match(tool.description, /one-shot/i)
  assert.match(tool.description, /delaySeconds|follow-up/i)
  assert.match(tool.description, /Rejects/)
  // The real tool entry rejects subagent callers before touching any state.
  await assert.rejects(() => tool.execute({ reference: 'acme-org/service-alpha#7', delaySeconds: 60 }, { agent: { session: { id: 's1', header: { origin: 'subagent' } } } }), error => error.code === 'FOLLOWUP_SUBAGENT_FORBIDDEN')
  assert.equal(returned.followUpStore.list().length, 0)
  // Teardown clears the follow-up timer through the registered effect disposer.
  for (const dispose of disposers) { const cleanup = dispose(); if (typeof cleanup === 'function') cleanup() }
})
