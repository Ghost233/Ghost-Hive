#!/usr/bin/env node
// Ghost Hive #249 / #277 real isolated Host 4-seat participant convergence check.
// Runs TWO isolated scenarios by default (or --mode single | --mode control):
//   - single: empty-queue lifecycle resume as Host pre-setup (verified active),
//             then EXACTLY ONE user handoff on manager; developer reads plan &
//             handed-off ticket context, assigns 3 formal participants (4/4),
//             and resumes p2 in the same developer turn after p2 parks on wait.
//   - control: preserves the original multi-turn manager-driven scenario.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROBE_DIR = path.join(REPO, 'scripts/hive-timeline-isolation-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const TIMELINE_PKG = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-timeline/package.json')
const EXPECTED_CANDIDATE = '7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a'
const GUARDED_PATHS = ['plugin', 'scripts/hive-timeline-isolation-probe', 'scripts/h217-resolve-hooks.mjs']
const EVIDENCE_DIR = path.join(REPO, 'docs/evidence')
const COMBINED_EVIDENCE = path.join(EVIDENCE_DIR, '277-participants-host.json')
const ISSUE_NUMBER = 12
const ISSUE_REF = 'acme/repo#' + ISSUE_NUMBER
const ISSUE_KEY = 'github.com/acme/repo#' + ISSUE_NUMBER
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseMode() {
  const i = process.argv.indexOf('--mode')
  const mode = i >= 0 ? process.argv[i + 1] : 'both'
  if (!['both', 'single', 'control'].includes(mode)) {
    throw new Error('Invalid --mode: ' + mode + ' (expected both|single|control)')
  }
  return mode
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
}

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch {} }
    await sleep(100)
  }
  throw new Error('timed out waiting for ' + file)
}

async function waitUntil(desc, fn, timeoutMs = 45000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for: ' + desc + (lastErr ? ' (' + lastErr.message + ')' : ''))
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.code ?? 1 }
  }
}

async function api(control, method, pathname, body) {
  const timeoutMs = Math.max(60000, typeof body?.timeoutMs === 'number' ? body.timeoutMs + 15000 : 60000)
  const res = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const json = await res.json()
  if (!res.ok || json.ok === false) throw new Error(method + ' ' + pathname + ' failed: ' + JSON.stringify(json))
  return json
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function readJson(file, fallback = null) {
  if (!fs.existsSync(file)) return fallback
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function flattenSteps(steps, out = new Map()) {
  for (const s of Array.isArray(steps) ? steps : []) {
    if (s?.id) out.set(s.id, s)
    if (Array.isArray(s?.children)) flattenSteps(s.children, out)
  }
  return out
}

function toolTextOf(res) {
  if (!Array.isArray(res?.content)) return ''
  return res.content.map(item => typeof item?.text === 'string' ? item.text : '').join('\n')
}

function summarizeBoard(boardRes) {
  const board = boardRes?.board ?? null
  if (!board || typeof board !== 'object') return null
  const row = (board.rows ?? []).find(r => r.number === ISSUE_NUMBER || r.key === ISSUE_KEY) ?? null
  const occ = board.metrics?.occupancy ?? null
  const members = board.metrics?.activeMembers ?? null
  return {
    available: true,
    schedulingPhase: board.schedulingPhase ?? null,
    rowCount: Array.isArray(board.rows) ? board.rows.length : null,
    capacity: occ ? {
      occupied: occ.occupied ?? null,
      effectiveCapacity: occ.capacity ?? null,
      paused: occ.paused ?? null,
      source: occ.source ?? null,
    } : null,
    activeMembers: members ? {
      total: members.total ?? null,
      active: members.active ?? null,
      live: members.live ?? null,
      registered: members.registered ?? null,
    } : null,
    issueRow: row ? {
      key: row.key ?? null,
      number: row.number ?? null,
      status: row.status ?? null,
      seat: row.seat ?? null,
      sessionId: row.sessionId ?? null,
      participation: row.participation ? {
        primaryExecutor: row.participation.primaryExecutor ?? null,
        formalTotal: row.participation.formalTotal ?? null,
        temporaryHelpers: row.participation.temporaryHelpers ?? null,
        activeLive: row.participation.activeLive ?? null,
        reported: row.participation.reported ?? null,
        dispatchUnknown: row.participation.dispatchUnknown ?? null,
        dispatchFailed: row.participation.dispatchFailed ?? null,
        missingStepIds: row.participation.missingStepIds ?? [],
        allAssignedStepsReported: row.participation.allAssignedStepsReported ?? false,
        assignments: (row.participation.assignments ?? []).map(a => ({
          assignmentId: a.assignmentId,
          sessionId: a.sessionId,
          label: a.label,
          kind: a.kind,
          status: a.status,
          deliveryStatus: a.deliveryStatus ?? null,
          sessionStatus: a.sessionStatus ?? null,
          stepIds: a.stepIds ?? [],
        })),
      } : null,
    } : null,
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
  try { await exited } finally { clearTimeout(kill) }
}

async function verifyProductCandidate() {
  const head = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: REPO })).stdout.trim()
  const ancestor = await execChecked('git', ['merge-base', '--is-ancestor', EXPECTED_CANDIDATE, 'HEAD'], { cwd: REPO })
  assert.equal(ancestor.code, 0, 'HEAD must be at or descended from product candidate ' + EXPECTED_CANDIDATE)
  const productDiff = await execChecked('git', ['diff', '--exit-code', EXPECTED_CANDIDATE, '--', ...GUARDED_PATHS], { cwd: REPO })
  assert.equal(productDiff.code, 0, 'plugin and reused host scripts must match ' + EXPECTED_CANDIDATE + ':\n' + productDiff.stdout + productDiff.stderr)
  const untracked = await execChecked('git', ['ls-files', '--others', '--exclude-standard', '--', ...GUARDED_PATHS], { cwd: REPO })
  assert.equal(untracked.code, 0, 'git ls-files failed: ' + untracked.stderr)
  assert.equal(untracked.stdout.trim(), '', 'untracked files forbidden in plugin/reused host scripts: ' + untracked.stdout.trim())

  const dshVersion = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8')).version
  const timelineVersion = JSON.parse(fs.readFileSync(TIMELINE_PKG, 'utf8')).version
  const scopeVersion = JSON.parse(fs.readFileSync(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-scope/package.json'), 'utf8')).version
  const nodeVersion = (await execChecked(NODE, ['--version'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })).stdout.trim()
  const stationPlist = path.resolve(RESOURCES, '../Info.plist')
  const stationVersion = fs.existsSync(stationPlist)
    ? (await execChecked('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', stationPlist], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })).stdout.trim() || null
    : null
  return {
    head,
    productCandidate: EXPECTED_CANDIDATE,
    productCheck: { ancestor: true, guardedPaths: GUARDED_PATHS, diffClean: true, untrackedClean: true },
    versions: { stationVersion, dshVersion, timelineVersion, scopeVersion, nodeVersion },
  }
}

