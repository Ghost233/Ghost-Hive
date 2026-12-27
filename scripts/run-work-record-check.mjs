#!/usr/bin/env node
// Focused #201/#210 verification: isolated module scenarios, role/receipt ledger and the real registered tool path.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'tests/work-record/roles.test.mjs',
  'tests/work-record/service.test.mjs',
  'tests/work-record/recovery-service.test.mjs',
  'tests/inbox/work-record-gap.test.mjs',
  'tests/work-record/plugin.test.mjs',
  'tests/work-record/delivery-readiness.test.mjs',
  'tests/delivery-archive.test.mjs',
]
for (const file of files) {
  const run = spawnSync(process.execPath, ['--test', path.join(root, file)], { cwd: root, stdio: 'inherit' })
  if (run.error) {
    console.error(run.error.message)
    process.exit(1)
  }
  if (run.status !== 0) process.exit(run.status ?? 1)
}
console.log('work-record check passed: ' + files.join(', '))
