import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootPlugin, waitFor } from './automation/helpers.mjs'
import { resumeManagement } from './resume-management.mjs'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { createSchedulingControl, openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'

test('only the receipt callback can register results while a confirmed window is still closed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-resume-grant-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const lifecycle = openLifecycleGate(path.join(dir, 'lifecycle.json'), { startup: true })
  lifecycle.recordReconciliation({ report: { entries: [] } })
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const control = createSchedulingControl({ lifecycle, queue: () => ({ dispatchable: [], waitingAuthorization: [], held: [] }),
    preflight: () => assert.equal(control.resultGate.canAct(), false),
    receive: async () => {
      started.resolve()
      assert.equal(lifecycle.canAct(), false)
      assert.equal(control.resultGate.canAct(), true)
      await release.promise
      assert.equal(control.resultGate.canAct(), false)
      assert.throws(() => control.resultGate.requireCurrentLoad(), { code: 'WINDOW_CHANGED' })
    },
    afterResume: () => assert.fail('stale replay cannot start management'),
  })
  const work = control.change('resume', control.status(), true)
  await started.promise
  assert.equal(control.resultGate.canAct(), false)
  lifecycle.recordReconciliation({ report: { entries: [] } })
  release.resolve()
  await assert.rejects(work, { code: 'WINDOW_CHANGED' })
  assert.equal(lifecycle.canAct(), false)
})

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-resume-race-'))
  const workspace = { id: 'ws-main', path: dir, sessionIds: ['s1'] }
  const plugin = bootPlugin(dir, {}, { workspaceRegistry: { get: () => workspace, list: () => [workspace] } })
  t.after(() => { plugin.gracefulDispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  const host = getHostEntry('dsh-ghost-hive')
  await waitFor(() => host.lifecycle.phase() === 'awaiting-manual-resume')
  const remote = host.hiveRemote
  const space = host.store.createSpace({ name: 'Resume race' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace,
    repoFacts: {
      devBranch: { name: 'main' }, account: { status: 'verified', login: 'tester', host: 'github.com' }, repoName: 'app', gitRoot: dir,
      remote: { name: 'origin', url: 'https://github.com/acme/app.git', host: 'github.com', owner: 'acme', repo: 'app' },
    },
  })
  host.store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const expected = await remote.schedulingStatus()
  const settings = () => remote.changeScheduling('resume', expected, true)
  const tool = () => resumeManagement(plugin.tool('hive_lifecycle'), 's1', dir)
  return { host, settings, tool, remote, expected }
}

for (const entry of ['settings', 'tool']) test(entry + ' keeps concurrent capacity ticks closed during preflight and receipt replay', async t => {
  const f = await fixture(t)
  const { host } = f
  const read = Promise.withResolvers(), replay = Promise.withResolvers()
  const original = host.taskReturn.listReturns
  let reads = 0, replays = 0
  host.taskReturn.listReturns = async () => { reads++; await read.promise; return original() }
  host.taskReturn.resumePending = async () => { replays++; await replay.promise }
  const work = f[entry]()
  await waitFor(() => reads > 0)
  assert.equal(host.lifecycle.phase(), 'awaiting-manual-resume')
  await assert.rejects(f.settings())
  for (const step of [read, replay]) {
    assert.equal(host.lifecycle.canAct(), false)
    assert.equal((await host.capacityService.tick()).skipped[0].reason, 'hive-disabled')
    step.resolve()
    if (step === read) await waitFor(() => replays > 0)
  }
  await work
  assert.equal(host.lifecycle.canAct(), true)
  assert.equal(replays, 1)
  assert.ok(reads >= 2)
})

for (const phase of ['read', 'replay']) for (const action of ['pause', 'reload', 'failure']) test(action + ' invalidates a slow ' + phase, async t => {
  const { host, settings, remote, expected } = await fixture(t)
  const wait = Promise.withResolvers()
  let started = false, replayed = false
  const block = async () => { started = true; await wait.promise; return [] }
  if (phase === 'read') host.taskReturn.listReturns = block
  host.taskReturn.resumePending = async () => { replayed = true; if (phase === 'replay') await block() }
  const work = settings()
  await waitFor(() => started)
  if (action === 'pause') await remote.changeScheduling('pause', expected, true)
  if (action === 'reload') openLifecycleGate(host.lifecycle.filePath, { startup: true })
  if (action === 'failure') wait.reject(Error('ledger unavailable'))
  else wait.resolve()
  await assert.rejects(work)
  assert.equal(host.lifecycle.canAct(), false)
  assert.equal(replayed, phase === 'replay')
})
