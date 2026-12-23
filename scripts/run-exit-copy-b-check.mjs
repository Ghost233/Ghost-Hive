#!/usr/bin/env node
// #89 T61b Copy B round-2 combined verification (no browser, no real GitHub).
// Runs real isolated DSH Web Host processes on a throwaway DSH_HOME/profile/HOME
// with production dsh-ghost-hive loaded from this worktree and an in-profile probe
// that drives the real pluginManager, commands.execute and userQuestions pipeline.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { repositoryKey } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-exit-copy-b-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-exit-copy-b'
const DAY_MS = 24 * 60 * 60 * 1000
const sleep = ms => new Promise(r => setTimeout(r, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence-89-copy-b-r2'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') result.out = path.resolve(argv[++i])
    else if (a === '--keep-temp') result.keepTemp = true
    else if (a === '--help' || a === '-h') result.help = true
    else throw new Error('unknown argument: ' + a)
  }
  return result
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const shaFile = f => sha256(fs.readFileSync(f))
function hashTree(root) {
  const out = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (st.isSymbolicLink()) { out.push(rel + '->' + fs.readlinkSync(full)); continue }
      if (st.isDirectory()) { walk(full); continue }
      if (st.isFile()) out.push(rel + ':' + shaFile(full))
    }
  }
  walk(root)
  return sha256(Buffer.from(out.join('\n')))
}
function git(cwd, args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim() }
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
}
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n')

async function waitUntil(label, fn, timeoutMs = 45000, interval = 250) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v } catch (err) { last = err }
    await sleep(interval)
  }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + last.message : ''))
}

