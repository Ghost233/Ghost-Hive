#!/usr/bin/env node
// Isolated offline verification for Ghost-Hive #173 (M3 key-event reporting to manager).
// No real DSH Host is launched, no plugin is installed, no GitHub business issue is written,
// and no network or model call is made. Runs the key-reporting unit tests, entry/packaging
// tests (including offline npm pack + unpack import) and adjacent regression suites.
// Usage: node scripts/run-reporting.mjs [--out /tmp/report.json]
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const HOST_MODULES = path.join(RESOURCES, 'node_modules')

const args = process.argv.slice(2)
let outFile = null
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out' && args[i + 1]) outFile = path.resolve(args[++i])
  else if (args[i] === '--help' || args[i] === '-h') { console.log('Usage: node scripts/run-reporting.mjs [--out <json-path>]'); process.exit(0) }
  else { console.error('unknown argument: ' + args[i]); process.exit(2) }
}

const REPORTING_TESTS = fs.readdirSync(path.join(REPO, 'tests/reporting')).filter(f => f.endsWith('.test.mjs')).sort().map(f => path.posix.join('tests/reporting', f))
const TEST_FILES = [
  ...REPORTING_TESTS,
  'tests/clear-data.test.mjs',
  'tests/wiring-entry.test.mjs',
  'tests/exchange.test.mjs',
  'tests/joint-source.test.mjs',
  'tests/main-settle.test.mjs',
  'tests/reminders-guards.test.mjs',
  'tests/periodic-report.test.mjs',
]

const linkPath = path.join(PLUGIN_DIR, 'node_modules')
let createdLink = false
if (!fs.existsSync(linkPath)) {
  if (!fs.existsSync(path.join(HOST_MODULES, '@deepseek-ai/dsh-tools'))) {
    console.error('Host node_modules not found at ' + HOST_MODULES + '; set DSH_STATION_RESOURCES')
    process.exit(1)
  }
  fs.symlinkSync(HOST_MODULES, linkPath, 'dir')
  createdLink = true
}

function cleanup() {
  if (createdLink) {
    try { fs.unlinkSync(linkPath) } catch { /* already removed */ }
  }
}
process.on('exit', cleanup)

const startedAt = new Date().toISOString()
const run = spawnSync(process.execPath, ['--test', ...TEST_FILES], { cwd: REPO, encoding: 'utf8' })
if (run.stdout) process.stdout.write(run.stdout)
if (run.stderr) process.stderr.write(run.stderr)
const exitCode = run.status ?? 1
const summary = {
  issue: 173,
  startedAt,
  finishedAt: new Date().toISOString(),
  command: ['node', '--test', ...TEST_FILES].join(' '),
  exitCode,
}
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n')
}
process.exit(exitCode)
