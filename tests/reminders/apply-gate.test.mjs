import { waitForReconciliation } from '../resume-management.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
// The worktree has no node_modules install; resolve DSH peer packages against
// the installed Host exactly as the profile-linked plugin does at runtime.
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
const { getHostEntry } = await import('../../plugin/dsh-ghost-hive/lib/host-registry.js')

// Boots the real plugin entry and drives its real lifecycle gate. The native
// controller is an in-process stub: no DSH profile, timer or external model
// is touched. This proves index.js actually injects the gate into reminders.
test('real plugin apply blocks due wake prompts while the lifecycle gate is closed', async t => {
  const prompted = []
  const noop = () => {}
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-apply-wake-gate-'))
  const disposers = []
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [{ id: 'ws-fixed', name: 'Fixed', path: '/repo/fixed', sessionIds: ['fixed-worker'] }] },
    sessionController: {
      async prompt(request) {
        prompted.push(request)
        return { accepted: true }
      },
      async events() { return { records: [] } },
      async state({ sessionId }) { return { sessionId, queue: [] } },
    },
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup) },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  t.after(() => {
    for (const cleanup of disposers.reverse()) { try { cleanup() } catch { /* best effort */ } }
    fs.rmSync(stateDir, { recursive: true, force: true })
  })
  const entry = getHostEntry('dsh-ghost-hive')
  await waitForReconciliation(lifecycleTool)
  await entry.hiveRemote.changeScheduling('resume', await entry.hiveRemote.schedulingStatus(), true)
  assert.ok(entry && entry.reminders && entry.lifecycle, 'real apply registered its host entry')
  const due = new Date(Date.now() - 1000).toISOString()
  entry.reminders.saveRule({ title: 'active wake', message: 'active', kind: 'once', startAt: due, mode: 'wake', targetSessionId: 'fixed-worker' })
  await entry.reminders.scan()
  assert.equal(prompted.length, 1, 'active gate admits one real wake prompt')
  assert.equal(prompted[0].sessionId, 'fixed-worker')

  entry.lifecycle.beginDisable({ reason: 'isolated-gate-test' })
  assert.equal(entry.lifecycle.canAct(), false)
  const blockedRule = entry.reminders.saveRule({ title: 'blocked wake', message: 'blocked', kind: 'once', startAt: due, mode: 'wake', targetSessionId: 'fixed-worker' })
  await entry.reminders.scan()
  assert.equal(prompted.length, 1, 'closed lifecycle gate never invokes sessionController.prompt for a due wake')
  assert.equal(entry.lifecycle.snapshot().blocked['reminder-wake'], 1, 'blocked wake is recorded on the real lifecycle gate')
  const blockedRows = entry.reminders.ruleDeliveries().filter(row => row.ruleId === blockedRule.id)
  assert.equal(blockedRows.length, 0, 'blocked trigger is neither consumed nor sealed as delivered')
})

test('real plugin apply wires role-wake resolution and blocks it while the lifecycle gate is closed', async t => {
  const prompted = []
  const noop = () => {}
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-apply-role-wake-gate-'))
  const disposers = []
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [{ id: 'ws-role', name: 'Role', path: '/repo/role', sessionIds: ['mgr-1', 'mgr-2'] }] },
    sessionController: {
      async prompt(request) { prompted.push(request); return { accepted: true } },
      async events() { return { records: [] } },
      async state({ sessionId }) { return { sessionId, queue: [] } },
    },
    sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  t.after(() => {
    for (const cleanup of disposers.reverse()) { try { cleanup() } catch { /* best effort */ } }
    fs.rmSync(stateDir, { recursive: true, force: true })
  })
  const entry = getHostEntry('dsh-ghost-hive')
  await waitForReconciliation(lifecycleTool)
  await entry.hiveRemote.changeScheduling('resume', await entry.hiveRemote.schedulingStatus(), true)
  const space = entry.store.createSpace({ name: 'Role Space' })
  entry.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-role', title: 'Role', path: '/repo/role' },
    repoFacts: {
      repoName: 'role',
      remote: { host: 'github.com', owner: 'org', repo: 'role', url: 'https://github.com/org/role.git' },
      account: { status: 'verified', username: 'bot' },
      devBranch: { name: 'dev', remote: 'origin/dev' },
    },
  })
  entry.store.setManagerSession({ spaceId: space.id, sessionId: 'mgr-1' })
  const due = new Date(Date.now() - 1000).toISOString()
  const rule = entry.reminders.saveRule({ title: 'role gate', message: 'check', kind: 'once', startAt: due, mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: space.id })
  entry.lifecycle.beginDisable({ reason: 'isolated-role-gate-test' })
  await entry.reminders.scan()
  assert.equal(prompted.length, 0, 'closed gate blocks role wake before resolution')
  entry.lifecycle.recordReconciliation({ report: { entries: [] } })
  entry.lifecycle.manualResume({ note: 'isolated-role-gate-resume' })
  // Handover committed before resuming scan.
  entry.store.replaceManagerSession({ spaceId: space.id, sessionId: 'mgr-2', expectedSessionId: 'mgr-1' })
  await entry.reminders.scan()
  assert.equal(prompted.length, 1)
  assert.equal(prompted[0].sessionId, 'mgr-2')
  assert.equal(entry.reminders.ruleDeliveries().find(row => row.ruleId === rule.id).wakeStatus, 'accepted')
})

