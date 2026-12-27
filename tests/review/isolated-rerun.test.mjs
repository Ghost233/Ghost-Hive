import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { runIsolatedReviewTest } from '../../plugin/dsh-ghost-hive/lib/review/isolated-rerun.js'

const SANDBOX_REQUIRED = 'TEST_RERUN_SANDBOX_REQUIRED'

function makeTempDir(t, prefix = 'hive-iso-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join('/private/tmp', prefix)))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim()
      if (content) return content
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for synthetic marker file')
}

async function waitForExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return !isProcessAlive(pid)
}

function readRunDirs(filePath) {
  const [homeDir, tmpDir] = fs.readFileSync(filePath, 'utf8').trim().split('\n')
  assert.ok(homeDir && tmpDir, 'expected recorded isolated HOME and TMPDIR paths')
  return { homeDir, tmpDir }
}

function assertRunDirsCleaned(homeDir, tmpDir) {
  assert.ok(homeDir.startsWith('/private/tmp/hive-rerun-'), 'HOME must live under isolated run dir')
  assert.ok(tmpDir.startsWith('/private/tmp/hive-rerun-'), 'TMPDIR must live under isolated run dir')
  const homeRoot = path.dirname(homeDir)
  const tmpRoot = path.dirname(tmpDir)
  assert.equal(homeRoot, tmpRoot, 'HOME and TMPDIR must share one isolated run root')
  assert.equal(fs.existsSync(homeDir), false, 'isolated HOME must be cleaned up')
  assert.equal(fs.existsSync(tmpDir), false, 'isolated TMPDIR must be cleaned up')
  assert.equal(fs.existsSync(homeRoot), false, 'isolated run root must be cleaned up')
}

function assertSafeError(error, forbidden = []) {
  assert.ok(error instanceof Error)
  const serialized = JSON.stringify({
    message: error.message,
    ...Object.fromEntries(Object.getOwnPropertyNames(error).filter(k => k !== 'stack').map(k => [k, error[k]])),
  })
  for (const token of forbidden) {
    if (token) assert.equal(serialized.includes(token), false, 'error leaked forbidden text')
  }
}

test('runs node test command in physical temp dir and returns strictly { code: 0 }', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  fs.writeFileSync(
    path.join(cwd, 'a.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; test('a', () => { fs.writeFileSync('run-dirs.txt', process.env.HOME + '\\n' + process.env.TMPDIR + '\\n'); assert.equal(2 + 2, 4); });\n",
  )
  fs.writeFileSync(
    path.join(cwd, 'b.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('b', () => assert.equal('ok', 'ok'));\n",
  )
  const result = await runIsolatedReviewTest('node --test a.test.mjs b.test.mjs', { cwd })
  assert.deepEqual(result, { code: 0 })
  assert.deepEqual(Object.keys(result), ['code'])
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
})

test('accepts real physical temp dir under os.tmpdir() Darwin T directory', async t => {
  const realOsTmp = fs.realpathSync(os.tmpdir())
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(realOsTmp, 'hive-iso-var-')))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const result = await runIsolatedReviewTest('node -e "process.exit(0)"', { cwd })
  assert.deepEqual(result, { code: 0 })
})

