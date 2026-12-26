#!/usr/bin/env node
// #104 start authorization acceptance: unit policy/source/model contracts plus
// the isolated native Host fixture (real Git, real stores, fake native/LLM edges).
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const suites = [
  'tests/start/policy.test.mjs',
  'tests/start/command.test.mjs',
  'tests/authorization/start-authorization.test.mjs',
  'tests/authorization/start-model.test.mjs',
  'tests/start/capacity-host.test.mjs',
  'tests/start/overrides.test.mjs',
  'tests/start/overrides-host.test.mjs',
  'tests/start/recheck-host.test.mjs',
  'tests/start/in-flight-stop.test.mjs',
  'tests/start/paused-notification.test.mjs',
]
const result = spawnSync(process.execPath, ['--test', ...suites], { cwd: root, stdio: 'inherit' })
if (result.error) { console.error(result.error.message); process.exit(1) }
process.exit(result.status ?? 1)
