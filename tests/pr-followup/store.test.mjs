import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openPrFollowupStore, PrFollowupStoreError } from '../../plugin/dsh-ghost-hive/lib/pr-followup/store.js'

test('PR follow-up store persists watches, events and handoffs atomically and clears in memory and on disk', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-pr-followup-store-'))
  try {
    const file = path.join(root, 'pr-followup.json')
    const store = openPrFollowupStore(file)
    assert.deepEqual(store.snapshot(), { version: 1, watches: {}, events: {}, handoffs: {} })
    store.mutate(next => {
      next.watches['github.com/acme/example/pull/7'] = { key: 'github.com/acme/example/pull/7', prNumber: 7, lastCheckedAt: '2026-12-26T01:00:00Z' }
      next.events['github.com/acme/example/pull/7|review|601'] = { key: 'github.com/acme/example/pull/7|review|601', prKey: 'github.com/acme/example/pull/7', status: 'notified', sessionId: 'exec-1' }
      next.handoffs['github.com/acme/example/pull/7|merge|' + 'c'.repeat(40)] = { key: 'github.com/acme/example/pull/7|merge|' + 'c'.repeat(40), prKey: 'github.com/acme/example/pull/7', candidateCommit: 'a'.repeat(40), mergeCommitSha: 'c'.repeat(40), state: 'pending-verification', targetFlow: 'integration-settle' }
    })
    const reopened = openPrFollowupStore(file)
    assert.equal(reopened.snapshot().events['github.com/acme/example/pull/7|review|601'].status, 'notified')
    assert.equal(reopened.snapshot().handoffs['github.com/acme/example/pull/7|merge|' + 'c'.repeat(40)].state, 'pending-verification')
    reopened.clearAll()
    assert.deepEqual(reopened.snapshot(), { version: 1, watches: {}, events: {}, handoffs: {} })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, watches: {}, events: {}, handoffs: {} })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('PR follow-up store rejects corrupted documents instead of trusting them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-pr-followup-store-bad-'))
  try {
    const file = path.join(root, 'pr-followup.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, watches: [], events: {}, handoffs: {} }))
    assert.throws(() => openPrFollowupStore(file), error => error instanceof PrFollowupStoreError && error.code === 'INVALID_PR_FOLLOWUP_STORE')
    fs.writeFileSync(file, '{not json')
    assert.throws(() => openPrFollowupStore(file), error => error instanceof PrFollowupStoreError && error.code === 'INVALID_PR_FOLLOWUP_STORE')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
