// Verify the actual packed plugin carries the discovery submodule and imports it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN = path.join(REPO, 'plugin/dsh-ghost-hive')

test('npm pack archive contains lib/discover modules and imports from unpacked package', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-103-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cache = path.join(root, 'npm-cache')
  const destination = path.join(root, 'pack')
  fs.mkdirSync(destination, { recursive: true })
  const output = execFileSync('npm', ['pack', '--cache', cache, '--pack-destination', destination, '--json'], { cwd: PLUGIN, encoding: 'utf8', env: { ...process.env, npm_config_update_notifier: 'false' } })
  const parsed = JSON.parse(output)
  const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  const tarball = path.join(destination, packed.filename)
  assert.equal(fs.existsSync(tarball), true)
  const unpacked = path.join(root, 'unpacked')
  fs.mkdirSync(unpacked)
  execFileSync('tar', ['-xzf', tarball, '-C', unpacked])
  assert.equal(fs.existsSync(path.join(unpacked, 'package/lib/discover/index.js')), true)
  assert.equal(fs.existsSync(path.join(unpacked, 'package/lib/discover/gh.js')), true)
  assert.equal(fs.existsSync(path.join(unpacked, 'package/lib/reminders.js')), true)
  return import(pathToFileURL(path.join(unpacked, 'package/lib/discover/index.js')).href).then(module => {
    assert.equal(typeof module.createDiscoveryService, 'function')
    assert.equal(typeof module.createGhDiscoveryAdapter, 'function')
  })
})
