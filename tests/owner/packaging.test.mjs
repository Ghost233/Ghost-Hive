import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugin/dsh-ghost-hive')

test('package manifest and npm pack include the new nested owner split module', t => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('lib/owner/*.js'))
  assert.ok(pkg.files.includes('lib/*.js'))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-pack-'))
  t.after(() => fs.rmSync(work, { recursive: true, force: true }))
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: pluginDir, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, npm_config_cache: path.join(work, 'cache'), npm_config_logs_dir: path.join(work, 'logs'), npm_config_update_notifier: 'false' },
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const parsed = JSON.parse(result.stdout)
  const report = Array.isArray(parsed) ? parsed[0] : parsed[Object.keys(parsed)[0]]
  const files = report.files.map(entry => entry.path)
  for (const file of ['lib/owner/split.js', 'lib/owner/arrangement.js', 'lib/owner/arrangement-service.js', 'lib/owner/arrangement-store.js']) assert.ok(files.includes(file), `nested owner module must be packed: ${file}`)
  assert.ok(files.includes('lib/intake.js'))
  assert.ok(files.includes('lib/clear-data.js'))
  assert.ok(files.includes('index.js'))
})
