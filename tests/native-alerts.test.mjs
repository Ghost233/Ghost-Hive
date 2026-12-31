import test from 'node:test'
import assert from 'node:assert/strict'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-wait-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const repoKey = 'github.com/org/repo'
  const row = { repoKey, number: 24, issueKey: repoKey + '#24', spaceId: 's', sessionId: 'worker', seats: [{ id: 'seat', status: 'held' }] }
  const space = { id: 's', managerSessionId: 'manager', repo: { workspaceId: 'ws', workspacePath: '/repo', owner: { sessionId: 'owner' }, remote: { host: 'github.com', owner: 'org', repo: 'repo' } } }
  const f = { now: 0, pending: ['approval'], desktop: [], messages: [], paused: false, busy: false, row, space }
  const ctx = { workspaceRegistry: { list() { return [this.get()] }, get: () => ({ id: 'ws', path: '/repo', sessionIds: ['manager', 'owner'] }) },
    sessionController: { state: async () => ({ pendingInput: f.pending }), prompt: () => assert.fail('never start a turn') },
    agents: { get: id => ({ status: f.busy && id === 'owner' ? 'running' : 'idle', inject: () => f.messages.push(id) }) } }
  f.registry = ctx.workspaceRegistry
  f.boot = () => createReminderService({ ctx, stateDir, store: { getSpace: () => space }, intakeStore: { listTakeovers: () => [row] },
    executionStore: { list: () => [row] }, canActInSpace: () => !f.paused, now: () => f.now,
    desktop: async text => { f.desktop.push(text); if (f.fail) throw Error('offline'); return 'submitted' } })
  return f
}

test('pending approval survives restart, reminds once, escalates only to registered recipients and clears', async t => {
  const f = fixture(t)
  let s = f.boot()
  await Promise.all([s.checkWaits(), s.checkWaits()])
  assert.equal(f.desktop.length, 1)
  assert.match(f.desktop[0], /org\/repo#24/)
  s.dispose(); s = f.boot()
  f.now = 299999; await s.checkWaits(); assert.equal(f.desktop.length, 1)
  f.now++; await s.checkWaits(); assert.equal(f.desktop.length, 2)
  f.now = 900000; f.busy = true; await s.checkWaits()
  assert.deepEqual(f.messages, ['manager']); assert.equal(s.nativeWaits()[0].pending, true)
  f.busy = false; await s.checkWaits(); await s.checkWaits()
  assert.deepEqual(f.messages, ['manager', 'owner'])
  f.pending = []; await s.checkWaits(); assert.deepEqual(s.nativeWaits(), [])
  assert.equal(f.desktop.length, 2); s.dispose()
})

test('pending questions respect pause, backoff, retry, separate occurrences and closed seats', async t => {
  const f = fixture(t), s = f.boot()
  f.pending = ['question']; f.paused = true; await s.checkWaits(); assert.equal(f.desktop.length, 0)
  f.paused = false; f.fail = true; await s.checkWaits(); await s.checkWaits()
  assert.equal(f.desktop.length, 1); assert.equal(s.nativeWaits()[0].desktop, 'failed')
  f.now = 30000; f.fail = false; await s.checkWaits(); assert.equal(f.desktop.length, 2)
  s.onWaitEvent({ id: 'worker' }, { type: 'tool/call', seq: 81, data: { name: 'ask_user_question', arguments: 'private' } })
  await s.checkWaits(); assert.equal(f.desktop.length, 3); assert.ok(!JSON.stringify(s.nativeWaits()).includes('private'))
  f.row.seats[0].status = 'released'; await s.checkWaits(); assert.deepEqual(s.nativeWaits(), [])
  s.dispose()
})

test('an existing wait is picked up on resume; a cancelled ticket prevents any alert', async t => {
  const f = fixture(t), s = f.boot()
  f.row.status = 'waiting-input'; f.row.updatedAt = new Date(0).toISOString(); f.now = 960000
  await s.checkWaits()
  assert.match(f.desktop[0], /16 分钟/)
  assert.deepEqual(f.messages, ['manager', 'owner'])
  f.pending = []; await s.checkWaits()
  f.pending = ['approval']; f.row.cancelled = true; await s.checkWaits()
  assert.equal(f.desktop.length, 1); assert.deepEqual(s.nativeWaits(), [])
  s.dispose()
})

test('a delayed duplicate does not reset the wait, archived owners are retried and standalone stays local', async t => {
  const f = fixture(t), s = f.boot()
  f.row.standalone = { repoKey: f.row.repoKey }
  await s.checkWaits()
  s.onWaitEvent({ id: 'worker' }, { type: 'approval/asked', seq: 12 })
  await s.checkWaits(); assert.equal(f.desktop.length, 1)
  f.now = 900000; f.registry.archivedSessionIds = ['owner']; await s.checkWaits()
  assert.deepEqual(f.messages, []); assert.equal(s.nativeWaits()[0].pending, true)
  f.registry.archivedSessionIds = []; await s.checkWaits()
  assert.deepEqual(f.messages, ['owner']); assert.equal(s.nativeWaits()[0].pending, false)
  s.dispose(); f.now += 1000; s.onWaitEvent({ id: 'worker' }, { type: 'approval/asked', seq: 77 }); await s.checkWaits()
  assert.equal(f.desktop.length, 2)
})

test('coincident manager and owner get one message, absent owner is not counted delivered', async t => {
  const f = fixture(t), s = f.boot()
  f.space.repo.owner.sessionId = null; await s.checkWaits()
  f.now = 900000; await s.checkWaits(); assert.equal(s.nativeWaits()[0].pending, true)
  f.space.repo.owner.sessionId = 'manager'; await s.checkWaits()
  assert.deepEqual(f.messages, ['manager']); assert.equal(s.nativeWaits()[0].pending, false)
  s.dispose()
})

test('the coordination repository has no extra owner recipient', async t => {
  const f = fixture(t), s = f.boot()
  Object.assign(f.space, { multiRepoMode: true, coordinationRepo: f.space.repo, businessRepos: [] })
  await s.checkWaits(); f.now = 900000; await s.checkWaits()
  assert.deepEqual(f.messages, ['manager']); assert.equal(s.nativeWaits()[0].pending, false)
  s.dispose()
})

test('native approval event alerts without opening inbox or starting the supervision model', async t => {
  const f = fixture(t), s = f.boot()
  const event = { type: 'approval/asked', seq: 42, data: { reason: 'secret command' } }
  s.onWaitEvent({ id: 'worker' }, event); s.onWaitEvent({ id: 'worker' }, event)
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(f.desktop.length, 1); assert.ok(!f.desktop[0].includes('secret command'))
  s.clearAll(); assert.deepEqual(s.nativeWaits(), []); s.dispose()
})
