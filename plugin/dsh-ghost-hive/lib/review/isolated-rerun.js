import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const SANDBOX_REQUIRED_CODE = 'TEST_RERUN_SANDBOX_REQUIRED'
const ABORTED_CODE = 'TEST_RERUN_ABORTED'
const TIMEOUT_CODE = 'TEST_RERUN_TIMEOUT'
const SIGNALED_CODE = 'TEST_RERUN_SIGNALED'

const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec'
const TRUSTED_SHELL_PATH = '/bin/sh'
const TRUSTED_TMP_ROOT = '/private/tmp'
const DARWIN_USER_TMP_SUBPATH = /^\/private\/var\/folders\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/T\/.+$/
const RUN_DIR_PREFIX = '/private/tmp/hive-rerun-'
const DEFAULT_TIMEOUT_MS = 120_000
const KILL_GRACE_MS = 200

const SANDBOX_PROFILE = [
  '(version 1)',
  '(deny default)',
  '(import "system.sb")',
  '(deny network*)',
  '(allow process-exec process-fork sysctl-read file-read-metadata)',
  '(allow file-map-executable file-read*',
  '  (subpath "/usr/lib")',
  '  (subpath "/System/Library")',
  '  (subpath "/usr/bin")',
  '  (subpath "/bin")',
  '  (literal "/dev/null")',
  '  (literal "/dev/urandom")',
  '  (literal (param "NODE_EXEC"))',
  '  (subpath (param "WORK_DIR"))',
  '  (subpath (param "HOME_DIR"))',
  '  (subpath (param "TMP_DIR"))',
  '  (subpath (param "BIN_DIR")))',
  '(allow file-write*',
  '  (literal "/dev/null")',
  '  (subpath (param "WORK_DIR"))',
  '  (subpath (param "HOME_DIR"))',
  '  (subpath (param "TMP_DIR")))',
].join('\n')

function createSafeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function sandboxRequired() {
  return createSafeError(SANDBOX_REQUIRED_CODE, '无法建立隔离的复跑测试环境。')
}

function hasUnsafeControlChars(value) {
  return value.includes('\0') || value.includes('\r') || value.includes('\n')
}

function validateCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0 || command.includes('\0')) {
    throw sandboxRequired()
  }
  return command.endsWith('\n') ? command : command + '\n'
}

function stripTrailingSlashes(rawPath) {
  let value = rawPath
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  return value
}

function assertNoSymlinkComponents(targetPath, expectDirectory) {
  const segments = targetPath.split('/').slice(1)
  let current = ''
  for (let i = 0; i < segments.length; i += 1) {
    current += '/' + segments[i]
    let stat
    try {
      stat = fs.lstatSync(current)
    } catch {
      throw sandboxRequired()
    }
    if (stat.isSymbolicLink()) throw sandboxRequired()
    const isLast = i === segments.length - 1
    if (isLast) {
      if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) throw sandboxRequired()
    } else if (!stat.isDirectory()) {
      throw sandboxRequired()
    }
  }
}

function isStrictTempSubpath(physicalPath) {
  if (physicalPath.startsWith(TRUSTED_TMP_ROOT + '/')) {
    const rel = path.relative(TRUSTED_TMP_ROOT, physicalPath)
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
  }
  return DARWIN_USER_TMP_SUBPATH.test(physicalPath)
}

function validatePhysicalTempDir(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0 || hasUnsafeControlChars(cwd)) {
    throw sandboxRequired()
  }
  if (!path.isAbsolute(cwd)) throw sandboxRequired()
  if (cwd.split('/').some(seg => seg === '.' || seg === '..')) throw sandboxRequired()
  const normalized = stripTrailingSlashes(cwd)
  if (normalized === '/' || normalized.length === 0) throw sandboxRequired()
  assertNoSymlinkComponents(normalized, true)
  let realCwd
  try {
    realCwd = fs.realpathSync(normalized)
  } catch {
    throw sandboxRequired()
  }
  if (realCwd !== normalized || hasUnsafeControlChars(realCwd)) throw sandboxRequired()
  if (!isStrictTempSubpath(realCwd)) throw sandboxRequired()
  return realCwd
}

function assertTrustedExecutable(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || hasUnsafeControlChars(filePath)) {
    throw sandboxRequired()
  }
  if (!path.isAbsolute(filePath)) throw sandboxRequired()
  let realPath
  try {
    realPath = fs.realpathSync(filePath)
    const stat = fs.lstatSync(realPath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw sandboxRequired()
    if ((stat.mode & 0o111) === 0) throw sandboxRequired()
    fs.accessSync(realPath, fs.constants.X_OK)
  } catch {
    throw sandboxRequired()
  }
  if (realPath !== filePath || hasUnsafeControlChars(realPath)) throw sandboxRequired()
  return realPath
}

function resolveTrustedNodeExecutable() {
  if (typeof process.execPath !== 'string' || process.execPath.length === 0 || hasUnsafeControlChars(process.execPath)) {
    throw sandboxRequired()
  }
  if (!path.isAbsolute(process.execPath)) throw sandboxRequired()
  let realNode
  try {
    realNode = fs.realpathSync(process.execPath)
  } catch {
    throw sandboxRequired()
  }
  return assertTrustedExecutable(realNode)
}

