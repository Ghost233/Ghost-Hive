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
