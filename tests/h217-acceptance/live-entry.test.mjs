import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'

const entry = fileURLToPath(new URL('../../scripts/h217-live/launch.mjs', import.meta.url))
test('live fixture requires an explicit mode before creating a profile or starting models', () => {
  for (const args of [[], ['--live', '--check-host'], ['--resume']]) {
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /--check-host.*--live/)
  }
})

test('passive observation distinguishes context from queued work without retaining message bodies', async () => {
  const { queueCounts } = await import('../../scripts/h217-live/probe/index.js')
  const notice = { placement: 'context', content: [{ type: 'text', text: 'private message' }] }
  assert.deepEqual(queueCounts({ queue: [notice, { placement: 'queued' }, { placement: 'steering' }, {}], pendingInput: ['question'] }),
    { contextCount: 1, workCount: 3, pendingCount: 1 })
  assert.deepEqual(queueCounts({ queue: [notice], pendingInput: [] }), { contextCount: 1, workCount: 0, pendingCount: 0 })
  assert.deepEqual(queueCounts({ queue: null }), { contextCount: null, workCount: null, pendingCount: null })
})

test('probe only initiates the original handoff and never fills or retries the queue', () => {
  const source = fs.readFileSync(new URL('../../scripts/h217-live/probe/index.js', import.meta.url), 'utf8')
  assert.equal(source.match(/ctl\.prompt\(/g)?.length, 1)
  assert.ok(source.indexOf('handoff.lock') < source.indexOf('ctl.prompt('))
  assert.doesNotMatch(source, /\.(?:tick|backfill|resend|retry|submitReviewRound)\(/)
})