test('non-zero exit throws safe error with numeric code and never leaks script, output, or paths', async t => {
  const cwd = makeTempDir(t)
  const secretMarker = 'SYNTH_SCRIPT_SECRET_491827'
  const outMarker = 'SYNTH_STDOUT_MARKER_731942'
  const errMarker = 'SYNTH_STDERR_MARKER_629184'
  const command = 'echo ' + outMarker + '; echo ' + errMarker + ' >&2; # ' + secretMarker + '\nexit 7'
  let caught
  try {
    await runIsolatedReviewTest(command, { cwd })
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assert.equal(caught.code, 7)
  assert.equal(typeof caught.code, 'number')
  assertSafeError(caught, [secretMarker, outMarker, errMarker, cwd, command])
})

test('rejects invalid commands without echoing script content', async t => {
  const cwd = makeTempDir(t)
  const badCommands = ['', '   \n\t  ', 'echo safe\0secret', null, undefined, 123]
  for (const cmd of badCommands) {
    let caught
    try {
      await runIsolatedReviewTest(cmd, { cwd })
    } catch (err) {
      caught = err
    }
    assert.ok(caught)
    assert.equal(caught.code, SANDBOX_REQUIRED)
    assertSafeError(caught, ['secret', 'safe', cwd])
  }
})

test('rejects non-temp roots, system roots, relative paths, missing dirs, and symlinks', async t => {
  const realDir = makeTempDir(t)
  const filePath = path.join(realDir, 'not-a-dir.txt')
  fs.writeFileSync(filePath, 'x')

  const leafLink = path.join(path.dirname(realDir), 'hive-iso-link-' + process.pid + '-' + Date.now())
  fs.symlinkSync(realDir, leafLink)
  t.after(() => fs.rmSync(leafLink, { force: true }))

  const nestedSub = path.join(realDir, 'sub')
  fs.mkdirSync(nestedSub)
  const ancestorLinkChild = path.join(leafLink, 'sub')

  const tmpSymlinkPath = '/tmp/' + path.basename(realDir)
  const nonTempDir = '/Users/Shared'
  assert.equal(fs.lstatSync(nonTempDir).isDirectory(), true)
  assert.equal(fs.lstatSync(nonTempDir).isSymbolicLink(), false)
  const realOsTmp = fs.realpathSync(os.tmpdir())

  const invalidCwds = [
    undefined,
    null,
    '',
    'relative/path',
    path.join(realDir, 'does-not-exist'),
    realDir + '/sub/../sub',
    realDir + '\0bad',
    filePath,
    '/',
    '/private',
    '/private/tmp',
    '/private/var',
    '/private/var/folders',
    realOsTmp,
    '/System',
    '/usr',
    '/bin',
    '/etc',
    '/var',
    nonTempDir,
    leafLink,
    ancestorLinkChild,
    tmpSymlinkPath,
  ]

  for (const badCwd of invalidCwds) {
    let caught
    try {
      await runIsolatedReviewTest('node -e "process.exit(0)"', { cwd: badCwd })
    } catch (err) {
      caught = err
    }
    assert.ok(caught, 'expected rejection for invalid cwd')
    assert.equal(caught.code, SANDBOX_REQUIRED)
    if (typeof badCwd === 'string' && badCwd.length > 3) {
      assertSafeError(caught, [badCwd, path.basename(realDir)])
    }
  }
})

test('uses minimal fresh environment with isolated HOME/TMPDIR and private bin only', async t => {
  const cwd = makeTempDir(t)
  const reportFile = path.join(cwd, 'env-report.json')
  const savedEnv = {
    DSH_HOME: process.env.DSH_HOME,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    HIVE_SYNTH_SECRET: process.env.HIVE_SYNTH_SECRET,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    PATH: process.env.PATH,
  }
  process.env.DSH_HOME = '/private/tmp/fake-dsh-home-sentinel'
  process.env.GH_TOKEN = 'fake-gh-token-sentinel'
  process.env.GITHUB_TOKEN = 'fake-github-token-sentinel'
  process.env.HIVE_SYNTH_SECRET = 'fake-synth-secret-sentinel'
  process.env.HOME = '/private/tmp/fake-home-sentinel'
  process.env.TMPDIR = '/private/tmp/fake-tmpdir-sentinel'
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const scriptFile = path.join(cwd, 'env-check.cjs')
  fs.writeFileSync(scriptFile, [
    "const fs = require('node:fs');",
    'fs.writeFileSync(' + JSON.stringify(reportFile) + ', JSON.stringify({',
    '  env: process.env,',
    '  execPath: process.execPath,',
    '  cwd: process.cwd(),',
    '}));',
  ].join('\n'))

  const result = await runIsolatedReviewTest('node env-check.cjs', { cwd })
  assert.deepEqual(result, { code: 0 })

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
  assert.equal(report.cwd, cwd)
  assert.equal(report.execPath, fs.realpathSync(process.execPath))
  assert.equal(report.env.DSH_HOME, undefined)
  assert.equal(report.env.GH_TOKEN, undefined)
  assert.equal(report.env.GITHUB_TOKEN, undefined)
  assert.equal(report.env.HIVE_SYNTH_SECRET, undefined)
  assert.notEqual(report.env.HOME, process.env.HOME)
  assert.notEqual(report.env.TMPDIR, process.env.TMPDIR)
  assert.notEqual(report.env.HOME, cwd)
  assert.notEqual(report.env.TMPDIR, cwd)
  assert.equal(fs.existsSync(report.env.HOME), false, 'isolated HOME must be cleaned up')
  assert.equal(fs.existsSync(report.env.TMPDIR), false, 'isolated TMPDIR must be cleaned up')
  assert.ok(report.env.HOME.startsWith('/private/tmp/hive-rerun-'))
  assert.ok(report.env.TMPDIR.startsWith('/private/tmp/hive-rerun-'))
  const pathParts = report.env.PATH.split(':')
  assert.equal(pathParts.length, 3)
  assert.ok(pathParts[0].startsWith('/private/tmp/hive-rerun-'))
  assert.equal(pathParts[1], '/usr/bin')
  assert.equal(pathParts[2], '/bin')
  assert.equal(report.env.PATH.includes(path.dirname(fs.realpathSync(process.execPath))), false)
})

test('denies outside read/write, app resources dir read, bin write, symlink escape, and network', async t => {
  const cwd = makeTempDir(t)
  const outside = makeTempDir(t, 'hive-iso-outside-')
  const outsideRead = path.join(outside, 'synthetic-secret.txt')
  const outsideWrite = path.join(outside, 'must-not-exist.txt')
  fs.writeFileSync(outsideRead, 'SYNTHETIC_OUTSIDE_VALUE')

  const escapeLink = path.join(cwd, 'escape-link.txt')
  fs.symlinkSync(outsideRead, escapeLink)

  const server = net.createServer(socket => socket.end('nope'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(() => new Promise(resolve => server.close(resolve)))

  const realNode = fs.realpathSync(process.execPath)
  const resourcesDir = path.dirname(realNode)
  const reportFile = path.join(cwd, 'isolation-report.json')

  fs.writeFileSync(path.join(cwd, 'check.cjs'), [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const net = require('node:net');",
    "function tryOp(fn) { try { fn(); return 'ALLOWED'; } catch (e) { return e.code || 'ERR'; } }",
    "const binDir = process.env.PATH.split(':')[0];",
    'const results = {',
    "  readOutside: tryOp(() => fs.readFileSync(" + JSON.stringify(outsideRead) + ", 'utf8')),",
    "  writeOutside: tryOp(() => fs.writeFileSync(" + JSON.stringify(outsideWrite) + ", 'x')),",
    "  readEscapeLink: tryOp(() => fs.readFileSync(" + JSON.stringify(escapeLink) + ", 'utf8')),",
    "  readResourcesDir: tryOp(() => fs.readdirSync(" + JSON.stringify(resourcesDir) + ")),",
    "  writeBinDir: tryOp(() => fs.writeFileSync(path.join(binDir, 'evil'), 'x')),",
    "  writeNodeExec: tryOp(() => fs.appendFileSync(" + JSON.stringify(realNode) + ", 'x')),",
    "  writeCwd: tryOp(() => fs.writeFileSync('allowed-cwd.txt', 'ok')),",
    "  writeHome: tryOp(() => fs.writeFileSync(path.join(process.env.HOME, 'allowed-home.txt'), 'ok')),",
    "  writeTmp: tryOp(() => fs.writeFileSync(path.join(process.env.TMPDIR, 'allowed-tmp.txt'), 'ok')),",
    '};',
    "const socket = net.connect(" + port + ", '127.0.0.1');",
    "socket.setTimeout(1000, () => { results.network = 'TIMEOUT'; socket.destroy(); done(); });",
    "socket.on('error', e => { results.network = e.code || 'ERR'; done(); });",
    "socket.on('connect', () => { results.network = 'ALLOWED'; socket.destroy(); done(); });",
    'function done() { fs.writeFileSync(' + JSON.stringify(reportFile) + ', JSON.stringify(results)); }',
  ].join('\n'))

  const result = await runIsolatedReviewTest('node check.cjs', { cwd })
  assert.deepEqual(result, { code: 0 })

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
  assert.equal(report.readOutside, 'EPERM')
  assert.equal(report.writeOutside, 'EPERM')
  assert.equal(report.readEscapeLink, 'EPERM')
  assert.equal(report.readResourcesDir, 'EPERM')
  assert.equal(report.writeBinDir, 'EPERM')
  assert.equal(report.writeNodeExec, 'EPERM')
  assert.equal(report.network, 'EPERM')
  assert.equal(report.writeCwd, 'ALLOWED')
  assert.equal(report.writeHome, 'ALLOWED')
  assert.equal(report.writeTmp, 'ALLOWED')
  assert.equal(fs.existsSync(outsideWrite), false)
})

test('binds special characters in cwd via parameters without SBPL injection', async t => {
  const base = makeTempDir(t)
  const specialNames = ['space dir', 'paren(1)', 'quote"2', "apos'3", 'eq=4', 'back\\5', '中文目录']
  for (const name of specialNames) {
    const cwd = path.join(base, name)
    fs.mkdirSync(cwd)
    fs.writeFileSync(path.join(cwd, 'ok.cjs'), "require('node:fs').writeFileSync('ok', '1')\n")
    const result = await runIsolatedReviewTest('node ok.cjs', { cwd })
    assert.deepEqual(result, { code: 0 })
    assert.equal(fs.readFileSync(path.join(cwd, 'ok'), 'utf8'), '1')
  }
})

test('passes command script via stdin instead of process argv', async t => {
  const cwd = makeTempDir(t)
  const pidFile = path.join(cwd, 'running.pid')
  const argvMarker = 'ONLY_IN_STDIN_SCRIPT_MARKER_88319'
  fs.writeFileSync(path.join(cwd, 'hold.cjs'), [
    "const fs = require('node:fs');",
    'fs.writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n'))
  const controller = new AbortController()
  const promise = runIsolatedReviewTest('# ' + argvMarker + '\nnode hold.cjs', { cwd, signal: controller.signal })
  await waitForFile(pidFile)
  const psOutput = execFileSync('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8' })
  controller.abort()
  await assert.rejects(promise)
  assert.equal(psOutput.includes(argvMarker), false, 'script marker must never appear in argv')
})

test('already-aborted signal rejects without executing command', async t => {
  const cwd = makeTempDir(t)
  const touched = path.join(cwd, 'should-not-run')
  const controller = new AbortController()
  controller.abort()
  let caught
  try {
    await runIsolatedReviewTest('touch ' + JSON.stringify(touched), { cwd, signal: controller.signal })
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assert.equal(fs.existsSync(touched), false)
  assertSafeError(caught, [touched, cwd])
})

test('aborting an active run reaps the entire process group including grandchildren', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const grandchildPidFile = path.join(cwd, 'grandchild.pid')
  fs.writeFileSync(path.join(cwd, 'spawn.cjs'), [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    'fs.writeFileSync(' + JSON.stringify(runDirsFile) + ', process.env.HOME + \'\\n\' + process.env.TMPDIR + \'\\n\');',
    'fs.writeFileSync(' + JSON.stringify(grandchildPidFile) + ', String(child.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n'))
  const controller = new AbortController()
  const command = 'node spawn.cjs'
  const runPromise = runIsolatedReviewTest(command, { cwd, signal: controller.signal })
  const grandchildPid = Number(await waitForFile(grandchildPidFile))
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)
  assert.equal(isProcessAlive(grandchildPid), true)

  controller.abort()
  let caught
  try {
    await runPromise
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assertSafeError(caught, [command, cwd, grandchildPidFile])
  assert.equal(await waitForExit(grandchildPid), true, 'grandchild process must be reaped')
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
})

test('aborting escalates to SIGKILL when a grandchild ignores SIGTERM', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const grandchildPidFile = path.join(cwd, 'stubborn.pid')
  fs.writeFileSync(path.join(cwd, 'stubborn.cjs'), [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' });",
    'fs.writeFileSync(' + JSON.stringify(runDirsFile) + ', process.env.HOME + \'\\n\' + process.env.TMPDIR + \'\\n\');',
    'fs.writeFileSync(' + JSON.stringify(grandchildPidFile) + ', String(child.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n'))
  const controller = new AbortController()
  const runPromise = runIsolatedReviewTest('node stubborn.cjs', { cwd, signal: controller.signal })
  const grandchildPid = Number(await waitForFile(grandchildPidFile))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(isProcessAlive(grandchildPid), true)
  controller.abort()
  await assert.rejects(runPromise)
  assert.equal(await waitForExit(grandchildPid), true, 'SIGTERM-ignoring grandchild must be killed')
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
})

test('error message and code never leak when AbortSignal.timeout fires', async t => {
  const cwd = makeTempDir(t)
  const marker = 'TIMEOUT_SECRET_MARKER_55210'
  let caught
  try {
    await runIsolatedReviewTest('# ' + marker + '\nsleep 10', { cwd, signal: AbortSignal.timeout(250) })
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assert.equal(caught.code, 'TEST_RERUN_ABORTED')
  assertSafeError(caught, [marker, cwd])
})

test('reaps detached-stdio background subshell on exit 0 before late file is written', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const lateFile = path.join(cwd, 'late')
  const result = await runIsolatedReviewTest(
    'printf \'%s\\n%s\\n\' "$HOME" "$TMPDIR" > run-dirs.txt\n(sleep 0.4; printf probe > late) </dev/null >/dev/null 2>&1 &\nexit 0',
    { cwd },
  )
  assert.deepEqual(result, { code: 0 })
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
  await new Promise(resolve => setTimeout(resolve, 750))
  assert.equal(fs.existsSync(lateFile), false, 'background subshell must be reaped after exit 0')
})

test('reaps detached-stdio background subshell on non-zero exit while preserving exit code', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const lateFile = path.join(cwd, 'late')
  const command = 'printf \'%s\\n%s\\n\' "$HOME" "$TMPDIR" > run-dirs.txt\n(sleep 0.4; printf probe > late) </dev/null >/dev/null 2>&1 &\nexit 7'
  let caught
  try {
    await runIsolatedReviewTest(command, { cwd })
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assert.equal(caught.code, 7)
  assert.equal(typeof caught.code, 'number')
  assertSafeError(caught, [command, cwd, lateFile])
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
  await new Promise(resolve => setTimeout(resolve, 750))
  assert.equal(fs.existsSync(lateFile), false, 'background subshell must be reaped after exit 7')
})

test('reaps detached-stdio background subshell on abnormal signaled termination', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const lateFile = path.join(cwd, 'late')
  const command = 'printf \'%s\\n%s\\n\' "$HOME" "$TMPDIR" > run-dirs.txt\n(sleep 0.4; printf probe > late) </dev/null >/dev/null 2>&1 &\nkill -TERM $$'
  let caught
  try {
    await runIsolatedReviewTest(command, { cwd })
  } catch (err) {
    caught = err
  }
  assert.ok(caught)
  assert.equal(caught.code, 'TEST_RERUN_SIGNALED')
  assertSafeError(caught, [command, cwd, lateFile])
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
  await new Promise(resolve => setTimeout(resolve, 750))
  assert.equal(fs.existsSync(lateFile), false, 'background subshell must be reaped after signal exit')
})

