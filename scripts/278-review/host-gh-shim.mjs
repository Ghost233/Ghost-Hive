#!/usr/bin/env node
// Controlled gh shim for Ghost Hive #279/#280/#282 formal isolated drills.
// - Non-host callers (model bash shells, ppid !== hostPid): READ-ONLY via scripts/278/readonly-gh.mjs
//   (zero writes, zero lock files, works inside macOS Seatbelt read-only sandbox).
// - Mutating gh calls from non-host callers: unconditionally REJECTED (exit 2).
// - Host formal Hive tool calls (ppid === hostPid): delegated to scripts/fixtures/277-combined-fake-gh.mjs
//   and atomically refreshes the 0o444 read-only snapshot after every successful write.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
const fakeGhPath = process.env.HIVE_279_FAKE_GH_PATH
const roGhPath = process.env.HIVE_279_RO_GH_PATH
const snapshotPath = process.env.HIVE_278_RO_SNAPSHOT_PATH
const statePath = process.env.GH_FIXTURE_STATE_PATH
const hostPidFile = process.env.HIVE_279_HOST_PID_FILE
const guardLogPath = process.env.HIVE_279_GH_GUARD_LOG

function fail(msg, code = 2) {
  process.stderr.write('host-gh-shim: ' + msg + '\n')
  process.exit(code)
}

function parseMethod(argv) {
  let method = 'GET'
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if ((a === '--method' || a === '-X') && i + 1 < argv.length) {
      method = String(argv[i + 1]).toUpperCase()
      i += 1
    } else if (a.startsWith('--method=')) {
      method = a.slice('--method='.length).toUpperCase()
    } else if (a.startsWith('-X') && a.length > 2) {
      method = a.slice(2).toUpperCase()
    }
  }
  return method
}

function isMutatingCommand(argv) {
  if (argv[0] === 'issue' && ['comment', 'create', 'close', 'edit', 'reopen', 'delete', 'transfer'].includes(argv[1])) {
    return true
  }
  if (argv[0] === 'pr' && ['create', 'comment', 'close', 'edit', 'merge', 'review'].includes(argv[1])) {
    return true
  }
  for (const a of argv) {
    if (/^(-[fF]|--(field|raw-field|input|body|body-file)(=|$))/.test(a)) {
      // Allow GraphQL read queries only when caller is host process (handled below).
      return true
    }
  }
  if (argv[0] === 'api' && argv[1] === 'graphql') return true
  if (argv[0] === 'api' && parseMethod(argv) !== 'GET') return true
  return false
}

function readHostPid() {
  if (!hostPidFile || !fs.existsSync(hostPidFile)) return null
  const raw = fs.readFileSync(hostPidFile, 'utf8').trim()
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function appendGuardLog(entry) {
  if (!guardLogPath) return
  try {
    fs.appendFileSync(guardLogPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
  } catch {
    // Do not break read-only callers if guard log is unwritable.
  }
}

function syncSnapshot() {
  if (!statePath || !snapshotPath || !fs.existsSync(statePath)) return
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  const snapshot = {
    schema: 'hive-278-ro-issue-snapshot',
    syncedAt: new Date().toISOString(),
    viewer: st.viewer,
    repoFull: st.repoFull,
    issues: st.issues,
    commentsByIssue: st.commentsByIssue,
  }
  const tmpPath = path.join(path.dirname(snapshotPath), 'snapshot.' + process.pid + '.' + Date.now() + '.tmp')
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmpPath, 0o444)
  fs.renameSync(tmpPath, snapshotPath)
}

function redactArgv(argv) {
  return argv.map((a) => (String(a).includes('/tmp/') ? '<tmp-path>' : String(a)))
}

const hostPid = readHostPid()
const isHostDirectCaller = hostPid !== null && process.ppid === hostPid
const mutating = isMutatingCommand(args)

if (mutating) {
  if (!isHostDirectCaller) {
    appendGuardLog({
      event: 'rejected-non-host-write',
      callerPpid: process.ppid,
      hostPid,
      ppidMatched: false,
      mutating: true,
      argv: redactArgv(args),
    })
    fail(`mutating gh call rejected for non-host caller (ppid=${process.ppid}, hostPid=${hostPid ?? 'unset'})`, 2)
  }
  if (!fakeGhPath || !fs.existsSync(fakeGhPath)) fail('missing HIVE_279_FAKE_GH_PATH')
  const res = spawnSync(process.execPath, [fakeGhPath, ...args], { stdio: 'inherit', env: process.env })
  const exitCode = res.status ?? 1
  if (exitCode === 0) syncSnapshot()
  appendGuardLog({
    event: 'host-write',
    callerPpid: process.ppid,
    hostPid,
    ppidMatched: true,
    mutating: true,
    exitCode,
    argv: redactArgv(args),
  })
  process.exit(exitCode)
}

// Read-only path:
// - Host direct caller gets full fake-gh schema (subIssues/parent/blockedBy/author).
// - Non-host callers (model shells) always read the 0o444 zero-write snapshot via readonly-gh.mjs.
if (isHostDirectCaller && fakeGhPath && fs.existsSync(fakeGhPath)) {
  const res = spawnSync(process.execPath, [fakeGhPath, ...args], { stdio: 'inherit', env: process.env })
  process.exit(res.status ?? 1)
}

if (!roGhPath || !fs.existsSync(roGhPath)) fail('missing HIVE_279_RO_GH_PATH')
const res = spawnSync(process.execPath, [roGhPath, ...args], { stdio: 'inherit', env: process.env })
process.exit(res.status ?? 1)