test('real plugin apply passes manager handover ledger into role wake and the reminder rules view', async t => {
  const prompted = []
  const noop = () => {}
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-apply-role-wake-handover-'))
  const disposers = []
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [{ id: 'ws-role', name: 'Role', path: '/repo/role', sessionIds: ['mgr-1', 'mgr-2'] }] },
    sessionController: {
      async prompt(request) { prompted.push(request); return { accepted: true } },
      async events() { return { records: [] } },
      async state({ sessionId }) { return { sessionId, queue: [] } },
    },
    sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  t.after(() => {
    for (const cleanup of disposers.reverse()) { try { cleanup() } catch { /* best effort */ } }
    fs.rmSync(stateDir, { recursive: true, force: true })
  })
  const entry = getHostEntry('dsh-ghost-hive')
  await waitForReconciliation(lifecycleTool)
  await entry.hiveRemote.changeScheduling('resume', await entry.hiveRemote.schedulingStatus(), true)
  const space = entry.store.createSpace({ name: 'Role Handover Space' })
  entry.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-role', title: 'Role', path: '/repo/role' },
    repoFacts: {
      repoName: 'role',
      remote: { host: 'github.com', owner: 'org', repo: 'role', url: 'https://github.com/org/role.git' },
      account: { status: 'verified', username: 'bot' },
      devBranch: { name: 'dev', remote: 'origin/dev' },
    },
  })
  entry.store.setManagerSession({ spaceId: space.id, sessionId: 'mgr-1' })
  const ref = { host: 'github.com', owner: 'org', repo: 'role', repoKey: 'github.com/org/role', number: 1, key: 'github.com/org/role#1', url: 'https://github.com/org/role/issues/1' }
  entry.intakeStore.takeOver({
    space: entry.store.getSpace(space.id), ref, sessionId: 'mgr-1',
    issue: { url: ref.url, title: 'Historical intake', body: 'historical', bodyExcerpt: 'historical', bodyTruncated: false, state: 'OPEN', labels: [], updatedAt: new Date().toISOString() },
  })
  const due = new Date(Date.now() - 1000).toISOString()
  const rule = entry.reminders.saveRule({ title: 'manager handover role wake', message: 'check', kind: 'once', startAt: due, mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: space.id })
  entry.managerHandoverStore.ensureBaseline({ spaceId: space.id, sessionId: 'mgr-1' })
  const pending = entry.managerHandoverStore.begin({ spaceId: space.id, kind: 'handover', fromSessionId: 'mgr-1', targetSessionId: 'mgr-2' })
  entry.managerHandoverStore.commit({ spaceId: space.id, id: pending.id })
  entry.store.replaceManagerSession({ spaceId: space.id, sessionId: 'mgr-2', expectedSessionId: 'mgr-1' })
  assert.equal(entry.intakeStore.listTakeovers()[0].mainSessionId, 'mgr-1', 'historical intake remains on the retired manager')
  await entry.reminders.scan()
  assert.equal(prompted.length, 1)
  assert.equal(prompted[0].sessionId, 'mgr-2')
  assert.equal(entry.reminders.ruleDeliveries().find(row => row.ruleId === rule.id).wakeStatus, 'accepted')
  const view = entry.hiveRemote.reminderRules()
  assert.equal(view.spaces.find(item => item.id === space.id).managerSessionId, 'mgr-2')
})