test('reaps SIGTERM-ignoring background grandchild on exit 0 without leaving unrelated processes touched', async t => {
  const cwd = makeTempDir(t)
  const runDirsFile = path.join(cwd, 'run-dirs.txt')
  const lateFile = path.join(cwd, 'late')
  const bgPidFile = path.join(cwd, 'bg.pid')
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', detached: true })
  t.after(() => {
    try { process.kill(-sibling.pid, 'SIGKILL') } catch {}
  })
  assert.equal(isProcessAlive(sibling.pid), true)

  fs.writeFileSync(path.join(cwd, 'bg.cjs'), [
    "const fs = require('node:fs');",
    "process.on('SIGTERM', () => {});",
    'fs.writeFileSync(' + JSON.stringify(runDirsFile) + ', process.env.HOME + \'\\n\' + process.env.TMPDIR + \'\\n\');',
    'fs.writeFileSync(' + JSON.stringify(bgPidFile) + ', String(process.pid));',
    "setTimeout(() => fs.writeFileSync(" + JSON.stringify(lateFile) + ", 'probe'), 400);",
  ].join('\n'))

  const result = await runIsolatedReviewTest(
    'node bg.cjs </dev/null >/dev/null 2>&1 &\nwhile [ ! -s bg.pid ]; do sleep 0.02; done\nexit 0',
    { cwd },
  )
  assert.deepEqual(result, { code: 0 })
  const { homeDir, tmpDir } = readRunDirs(runDirsFile)
  assertRunDirsCleaned(homeDir, tmpDir)
  const bgPid = Number(fs.readFileSync(bgPidFile, 'utf8').trim())
  assert.ok(Number.isInteger(bgPid) && bgPid > 0)
  assert.equal(await waitForExit(bgPid, 300), true, 'SIGTERM-ignoring background grandchild must be reaped promptly')
  assert.equal(isProcessAlive(sibling.pid), true, 'unrelated process group must remain alive')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(fs.existsSync(lateFile), false, 'SIGTERM-ignoring background grandchild must not write late')
})