function createIsolatedRunDirs(nodeExec) {
  assertNoSymlinkComponents(TRUSTED_TMP_ROOT, true)
  let root
  try {
    root = fs.mkdtempSync(RUN_DIR_PREFIX)
    fs.chmodSync(root, 0o700)
    const realRoot = fs.realpathSync(root)
    if (realRoot !== root || hasUnsafeControlChars(realRoot)) throw sandboxRequired()
    assertNoSymlinkComponents(realRoot, true)
    const homeDir = path.join(realRoot, 'home')
    const tmpDir = path.join(realRoot, 'tmp')
    const binDir = path.join(realRoot, 'bin')
    fs.mkdirSync(homeDir, { mode: 0o700 })
    fs.mkdirSync(tmpDir, { mode: 0o700 })
    fs.mkdirSync(binDir, { mode: 0o700 })
    fs.symlinkSync(nodeExec, path.join(binDir, 'node'))
    return { root: realRoot, homeDir, tmpDir, binDir }
  } catch {
    if (root) {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
    }
    throw sandboxRequired()
  }
}

function killProcessGroup(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, sig)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

export async function runIsolatedReviewTest(command, { cwd, signal } = {}) {
  if (process.platform !== 'darwin') throw sandboxRequired()

  const script = validateCommand(command)
  const realCwd = validatePhysicalTempDir(cwd)
  const sandboxExec = assertTrustedExecutable(SANDBOX_EXEC_PATH)
  const shellExec = assertTrustedExecutable(TRUSTED_SHELL_PATH)
  const nodeExec = resolveTrustedNodeExecutable()

  if (signal?.aborted) {
    throw createSafeError(ABORTED_CODE, '隔离复跑测试已取消。')
  }

  const runDirs = createIsolatedRunDirs(nodeExec)
  const env = {
    HOME: runDirs.homeDir,
    TMPDIR: runDirs.tmpDir,
    PATH: `${runDirs.binDir}:/usr/bin:/bin`,
  }
  const args = [
    '-D', `NODE_EXEC=${nodeExec}`,
    '-D', `WORK_DIR=${realCwd}`,
    '-D', `HOME_DIR=${runDirs.homeDir}`,
    '-D', `TMP_DIR=${runDirs.tmpDir}`,
    '-D', `BIN_DIR=${runDirs.binDir}`,
    '-p', SANDBOX_PROFILE,
    shellExec, '-s',
  ]

  try {
    return await new Promise((resolve, reject) => {
      let settled = false
      let abortReason = null
      let groupGone = false
      let groupKillSent = false
      let killTimer = null
      let timeoutTimer = null
      let child = null

      const cleanupTimers = () => {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null }
        if (killTimer) { clearTimeout(killTimer); killTimer = null }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const forceKillGroup = () => {
        if (killTimer) { clearTimeout(killTimer); killTimer = null }
        if (groupGone || groupKillSent || !child) return
        groupKillSent = true
        if (!killProcessGroup(child.pid, 'SIGKILL')) groupGone = true
      }

      const reap = reason => {
        if (!abortReason) abortReason = reason
        if (groupGone || groupKillSent || !child) return
        if (!killProcessGroup(child.pid, 'SIGTERM')) {
          groupGone = true
          return
        }
        if (!killTimer) {
          killTimer = setTimeout(forceKillGroup, KILL_GRACE_MS)
          killTimer.unref?.()
        }
      }

      const onAbort = () => reap('aborted')

      const settle = (err, value) => {
        if (settled) return
        settled = true
        cleanupTimers()
        if (err) reject(err)
        else resolve(value)
      }

      try {
        child = spawn(sandboxExec, args, {
          cwd: realCwd,
          env,
          stdio: ['pipe', 'ignore', 'ignore'],
          detached: true,
        })
      } catch {
        settle(sandboxRequired())
        return
      }

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) reap('aborted')
      }

      timeoutTimer = setTimeout(() => reap('timeout'), DEFAULT_TIMEOUT_MS)
      timeoutTimer.unref?.()

      child.once('error', () => {
        reap('error')
        forceKillGroup()
        settle(sandboxRequired())
      })

      child.once('exit', () => {
        forceKillGroup()
      })

      child.once('close', code => {
        forceKillGroup()
        if (abortReason === 'aborted') {
          settle(createSafeError(ABORTED_CODE, '隔离复跑测试已取消。'))
          return
        }
        if (abortReason === 'timeout') {
          settle(createSafeError(TIMEOUT_CODE, '隔离复跑测试超时。'))
          return
        }
        if (abortReason === 'error') {
          settle(sandboxRequired())
          return
        }
        if (code === 0) {
          settle(null, { code: 0 })
          return
        }
        if (typeof code === 'number' && Number.isInteger(code)) {
          settle(createSafeError(code, '隔离复跑测试未通过。'))
          return
        }
        settle(createSafeError(SIGNALED_CODE, '隔离复跑测试异常终止。'))
      })

      if (child.stdin) {
        child.stdin.on('error', () => {})
        if (!abortReason) {
          try {
            child.stdin.end(script, 'utf8')
          } catch {
            reap('error')
            forceKillGroup()
          }
        } else {
          child.stdin.destroy()
        }
      }
    })
  } finally {
    try { fs.rmSync(runDirs.root, { recursive: true, force: true }) } catch {}
  }
}
