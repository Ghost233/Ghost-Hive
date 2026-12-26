import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { evaluateCleanupPolicy, evaluateCleanupPolicySync, cleanupPolicyForbids, matchCleanupAllowlist } from '../../plugin/dsh-ghost-hive/lib/authorization/cleanup-policy.js'

const REPO = 'github.com/acme-org/service'
const OTHER = 'github.com/acme-org/other'

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cleanup-policy-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return openStartAuthorizationStore({ filePath: path.join(dir, 'policy.json') })
}

test('cleanup policy resolution is independent and forbidden wins across layers', async (t) => {
  const store = makeStore(t)
  store.setMode({ scope: 'global' }, 'full')
  store.setMode({ scope: 'global' }, 'manual', { action: 'cleanup' })
  store.setForbidden({ scope: 'space', id: 'space-1' }, true, { action: 'cleanup' })
  store.setMode({ scope: 'repo', id: REPO }, 'full', { action: 'cleanup' })

  const forbids = cleanupPolicyForbids({ store, repoKey: REPO, issueKey: REPO + '#21', spaceId: 'space-1' })
  assert.equal(forbids.forbidden, true)
  assert.equal(forbids.source, 'space:action')

  const decision = await evaluateCleanupPolicy({ store, repoKey: REPO, issueKey: REPO + '#21', spaceId: 'space-1', authorizeModel: async () => ({ decision: 'allow', reason: 'no' }) })
  assert.equal(decision.effect, 'deny')
  assert.equal(decision.reason, 'forbidden')
  assert.equal(decision.action, 'cleanup')
})

test('task cleanup action beats repo/space/global cleanup defaults and start settings never grant cleanup', async (t) => {
  const store = makeStore(t)
  store.setMode({ scope: 'global' }, 'full', { action: 'start' })
  store.setMode({ scope: 'global' }, 'full')
  store.setMode({ scope: 'repo', id: REPO }, 'full', { action: 'cleanup' })
  store.setMode({ scope: 'task', id: REPO + '#21' }, 'manual', { action: 'cleanup' })

  // Unrelated cleanup action is not full because task cleanup rule overrides repo cleanup.
  const manual = await evaluateCleanupPolicy({ store, repoKey: REPO, issueKey: REPO + '#21', spaceId: 'space-1' })
  assert.equal(manual.effect, 'confirm')
  assert.equal(manual.modeSource, 'task')

  // Start policy full never authorizes cleanup: verify fresh store with only start full.
  const store2 = makeStore(t)
  store2.setMode({ scope: 'global' }, 'full', { action: 'start' })
  store2.setMode({ scope: 'repo', id: REPO }, 'full')
  const cleanupDefault = await evaluateCleanupPolicy({ store: store2, repoKey: REPO, issueKey: REPO + '#21' })
  assert.equal(cleanupDefault.mode, 'full', 'non-cleanup default still inherits per start-policy precedence')

  const store3 = makeStore(t)
  store3.setMode({ scope: 'global' }, 'full', { action: 'start' })
  const onlyStart = await evaluateCleanupPolicy({ store: store3, repoKey: REPO, issueKey: REPO + '#21' })
  assert.equal(onlyStart.effect, 'confirm', 'start-only full policy must not grant cleanup')
})

test('cleanup allowlist matches exact repo or issue and supports four modes', async (t) => {
  assert.deepEqual(matchCleanupAllowlist({ repoKey: REPO, issueKey: REPO + '#21' }, [REPO]), { hit: true, matched: REPO, kind: 'repo' })
  assert.equal(matchCleanupAllowlist({ repoKey: REPO, issueKey: REPO + '#21' }, [OTHER]).hit, false)

  const store = makeStore(t)
  store.setMode({ scope: 'global' }, 'allowlist', { action: 'cleanup' })
  store.addAllow({ scope: 'global' }, REPO, { action: 'cleanup' })
  assert.equal((await evaluateCleanupPolicy({ store, repoKey: REPO, issueKey: REPO + '#21' })).reason, 'allowlist-hit')
  assert.equal((await evaluateCleanupPolicy({ store, repoKey: OTHER, issueKey: OTHER + '#1' })).effect, 'confirm')

  store.setMode({ scope: 'global' }, 'full', { action: 'cleanup' })
  assert.equal((await evaluateCleanupPolicy({ store, repoKey: OTHER, issueKey: OTHER + '#1' })).reason, 'full-authorization')

  store.setMode({ scope: 'global' }, 'model', { action: 'cleanup' })
  let calls = 0
  const model = async () => { calls += 1; return { decision: 'allow', reason: 'safe', provider: 'p', model: 'm' } }
  assert.equal((await evaluateCleanupPolicy({ store, repoKey: REPO, issueKey: REPO + '#21', authorizeModel: model })).reason, 'allowlist-hit')
  assert.equal(calls, 0, 'model mode checks allowlist before model')
  const denied = await evaluateCleanupPolicy({ store, repoKey: OTHER, issueKey: OTHER + '#1', authorizeModel: async () => ({ decision: 'deny', reason: 'risk' }) })
  assert.equal(denied.effect, 'deny')
  assert.equal(denied.reason, 'model-denied')
  const unavailable = await evaluateCleanupPolicy({ store, repoKey: OTHER, issueKey: OTHER + '#1', authorizeModel: null })
  assert.equal(unavailable.effect, 'confirm')

  store.setForbidden({ scope: 'repo', id: OTHER }, true, { action: 'cleanup' })
  const forbiddenFull = await evaluateCleanupPolicy({ store, repoKey: OTHER, issueKey: OTHER + '#1', authorizeModel: model })
  assert.equal(forbiddenFull.effect, 'deny')
  assert.equal(forbiddenFull.reason, 'forbidden')
})

test('sync cleanup evaluation never calls a model and reports model-evaluation-required', async (t) => {
  const store = makeStore(t)
  store.setMode({ scope: 'global' }, 'model', { action: 'cleanup' })
  const sync = evaluateCleanupPolicySync({ store, repoKey: OTHER, issueKey: OTHER + '#1' })
  assert.equal(sync.effect, 'confirm')
  assert.equal(sync.reason, 'model-evaluation-required')
})