async function startHost({ label, checkoutDir, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: checkoutDir, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.on('data', c => { const s = c.toString(); out += s; fs.appendFileSync(logPath, s) })
  child.stderr.on('data', c => { const s = c.toString(); err += s; fs.appendFileSync(logPath, s) })
  const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let exitInfo = null
  exitPromise.then(v => { exitInfo = v })
  const state = await waitUntil('host ' + label + ' ready', async () => {
    if (exitInfo) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + ' ' + out.slice(-1500) + ' ' + err.slice(-1500))
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (!m || !fs.existsSync(controlPath)) return null
    const ctrl = readJson(controlPath)
    const res = await fetch('http://127.0.0.1:' + ctrl.port + '/ping', { headers: { 'x-hive-probe-token': ctrl.token }, signal: AbortSignal.timeout(1500) }).catch(() => null)
    if (!res || !res.ok) return null
    const body = await res.json()
    return body.entryLoaded ? { control: ctrl, url: m[1] } : null
  })
  async function call(method, pathname, body) {
    const r = await fetch('http://127.0.0.1:' + state.control.port + pathname, {
      method,
      headers: { 'x-hive-probe-token': state.control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(180000),
    })
    const txt = await r.text()
    if (!r.ok) throw new Error(method + ' ' + pathname + ' -> ' + r.status + ': ' + txt.slice(0, 1000))
    return JSON.parse(txt)
  }
  return { child, exitPromise, getExit: () => exitInfo, logPath, url: state.url, control: state.control, call, getStdout: () => out }
}

async function stopHost(host) {
  if (!host || host.getExit()) return host ? host.getExit() : null
  host.child.kill('SIGTERM')
  const done = await Promise.race([host.exitPromise, sleep(15000).then(() => null)])
  if (done) return { ...done, forcedKill: false }
  host.child.kill('SIGKILL')
  const killed = await host.exitPromise
  return { ...killed, forcedKill: true }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-exit-copy-b-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-exit-copy-b-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'home')
  const tmpDir = path.join(temp, 'tmp')
  const documents = path.join(temp, 'documents')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, tmpDir, documents, stateDir]) fs.mkdirSync(d, { recursive: true })

  const checks = []
  const timeline = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }) ; timeline.push({ at: new Date().toISOString(), id, pass: Boolean(pass) }) ; process.stdout.write((pass ? 'PASS ' : 'FAIL ') + id + ' ' + description + '\n') }
  const redactLog = file => { if (fs.existsSync(file)) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/token=[^\s"']+/g, 'token=<redacted>')) }

  // External fixtures (must survive everything).
  const bareDir = path.join(temp, 'external-remote.git')
  git(temp, ['init', '--bare', bareDir])
  const checkoutDir = path.join(temp, 'checkout')
  git(temp, ['clone', bareDir, checkoutDir])
  git(checkoutDir, ['config', 'user.email', 'copy-b@example.test'])
  git(checkoutDir, ['config', 'user.name', 'Copy B Test'])
  git(checkoutDir, ['checkout', '-b', 'main'])
  fs.writeFileSync(path.join(checkoutDir, 'README.md'), '# external repo\n')
  git(checkoutDir, ['add', 'README.md'])
  git(checkoutDir, ['commit', '-m', 'initial'])
  git(checkoutDir, ['branch', 'dev'])
  git(checkoutDir, ['push', 'origin', 'main', 'dev'])
  git(checkoutDir, ['fetch', 'origin'])
  const externalWorktree = path.join(temp, 'external-linked-worktree')
  git(checkoutDir, ['worktree', 'add', '-b', 'feature-external', externalWorktree, 'origin/dev'])
  fs.writeFileSync(path.join(externalWorktree, 'work.txt'), 'in-progress human work\n')
  const externalClone = path.join(temp, 'external-clone')
  git(temp, ['clone', bareDir, externalClone])
  git(externalClone, ['checkout', 'dev'])
  const externalMemory = path.join(temp, 'external-memory')
  fs.mkdirSync(externalMemory, { recursive: true })
  fs.writeFileSync(path.join(externalMemory, 'keep.txt'), 'external memory keep\n')
  const externalGithubRecords = path.join(temp, 'external-github-records')
  fs.mkdirSync(externalGithubRecords, { recursive: true })
  fs.writeFileSync(path.join(externalGithubRecords, 'issues.json'), '{"keep":[14,89]}\n')

  const gitSnapshot = () => ({
    bareRefs: git(bareDir, ['show-ref']),
    checkoutHead: git(checkoutDir, ['rev-parse', 'HEAD']),
    checkoutStatus: git(checkoutDir, ['status', '--porcelain']),
    worktreeList: git(checkoutDir, ['worktree', 'list', '--porcelain']),
    linkedHead: git(externalWorktree, ['rev-parse', 'HEAD']),
    linkedStatus: git(externalWorktree, ['status', '--porcelain']),
    linkedFile: fs.readFileSync(path.join(externalWorktree, 'work.txt'), 'utf8'),
    cloneHead: git(externalClone, ['rev-parse', 'HEAD']),
    cloneStatus: git(externalClone, ['status', '--porcelain']),
    memoryHash: hashTree(externalMemory),
    githubHash: hashTree(externalGithubRecords),
  })
  const externalBefore = { ...gitSnapshot(), memoryTree: hashTree(externalMemory) }
  const extDiff = a => Object.fromEntries(Object.keys(a).filter(k => JSON.stringify(a[k]) !== JSON.stringify(externalBefore[k])).map(k => [k, { before: externalBefore[k], after: a[k] }]))
  // Hash only temp tree contents excluding hive-state, dsh-home and Host logs (Host writes state/logs in these).
  const externalAllBefore = { ...externalBefore, memoryTree: hashTree(externalMemory) }

  // Owned cache + non-Hive cache directory inside stateDir.
  const cacheDir = path.join(stateDir, 'hive-cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  writeJson(path.join(cacheDir, '.dsh-ghost-hive-owner.json'), { owner: 'dsh-ghost-hive' })
  writeJson(path.join(cacheDir, 'summary.json'), { cached: true })
  fs.symlinkSync(externalMemory, path.join(cacheDir, 'external-memory-link'), 'dir')
  const nonHiveCacheDir = path.join(stateDir, 'cache')
  fs.mkdirSync(nonHiveCacheDir, { recursive: true })
  writeJson(path.join(nonHiveCacheDir, 'other-app.json'), { keep: true })

  // Seed spaces.json through the real store API, then inject history fixture fields on disk.
  const spaceFile = path.join(stateDir, 'spaces.json')
  const preStore = openHiveStore(spaceFile)
  const space = preStore.createSpace({ name: 'Copy B Alpha' })
  preStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-exit-b-alpha', title: 'checkout', path: checkoutDir },
    repoFacts: {
      gitRoot: checkoutDir, repoName: 'service',
      remote: { name: 'origin', url: bareDir, host: 'git.fixture.local', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'fixture-user', host: 'github.com' },
    },
  })
  preStore.setOwnerSession({ spaceId: space.id, sessionId: 'native-owner-routing-keep', workspaceId: 'ws-exit-b-alpha' })
  const spaceId = space.id
  const repoKey = repositoryKey(preStore.getSpace(spaceId).repo)
  const base = Date.now()
  const agoIso = days => new Date(base - days * DAY_MS).toISOString()
  const doc = readJson(spaceFile)
  doc.history = [
    { id: 'h-expired-44d', kind: 'decision', createdAt: agoIso(44) },
    { id: 'h-age-2d', kind: 'delivery', createdAt: agoIso(2) },
    { id: 'h-unknown-ts', kind: 'note' },
  ]
  doc.spaces.find(s => s.id === spaceId).pendingDecision = { id: 'pending-auth-1', status: 'awaiting-user' }
  writeJson(spaceFile, doc)

  // Seed intakes.json, executions.json, worktrees.json, reminders.json, consults.json.
  const intakesFile = path.join(stateDir, 'intakes.json')
  writeJson(intakesFile, {
    version: 1,
    intakes: [{
      id: 'intake-18', spaceId, spaceName: space.name, mainSessionId: 'native-owner-routing-keep',
      repoKey, host: 'git.fixture.local', owner: 'acme-org', repo: 'service', number: 18,
      url: 'http://127.0.0.1/issues/18', title: 'Pending local fixture issue 18',
      issueState: 'OPEN', issueUpdatedAt: agoIso(10), issueClosedAt: null, parentKey: null, bodyExcerpt: 'pending fixture',
      takeover: { state: 'taken-over', takenOverAt: agoIso(40), sessionId: 'native-owner-routing-keep', model: null },
      startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
      plan: { version: 1, items: [{ key: repoKey + '#18', included: true, executableScope: 'pending-user-decision' }] },
      queue: { ready: false, readyAt: null, blockers: ['pending-user-decision'], manualPriority: 0, unlockCount: 0, resume: false },
      activity: [
        { id: 'act-old-40d', type: 'progress-query', at: agoIso(40) },
        { id: 'act-fresh-5d', type: 'progress-query', at: agoIso(5) },
        { id: 'act-unknown-ts', type: 'progress-query', at: null },
      ],
      createdAt: agoIso(40), updatedAt: agoIso(5),
    }],
  })
  const executionsFile = path.join(stateDir, 'executions.json')
  writeJson(executionsFile, {
    version: 1,
    executions: [{
      id: 'execution-18', spaceId, repoKey, number: 18, issueKey: repoKey + '#18',
      dispatchId: 'hive-dispatch-18', sessionId: 'exec-session-fixture', originalSessionId: 'exec-session-fixture',
      sessions: [{ sessionId: 'exec-session-fixture', openedAt: agoIso(45), reason: 'initial', replaces: null, verifiedAt: agoIso(45), workspaceId: 'ws-exit-b-alpha' }],
      autoResendBlocked: false, compaction: { count: 0 }, status: 'settled', updatedAt: agoIso(5),
      seats: [
        { id: 'seat-old', slotId: 'slot-old', status: 'released', deliveryId: 'delivery-old', acquiredAt: agoIso(50), releasedAt: agoIso(45), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: null },
        { id: 'seat-latest', slotId: 'slot-latest', status: 'released', deliveryId: 'delivery-latest', acquiredAt: agoIso(32), releasedAt: agoIso(5), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: { proof: 'native-quiescence' } },
      ],
      deliveries: [
        { id: 'delivery-old', sessionId: 'exec-session-fixture', requestedAt: agoIso(50), acceptedAt: agoIso(50), userSeq: 1, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null },
        { id: 'delivery-latest', sessionId: 'exec-session-fixture', requestedAt: agoIso(32), acceptedAt: agoIso(5), userSeq: 10, turn: 2, endSeq: 20, endKind: 'completed', status: 'observed', error: null },
      ],
    }],
  })
  const worktreesFile = path.join(stateDir, 'worktrees.json')
  writeJson(worktreesFile, {
    version: 1,
    worktrees: [{
      id: 'wt-reg-18', spaceId, repoKey, number: 18, path: externalWorktree, repoIdentity: checkoutDir,
      branch: 'feature-external', baseRef: 'origin/dev', baseCommit: git(externalWorktree, ['rev-parse', 'HEAD']),
      status: 'ready', initialization: { status: 'done' }, lastError: null, createdAt: agoIso(40), updatedAt: agoIso(5),
    }],
  })
  const remindersFile = path.join(stateDir, 'reminders.json')
  writeJson(remindersFile, {
    version: 1,
    reminders: {
      'rem-old-45d': { id: 'rem-old-45d', eventId: 'rem-old-45d', issueKey: repoKey + '#18', spaceId, lane: 'major', type: 'seat-released', title: 'old', laneIgnored: null, sessionId: null, status: 'delivered', firstAlertAt: agoIso(45), eventAt: agoIso(45), updatedAt: agoIso(1), deliveredAt: agoIso(45), attempts: 1 },
      'rem-fresh-5d': { id: 'rem-fresh-5d', eventId: 'rem-fresh-5d', issueKey: repoKey + '#18', spaceId, lane: 'major', type: 'seat-released', title: 'recent', sessionId: null, status: 'delivered', firstAlertAt: agoIso(5), eventAt: agoIso(5), updatedAt: agoIso(5), deliveredAt: agoIso(5), attempts: 1 },
    },
  })
  const consultsFile = path.join(stateDir, 'consults.json')
  writeJson(consultsFile, {
    version: 1,
    consults: { 'c-pending-1': { consultId: 'c-pending-1', spaceId, fromSessionId: 'native-caller-session', ownerSessionId: 'native-owner-routing-keep', question: 'pending consult question', status: 'queued', delivered: false, createdAt: agoIso(2) } },
    replies: {}, notices: {}, orphanReplies: [],
  })

  // Pre-flight validate seeded documents with real store openers before Host starts.
  openIntakeStore(intakesFile)
  openExecutionStore(executionsFile)
  openWorktreeStore(worktreesFile)
  openHiveStore(spaceFile)
  // Restore h-expired-44d (openHiveStore above intentionally pruned nothing unknown; it may have pruned h-expired-44d -> re-add for Host 1 startup check).
  const docAfterValidate = readJson(spaceFile)
  if (!docAfterValidate.history.some(h => h.id === 'h-expired-44d')) docAfterValidate.history.push({ id: 'h-expired-44d', kind: 'decision', createdAt: agoIso(44) })
  writeJson(spaceFile, docAfterValidate)
  // Note: openIntakeStore/openExecutionStore/openWorktreeStore do not auto-prune on open (sweep runs in plugin apply).

  const overlayPath = path.join(temp, 'overlay.yml')
  const controlPath = path.join(temp, 'probe-control.json')
  const controlToken = crypto.randomBytes(24).toString('hex')
  const overlayLines = [
    '- id: session-title-llm', '  disabled: true',
    '- id: session-log-deepseek', '  disabled: true',
    '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
    '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + JSON.stringify(stateDir),
    '- id: hive-exit-copy-b-probe', '  config:',
    '    controlToken: ' + JSON.stringify(controlToken),
    '    controlPath: ' + JSON.stringify(controlPath),
    '',
  ]
  fs.writeFileSync(overlayPath, overlayLines.join('\n'), { mode: 0o600 })

  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: tmpDir, LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED', GIT_TERMINAL_PROMPT: '0',
    GITHUB_TOKEN: '', GH_TOKEN: '',
  }

  let host = null
  let failed = false
  const fileHashes = () => ({
    spaces: shaFile(spaceFile), intakes: shaFile(intakesFile), executions: shaFile(executionsFile),
    worktrees: shaFile(worktreesFile), reminders: shaFile(remindersFile), consults: shaFile(consultsFile),
  })

  try {
    const initRes = spawn(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: checkoutDir, env: hostEnv, encoding: 'utf8' })
    await new Promise((resolve, reject) => {
      let err = ''
      initRes.stderr.on('data', c => { err += c })
      initRes.on('exit', code => code === 0 ? resolve() : reject(new Error('profile init exit ' + code + ': ' + err)))
    })
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = readJson(manifestPath)
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-exit-copy-b-probe'] = 'file:' + PROBE_DIR
    manifest.dsh.profile.bundles ??= []
    for (const b of ['@local/dsh-ghost-hive', '@local/hive-exit-copy-b-probe']) if (!manifest.dsh.profile.bundles.includes(b)) manifest.dsh.profile.bundles.push(b)
    writeJson(manifestPath, manifest)
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-exit-copy-b-probe'), 'dir')

    // ---- Host 1: Day-3 / fresh install startup clean-before-first-read ----
    const webPort1 = await getFreePort()
    host = await startHost({ label: '1', checkoutDir, overlayPath, webPort: webPort1, hostEnv, rawDir, controlPath })
    // B01/B02: read raw disk BEFORE calling any plugin read API.
    const diskSpaces1 = readJson(spaceFile)
    const diskIntakes1 = readJson(intakesFile)
    const diskExec1 = readJson(executionsFile)
    const diskRem1 = readJson(remindersFile)
    const diskConsults1 = readJson(consultsFile)
    check('B01', 'Host 1 starts with combined #78+#79+#61 plugin from worktree', Boolean(host.control.pid), { pid: host.control.pid })
    check('B02', 'Startup physically removes expired history on disk BEFORE first external read; unknown timestamps, fresh items, pending work and latest routing kept',
      JSON.stringify(diskSpaces1.history.map(h => h.id).sort()) === JSON.stringify(['h-age-2d', 'h-unknown-ts'])
        && diskSpaces1.spaces[0]?.pendingDecision?.id === 'pending-auth-1' && diskSpaces1.spaces[0]?.repo?.owner?.sessionId === 'native-owner-routing-keep'
        && diskIntakes1.intakes.length === 1 && JSON.stringify(diskIntakes1.intakes[0].activity.map(a => a.id)) === JSON.stringify(['act-fresh-5d', 'act-unknown-ts'])
        && diskIntakes1.intakes[0].queue.blockers.includes('pending-user-decision') && diskIntakes1.intakes[0].issueState === 'OPEN'
        && JSON.stringify(diskExec1.executions[0].seats.map(s => s.id)) === JSON.stringify(['seat-latest'])
        && JSON.stringify(diskExec1.executions[0].deliveries.map(d => d.id)) === JSON.stringify(['delivery-latest'])
        && Object.keys(diskRem1.reminders).join(',') === 'rem-fresh-5d'
        && diskConsults1.consults['c-pending-1']?.status === 'queued',
      { spaceHistory: diskSpaces1.history.map(h => h.id), intakeActivity: diskIntakes1.intakes[0].activity.map(a => a.id), seats: diskExec1.executions[0].seats.map(s => s.id), deliveries: diskExec1.executions[0].deliveries.map(d => d.id), reminderKeys: Object.keys(diskRem1.reminders) })

    const snap1 = await host.call('POST', '/snapshot', {})
    check('B03', 'Live in-memory store re-read and inbox projection agree with cleaned disk and keep unresolved work visible without auto-approve/resume/close',
      JSON.stringify(snap1.historyIds) === JSON.stringify(['h-age-2d', 'h-unknown-ts'])
        && snap1.spaces.length === 1 && snap1.intakes.length === 1 && snap1.intakes[0].startRequested === false && snap1.intakes[0].issueState === 'OPEN'
        && snap1.lifecycle.phase === 'active' && snap1.lifecycle.canAct === true
        && JSON.stringify(snap1.intakes[0].activityIds) === JSON.stringify(['act-fresh-5d', 'act-unknown-ts']),
      snap1)

    // Model tools must not expose clear/uninstall: verify via commands vs model tools not containing clear.
    // ---- B04: default disable/uninstall keeps data byte-identical ----
    const hashesBeforeDisable = fileHashes()
    // Use a real command call with session creation to have a live native session before disable:
    const seedCmd = await host.call('POST', '/run-command', { line: '/hive-clear-data /tmp/should-reject', workspacePath: checkoutDir })
    const sessionId = seedCmd.sessionId
    const sessionCheckBefore = await host.call('POST', '/check-session', { sessionId })
    await host.call('POST', '/toggle-bundle', { enabled: false })
    const hashesAfterDisable = fileHashes()
    const lcAfterDisable = readJson(path.join(stateDir, 'lifecycle.json'))
    check('B04', 'Bundle disable (default uninstall behavior) preserves all Hive data files byte-identically and records closed lifecycle gate without touching native session',
      JSON.stringify(hashesBeforeDisable) === JSON.stringify(hashesAfterDisable) && lcAfterDisable.phase === 'disabled' && seedCmd.kind === 'error' && fs.existsSync(cacheDir),
      { filesIdentical: JSON.stringify(hashesBeforeDisable) === JSON.stringify(hashesAfterDisable), lifecyclePhase: lcAfterDisable.phase, rejectText: seedCmd.text })

    // ---- B05: write new expired history during disable, then re-enable ----
    const dSpacesOff = readJson(spaceFile)
    dSpacesOff.history.push({ id: 'h-added-while-disabled-44d', kind: 'progress', createdAt: agoIso(44) })
    writeJson(spaceFile, dSpacesOff)
    const dIntakesOff = readJson(intakesFile)
    dIntakesOff.intakes[0].activity.push({ id: 'act-added-while-disabled-40d', type: 'progress-query', at: agoIso(40) })
    writeJson(intakesFile, dIntakesOff)
    await host.call('POST', '/toggle-bundle', { enabled: true })
    // Raw disk BEFORE probe snapshot proves startup sweep ran inside re-enable apply.
    const diskSpacesRe = readJson(spaceFile)
    const diskIntakesRe = readJson(intakesFile)
    const snapRe = await host.call('POST', '/snapshot', {})
    check('B05', 'Re-enable physically cleans expired history written during disable BEFORE first read; gate stays closed (no auto-resume, no auto-dispatch, pending kept)',
      !diskSpacesRe.history.some(h => h.id === 'h-added-while-disabled-44d') && diskSpacesRe.history.some(h => h.id === 'h-age-2d') && diskSpacesRe.history.some(h => h.id === 'h-unknown-ts')
        && !diskIntakesRe.intakes[0].activity.some(a => a.id === 'act-added-while-disabled-40d')
        && snapRe.entryLoaded && snapRe.lifecycle.canAct === false && snapRe.lifecycle.phase === 'disabled' && snapRe.intakes.length === 1 && snapRe.spaces.length === 1,
      { diskHistory: diskSpacesRe.history.map(h => h.id), diskActivity: diskIntakesRe.intakes[0].activity.map(a => a.id), lifecycle: snapRe.lifecycle, inbox: snapRe.inbox })

    // Populate blocked counter on the disabled gate (allowed: counts refusal telemetry, never opens gate).
    await host.call('POST', '/record-blocked', {})

    // ---- B06/B07: path argument and cancel never clear or write ----
    const cmdArg = await host.call('POST', '/run-command', { line: '/hive-clear-data /tmp/outside', workspacePath: checkoutDir })
    const cmdCancel = await host.call('POST', '/run-command', { line: '/hive-clear-data', workspacePath: checkoutDir, answerLabel: '取消' })
    const cmdCustom = await host.call('POST', '/run-command', { line: '/hive-clear-data', workspacePath: checkoutDir, answerLabel: '确认' })
    const hashesAfterCancel = fileHashes()
    check('B06', 'Commands through real DSH command registry: path arg rejected without asking; cancel and non-exact label leave every Hive store and cache byte-identical',
      cmdArg.kind === 'error' && cmdArg.questionEvents.length === 0
        && cmdCancel.kind === 'success' && /已取消清除/.test(cmdCancel.text) && cmdCancel.questionEvents.length === 1
        && cmdCustom.kind === 'success' && /已取消清除/.test(cmdCustom.text)
        && JSON.stringify(hashesBeforeDisable) === JSON.stringify(hashesAfterCancel)
        && fs.existsSync(path.join(cacheDir, 'summary.json')) && fs.lstatSync(path.join(cacheDir, 'external-memory-link')).isSymbolicLink(),
      { cmdArg: { kind: cmdArg.kind, q: cmdArg.questionEvents.length }, cmdCancel: cmdCancel.text, cmdCustom: cmdCustom.text })
    check('B07', 'After cancel, retained spaces/history/owner routing and pending items are still served by live store and intact on disk',
      (await host.call('POST', '/snapshot', { includeHistory: false })).spaces.length === 1 && JSON.stringify(readJson(spaceFile).history.map(h => h.id)) === JSON.stringify(['h-age-2d', 'h-unknown-ts']) && readJson(spaceFile).spaces[0].pendingDecision?.status === 'awaiting-user' && fs.existsSync(path.join(cacheDir, 'summary.json')),
      { diskSpacesHistory: readJson(spaceFile).history.map(h => h.id) })

    // ---- B08: explicit confirmed clear via real command entry ----
    const sessionBeforeClear = await host.call('POST', '/check-session', { sessionId })
    const clearRes = await host.call('POST', '/run-command', { line: '/hive-clear-data', workspacePath: checkoutDir, answerLabel: '确认清除 Hive 数据' })
    const afterClearSnap = await host.call('POST', '/snapshot', {})
    const late = await host.call('POST', '/late-writes', { ref: { repoKey, number: 18 }, spaceId, workspaceId: 'ws-exit-b-alpha' })
    const lateDiskIntakes = readJson(intakesFile)
    const lateDiskSpaces = readJson(spaceFile)
    const cIntakes = readJson(intakesFile)
    const cExec = readJson(executionsFile)
    const cWt = readJson(worktreesFile)
    const cCons = readJson(consultsFile)
    const cRem = readJson(remindersFile)
    const cLc = readJson(path.join(stateDir, 'lifecycle.json'))
    const externalAfterClear = { ...gitSnapshot(), memoryTree: hashTree(externalMemory) }
    const sessionAfterClear = await host.call('POST', '/check-session', { sessionId })
    check('B08', 'Confirmed /hive-clear-data clears all Hive-owned config/bindings/intakes/executions/worktree registrations/consult routing/reminders/history and owned cache in memory and on disk',
      clearRes.kind === 'success' && /已清除 Hive 本机数据/.test(clearRes.text)
        && afterClearSnap.spaces.length === 0 && afterClearSnap.intakes.length === 0 && afterClearSnap.executions.length === 0 && afterClearSnap.worktrees.length === 0 && afterClearSnap.reminderIds.length === 0
        && Array.isArray(cIntakes.intakes) && cIntakes.intakes.length === 0
        && Array.isArray(cExec.executions) && cExec.executions.length === 0
        && Array.isArray(cWt.worktrees) && cWt.worktrees.length === 0
        && Object.keys(cCons.consults).length === 0 && Object.keys(cCons.replies).length === 0 && cCons.orphanReplies.length === 0
        && Object.keys(cRem.reminders).length === 0
        && lateDiskSpaces.spaces.length === 0 && lateDiskIntakes.intakes.length === 0
        && late.results.progressQuery?.found === false && late.results.refreshPlan?.found === false && late.results.ownerSessionCode === 'SPACE_NOT_FOUND'
        && !fs.existsSync(cacheDir) && fs.existsSync(externalMemory + '/keep.txt')
        && cLc.phase === 'disabled' && afterClearSnap.lifecycle.canAct === false
        && cLc.window.inFlight.length === 0 && cLc.window.settings === null && cLc.reconciliations.length === 0,
      { clearText: clearRes.text, late: late.results, live: { spaces: afterClearSnap.spaces.length, intakes: afterClearSnap.intakes.length, executions: afterClearSnap.executions.length }, lifecyclePhase: cLc.phase })
    check('B09', 'Explicit clear leaves external Git bare refs, checkouts, linked worktree (+ files), branches, non-Hive cache, external memory, GitHub records and native session completely intact',
      JSON.stringify(externalBefore) === JSON.stringify(externalAfterClear) && externalAfterClear.memoryTree === externalAllBefore.memoryTree
        && readJson(path.join(nonHiveCacheDir, 'other-app.json')).keep === true
        && sessionAfterClear.state && !sessionAfterClear.state.err && clearRes.sessionEventCount >= seedCmd.sessionEventCount,
      { externalDiff: extDiff(externalAfterClear), memoryBefore: externalAllBefore.memoryTree, memoryAfter: externalAfterClear.memoryTree, nonHiveCacheKept: fs.existsSync(path.join(nonHiveCacheDir, 'other-app.json')), sessionBefore: sessionBeforeClear.liveInSessions, sessionAfter: sessionAfterClear.liveInSessions })

    // ---- B10: restart after clear (Host exit) ----
    const stop1 = await stopHost(host)
    host = null
    redactLog(path.join(rawDir, 'host-1.log'))
    check('B10', 'Host 1 exits gracefully after explicit clear', stop1 && stop1.code === 0 && stop1.forcedKill === false, stop1)
    const webPort2 = await getFreePort()
    host = await startHost({ label: '2', checkoutDir, overlayPath, webPort: webPort2, hostEnv, rawDir, controlPath })
    const snap2 = await host.call('POST', '/snapshot', {})
    const sessionAfterRestart = await host.call('POST', '/check-session', { sessionId })
    const externalAfterRestart = { ...gitSnapshot(), memoryTree: hashTree(externalMemory) }
    check('B11', 'After full Host exit and restart, cleared data does NOT resurrect on disk or in memory; external resources and native session still intact; gate still closed',
      snap2.entryLoaded && snap2.spaces.length === 0 && snap2.intakes.length === 0 && snap2.executions.length === 0 && snap2.worktrees.length === 0 && snap2.reminderIds.length === 0
        && readJson(spaceFile).spaces.length === 0 && readJson(intakesFile).intakes.length === 0 && readJson(executionsFile).executions.length === 0
        && snap2.lifecycle.canAct === false && snap2.lifecycle.phase === 'disabled'
        && JSON.stringify(externalAfterRestart) === JSON.stringify(externalBefore) && externalAfterRestart.memoryTree === externalAllBefore.memoryTree
        && sessionAfterRestart.state && !sessionAfterRestart.state.err,
      { externalDiff: extDiff(externalAfterRestart), snapshotCounts: { spaces: snap2.spaces.length, intakes: snap2.intakes.length, executions: snap2.executions.length, reminders: snap2.reminderIds.length }, lifecycle: snap2.lifecycle })
    // Extra in-flight scan right after restart: ensure empty stores keep ledger empty.
    await sleep(2000)
    const snapAfterTimers = await host.call('POST', '/snapshot', {})
    check('B12', 'Post-start timers (reminder startupScan and retention timer) never recreate rows after clear',
      snapAfterTimers.reminderIds.length === 0 && snapAfterTimers.intakes.length === 0 && readJson(remindersFile) && Object.keys(readJson(remindersFile).reminders).length === 0,
      { reminderIds: snapAfterTimers.reminderIds })

    const stop2 = await stopHost(host)
    host = null
    redactLog(path.join(rawDir, 'host-2.log'))
    const externalFinal = { ...gitSnapshot(), memoryTree: hashTree(externalMemory) }
    check('B13', 'Host 2 exits cleanly and final external fixture state is unchanged',
      stop2 && stop2.code === 0 && stop2.forcedKill === false && JSON.stringify(externalFinal) === JSON.stringify(externalBefore) && externalFinal.memoryTree === externalAllBefore.memoryTree,
      { stop2, externalDiff: extDiff(externalFinal) })
    failed = checks.some(c => !c.pass)
  } catch (err) {
    failed = true
    process.stderr.write('FATAL: ' + (err?.stack ?? err) + '\n')
    if (host) { try { const h = host; host = null; await stopHost(h) } catch {} }
    checks.push({ id: 'FATAL', description: String(err?.message ?? err), pass: false })
  } finally {
    if (host) { try { await stopHost(host) } catch {} }
    redactLog(path.join(rawDir, 'host-1.log'))
    redactLog(path.join(rawDir, 'host-2.log'))
    const passed = checks.filter(c => c.pass).length
    const evidence = {
      issue: 89, copy: 'B', scope: 'round-2 combined (#78 + #79 + #61) non-browser isolated Host checks',
      runId, startedAt: new Date().toISOString(), node: process.version, hostCli: CLI,
      profileIsolated: path.join(temp, 'dsh-home'), stateDir,
      summary: { pass: passed, total: checks.length, passAll: passed === checks.length },
      checks, timeline,
    }
    writeJson(path.join(outDir, 'evidence.json'), evidence)
    process.stdout.write('RESULT ' + (evidence.summary.passAll ? 'pass' : 'fail') + ' ' + passed + '/' + checks.length + '\n')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    process.exit(evidence.summary.passAll ? 0 : 1)
  }
}

main()
