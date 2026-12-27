#!/usr/bin/env node
// Focused #155 verification: CI state machine, isolated production scheduler +
// resume dispatch with simulated GitHub/CI, real plugin activation and packaging.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'tests/ci/follow-up.test.mjs',
  'tests/ci/github.test.mjs',
  'tests/ci/background.test.mjs',
  'tests/ci/integration.test.mjs',
  'tests/ci/plugin.test.mjs',
  'tests/clear-data.test.mjs',
]
for (const file of files) {
  const run = spawnSync(process.execPath, ['--test', path.join(root, file)], { cwd: root, stdio: 'inherit' })
  if (run.error) { console.error(run.error.message); process.exit(1) }
  if (run.status !== 0) process.exit(run.status ?? 1)
}

const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-npm-cache-'))
try {
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: path.join(root, 'plugin', 'dsh-ghost-hive'),
    env: { ...process.env, npm_config_cache: cacheDir },
    encoding: 'utf8',
  })
  if (pack.error) { console.error(pack.error.message); process.exit(1) }
  if (pack.status !== 0) { console.error(pack.stderr || pack.stdout); process.exit(pack.status ?? 1) }
  const parsed = JSON.parse(pack.stdout)
  const result = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  const packed = new Set((result?.files ?? []).map(file => file.path))
  for (const required of ['package.json', 'index.js', 'lib/ci/store.js', 'lib/ci/follow-up.js', 'lib/ci/github.js']) {
    if (!packed.has(required)) { console.error('missing packaged file: ' + required); process.exit(1) }
  }
  const unrelated = [...packed].filter(file => file.startsWith('tests/') || file.startsWith('scripts/'))
  if (unrelated.length > 0) { console.error('unexpected test files in package: ' + unrelated.join(', ')); process.exit(1) }
  console.log('ci check passed: ' + files.join(', ') + ' + packaging (' + result.name + '@' + result.version + ', ' + packed.size + ' files)')
} finally {
  fs.rmSync(cacheDir, { recursive: true, force: true })
}
