import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { bootPlugin, createNativeHost, waitFor } from './automation/helpers.mjs'
import { openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'

test('plugin starts closed and automatically checks queued work after SIGKILL without a dispose snapshot', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-load-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  const repo = path.join(dir, 'repo')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'initial'])
  fs.writeFileSync(path.join(repo, 'unfinished'), 'saved')
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const repoKey = 'github.com/acme-org/service-alpha'
  const { record } = store.acquireSeat({
    space: { id: 'space-a', name: 'test' },
    intake: { repoKey, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    slot: { slotId: 'slot-1', status: 'granted', spaceId: 'space-a', issueKey: repoKey + '#1' },
  })
  store.update(record.id, next => {
    next.sessionId = next.originalSessionId = 'session-1'
    next.sessions.push({ sessionId: next.sessionId, replaces: null, reason: 'initial', at: new Date().toISOString() })
    next.worktreePath = repo
    next.deliveries.push({ id: 'delivery-1', sessionId: next.sessionId, status: 'accepted', endKind: null })
  })
  const before = store.getById(record.id)
  const child = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', [
    "import { bootPlugin, waitFor } from './tests/automation/helpers.mjs'",
    "import { openLifecycleGate } from './plugin/dsh-ghost-hive/lib/lifecycle-gate.js'",
    'bootPlugin(process.argv[1])',
    "const gate = openLifecycleGate(process.argv[1] + '/lifecycle.json')",
    "await waitFor(() => gate.phase() === 'awaiting-manual-resume')",
    'gate.manualResume()',
    "process.kill(process.pid, 'SIGKILL')",
  ].join('\n'), dir], { encoding: 'utf8', timeout: 8000 })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  assert.equal(gate.canAct(), true)
  const host = createNativeHost()
  host.sessionController.state = async () => ({ running: false, queue: [{ rpcId: 'delivery-1' }] })
  host.sessionController.list = async () => ({ items: [{ sessionId: 'session-1' }] })
  let plugin = bootPlugin(dir, {}, {}, host)
  t.after(() => plugin.gracefulDispose())
  assert.equal(gate.canAct(), false)
  await waitFor(() => gate.phase() === 'awaiting-manual-resume')
  assert.equal(gate.canAct(), false)
  const [entry] = gate.snapshot().reconciliations.at(-1).entries
  const status = await plugin.app.hiveRemote.schedulingStatus()
  assert.deepEqual(status.entries, [{ issueKey: repoKey + '#1', nativeStatus: 'queued', unverified: true }])
  assert.equal(entry.nativeStatus, 'queued')
  assert.equal(entry.receipts['delivery-1'].inQueue, true)
  assert.equal(entry.worktree.dirtyPaths, 1)
  assert.equal(entry.newCommits, null)
  assert.equal(entry.headAfter, execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
  assert.deepEqual(openExecutionStore(path.join(dir, 'executions.json')).getById(record.id), before)
  assert.deepEqual(host.prompts, [])
  assert.deepEqual(host.injected, [])
  const generation = gate.snapshot().generation
  plugin.gracefulDispose()
  plugin = bootPlugin(dir, {}, {}, host)
  assert.equal(gate.phase(), 'disabled')
  await waitFor(() => gate.phase() === 'awaiting-manual-resume')
  assert.equal(gate.snapshot().generation, generation + 1)
  assert.equal(gate.snapshot().reconciliations.at(-1).entries[0].nativeStatus, 'queued')
})
