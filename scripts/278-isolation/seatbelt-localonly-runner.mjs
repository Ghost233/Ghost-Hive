#!/usr/bin/env node
// OS-enforced macOS Seatbelt runner for @deepseek-ai/dsh-sandbox-local (config.runnerCommand).
// Translates DSH's bwrapProfileArgs(policy) dialect strictly (fail-closed) into a single
// non-nested SBPL profile that preserves read-only / workspace-write file rules AND denies
// all outbound, inbound, and bind network operations (including loopback) for model shell
// and all spawned child tools (native subagents share ctx.sandbox in-process).
//
// Failure signature matched by LocalSandboxProvider runnerFailureSignatures:
//   hive-278-localonly-runner:
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const RUNNER_FAILURE_SIGNATURE = 'hive-278-localonly-runner: '
export const DEFAULT_SEATBELT_EXEC = '/usr/bin/sandbox-exec'

function failClosed(message, exitCode = 126) {
  process.stderr.write(RUNNER_FAILURE_SIGNATURE + message + '\n')
  process.exit(exitCode)
}

export function sbplString(value) {
  return '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
}

function canonicalDir(dirPath, label) {
  if (typeof dirPath !== 'string' || dirPath.length === 0 || dirPath.includes('\0')) {
    throw new Error('invalid ' + label + ': empty or contains NUL')
  }
  if (!path.isAbsolute(dirPath)) {
    throw new Error('invalid ' + label + ': must be absolute (' + dirPath + ')')
  }
  const real = fs.realpathSync.native(dirPath)
  const stat = fs.statSync(real)
  if (!stat.isDirectory()) {
    throw new Error('invalid ' + label + ': not a directory (' + real + ')')
  }
  return real
}

/**
 * Strictly parse the argv sequence emitted by @deepseek-ai/dsh-util-bwrap bwrapProfileArgs(policy)
 * followed by `--` and the target command argv. Fails closed on any unknown flag or root bind.
 */
export function parseBwrapProfileArgv(rawArgs) {
  if (!Array.isArray(rawArgs)) throw new Error('runner argv must be an array')
  const sepIdx = rawArgs.indexOf('--')
  if (sepIdx === -1) throw new Error('missing -- separator between sandbox flags and command argv')
  const flags = rawArgs.slice(0, sepIdx)
  const commandArgv = rawArgs.slice(sepIdx + 1)
  if (commandArgv.length === 0 || typeof commandArgv[0] !== 'string' || commandArgv[0].length === 0) {
    throw new Error('empty command argv after --')
  }

  let hasRoRoot = false
  let hasTmpfsTmp = false
  const bindRoots = []

  for (let i = 0; i < flags.length; i++) {
    const tok = flags[i]
    if (tok === '--ro-bind') {
      const src = flags[++i]
      const dst = flags[++i]
      if (src !== '/' || dst !== '/') {
        throw new Error('unsupported --ro-bind target (' + String(src) + ' -> ' + String(dst) + ')')
      }
      hasRoRoot = true
    } else if (tok === '--dev') {
      const target = flags[++i]
      if (target !== '/dev') throw new Error('unsupported --dev target (' + String(target) + ')')
    } else if (tok === '--proc') {
      const target = flags[++i]
      if (target !== '/proc') throw new Error('unsupported --proc target (' + String(target) + ')')
    } else if (tok === '--unshare-pid' || tok === '--die-with-parent') {
      // Recognized read-only lifecycle flags from bwrapProfileArgs; no extra grant.
    } else if (tok === '--tmpfs') {
      const target = flags[++i]
      if (target !== '/tmp') throw new Error('unsupported --tmpfs target (' + String(target) + ')')
      hasTmpfsTmp = true
    } else if (tok === '--bind') {
      const src = flags[++i]
      const dst = flags[++i]
      if (src === undefined || dst === undefined || src !== dst) {
        throw new Error('invalid --bind pair (' + String(src) + ' -> ' + String(dst) + ')')
      }
      const canonical = canonicalDir(src, '--bind root')
      if (canonical === '/') throw new Error('refusing writable --bind of filesystem root /')
      bindRoots.push(canonical)
    } else {
      throw new Error('unexpected sandbox flag: ' + String(tok))
    }
  }

  if (!hasRoRoot) throw new Error('missing required --ro-bind / / baseline flag')
  const mode = (hasTmpfsTmp || bindRoots.length > 0) ? 'workspace-write' : 'read-only'
  const writableRoots = []
  if (mode === 'workspace-write') {
    for (const r of bindRoots) writableRoots.push(r)
    if (hasTmpfsTmp) {
      // Strictly mirror bwrap --tmpfs /tmp: grant /tmp only, NOT all of macOS os.tmpdir()
      // (/var/folders/.../T/), where host test state and sibling app temp sockets may live.
      writableRoots.push(canonicalDir('/tmp', '/tmp'))
    }
  }
  return {
    mode,
    hasTmpfsTmp,
    writableRoots: [...new Set(writableRoots)],
    commandArgv,
  }
}

