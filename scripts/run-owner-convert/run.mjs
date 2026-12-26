#!/usr/bin/env node
// Issue #213 verification runner: execution <-> summary conversion suites, related
// regressions, and offline package unpack + ESM load. Writes only under a temporary
// directory (or --out) and cleans it up unless --keep is passed.
// When the worktree has no node_modules, a temporary --import resolve hook points
// bare package imports at the installed Ghost DSH host node_modules so the runner
// works in a clean checkout without any repo-level node_modules symlink.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const workDir = outIdx >= 0 && args[outIdx + 1]
  ? path.resolve(args[outIdx + 1])
  : fs.mkdtempSync(path.join(os.tmpdir(), 'owner-convert-verify-'))
const keep = args.includes('--keep')
fs.mkdirSync(workDir, { recursive: true })

function run(command, commandArgs, options = {}) {
  const startedAt = Date.now()
  const res = spawnSync(command, commandArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options, cwd: options.cwd ?? repoRoot })
  const log = (res.stdout ?? '') + (res.stderr ?? '')
  return { command: [command, ...commandArgs].join(' '), exitCode: res.status ?? -1, ms: Date.now() - startedAt, log }
}

const hostModulesCandidates = [
  process.env.GHIVE_HOST_NODE_MODULES,
  '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules',
].filter(Boolean)
const hostModules = hostModulesCandidates.find(candidate => fs.existsSync(candidate)) ?? null
const localNodeModules = fs.existsSync(path.join(repoRoot, 'node_modules'))

const suites = [
  'tests/owner/owner-convert.test.mjs',
  'tests/owner/owner-convert-tool.test.mjs',
  'tests/owner/owner-convert-adversarial.test.mjs',
  'tests/owner/owner-convert-repair.test.mjs',
  'tests/wiring-entry.test.mjs',
  'tests/intake/owner-convert-intake.test.mjs',
  'tests/ready-queue/owner-convert-ready-queue.test.mjs',
  'tests/intake.test.mjs',
  'tests/ready-queue.test.mjs',
  'tests/execution.test.mjs',
  'tests/owner-settings.test.mjs',
]

const report = { ok: false, workDir, hostModules: hostModules ?? null, localNodeModules, steps: [] }
let hookDir = null
let testEnv = process.env
if (hostModules) {
  hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-convert-resolver-'))
  const hookPath = path.join(hookDir, 'host-resolver.mjs')
  fs.writeFileSync(hookPath, [
    "import { registerHooks } from 'node:module'",
    "import path from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    'const hostModules = process.env.GHIVE_HOST_NODE_MODULES',
    'if (hostModules) {',
    "  const hostBase = pathToFileURL(path.join(hostModules, 'virtual-entry.mjs')).href",
    '  registerHooks({',
    '    resolve(specifier, context, nextResolve) {',
    '      try {',
    '        return nextResolve(specifier, context)',
    '      } catch (error) {',
    "        if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#') || specifier.startsWith('node:') || specifier.startsWith('file:') || specifier.startsWith('data:')) throw error",
    '        return nextResolve(specifier, { ...context, parentURL: hostBase })',
    '      }',
    '    },',
    '  })',
    '}',
    '',
  ].join('\n'))
  const flag = '--import=' + pathToFileURL(hookPath).href
  testEnv = {
    ...process.env,
    GHIVE_HOST_NODE_MODULES: hostModules,
    NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? '') + ' ' + flag).trim(),
  }
}

try {
  const testRun = run(process.execPath, ['--test', ...suites], { env: testEnv })
  fs.writeFileSync(path.join(workDir, 'node-test.log'), testRun.log)
  const tapSummary = {}
  for (const k of ['tests', 'pass', 'fail']) {
    const line = testRun.log.split('\n').find(l => l.startsWith('ℹ ' + k + ' ') || l.startsWith('# ' + k + ' '))
    tapSummary[k] = line ? Number(line.trim().split(/\s+/).pop()) : null
  }
  report.steps.push({ name: 'node --test (#213 + regressions)', command: testRun.command, exitCode: testRun.exitCode, ms: testRun.ms, summary: tapSummary })

  const packDir = path.join(workDir, 'pack')
  fs.mkdirSync(packDir)
  const packRun = run('npm', ['pack', '--pack-destination', packDir, '--loglevel=error'], {
    cwd: path.join(repoRoot, 'plugin/dsh-ghost-hive'),
    env: { ...process.env, npm_config_cache: path.join(workDir, 'npm-cache') },
  })
  report.steps.push({ name: 'npm pack', command: packRun.command, exitCode: packRun.exitCode, ms: packRun.ms })
  if (packRun.exitCode === 0) {
    const tarball = packRun.log.trim().split('\n').filter(Boolean).pop()
    const unpackDir = path.join(workDir, 'unpacked')
    fs.mkdirSync(unpackDir)
    const tarRun = run('tar', ['-xzf', path.join(packDir, tarball), '-C', unpackDir])
    const convertFile = path.join(unpackDir, 'package', 'lib', 'owner', 'convert.js')
    const included = fs.existsSync(convertFile)
    let importOk = false
    if (tarRun.exitCode === 0 && included) {
      const mod = await import(pathToFileURL(convertFile).href)
      importOk = typeof mod.parseOwnerConvertCommand === 'function' && typeof mod.planRemainingWork === 'function'
    }
    report.steps.push({ name: 'unpack + import lib/owner/convert.js', exitCode: importOk ? 0 : 1, convertIncluded: included })
  }
  report.ok = report.steps.every(step => step.exitCode === 0)
} finally {
  if (hookDir) fs.rmSync(hookDir, { recursive: true, force: true })
  if (!keep) fs.rmSync(workDir, { recursive: true, force: true })
}
report.workDir = keep ? workDir : '(cleaned temporary directory)'
console.log(JSON.stringify(report, null, 2))
process.exit(report.ok ? 0 : 1)
