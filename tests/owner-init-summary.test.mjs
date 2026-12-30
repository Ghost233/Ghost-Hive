import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOwnerAsyncService } from '../plugin/dsh-ghost-hive/lib/owner-async.js'

test('init status counts all authorized tasks before clipping details, prioritizes exceptions and keeps unknown evidence distinct', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-init-ledger-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const tasks = {}
  const ok = { ignoreActive: true, accountFixed: true, remoteVerified: true }
  for (let i = 0; i < 60; i++) {
    const taskId = `task-${i}`
    tasks[taskId] = { taskId, batchId: 'batch', spaceId: 'space', repoKey: `github.com/acme/r${i}`,
      status: 'succeeded', operation: 'check-status', updatedAt: new Date(100000 - i).toISOString(), verification: ok }
  }
  tasks['task-59'].verification = { ...ok, remoteVerified: false }
  tasks['task-58'].verification = { ...ok, accountFixed: false, remoteVerified: false }
  tasks['task-57'].verification = { ignoreActive: true }
  tasks['task-56'].verification = { ...ok, ignoreActive: false }
  tasks['task-55'].verification = { ...ok, accountProblem: 'identity conflict' }
  const batch = { batchId: 'batch', spaceId: 'space', frozenTargets: Object.values(tasks).map(t => t.repoKey) }
  fs.writeFileSync(path.join(stateDir, 'owner-tasks.json'), JSON.stringify({ version: 1, batches: { batch }, tasks }))
  const space = { id: 'space', managerSessionId: 'manager', multiRepoMode: true, businessRepos: [{
    remote: { host: 'github.com', owner: 'acme', repo: 'r0' }, owner: { sessionId: 'owner' },
  }] }
  const svc = createOwnerAsyncService({ stateDir, store: { getSpace: () => space } })
  t.after(() => svc.dispose())
  const get = (filter = {}, id = 'manager') => svc.status({ spaceId: 'space', batchId: 'batch', ...filter }, { agent: { session: { id } } })
  const status = get()
  assert.equal(status.counts.total, 60)
  assert.equal(status.items.length, 50)
  assert.deepEqual(status.counts.readiness, { ready: 55, pending: 2, blocked: 2, unknown: 1 })
  assert.match(status.summary, /已就绪 55/)
  assert.match(status.summary, /50.*60/)
  assert.deepEqual(get({ limit: 2 }).items.map(t => t.taskId), ['task-55', 'task-59'])
  assert.equal(get({ limit: 100 }).items.length, 60)
  assert.equal(get({ status: 'failed' }).counts.total, 0)
  const owner = get({}, 'owner')
  assert.equal(owner.counts.total, 1)
  assert.deepEqual(owner.batches[0].frozenTargets, ['github.com/acme/r0'])
})