async function runScenario(mode, meta) {
  const isSingle = mode === 'single'
  const profileName = 'hive-277-' + mode + '-probe'
  const outFile = path.join(EVIDENCE_DIR, isSingle ? '277-participants-single-handoff.json' : '277-participants-control-multi-turn.json')
  const failFile = path.join(EVIDENCE_DIR, '277-participants-failure-' + mode + '.json')

  const temp = fs.mkdtempSync('/tmp/ghost-hive-277-' + mode + '-')
  const rawDir = path.join(temp, 'raw')
  fs.mkdirSync(rawDir)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const hiveStateDir = path.join(temp, 'hive-state')
  const profileDir = path.join(dshHome, 'profiles/' + profileName)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const mockLog = path.join(rawDir, 'mock-requests.jsonl')
  const mockReadyFile = path.join(temp, 'mock-ready.json')
  const ghStatePath = path.join(temp, 'gh-state.json')
  const ghLogPath = path.join(rawDir, 'gh-calls.jsonl')
  const ghLockPath = path.join(temp, 'gh.lock')
  const hiveControlPath = path.join(temp, 'hive-control.json')
  const hostLog = path.join(rawDir, 'host.log')
  for (const d of [dshHome, userHome, workspace, documents, stateDir, hiveStateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const mockKey = 'h277-mock-' + crypto.randomBytes(10).toString('hex')
  const controlToken = crypto.randomBytes(20).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: profileName,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    TIMELINE_PROBE_MOCK_KEY: mockKey,
    MOCK_CONTROL_TOKEN: controlToken,
    DSH_TELEMETRY_MODE: 'DISABLED',
    GH_FIXTURE_STATE_PATH: ghStatePath,
    GH_FIXTURE_LOG_PATH: ghLogPath,
    GH_FIXTURE_LOCK_PATH: ghLockPath,
  }

  let mock = null
  let host = null
  let lastState = null
  let lastSessions = null
  let lastBoard = null
  const evidence = {
    scenario: mode,
    passed: false,
    ...meta,
    issueRef: ISSUE_REF,
    startedAt: new Date().toISOString(),
  }

  const writeGhState = obj => fs.writeFileSync(ghStatePath, JSON.stringify(obj, null, 2))
  const buildIssueBody = (participantIds = null) => {
    const base = '## 验收标准\n- [ ] 1名开发者 + 3名正式验证参与者同时持有4席并完成计划回报合并。'
    if (!participantIds) return base
    return base + '\n\n已准备正式验证参与者会话：p1=' + participantIds.p1 + ', p2=' + participantIds.p2 + ', p3=' + participantIds.p3
  }

  try {
    writeGhState({
      viewer: 'fixture',
      repoFull: 'acme/repo',
      offline: false,
      callSeq: 0,
      nextCommentId: 500,
      issues: {
        [String(ISSUE_NUMBER)]: {
          title: '277 four-seat participant convergence fixture (' + mode + ')',
          state: 'OPEN',
          labels: ['verification'],
          body: buildIssueBody(null),
          updatedAt: '2026-12-29T08:00:00Z',
        },
      },
      commentsByIssue: { [String(ISSUE_NUMBER)]: [] },
    })
    fs.writeFileSync(ghLogPath, '')

    const binDir = path.join(temp, 'bin')
    fs.mkdirSync(binDir)
    const fakeGhSrc = path.join(REPO, 'scripts/fixtures/277-participants-fake-gh.mjs')
    const fakeGhCopy = path.join(temp, 'fake-gh.mjs')
    const fakeGhBin = path.join(binDir, 'gh')
    fs.copyFileSync(fakeGhSrc, fakeGhCopy)
    fs.writeFileSync(fakeGhBin, '#!/bin/sh\nexec ' + JSON.stringify(NODE) + ' ' + JSON.stringify(fakeGhCopy) + ' "$@"\n', { mode: 0o700 })
    hostEnv.PATH = binDir + ':' + hostEnv.PATH
    hostEnv.NODE_OPTIONS = '--import=' + pathToFileURL(path.join(REPO, 'scripts/h217-resolve-hooks.mjs')).href
    hostEnv.GIT_TERMINAL_PROMPT = '0'
    hostEnv.GIT_ALLOW_PROTOCOL = 'file'
    hostEnv.GIT_CONFIG_NOSYSTEM = '1'
    hostEnv.GIT_CONFIG_GLOBAL = '/dev/null'

    fs.writeFileSync(path.join(workspace, 'README.md'), '277 fixture ' + mode + '\n')
    fs.writeFileSync(path.join(workspace, '.ghswitch'), 'fixture\n')
    for (const args of [
      ['init', '-b', 'dev'],
      ['add', 'README.md', '.ghswitch'],
      ['-c', 'user.name=Hive Fixture', '-c', 'user.email=hive@example.test', 'commit', '-m', 'init fixture'],
      ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'],
      ['update-ref', 'refs/remotes/origin/dev', 'HEAD'],
    ]) {
      await execFileAsync('git', args, { cwd: workspace, env: hostEnv })
    }
    const realWorkspace = fs.realpathSync(workspace)

    const fixtureDir = path.join(temp, 'fixture')
    fs.mkdirSync(fixtureDir)
    fs.copyFileSync(path.join(REPO, 'scripts/fixtures/277-participants-host.mjs'), path.join(fixtureDir, 'index.mjs'))
    fs.writeFileSync(path.join(fixtureDir, 'package.json'), JSON.stringify({
      name: '@local/hive-277-participants-fixture',
      version: '1.0.0',
      exports: './index.mjs',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    fs.writeFileSync(path.join(fixtureDir, 'cordis.patch.yml'),
      '- insert:\n    - id: hive-277-participants-fixture\n      name: "@local/hive-277-participants-fixture"\n      config: {}\n')

    const init = await execChecked(NODE, [CLI, '--profile', profileName, '--from-default-profile', 'web', '--dump-config'], { cwd: realWorkspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dsh.profile.bundles ??= []
    for (const [name, dir] of [
      ['hive-timeline-isolation-probe', PROBE_DIR],
      ['dsh-ghost-hive', path.join(REPO, 'plugin/dsh-ghost-hive')],
      ['hive-277-participants-fixture', fixtureDir],
    ]) {
      const pkgName = '@local/' + name
      manifest.dependencies[pkgName] = 'file:' + dir
      if (!manifest.dsh.profile.bundles.includes(pkgName)) manifest.dsh.profile.bundles.push(pkgName)
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-timeline-isolation-probe'), 'dir')
    fs.symlinkSync(path.join(REPO, 'plugin/dsh-ghost-hive'), path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(fixtureDir, path.join(profileDir, 'node_modules/@local/hive-277-participants-fixture'), 'dir')

    mock = spawn(NODE, [path.join(REPO, 'scripts/fixtures/277-participants-mock-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO,
      env: {
        PATH: hostEnv.PATH,
        HOME: userHome,
        TIMELINE_PROBE_MOCK_KEY: mockKey,
        MOCK_CONTROL_TOKEN: controlToken,
        MOCK_DEV_MODE: isSingle ? 'single' : 'control',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const mockReady = await waitForFile(mockReadyFile, 10000)
    const mockControl = { port: mockReady.port, token: controlToken }

    const webPort = await getFreePort()
    const overlay = [
      '- id: agent-default-model',
      '  config:',
      '    provider: "tl-probe-mock"',
      '    model: "mock-tl"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- insert:',
      '    - id: timeline-experimental',
      '      name: "@deepseek-ai/dsh-timeline"',
      '      config:',
      '        reportsEnabled: false',
      '        intervalMs: 60000',
      '        allowTodo: false',
      '        reminderIterations: 1',
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(hiveStateDir),
      '- id: hive-277-participants-fixture',
      '  config:',
      '    root: ' + JSON.stringify(REPO),
      '    workspace: ' + JSON.stringify(realWorkspace),
      '    controlPath: ' + JSON.stringify(hiveControlPath),
      '    token: ' + JSON.stringify(controlToken),
      '- id: hive-timeline-isolation-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(realWorkspace),
      '    controlToken: ' + JSON.stringify(controlToken),
      '- insert:',
      '    - id: llm-pi-ai-tl-probe-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "tl-probe-mock"',
      '        displayName: "277 Mock LLM"',
      '        apiKeyEnv: "TIMELINE_PROBE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-tl"',
      '            name: "Mock TL"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    fs.writeFileSync(hostLog, '')
    host = spawn(NODE, [CLI, '--profile', profileName, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], {
      cwd: realWorkspace,
      env: hostEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    host.stdout.on('data', c => fs.appendFileSync(hostLog, c))
    host.stderr.on('data', c => fs.appendFileSync(hostLog, c))

    const control = await waitForFile(path.join(stateDir, 'control.json'), 30000)
    const fixture = await waitForFile(hiveControlPath, 30000)
    const status0 = await api(control, 'GET', '/status')
    console.log('[' + mode + '] HOST READY', JSON.stringify({ dshVersion: meta.versions.dshVersion, nodeVersion: meta.versions.nodeVersion, pid: status0.pid }))

    let userPromptSeq = 0
    const prompt = (sessionId, text, extra = {}) => api(control, 'POST', '/prompt', { requestId: 'h277-user-turn-' + mode + '-' + (++userPromptSeq), sessionId, text, ...extra })
    const waitIdle = (sessionId, timeoutMs = 45000) => api(control, 'POST', '/wait-idle', { sessionId, timeoutMs })
    const direct = (sessionId, toolName, args) => api(control, 'POST', '/direct-tool-check', { sessionId, toolName, args })
    const inspectSession = sessionId => api(control, 'GET', '/inspect/' + encodeURIComponent(sessionId))
    const getState = async () => { lastState = await api(fixture, 'GET', '/state'); return lastState }
    const getBoard = async () => { lastBoard = await api(fixture, 'GET', '/board'); return summarizeBoard(lastBoard) }
    const getLifecycle = () => api(fixture, 'GET', '/lifecycle')
    const getTurnCounts = sid => api(fixture, 'POST', '/turn-counts', { sessionId: sid })
    const getSessions = async () => { lastSessions = await api(fixture, 'GET', '/sessions'); return lastSessions.sessions }
    const getGates = () => api(mockControl, 'GET', '/control/gates')
    const openGate = name => api(mockControl, 'POST', '/control/open-gate', { name })
    const countPartMsg = async sid => (await api(fixture, 'POST', '/native-delivery-count', { sessionId: sid, textContains: '[ghost-hive-participation]' })).count
    const countDevMsg = async sid => (await api(fixture, 'POST', '/native-delivery-count', { sessionId: sid, textContains: '[HIVE-DISPATCH issue=' })).count

    // Create 1 manager session + 3 idle native formal verification participant sessions.
    const mgr = await api(fixture, 'POST', '/create-workspace-session')
    const p1 = await api(fixture, 'POST', '/create-workspace-session')
    const p2 = await api(fixture, 'POST', '/create-workspace-session')
    const p3 = await api(fixture, 'POST', '/create-workspace-session')
    const preParticipantIds = [p1.sessionId, p2.sessionId, p3.sessionId]
    assert.equal(new Set([mgr.sessionId, ...preParticipantIds]).size, 4, 'manager and 3 participant sessions must be distinct')

    const setup = await api(fixture, 'POST', '/setup', { sessionId: mgr.sessionId, workspaceId: mgr.workspaceId })
    assert.ok(setup.spaceId)
    const authRes = await api(fixture, 'POST', '/allow-start', { sessionId: mgr.sessionId })
    assert.equal(authRes.kind, 'success')

    if (isSingle) {
      // Seed issue body with the 3 prepared workspace participant session IDs (handed-off ticket context).
      const ghSt = readJson(ghStatePath)
      ghSt.issues[String(ISSUE_NUMBER)].body = buildIssueBody({ p1: p1.sessionId, p2: p2.sessionId, p3: p3.sessionId })
      writeGhState(ghSt)

      // Host pre-setup on EMPTY queue: standalone resume to verify lifecycle.phase === 'active'.
      await prompt(mgr.sessionId, '继续 Hive 调度')
      await waitIdle(mgr.sessionId, 30000)
      const lc = await getLifecycle()
      assert.equal(lc.lifecycle?.phase, 'active', 'lifecycle must be active after empty-queue pre-setup resume')
      assert.equal(lc.canAct, true)
      const preSetupMgrTurns = await getTurnCounts(mgr.sessionId)
      const preSetupState = await getState()
      assert.equal(preSetupState.intakes.length, 0, 'queue must still be empty after pre-setup resume')
      evidence.preSetup = {
        spaceId: setup.spaceId,
        managerSessionId: mgr.sessionId,
        participantSessionIds: { android: p1.sessionId, ios: p2.sessionId, desktop: p3.sessionId },
        participantSessionsCreatedBeforeHandoffByHost: true,
        participantIdsProvidedInIssueBody: true,
        emptyQueueLifecycleResumePreSetup: true,
        lifecyclePhase: lc.lifecycle?.phase ?? null,
        canAct: lc.canAct,
        preSetupMgrHumanTurns: preSetupMgrTurns.humanUserMessages,
      }
      var mgrTurnsBeforeHandoff = preSetupMgrTurns.humanUserMessages

      // === SINGLE USER HANDOFF ===
      await prompt(mgr.sessionId, '接管 ' + ISSUE_REF + ' 并开工\n[HIVE-277-SINGLE-HANDOFF] p1=' + p1.sessionId + ', p2=' + p2.sessionId + ', p3=' + p3.sessionId)
      await waitIdle(mgr.sessionId, 30000)

      // Record immediate post-takeover state, then wait for runTick's async preflightStartAuthorization()
      // (capacity-service.js:1444-1456) to auto-dispatch the developer with ZERO extra user prompt!
      const immediateState = await getState()
      evidence.afterSingleHandoffImmediate = {
        intakeCount: immediateState.intakes.length,
        executionCount: immediateState.executions.length,
        occupied: immediateState.capacity?.occupied ?? null,
        effectiveCapacity: immediateState.capacity?.effectiveCapacity ?? null,
        previewSkipped: (immediateState.preview?.skipped ?? []).map(item => ({ reason: item.reason, detail: item.detail ?? null })),
      }

      const devHeldState = await waitUntil('auto-dispatch of developer via runTick preflight after single handoff', async () => {
        const st = await getState()
        const ex = st.executions.find(r => r.number === ISSUE_NUMBER)
        if (!ex?.sessionId) return null
        if ((ex.deliveries ?? []).filter(d => d.eventId).length < 1) return null
        if (st.capacity?.occupied < 1) return null
        const gates = await getGates()
        if (!gates.held.some(h => h.gate === 'dev-before-read-plan')) return null
        return { st, ex, gates }
      }, 45000)

      var devExec = devHeldState.ex
      var devSessionId = devExec.sessionId
      assert.equal(devExec.worktreeMode, 'worktree')
      assert.ok(devExec.worktreePath && fs.existsSync(devExec.worktreePath))
      assert.ok(devExec.worktreePath.startsWith(realWorkspace + '/.worktree/'))
      assert.equal(devHeldState.st.capacity.occupied, 1)
      assert.equal(devHeldState.st.capacity.effectiveCapacity, 4)
      console.log('[single] PHASE 1 DEV AUTO-SEATED', JSON.stringify({
        devSessionId,
        occupied: devHeldState.st.capacity.occupied,
        effectiveCapacity: devHeldState.st.capacity.effectiveCapacity,
      }))

      // Release developer to read unique plan comment and assign all 3 formal participants in turn 1!
      await openGate('dev-before-read-plan')
    } else {
      evidence.preSetup = {
        spaceId: setup.spaceId,
        managerSessionId: mgr.sessionId,
        participantSessionIds: { android: p1.sessionId, ios: p2.sessionId, desktop: p3.sessionId },
        participantSessionsCreatedBeforeHandoffByHost: true,
        emptyQueueLifecycleResumePreSetup: false,
      }
      var mgrTurnsBeforeHandoff = 0

      // Original multi-turn control scenario.
      await prompt(mgr.sessionId, '接管 ' + ISSUE_REF + ' 并开工\n[HIVE-277-HANDOFF] p1=' + p1.sessionId + ', p2=' + p2.sessionId + ', p3=' + p3.sessionId)
      await waitIdle(mgr.sessionId, 30000)
      const afterTakeoverState = await getState()
      evidence.afterTakeoverOnly = {
        intakeCount: afterTakeoverState.intakes.length,
        executionCount: afterTakeoverState.executions.length,
        occupied: afterTakeoverState.capacity?.occupied ?? null,
        effectiveCapacity: afterTakeoverState.capacity?.effectiveCapacity ?? null,
        previewSkipped: (afterTakeoverState.preview?.skipped ?? []).map(item => ({ reason: item.reason, detail: item.detail ?? null })),
      }

      await prompt(mgr.sessionId, '继续 Hive 调度')
      const devHeldState = await waitUntil('developer execution dispatched and holding seat 1', async () => {
        const st = await getState()
        const ex = st.executions.find(r => r.number === ISSUE_NUMBER)
        if (!ex?.sessionId) return null
        if ((ex.deliveries ?? []).filter(d => d.eventId).length < 1) return null
        if (st.capacity?.occupied < 1) return null
        const gates = await getGates()
        if (!gates.held.some(h => h.gate === 'dev-hold')) return null
        return { st, ex, gates }
      }, 45000)

      var devExec = devHeldState.ex
      var devSessionId = devExec.sessionId
      assert.equal(devExec.worktreeMode, 'worktree')
      assert.ok(devExec.worktreePath && fs.existsSync(devExec.worktreePath))
      assert.ok(devExec.worktreePath.startsWith(realWorkspace + '/.worktree/'))
      assert.equal(devHeldState.st.capacity.occupied, 1)
      assert.equal(devHeldState.st.capacity.effectiveCapacity, 4)
      console.log('[control] PHASE 1 DEV SEATED', JSON.stringify({
        devSessionId,
        occupied: devHeldState.st.capacity.occupied,
        effectiveCapacity: devHeldState.st.capacity.effectiveCapacity,
      }))

      await prompt(mgr.sessionId, '[HIVE-277-ASSIGN-PARTICIPANTS] p1=' + p1.sessionId + ', p2=' + p2.sessionId + ', p3=' + p3.sessionId)
      await waitIdle(mgr.sessionId, 45000)
    }

    // === PHASE 2: 4/4 SIMULTANEOUS SEATS, REAL BOARD SNAPSHOT & DISTINCT SESSIONS ===
    const fourSeatSnapshot = await waitUntil('4/4 simultaneous held seats (1 dev + 3 formal participants)', async () => {
      const st = await getState()
      const gates = await getGates()
      const issuePart = st.participations.find(i => i.issueKey === ISSUE_KEY)
      const assigned = (issuePart?.assignments ?? []).filter(a => a.kind === 'participant' && a.status === 'assigned')
      if (assigned.length !== 3) return null
      if (st.capacity?.occupied !== 4) return null
      const heldReport = gates.held.filter(h => h.gate === 'report-go').length
      const heldP2Wait = gates.held.filter(h => h.gate === 'p2-wait-go').length
      const heldDev = gates.held.filter(h => h.gate === (isSingle ? 'dev-before-resume' : 'dev-hold')).length
      if (heldDev < 1 || heldReport < 2 || heldP2Wait < 1) return null
      return { st, issuePart, assigned, gates }
    }, 45000)

    assert.equal(fourSeatSnapshot.st.capacity.effectiveCapacity, 4, 'effectiveCapacity must be 4')
    assert.equal(fourSeatSnapshot.st.capacity.occupied, 4, 'occupied must be 4')

    const allSessionsAtFour = await getSessions()
    const fourIds = [devSessionId, ...preParticipantIds]
    assert.equal(new Set(fourIds).size, 4)
    assert.ok(!fourIds.includes(mgr.sessionId))
    const sessionDetails = fourIds.map(sid => {
      const row = allSessionsAtFour.find(s => s.sessionId === sid)
      assert.ok(row)
      assert.equal(row.archived, false)
      assert.equal(row.closed, false)
      assert.equal(row.isSubagent, false)
      return row
    })

    const p1Assign = fourSeatSnapshot.assigned.find(a => a.sessionId === p1.sessionId)
    const p2Assign = fourSeatSnapshot.assigned.find(a => a.sessionId === p2.sessionId)
    const p3Assign = fourSeatSnapshot.assigned.find(a => a.sessionId === p3.sessionId)
    assert.ok(p1Assign && p2Assign && p3Assign)

    // REAL formal board snapshot via entry.hiveRemote.board()!
    const boardAtFour = await getBoard()
    assert.ok(boardAtFour?.available, 'hiveRemote.board() must be available')
    assert.equal(boardAtFour.capacity?.occupied, 4, 'formal board capacity.occupied must be 4')
    assert.equal(boardAtFour.capacity?.effectiveCapacity, 4, 'formal board effectiveCapacity must be 4')
    assert.equal(boardAtFour.issueRow?.seat, 'held', 'formal board issue row seat must be held')
    assert.equal(boardAtFour.issueRow?.sessionId, devSessionId)
    assert.equal(boardAtFour.issueRow?.participation?.primaryExecutor?.sessionId, devSessionId)
    assert.equal(boardAtFour.issueRow?.participation?.primaryExecutor?.transferred, false)
    assert.equal(boardAtFour.issueRow?.participation?.formalTotal, 3)
    assert.equal(boardAtFour.issueRow?.participation?.temporaryHelpers, 0)
    assert.equal(boardAtFour.issueRow?.participation?.activeLive, 3)

    // Also capture inspect tool output for cross-reference (kept separate from formal board!).
    const inspectActor = isSingle ? devSessionId : mgr.sessionId
    const inspectToolAtFour = await direct(inspectActor, 'hive_inspect_plan_participation', { reference: ISSUE_REF })
    assert.equal(inspectToolAtFour.isError, false)
    const inspectToolAtFourText = toolTextOf(inspectToolAtFour)
    assert.ok(inspectToolAtFourText.includes(devSessionId))

    const deliveriesAtFour = {
      dev: await countDevMsg(devSessionId),
      p1: await countPartMsg(p1.sessionId),
      p2: await countPartMsg(p2.sessionId),
      p3: await countPartMsg(p3.sessionId),
    }
    assert.deepEqual(deliveriesAtFour, { dev: 1, p1: 1, p2: 1, p3: 1 })

    // Duplicate assign guard via formal public tool (from dev in single mode, mgr in control mode).
    const dupAssignActor = isSingle ? devSessionId : mgr.sessionId
    const dupAssign = await direct(dupAssignActor, 'hive_assign_plan_participants', {
      reference: ISSUE_REF,
      participants: [
        { sessionId: p1.sessionId, label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
        { sessionId: p2.sessionId, label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
        { sessionId: p3.sessionId, label: 'Desktop', kind: 'participant', stepIds: ['S1.3'], apps: ['desktop'] },
      ],
    })
    assert.equal(dupAssign.isError, false)
    const afterDupAssignCounts = {
      p1: await countPartMsg(p1.sessionId),
      p2: await countPartMsg(p2.sessionId),
      p3: await countPartMsg(p3.sessionId),
    }
    assert.deepEqual(afterDupAssignCounts, { p1: 1, p2: 1, p3: 1 })

    const ownershipFour = {}
    for (const [label, sid] of [['dev', devSessionId], ['p1', p1.sessionId], ['p2', p2.sessionId], ['p3', p3.sessionId]]) {
      const insp = await inspectSession(sid)
      ownershipFour[label] = {
        hasAgentScope: (insp.ownership ?? []).some(o => o.isAgentScope),
        hasGlobal: (insp.ownership ?? []).some(o => o.isGlobal && !o.isAgentScope),
      }
    }

    evidence.fourSeatPeak = {
      occupied: fourSeatSnapshot.st.capacity.occupied,
      effectiveCapacity: fourSeatSnapshot.st.capacity.effectiveCapacity,
      free: fourSeatSnapshot.st.capacity.free,
      distinctNativeSessionCount: new Set(fourIds).size,
      devSessionId,
      devWorktreeMode: devExec.worktreeMode,
      devBranch: devExec.branch,
      devWorktreeExistedInTemp: true,
      assignments: [p1Assign, p2Assign, p3Assign].map(a => ({
        assignmentId: a.assignmentId,
        sessionId: a.sessionId,
        label: a.label,
        stepIds: a.stepIds,
        status: a.status,
        deliveryStatus: a.delivery?.status ?? null,
        requestId: a.delivery?.requestId ?? null,
      })),
      sessionMeta: sessionDetails.map(s => ({
        sessionId: s.sessionId,
        workspaceId: s.workspaceId,
        isSubagent: s.isSubagent,
        archived: s.archived,
        closed: s.closed,
        dispatchCount: s.dispatchMessages.length,
        participationCount: s.participationMessages.length,
        hasOwnTempWorktreeCwd: Boolean(s.cwd && s.cwd.startsWith(realWorkspace + '/.worktree/')),
      })),
      deliveriesAtFour,
      duplicateAssignGuard: { actor: isSingle ? 'developer' : 'manager', isError: dupAssign.isError, countsAfter: afterDupAssignCounts },
      formalBoardAtFour: boardAtFour,
      inspectToolAtFourExcerpt: inspectToolAtFourText,
      timelineOwnership: ownershipFour,
    }
    console.log('[' + mode + '] PHASE 2 FOUR SEATS HELD 4/4', JSON.stringify({
      occupied: fourSeatSnapshot.st.capacity.occupied,
      effectiveCapacity: fourSeatSnapshot.st.capacity.effectiveCapacity,
      boardOccupied: boardAtFour.capacity?.occupied,
      distinct: 4,
    }))

    // === PHASE 3: INDIVIDUAL WAIT & TARGETED RESUME (p2 ONLY) ===
    await openGate('p2-wait-go')
    await waitIdle(p2.sessionId, 30000)
    const waitingState = await waitUntil('p2 entered waiting and seat count dropped to 3/4', async () => {
      const st = await getState()
      const ip = st.participations.find(i => i.issueKey === ISSUE_KEY)
      const p2Now = ip?.assignments?.find(a => a.assignmentId === p2Assign.assignmentId)
      const p1Now = ip?.assignments?.find(a => a.assignmentId === p1Assign.assignmentId)
      const p3Now = ip?.assignments?.find(a => a.assignmentId === p3Assign.assignmentId)
      if (p2Now?.status !== 'waiting') return null
      if (st.capacity?.occupied !== 3) return null
      return { st, p1Now, p2Now, p3Now }
    }, 20000)
    assert.equal(waitingState.p1Now.status, 'assigned')
    assert.equal(waitingState.p3Now.status, 'assigned')

    const resumeActor = isSingle ? devSessionId : mgr.sessionId
    const unchangedResume = await direct(resumeActor, 'hive_manage_plan_participant', {
      reference: ISSUE_REF,
      assignmentId: p2Assign.assignmentId,
      action: 'resume',
    })
    assert.equal(unchangedResume.isError, false)
    assert.equal(await countPartMsg(p2.sessionId), 1)

    if (isSingle) {
      // Developer itself performs targeted resume inside its FIRST turn (0 extra user prompts!).
      await openGate('dev-before-resume')
    } else {
      await prompt(mgr.sessionId, '[HIVE-277-RESUME-P2] assignmentId=' + p2Assign.assignmentId)
    }

    const resumedState = await waitUntil('p2 resumed into original session and seats returned to 4/4', async () => {
      const st = await getState()
      const ip = st.participations.find(i => i.issueKey === ISSUE_KEY)
      const p2Now = ip?.assignments?.find(a => a.assignmentId === p2Assign.assignmentId)
      if (p2Now?.status !== 'assigned' || p2Now?.retestSeq !== 1) return null
      if (st.capacity?.occupied !== 4) return null
      const gates = await getGates()
      if (gates.held.filter(h => h.gate === 'report-go').length < 3) return null
      return { st, p2Now, gates }
    }, 30000)
    assert.equal(resumedState.p2Now.sessionId, p2.sessionId)
    assert.equal(resumedState.st.capacity.effectiveCapacity, 4)

    const boardAtResumedFour = await getBoard()
    assert.equal(boardAtResumedFour.capacity?.occupied, 4)
    assert.equal(boardAtResumedFour.capacity?.effectiveCapacity, 4)

    const afterResumeCounts = {
      dev: await countDevMsg(devSessionId),
      p1: await countPartMsg(p1.sessionId),
      p2: await countPartMsg(p2.sessionId),
      p3: await countPartMsg(p3.sessionId),
    }
    assert.deepEqual(afterResumeCounts, { dev: 1, p1: 1, p2: 2, p3: 1 })

    const dupResume = await direct(resumeActor, 'hive_manage_plan_participant', {
      reference: ISSUE_REF,
      assignmentId: p2Assign.assignmentId,
      action: 'resume',
      conditionChange: '测试包 v1.0.1 已上传',
      observedVersion: 'v1.0.1',
    })
    assert.equal(dupResume.isError, false)
    assert.equal(await countPartMsg(p2.sessionId), 2)

    evidence.waitAndResume = {
      resumeActor: isSingle ? 'developer-same-turn' : 'manager-followup-turn',
      waitingOccupied: waitingState.st.capacity.occupied,
      waitingEffectiveCapacity: waitingState.st.capacity.effectiveCapacity,
      waitingP2Status: waitingState.p2Now.status,
      waitingP1Status: waitingState.p1Now.status,
      waitingP3Status: waitingState.p3Now.status,
      unchangedResumeDenied: toolTextOf(unchangedResume).includes('waiting') || toolTextOf(unchangedResume).includes('未变化'),
      unchangedResumeP2Count: 1,
      resumedOccupied: resumedState.st.capacity.occupied,
      resumedEffectiveCapacity: resumedState.st.capacity.effectiveCapacity,
      formalBoardAtResumedFour: boardAtResumedFour,
      resumedP2SessionId: resumedState.p2Now.sessionId,
      resumedSameSession: resumedState.p2Now.sessionId === p2.sessionId,
      resumedRetestSeq: resumedState.p2Now.retestSeq,
      resumedRequestId: resumedState.p2Now.delivery?.requestId ?? null,
      countsAfterResume: afterResumeCounts,
      duplicateResumeP2Count: 2,
    }
    console.log('[' + mode + '] PHASE 3 WAIT/RESUME VERIFIED', JSON.stringify({
      actor: evidence.waitAndResume.resumeActor,
      waitOcc: waitingState.st.capacity.occupied,
      resumeOcc: resumedState.st.capacity.occupied,
      countsAfterResume: afterResumeCounts,
    }))

    // === PHASE 4: CONCURRENT REPORT & PLAN MERGE ===
    await openGate('report-go')
    await openGate('dev-hold')
    await Promise.all([
      waitIdle(p1.sessionId, 45000),
      waitIdle(p2.sessionId, 45000),
      waitIdle(p3.sessionId, 45000),
      waitIdle(devSessionId, 45000),
    ])

    const settledState = await waitUntil('developer seat settled after turn quiescence (0/4 occupied)', async () => {
      const st = await getState()
      const ex = st.executions.find(r => r.number === ISSUE_NUMBER)
      if (st.capacity?.occupied === 0 && ex?.seats?.at(-1)?.status === 'released') return { st, ex }
      return null
    }, 15000)

    const finalPart = settledState.st.participations.find(i => i.issueKey === ISSUE_KEY)
    const finalAssignments = finalPart?.assignments ?? []
    assert.equal(finalAssignments.length, 3)
    for (const a of finalAssignments) assert.equal(a.status, 'reported')
    assert.equal(settledState.st.capacity.occupied, 0)
    assert.equal(settledState.st.capacity.effectiveCapacity, 4)
    assert.equal(settledState.ex.seats.at(-1).releaseCount, 1)
    assert.equal(settledState.ex.seats.at(-1).duplicateReleaseAttempts, 0)

    const finalBoard = await getBoard()
    assert.equal(finalBoard.capacity?.occupied, 0)
    assert.equal(finalBoard.capacity?.effectiveCapacity, 4)
    assert.equal(finalBoard.issueRow?.participation?.reported, 3)
    assert.equal(finalBoard.issueRow?.participation?.allAssignedStepsReported, true)
    assert.equal(finalBoard.issueRow?.participation?.primaryExecutor?.transferred, false)

    const ghState = readJson(ghStatePath, {})
    const ghCalls = readJsonl(ghLogPath)
    const issueComments = ghState.commentsByIssue?.[String(ISSUE_NUMBER)] ?? []
    assert.equal(issueComments.length, 1)
    const parsedFinal = (await api(fixture, 'POST', '/parse-plan', { body: issueComments[0].body, targetKey: ISSUE_KEY })).parsed
    assert.equal(parsedFinal.valid, true)
    const stepMap = flattenSteps(parsedFinal.steps ?? [])
    assert.equal(stepMap.get('S1.1')?.status, 'completed')
    assert.equal(stepMap.get('S1.2')?.status, 'completed')
    assert.equal(stepMap.get('S1.3')?.status, 'completed')
    assert.equal(stepMap.get('S1')?.status, 'completed')

    const finalInspectTool = await direct(isSingle ? devSessionId : mgr.sessionId, 'hive_inspect_plan_participation', { reference: ISSUE_REF })
    assert.equal(finalInspectTool.isError, false)
    const finalInspectToolText = toolTextOf(finalInspectTool)
    assert.ok(finalInspectToolText.includes('未转交：是'))

    const finalExec = settledState.ex
    assert.equal(finalExec.deliveries.length, 1)
    assert.equal(finalExec.deliveries[0].eventId, 'formal-dispatch:' + ISSUE_KEY + ':start:1')
    const devNativeCount = (await api(fixture, 'POST', '/native-delivery-count', { sessionId: devSessionId, deliveryId: finalExec.deliveries[0].id })).count
    assert.equal(devNativeCount, 1)

    // Native user turn counts across ALL sessions!
    const turnCounts = {
      mgr: await getTurnCounts(mgr.sessionId),
      dev: await getTurnCounts(devSessionId),
      p1: await getTurnCounts(p1.sessionId),
      p2: await getTurnCounts(p2.sessionId),
      p3: await getTurnCounts(p3.sessionId),
    }
    const mgrScenarioHumanTurns = turnCounts.mgr.humanUserMessages - mgrTurnsBeforeHandoff
    if (isSingle) {
      assert.equal(mgrScenarioHumanTurns, 1, 'single-handoff mode must use EXACTLY 1 human user turn on manager during scenario')
    }
    assert.equal(turnCounts.dev.humanUserMessages, 0, 'developer must have 0 human user turns')
    assert.equal(turnCounts.dev.otherUserMessages, 0, 'unexpected non-classified user/message on developer: ' + JSON.stringify(turnCounts.dev.details.filter(d => d.kind === 'other')))
    assert.equal(turnCounts.p1.humanUserMessages, 0)
    assert.equal(turnCounts.p2.humanUserMessages, 0)
    assert.equal(turnCounts.p3.humanUserMessages, 0)

    const finalCounts = {
      devDispatchRpc: devNativeCount,
      devDispatchText: await countDevMsg(devSessionId),
      p1: await countPartMsg(p1.sessionId),
      p2: await countPartMsg(p2.sessionId),
      p3: await countPartMsg(p3.sessionId),
    }
    assert.deepEqual(finalCounts, { devDispatchRpc: 1, devDispatchText: 1, p1: 1, p2: 2, p3: 1 })

    const ghSummary = {
      totalCalls: ghCalls.length,
      unexpectedCalls: ghCalls.filter(c => c.unexpected).length,
      issueViews: ghCalls.filter(c => c.target === 'issue-view/' + ISSUE_NUMBER).length,
      commentCreates: ghCalls.filter(c => c.target === 'issue-comment/' + ISSUE_NUMBER).length,
      commentPatches: ghCalls.filter(c => c.method === 'PATCH' && String(c.target).includes('/issues/comments/')).length,
      uniquePlanComments: issueComments.length,
    }
    assert.equal(ghSummary.unexpectedCalls, 0)
    assert.equal(ghSummary.commentCreates, 1)
    assert.ok(ghSummary.commentPatches >= 3)

    const mockReqs = readJsonl(mockLog)
    const managedMockTimelineLeaks = mockReqs.filter(r =>
      r.role === 'developer' || String(r.role).startsWith('participant:')
    ).filter(r => (r.timelineTools?.length ?? 0) > 0 || r.hasPlanningText)
    assert.equal(managedMockTimelineLeaks.length, 0)

    evidence.nativeTurnCounts = {
      mgrHumanTurnsBeforeHandoff: mgrTurnsBeforeHandoff,
      mgrHumanTurnsDuringScenario: mgrScenarioHumanTurns,
      bySession: turnCounts,
    }
    evidence.mergeAndFinal = {
      finalOccupied: settledState.st.capacity.occupied,
      finalEffectiveCapacity: settledState.st.capacity.effectiveCapacity,
      devFinalStatus: settledState.ex.status,
      devFinalSeatStatus: settledState.ex.seats.at(-1).status,
      devFinalReleaseReason: settledState.ex.seats.at(-1).releaseReason ?? null,
      devFinalReleaseCount: settledState.ex.seats.at(-1).releaseCount,
      devFinalDuplicateReleaseAttempts: settledState.ex.seats.at(-1).duplicateReleaseAttempts,
      finalAssignments: finalAssignments.map(a => ({
        assignmentId: a.assignmentId,
        sessionId: a.sessionId,
        label: a.label,
        stepIds: a.stepIds,
        status: a.status,
        retestSeq: a.retestSeq ?? 0,
      })),
      planSteps: Object.fromEntries([...stepMap.entries()].map(([id, s]) => [id, { status: s.status, owner: s.owner ?? null }])),
      formalBoardFinal: finalBoard,
      finalInspectToolExcerpt: finalInspectToolText,
      finalDeliveryCounts: finalCounts,
      devDispatchEventId: finalExec.deliveries[0].eventId,
      devDispatchStatus: finalExec.deliveries[0].status,
      ghSummary,
      mockSummary: {
        totalRequests: mockReqs.length,
        authFailures: mockReqs.filter(r => !r.authOk).length,
        managedTimelineLeaks: managedMockTimelineLeaks.length,
        devToolSequence: mockReqs.filter(r => r.role === 'developer').map(r => r.toolName).filter(Boolean),
        participantReportCalls: mockReqs.filter(r => r.toolName === 'hive_report_participant_result').map(r => ({ seq: r.seq, role: r.role, assignmentId: r.assignmentId })),
      },
      planCommentPreview: issueComments[0].body,
    }
    evidence.passed = true
    console.log('[' + mode + '] PASS', JSON.stringify({
      mgrHumanTurnsDuringScenario: mgrScenarioHumanTurns,
      ghSummary,
      finalCounts,
      planSteps: Object.fromEntries([...stepMap.entries()].map(([id, s]) => [id, s.status])),
    }))
  } catch (error) {
    evidence.failure = error instanceof assert.AssertionError ? 'assertion' : 'host-or-fixture'
    evidence.errorMessage = String(error?.message ?? error)
    const snapshot = {
      ...evidence,
      hostLogTail: fs.existsSync(hostLog) ? fs.readFileSync(hostLog, 'utf8').split('\n').slice(-60) : [],
      ghCalls: readJsonl(ghLogPath),
      mockRequests: readJsonl(mockLog),
      lastState,
      lastSessions,
      lastBoard,
    }
    fs.mkdirSync(path.dirname(failFile), { recursive: true })
    fs.writeFileSync(failFile, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
    throw error
  } finally {
    await Promise.all([host, mock].map(stopChild))
    fs.rmSync(temp, { recursive: true, force: true })
    evidence.cleanup = {
      tempRemoved: !fs.existsSync(temp),
      ownedProcessesExited: [host, mock].every(child => !child || child.exitCode !== null || child.signalCode !== null),
      pageClientsUsed: 0,
    }
    evidence.finishedAt = new Date().toISOString()
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
    console.log('[' + mode + '] CLEANUP', JSON.stringify(evidence.cleanup))
  }
  return evidence
}

async function main() {
  const mode = parseMode()
  const meta = await verifyProductCandidate()
  const targets = mode === 'both' ? ['single', 'control'] : [mode]
  const results = {}
  let allPassed = true
  for (const target of targets) {
    try {
      const ev = await runScenario(target, meta)
      results[target] = {
        passed: ev.passed,
        mgrHumanTurnsDuringScenario: ev.nativeTurnCounts?.mgrHumanTurnsDuringScenario ?? null,
        peakOccupied: ev.fourSeatPeak?.occupied ?? null,
        effectiveCapacity: ev.fourSeatPeak?.effectiveCapacity ?? null,
        formalBoardPeakOccupied: ev.fourSeatPeak?.formalBoardAtFour?.capacity?.occupied ?? null,
        resumeActor: ev.waitAndResume?.resumeActor ?? null,
        finalOccupied: ev.mergeAndFinal?.finalOccupied ?? null,
        ghSummary: ev.mergeAndFinal?.ghSummary ?? null,
        cleanup: ev.cleanup,
      }
    } catch (err) {
      allPassed = false
      results[target] = { passed: false, error: String(err?.message ?? err) }
      console.error('[' + target + '] FAILED:', err)
    }
  }
  const combined = {
    passed: allPassed,
    mode,
    ...meta,
    finishedAt: new Date().toISOString(),
    scenarios: results,
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  fs.writeFileSync(COMBINED_EVIDENCE, JSON.stringify(combined, null, 2) + '\n', { mode: 0o600 })
  if (!allPassed) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
