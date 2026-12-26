import test from 'node:test'
import assert from 'node:assert/strict'
import { createStartHost } from './host-fixture.mjs'

test('policy notification while paused must not evaluate the model until explicit resume', async t => {
  const h = createStartHost(t, { mode: 'model', model: async () => ({ decision: 'uncertain' }) })
  h.addIssue(14, { text: '接管 acme/repo#14 并开工。' })
  h.capacityService.pause()
  h.capacityService.notifyStartAuthorizationChanged()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.modelCalls(), 0)
  assert.equal(h.controller.calls.prompted.length, 0)
  await h.capacityService.resume()
  assert.equal(h.modelCalls(), 1)
  assert.equal(h.controller.calls.prompted.length, 0)
})

for (const change of ['policy', 'source']) {
  for (const checkpoint of [1, 2]) test(`a ${change} change at check ${checkpoint} blocks the next write`, async t => {
    let count = 0
    const h = createStartHost(t, { mode: 'full', decorateAuthorization: auth => ({
      ...auth, async recheck(record) {
        const decision = await auth.recheck(record)
        if (++count === checkpoint) {
          if (change === 'policy') h.policyStore.setForbidden({ scope: 'global' }, true)
          else h.records[0].startIntent.source.userSeq++
        }
        return decision
      },
    }) })
    h.addIssue(14, { text: '接管 acme/repo#14 并开工。' })
    await h.capacityService.tick()
    if (checkpoint === 1) assert.equal(h.executionStore.list().length, 0)
    assert.equal(count, checkpoint)
    assert.equal(h.controller.calls.prompted.length, 0)
    assert.equal(h.policyStore.history().length, 0)
  })
}

for (const state of ['paused', 'archived']) {
  test(`authorization preflight ignores a ${state} space`, async t => {
    const h = createStartHost(t, { mode: 'model', model: async () => ({ decision: 'uncertain' }) })
    h.addIssue(14, { text: '接管 acme/repo#14 并开工。' })
    h.space.lifecycle = { state }
    await h.capacityService.tick()
    assert.equal(h.modelCalls(), 0)
    assert.equal(h.controller.calls.prompted.length, 0)
    h.space.lifecycle = { state: 'active' }
    await h.capacityService.tick()
    assert.equal(h.modelCalls(), 1)
  })
}
