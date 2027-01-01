import test from 'node:test'
import assert from 'node:assert/strict'
import { changedIntakeKeys } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

test('single and batch writes identify exactly the affected tickets without requiring an issueKey field', () => {
  const repoKey = 'github.com/example/test'
  const root = { repoKey, number: 1 }
  const child = { repoKey, number: 2 }
  const keys = [repoKey + '#1', repoKey + '#2']
  assert.deepEqual(changedIntakeKeys({ record: root }), keys.slice(0, 1))
  assert.deepEqual(changedIntakeKeys({ record: root, records: [root, child] }), keys)
  assert.deepEqual(changedIntakeKeys({ record: child, heldKeys: [keys[0]] }), keys)
  assert.deepEqual(changedIntakeKeys({ root, adjustments: [{ changed: true, targets: [child] }, { changed: false, targets: [{ repoKey, number: 3 }] }] }), keys)
  assert.deepEqual(changedIntakeKeys({ found: false }), [])
})
