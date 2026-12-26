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

test('probe only initiates the original handoff and never fills or retries the queue', () => {
  const source = fs.readFileSync(new URL('../../scripts/h217-live/probe/index.js', import.meta.url), 'utf8')
  assert.equal(source.match(/ctl\.prompt\(/g)?.length, 1)
  assert.ok(source.indexOf('handoff.lock') < source.indexOf('ctl.prompt('))
  assert.doesNotMatch(source, /\.(?:tick|backfill|resend|retry|submitReviewRound)\(/)
})
