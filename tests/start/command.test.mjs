import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseStartAuthorizationCommand, createStartAuthorizationCommandHandler } from '../../plugin/dsh-ghost-hive/lib/start/command.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { pathToFileURL } from 'node:url'

const REPO = 'github.com/acme/repo'
const KEY = `${REPO}#12`

test('command grammar is strict and has no wildcard or prefix allow target', () => {
  assert.deepEqual(parseStartAuthorizationCommand('/hive-start-auth set global manual'), { action: 'set', position: { scope: 'global', id: null }, mode: 'manual' })
  assert.match(parseStartAuthorizationCommand('set global always').error, /manual/)
  assert.match(parseStartAuthorizationCommand('allow global acme/repo*').error, /完整/)
  assert.match(parseStartAuthorizationCommand('set global full extra').error, /格式/)
  assert.match(parseStartAuthorizationCommand('confirm acme/repo').error, /完整|host\/owner\/repo#/)
  assert.equal(parseStartAuthorizationCommand('show').action, 'show')
})

test('user command mutates and persists policy only through the slash handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-command-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'start-authorization.json')
  const store = openStartAuthorizationStore({ filePath: file })
  const events = new Map([['session-user', [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme/repo#12 并开工。' }] } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]]])
  const authorization = createStartAuthorization({ store, readEvents: async id => events.get(id) ?? [] })
  const record = { id: 'intake-1', spaceId: 'space-1', repoKey: REPO, number: 12, title: 'x', startIntent: { requested: true, requestedAt: '2026-12-25T10:00:01.000Z', sessionId: 'session-user', model: null, source: { userSeq: 2, turnSeq: 1, turn: 1 } } }
  const handle = createStartAuthorizationCommandHandler({ store, authorization, intakeStore: { listTakeovers: () => [record] } })
  assert.equal((await handle({ rawInput: 'set global full' })).kind, 'success')
  assert.equal(store.policy().global.mode, 'full')
  await handle({ rawInput: `forbid repo:${REPO}` })
  assert.equal(store.policy().repo[REPO].forbidden, true)
  await handle({ rawInput: `allow global ${KEY}` })
  assert.deepEqual(store.policy().global.allowlist, [KEY])
  await handle({ rawInput: `unallow global ${KEY}` })
  assert.deepEqual(store.policy().global.allowlist, [])
  assert.equal((await handle({ rawInput: 'confirm ' + KEY })).kind, 'error', 'forbidden state cannot be overridden by confirmation')
  await handle({ rawInput: `unforbid repo:${REPO}` })
  await handle({ rawInput: 'set global manual' })
  await authorization.preflight([record])
  const pendingText = (await handle({ rawInput: 'pending' })).text
  assert.match(pendingText, new RegExp(KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  const confirmed = await handle({ rawInput: `confirm ${KEY}` })
  assert.equal(confirmed.kind, 'success')
  const decision = await authorization.recheck(record)
  assert.deepEqual([decision.effect, decision.reason], ['allow', 'user-confirmed'])
  const persisted = openStartAuthorizationStore({ filePath: file })
  assert.equal(persisted.manualDecisions()[KEY].decision, 'approved')
  const show = await handle({ rawInput: 'show' })
  assert.match(show.text, /人工决定/)
})

test('real plugin entry registers the user slash command and no agent-callable policy mutator', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-entry-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const tools = []
  const commands = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: def => commands.push(def) }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  // Stage only the plugin and link the installed host packages; no install and no real Host profile.
  const staged = path.join(dir, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.resolve('plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  apply(ctx, { stateDir: dir })
  const command = commands.find(item => item.name === 'hive-start-auth')
  assert.ok(command, 'missing /hive-start-auth command')
  assert.equal(command.recordInput, false)
  assert.equal(tools.some(item => /start.*(?:auth|policy)|authorization/i.test(item.name)), false, 'agent tools must not mutate start policy')
  const result = await command.handler({ rawInput: 'set global full' })
  assert.equal(result.kind, 'success')
  const persisted = openStartAuthorizationStore({ filePath: path.join(dir, 'start-authorization.json') })
  assert.equal(persisted.policy().global.mode, 'full')
})