/**
 * Build a single macOS Seatbelt SBPL profile combining DSH file-write semantics with
 * OS-enforced total network denial (outbound, inbound, and bind — including loopback).
 */
export function buildLocalOnlySbpl({ writableRoots = [] } = {}) {
  const forms = [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    '(deny network-inbound)',
    '(deny network-bind)',
    '(deny file-write*)',
    '(allow file-write* (literal ' + sbplString('/dev/null') + '))',
  ]
  if (writableRoots.length > 0) {
    const grants = writableRoots.map((root) => '(subpath ' + sbplString(root) + ')').join(' ')
    forms.push('(allow file-write* ' + grants + ')')
  }
  return forms.join(' ')
}

export function buildChildEnv(baseEnv = process.env, { hasTmpfsTmp = false } = {}) {
  const env = { ...baseEnv }
  if (hasTmpfsTmp) {
    env.TMPDIR = '/tmp'
    env.TMP = '/tmp'
    env.TEMP = '/tmp'
  }
  // Model shell requires zero network access, including zero loopback ports.
  env.HIVE_278_ALLOWED_LOOPBACK_PORTS = ''
  env.HIVE_278_LOOPBACK_GUARD_STRICT = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_ALLOW_PROTOCOL = 'file'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.NO_PROXY = '*'
  env.no_proxy = '*'
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[key]
  }
  return env
}

function main() {
  if (process.platform !== 'darwin') {
    failClosed('unsupported platform "' + process.platform + '"; Seatbelt local-only runner requires macOS darwin')
  }
  const seatbeltExec = process.env.HIVE_278_SEATBELT_EXEC || DEFAULT_SEATBELT_EXEC
  if (!path.isAbsolute(seatbeltExec) || !fs.existsSync(seatbeltExec)) {
    failClosed('sandbox-exec binary unavailable at ' + seatbeltExec)
  }

  let parsed
  try {
    parsed = parseBwrapProfileArgv(process.argv.slice(2))
  } catch (err) {
    failClosed(err instanceof Error ? err.message : String(err))
  }

  const profile = buildLocalOnlySbpl({ writableRoots: parsed.writableRoots })
  const childEnv = buildChildEnv(process.env, { hasTmpfsTmp: parsed.hasTmpfsTmp })
  const child = spawn(seatbeltExec, ['-p', profile, '--', ...parsed.commandArgv], {
    stdio: 'inherit',
    env: childEnv,
  })

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try { child.kill(sig) } catch {}
    })
  }

  child.on('error', (err) => {
    failClosed('failed to spawn ' + seatbeltExec + ': ' + (err instanceof Error ? err.message : String(err)), 127)
  })

  child.on('exit', (code, signal) => {
    if (signal) {
      try { process.kill(process.pid, signal) } catch { process.exit(128) }
      return
    }
    process.exit(code ?? 1)
  })
}

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isDirectRun) main()
