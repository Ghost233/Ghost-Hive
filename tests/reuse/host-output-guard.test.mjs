import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureEmptyOutputDirectory } from '../../scripts/lib/reuse-output.mjs'

test('host acceptance refuses a non-empty user output directory without deleting anything and accepts a fresh path', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reuse-output-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const occupied = path.join(root, 'occupied')
  fs.mkdirSync(path.join(occupied, 'raw'), { recursive: true })
  const sentinel = path.join(occupied, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'user-owned evidence\n')
  fs.writeFileSync(path.join(occupied, 'raw', 'existing.log'), 'keep me\n')
  assert.throws(() => ensureEmptyOutputDirectory(occupied), /non-empty|非空/)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'user-owned evidence\n')
  assert.equal(fs.readFileSync(path.join(occupied, 'raw', 'existing.log'), 'utf8'), 'keep me\n')
  const fresh = path.join(root, 'fresh-run')
  assert.equal(ensureEmptyOutputDirectory(fresh), fresh)
  assert.equal(fs.existsSync(fresh), true)
  assert.deepEqual(fs.readdirSync(fresh), [])
  assert.deepEqual(fs.readdirSync(occupied).sort(), ['raw', 'sentinel.txt'])
})
