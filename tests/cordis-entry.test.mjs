import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'

const pluginDir = fileURLToPath(new URL('../plugin/dsh-ghost-hive/', import.meta.url))
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
const entry = await import(pathToFileURL(path.join(pluginDir, manifest.exports['.'])))
const implementation = await import('../plugin/dsh-ghost-hive/index.js')

test('Cordis entry registers Host services without returning a service bag as an effect', t => {
  assert.equal(entry.name, implementation.name)
  assert.deepEqual(entry.inject, implementation.inject)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cordis-'))
  const effects = []
  t.after(() => {
    for (const cleanup of effects.reverse()) cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const noop = () => {}
  const listeners = new Map()
  const stubs = {
    tools: { register: noop }, commands: { register: noop }, userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [], get: () => null },
    sessionController: { list: async () => ({ items: [] }), state: async () => ({ queue: [], pendingInput: [] }), events: async () => ({ records: [], hasMore: false }) },
    sessions: new Map(), agents: new Map(),
    permissionPresets: { set: noop, current: () => null }, compaction: {}, llm: {}, jobs: {}, subagents: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: (event, fn) => { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); return () => {} },
    off: (event, fn) => { const list = listeners.get(event) ?? []; listeners.set(event, list.filter(x => x !== fn)) },
    emit: noop,
    effect: factory => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry: stubs.workspaceRegistry, inject: (_deps, callback) => callback(ctx),
  }
  const result = entry.apply(ctx, { stateDir: root, pollEnabled: false, workRecordAutoRecovery: false })
  assert.equal(typeof result, 'undefined')
  assert.ok(getHostEntry(entry.name)?.hiveRemote)
})
