import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openCiStore } from '../../plugin/dsh-ghost-hive/lib/ci/store.js'
import { createCiFollowUpService } from '../../plugin/dsh-ghost-hive/lib/ci/follow-up.js'

const REPO = 'github.com/acme-org/service-alpha'
const CUR = '2'.repeat(40)
test('background refresh respects global and active-space gates, updates model-free, and schedules failures once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-background-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openCiStore(path.join(dir, 'ci.json'))
  let gate = true
  let ticks = 0
  const reads = []
  const spaces = new Map([[1, 'active'], [2, 'paused']])
  const service = createCiFollowUpService({
    store,
    readChecks: async input => { reads.push(input); return [{ name: 'build', status: 'failure', runId: 10, attempt: 1, candidateSha: CUR }] },
    requestTick: async () => { ticks++ },
    canAct: () => gate,
    spaceLifecycle: id => spaces.get(id) ?? 'missing',
  })
  service.registerCandidate({ repoKey: REPO, number: 1, spaceId: 1, prNumber: 11, candidateSha: CUR, requiredChecks: ['build'] })
  service.registerCandidate({ repoKey: REPO, number: 2, spaceId: 2, prNumber: 12, candidateSha: CUR, requiredChecks: ['build'] })
  gate = false
  const disabled = await service.backgroundTick()
  assert.equal(disabled.skipped, true)
  assert.equal(disabled.reason, 'hive-inactive')
  assert.equal(reads.length, 0)
  assert.equal(ticks, 0)

  gate = true
  const active = await service.backgroundTick()
  assert.equal(reads.length, 1, 'only the active space is refreshed')
  assert.equal(active.refreshed.length, 1)
  assert.equal(active.refreshed[0].issueKey, REPO + '#1')
  assert.equal(active.refreshed[0].needsModel, true)
  assert.deepEqual(active.skippedWatches.map(item => ({ issueKey: item.issueKey, reason: item.reason })), [{ issueKey: REPO + '#2', reason: 'paused' }])
  assert.ok(ticks <= 1, 'the follow-up tick is scheduled asynchronously, never dispatched inline by the observation')
  await service.flush()
  assert.equal(ticks, 1)
  assert.equal(store.get(REPO + '#2').checks.build.status, 'pending', 'inactive space ledger untouched')
})
