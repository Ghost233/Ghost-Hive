#!/usr/bin/env node
// Isolated offline check for #170 (M3 按工单联调与转询): unit/integration suites + offline pack + real apply() entry.
// Uses only os.tmpdir() sandboxes and an isolated npm cache; never touches real issues, worktrees or the network.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const suites = [
  'tests/collaboration/ticket-exchange.test.mjs',
  'tests/collaboration/ticket-exchange-adversarial.test.mjs',
  'tests/collaboration/pack-entry.test.mjs',
  'tests/exchange.test.mjs',
  'tests/consult.test.mjs',
  'tests/clear-data.test.mjs',
  'tests/inbox-contract-dispute.test.mjs',
]

const run = spawnSync(process.execPath, ['--test', ...suites], {
  cwd: ROOT,
  env: { ...process.env },
  stdio: 'inherit',
})

if (run.error) {
  console.error(run.error)
  process.exit(1)
}
process.exit(run.status ?? 1)
