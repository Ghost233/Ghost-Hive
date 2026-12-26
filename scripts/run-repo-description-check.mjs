#!/usr/bin/env node
// #174 acceptance runner: repository-description generation, refresh and scheduled version checks.
// Runs only isolated node:test suites (temporary state/Git directories); no real schedules or repositories are touched.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'tests/owner/repo-note.test.mjs',
  'tests/repo/repo-description.test.mjs',
  'tests/repo/repo-description-check.test.mjs',
  'tests/repo/repo-description-clear.test.mjs',
  'tests/repo/repo-description-consult.test.mjs',
  'tests/repo/repo-description-failures.test.mjs',
  'tests/repo/repo-description-refresh.test.mjs',
  'tests/repo/repo-description-tools.test.mjs',
]
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
