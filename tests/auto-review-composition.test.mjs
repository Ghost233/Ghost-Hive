import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('Station default bundle has no disabled entries and only the opt-in patch inserts Hive Auto', () => {
  const read = file => readFileSync(new URL('../plugin/dsh-ghost-hive/' + file, import.meta.url), 'utf8')
  const normal = read('cordis.patch.yml')
  const optional = read('docs/auto-review.patch.yml')
  assert.doesNotMatch(normal, /disabled:\s*true|dsh-ghost-hive\/auto-review|id: hive-auto/)
  assert.match(normal, /id: dsh-ghost-hive/)
  assert.match(optional, /id: auto-review\s+disabled: true/)
  assert.match(optional, /insert:\s+- id: hive-auto\s+name: 'dsh-ghost-hive\/auto-review'/)
  assert.equal(optional.match(/id: hive-auto/g)?.length, 1)
})
