import test from 'node:test'
import assert from 'node:assert/strict'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'

const base = { repoKey: 'github.com/acme/service', number: 7, spaceId: 's1', spaceName: 'S', title: 't', startIntent: { requested: true }, queue: { ready: true, readyAt: '2026-12-20T00:00:00Z' } }

test('collectReadyQueue never queues cancelled-scope records or summary records even when saved queue.ready is stale true', () => {
  const key = base.repoKey + '#7'
  const cancelled = { ...base, scope: { state: 'cancelled' } }
  const summary = { ...base, role: 'summary' }
  assert.ok(!collectReadyQueue([cancelled]).some(e => e.key === key))
  assert.ok(!collectReadyQueue([summary]).some(e => e.key === key))
  // And cancelled plan item never falls back to stale record queue snapshot.
  const withCancelledPlan = { ...base, scope: { state: 'active' }, plan: { version: 1, items: [{ key, included: false, cancelled: true, summary: false, role: 'child', executableScope: 'cancelled', queue: { ready: true } }] } }
  assert.ok(!collectReadyQueue([withCancelledPlan]).some(e => e.key === key))
  // Active ordinary record still queues and dispatches when start intent requested.
  const ok = { ...base, role: 'child', scope: { state: 'active' } }
  const q = partitionReadyQueue(collectReadyQueue([ok])).dispatchable
  assert.deepEqual(q.map(e => e.key), [key])
})
