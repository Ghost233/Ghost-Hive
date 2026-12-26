import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveStartPolicy, normalizeStartPolicy, START_MODES } from '../../plugin/dsh-ghost-hive/lib/authorization/start-policy.js'

const target = { spaceId: 'space-1', repoKey: 'github.com/acme/repo', issueKey: 'github.com/acme/repo#12' }

test('defaults to manual confirmation for start actions', () => {
  const resolved = resolveStartPolicy(normalizeStartPolicy(null), target)
  assert.deepEqual(START_MODES, ['manual', 'allowlist', 'model', 'full'])
  assert.equal(resolved.mode, 'manual')
  assert.equal(resolved.modeSource, 'global')
  assert.equal(resolved.forbidden, false)
  assert.deepEqual(resolved.allowlist, [])
})

test('forbidden wins at every layer, including over task full authorization', () => {
  for (const layer of ['global', 'space', 'repo', 'task']) {
    const policy = normalizeStartPolicy({
      global: { mode: 'full', forbidden: layer === 'global' },
      space: { 'space-1': { mode: 'full', forbidden: layer === 'space' } },
      repo: { 'github.com/acme/repo': { mode: 'allowlist', forbidden: layer === 'repo', allowlist: ['github.com/acme/repo#12'] } },
      task: { 'github.com/acme/repo#12': { mode: 'full', forbidden: layer === 'task' } },
    })
    const resolved = resolveStartPolicy(policy, target)
    assert.equal(resolved.forbidden, true, layer)
    assert.equal(resolved.forbiddenSource, layer)
  }
})

test('more specific mode overrides broader defaults without leaking to other targets', () => {
  const policy = normalizeStartPolicy({
    global: { mode: 'manual' },
    space: { 'space-1': { mode: 'allowlist', allowlist: ['github.com/acme/repo'] } },
    repo: { 'github.com/acme/repo': { mode: 'model' } },
    task: { 'github.com/acme/repo#12': { mode: 'full' } },
  })
  assert.equal(resolveStartPolicy(policy, target).mode, 'full')
  assert.equal(resolveStartPolicy(policy, target).modeSource, 'task')
  assert.equal(resolveStartPolicy(policy, { ...target, issueKey: 'github.com/acme/repo#13' }).mode, 'model')
  assert.equal(resolveStartPolicy(policy, { spaceId: 'space-2', repoKey: 'github.com/other/repo', issueKey: 'github.com/other/repo#12' }).mode, 'manual')
  assert.equal(resolveStartPolicy(policy, target).allowlist.includes('github.com/acme/repo'), true)
})

test('policy normalization rejects unknown modes, malformed scopes and non-boolean forbidden', () => {
  assert.throws(() => normalizeStartPolicy({ global: { mode: 'always' } }))
  assert.throws(() => normalizeStartPolicy({ task: { 'not-a-key': { mode: 'full' } } }))
  assert.throws(() => normalizeStartPolicy({ repo: { bad: { mode: 'full' } } }))
  const normalized = normalizeStartPolicy({ global: { mode: 'full', forbidden: 'yes' } })
  assert.equal(normalized.global.mode, 'full')
  assert.equal(normalized.global.forbidden, false)
})
