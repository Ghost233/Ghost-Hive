#!/usr/bin/env node
// Isolated real DSH host check for Ghost Hive #275 (per-session Timeline disablement feasibility).
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { evaluateTimelineIsolation, TIMELINE_TOOLS } from './lib/timeline-isolation-eval.mjs'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROBE_DIR = path.join(REPO, 'scripts/hive-timeline-isolation-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const TIMELINE_PKG = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-timeline/package.json')
const PROFILE = 'hive-timeline-isolation-probe'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/timeline-isolation-host'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') result.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') result.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return result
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

function readMockLog(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function reqsForMarker(reqs, prefix) {
  return reqs.filter(r => typeof r.marker === 'string' && r.marker.startsWith(prefix))
}

function hasPlanningText(req) {
  return typeof req?.systemText === 'string' && req.systemText.includes('Task planning with Timeline')
}

function hasPlanningWithdrawal(reqs) {
  return reqs.some(r =>
    (typeof r.systemText === 'string' && r.systemText.includes('timeline:planning') && /no longer apply|withdraw|retired|supersed/i.test(r.systemText)) ||
    (r.userTexts ?? []).some(t => t.includes('timeline:planning') && /no longer apply|withdraw|retired|supersed/i.test(t))
  )
}

function userTextsAfterMarker(req, markerPrefix) {
  const texts = req?.userTexts ?? []
  const idx = texts.findIndex(t => t.includes('[MARKER:' + markerPrefix))
  return idx >= 0 ? texts.slice(idx) : []
}

function hasStateText(reqs) {
  return reqs.some(r => (r.userTexts ?? []).some(t => t.includes('Current Timeline plan (turn-start state')))
}

function hasMaintenanceText(reqs) {
  return reqs.some(r => (r.userTexts ?? []).some(t => t.includes('Task progress checkpoint:')))
}

function hasPriorityNoticeInWire(reqs) {
  return reqs.some(r => (r.userTexts ?? []).some(t => t.includes('Timeline priority update: P0 changed')))
}

function visibleTimelineTools(req) {
  return (req?.tools ?? []).filter(t => TIMELINE_TOOLS.includes(t)).sort()
}

async function runPriorityTest(control, sessionId, treeId, taskId, marker) {
  const promptPromise = api(control, 'POST', '/prompt', { sessionId, text: '[MARKER:' + marker + '] [PROBE_HOLD] check priority notice', waitIdle: false })
  await sleep(500)
  const editRes = await api(control, 'POST', '/priority', { sessionId, tree: treeId, task: taskId, priority: 'P0' })
  await promptPromise
  const idle = await api(control, 'POST', '/wait-idle', { sessionId, timeoutMs: 30000 })
  return { editRes, idle }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-tl-iso-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const mockLog = path.join(rawDir, 'mock-requests.jsonl')
  const mockReadyFile = path.join(temp, 'mock-ready.json')
  for (const d of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const mockKey = 'tl-probe-' + crypto.randomBytes(10).toString('hex')
  const controlToken = crypto.randomBytes(20).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    TIMELINE_PROBE_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }

  let mock = null
  let host = null
  try {
    const dshVersion = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8')).version
    const timelineVersion = JSON.parse(fs.readFileSync(TIMELINE_PKG, 'utf8')).version
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const stationPlist = path.resolve(RESOURCES, '../Info.plist')
    const stationVersion = fs.existsSync(stationPlist)
      ? (await execChecked('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', stationPlist], { env: hostEnv })).stdout.trim() || null
      : null

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-timeline-isolation-probe'] = 'file:' + PROBE_DIR
    if (!manifest.dsh.profile.bundles.includes('@local/hive-timeline-isolation-probe')) manifest.dsh.profile.bundles.push('@local/hive-timeline-isolation-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-timeline-isolation-probe'), 'dir')

    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-timeline-isolation-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, TIMELINE_PROBE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockReady = await waitForFile(mockReadyFile, 10000)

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
      '        reportsEnabled: true',
      '        intervalMs: 60000',
      '        allowTodo: false',
      '        reminderIterations: 1',
      '- id: hive-timeline-isolation-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(workspace),
      '    controlToken: ' + JSON.stringify(controlToken),
      '- insert:',
      '    - id: llm-pi-ai-tl-probe-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "tl-probe-mock"',
      '        displayName: "Timeline Probe Mock"',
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

    const hostLog = path.join(rawDir, 'host.log')
    fs.writeFileSync(hostLog, '')
    host = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], {
      cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'],
    })
    host.stdout.on('data', c => fs.appendFileSync(hostLog, c))
    host.stderr.on('data', c => fs.appendFileSync(hostLog, c))

    const control = await waitForFile(path.join(stateDir, 'control.json'), 30000)
    const status0 = await api(control, 'GET', '/status')
    console.log('HOST READY:', JSON.stringify({ dshVersion, timelineVersion, nodeVersion, pid: status0.pid, services: status0.services }))

    // 1. Create all 4 sessions simultaneously on the SAME live DSH Host
    const ordS = await api(control, 'POST', '/session', { mode: 'ordinary' })
    const pubS = await api(control, 'POST', '/session', { mode: 'public-only' })
    const claimS = await api(control, 'POST', '/session', { mode: 'installation-claim' })
    const histS = await api(control, 'POST', '/session', { mode: 'ordinary' })

    // Seed a real Timeline tree via public import RPC on pubS & claimS so we can test state context + priority notices + history
    const pubSeed = await api(control, 'POST', '/import-tree', { sessionId: pubS.sessionId, title: 'Public-only seeded', taskId: 't1', taskTitle: 'Seeded task' })
    const claimSeed = await api(control, 'POST', '/import-tree', { sessionId: claimS.sessionId, title: 'Claim seeded', taskId: 't1', taskTitle: 'Seeded task' })

    // --- ORDINARY SESSION (control) ---
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_CREATE] [CALL_TIMELINE_TREE] [CALL_TIMELINE_TASKS] create plan' })
    const ordInsp1 = await api(control, 'GET', '/inspect/' + ordS.sessionId)
    const ordTreeId = ordInsp1.timeline.fromService.activeTreeId
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_TODO] [CALL_TODO_WRITE] try todo' })
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_MAINT] plain step for reminder' })
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_MAINT2] second step for reminder' })
    const ordPrio = await runPriorityTest(control, ordS.sessionId, ordTreeId, 't1', 'ORD_PRIO')
    const ordInsp = await api(control, 'GET', '/inspect/' + ordS.sessionId)

    // --- MANAGED A: PUBLIC-ONLY (systemPrompt + tools only, NO timeline/installation) ---
    await api(control, 'POST', '/prompt', { sessionId: pubS.sessionId, text: '[MARKER:PUB_T1] plain step 1' })
    await api(control, 'POST', '/prompt', { sessionId: pubS.sessionId, text: '[MARKER:PUB_T2] plain step 2' })
    await api(control, 'POST', '/prompt', { sessionId: pubS.sessionId, text: '[MARKER:PUB_TODO] [CALL_TODO_WRITE] try todo' })
    const pubDirectTool = await api(control, 'POST', '/direct-tool-check', { sessionId: pubS.sessionId, toolName: 'timeline_tree', args: { action: 'start', title: 'Should block' } })
    const pubPrio = await runPriorityTest(control, pubS.sessionId, pubSeed.result.tree, 't1', 'PUB_PRIO')
    const pubInsp = await api(control, 'GET', '/inspect/' + pubS.sessionId)

    // --- MANAGED B: WITH SCOPED timeline/installation CLAIM ---
    await api(control, 'POST', '/prompt', { sessionId: claimS.sessionId, text: '[MARKER:CLM_T1] plain step 1' })
    await api(control, 'POST', '/prompt', { sessionId: claimS.sessionId, text: '[MARKER:CLM_T2] plain step 2' })
    await api(control, 'POST', '/prompt', { sessionId: claimS.sessionId, text: '[MARKER:CLM_TODO] [CALL_TODO_WRITE] try todo' })
    const claimDirectTool = await api(control, 'POST', '/direct-tool-check', { sessionId: claimS.sessionId, toolName: 'timeline_tree', args: { action: 'start', title: 'Should block' } })
    const claimPrio = await runPriorityTest(control, claimS.sessionId, claimSeed.result.tree, 't1', 'CLM_PRIO')
    const claimInsp = await api(control, 'GET', '/inspect/' + claimS.sessionId)

    // --- HISTORICAL SESSION TRANSITION (ordinary -> installation-claim on SAME live session) ---
    await api(control, 'POST', '/prompt', { sessionId: histS.sessionId, text: '[MARKER:HST_BEFORE] [CALL_TIMELINE_TREE] [CALL_TIMELINE_TASKS] create plan' })
    const histBeforeInsp = await api(control, 'GET', '/inspect/' + histS.sessionId)
    const histTreeId = histBeforeInsp.timeline.fromService.activeTreeId
    const histIso = await api(control, 'POST', '/isolate', { sessionId: histS.sessionId, mode: 'installation-claim' })
    await api(control, 'POST', '/prompt', { sessionId: histS.sessionId, text: '[MARKER:HST_AFTER1] plain after isolation' })
    await api(control, 'POST', '/prompt', { sessionId: histS.sessionId, text: '[MARKER:HST_AFTER2] plain after isolation 2' })
    await api(control, 'POST', '/prompt', { sessionId: histS.sessionId, text: '[MARKER:HST_AFTER_TODO] [CALL_TODO_WRITE] try todo after isolation' })
    const histDirectTool = await api(control, 'POST', '/direct-tool-check', { sessionId: histS.sessionId, toolName: 'timeline_tree', args: { action: 'start', title: 'Should block' } })
    const histPrio = await runPriorityTest(control, histS.sessionId, histTreeId, 't1', 'HST_PRIO')
    const histAfterInsp = await api(control, 'GET', '/inspect/' + histS.sessionId)

    // Re-check ordinary session AFTER all managed isolations are active on the same host.
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_POST_ISO] confirm ordinary session unaffected' })
    await api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_POST_TODO] [CALL_TODO_WRITE] confirm todo still masked' })

    // --- T05: REAL >=60s TIMED REPORT CYCLE (concurrent on the SAME live DSH Host) ---
    const preTimer = {
      ordinary: await api(control, 'GET', '/inspect/' + ordS.sessionId),
      managedPublicOnly: await api(control, 'GET', '/inspect/' + pubS.sessionId),
      managedInstallationClaim: await api(control, 'GET', '/inspect/' + claimS.sessionId),
      managedHistorical: await api(control, 'GET', '/inspect/' + histS.sessionId),
    }
    const timerWindowStart = Date.now()
    const timerWindowStartIso = new Date(timerWindowStart).toISOString()
    console.log('TIMER PHASE START:', timerWindowStartIso, '(holding all 4 sessions concurrently for 68s past 60s intervalMs)')
    await Promise.all([
      api(control, 'POST', '/prompt', { sessionId: ordS.sessionId, text: '[MARKER:ORD_RPT] [PROBE_HOLD_TIMER] trigger real 60s report cycle', waitIdle: false, timeoutMs: 120000 }),
      api(control, 'POST', '/prompt', { sessionId: pubS.sessionId, text: '[MARKER:PUB_RPT] [PROBE_HOLD_TIMER] check timed report leak', waitIdle: false, timeoutMs: 120000 }),
      api(control, 'POST', '/prompt', { sessionId: claimS.sessionId, text: '[MARKER:CLM_RPT] [PROBE_HOLD_TIMER] verify timed report suppressed', waitIdle: false, timeoutMs: 120000 }),
      api(control, 'POST', '/prompt', { sessionId: histS.sessionId, text: '[MARKER:HST_RPT] [PROBE_HOLD_TIMER] verify historical timed report suppressed', waitIdle: false, timeoutMs: 120000 }),
    ])
    const timerIdles = await Promise.all([
      api(control, 'POST', '/wait-idle', { sessionId: ordS.sessionId, timeoutMs: 120000 }),
      api(control, 'POST', '/wait-idle', { sessionId: pubS.sessionId, timeoutMs: 120000 }),
      api(control, 'POST', '/wait-idle', { sessionId: claimS.sessionId, timeoutMs: 120000 }),
      api(control, 'POST', '/wait-idle', { sessionId: histS.sessionId, timeoutMs: 120000 }),
    ])
    await sleep(1500)
    const timerWindowEnd = Date.now()
    const timerWindowEndIso = new Date(timerWindowEnd).toISOString()
    console.log('TIMER PHASE END:', timerWindowEndIso, 'elapsedMs=', timerWindowEnd - timerWindowStart, 'idles=', JSON.stringify(timerIdles))
    const postTimer = {
      ordinary: await api(control, 'GET', '/inspect/' + ordS.sessionId),
      managedPublicOnly: await api(control, 'GET', '/inspect/' + pubS.sessionId),
      managedInstallationClaim: await api(control, 'GET', '/inspect/' + claimS.sessionId),
      managedHistorical: await api(control, 'GET', '/inspect/' + histS.sessionId),
    }

    // Parse raw LLM wire requests
    const reqs = readMockLog(mockLog)
    const ordReqs = reqsForMarker(reqs, 'ORD_')
    const ordPostReqs = reqsForMarker(reqs, 'ORD_POST_')
    const pubReqs = reqsForMarker(reqs, 'PUB_')
    const claimReqs = reqsForMarker(reqs, 'CLM_')
    const histBeforeReqs = reqsForMarker(reqs, 'HST_BEFORE')
    const histAfterReqs = reqsForMarker(reqs, 'HST_AFTER').concat(reqsForMarker(reqs, 'HST_PRIO'))
    const histLastAfterUsers = userTextsAfterMarker(histAfterReqs.at(-1), 'HST_AFTER1')
    const histBeforeSys = histBeforeReqs[0]?.systemText ?? ''
    const histAfterSysAdded = (histAfterReqs[0]?.systemText ?? '').startsWith(histBeforeSys)
      ? (histAfterReqs[0]?.systemText ?? '').slice(histBeforeSys.length)
      : (histAfterReqs[0]?.systemText ?? '')

    const summarizeTimedSide = (pre, post, markerPrefix) => {
      const preReports = pre.timeline.fromService?.reports ?? []
      const postReports = post.timeline.fromService?.reports ?? []
      const preIds = new Set(preReports.map(r => r.id))
      const newReports = postReports.filter(r => !preIds.has(r.id))
      const preEventCount = pre.timelineReportEvents?.length ?? pre.signals.timelineReportEvents?.length ?? 0
      const postReportEvents = post.timelineReportEvents ?? post.signals.timelineReportEvents ?? []
      const newReportEvents = postReportEvents.slice(preEventCount)
      const preReqCount = pre.timelineReportRequests?.length ?? pre.signals.timelineReportRequests?.length ?? 0
      const newReportRequests = (post.timelineReportRequests ?? post.signals.timelineReportRequests ?? []).slice(preReqCount)
      const preFailCount = pre.timelineReportFailures?.length ?? pre.signals.timelineReportFailures?.length ?? 0
      const newReportFailures = (post.timelineReportFailures ?? post.signals.timelineReportFailures ?? []).slice(preFailCount)
      const wireReportRequests = reqsForMarker(reqs, markerPrefix).filter(r => r.isTimelineReportRequest === true)
      const preToolCount = pre.timeline.fromService?.toolCount ?? 0
      const postToolCount = post.timeline.fromService?.toolCount ?? 0
      const preHoldLen = pre.holdEvents?.length ?? 0
      const timerHoldEvents = (post.holdEvents ?? []).slice(preHoldLen)
      const longStart = timerHoldEvents.find(e => e.phase === 'start' && e.ms >= 60000)
      const longEnd = timerHoldEvents.find(e => e.phase === 'end' && e.ms >= 60000)
      const holdDurationMs = longStart && longEnd ? Date.parse(longEnd.at) - Date.parse(longStart.at) : null
      const firstReport = newReports[0] ?? newReportEvents[0] ?? null
      const firstCreatedAt = firstReport?.createdAt ?? null
      const sessionCreatedAt = post.header?.createdAt ?? null
      const hadReportEligibleActivity = postToolCount > preToolCount && holdDurationMs !== null && holdDurationMs >= 60000
      return {
        sessionId: post.sessionId,
        preToolCount,
        postToolCount,
        toolDelta: postToolCount - preToolCount,
        holdDurationMs,
        timerHoldEvents,
        hadReportEligibleActivity,
        preReportCount: preReports.length,
        postReportCount: postReports.length,
        newReports,
        newReportEvents,
        reportTriggered: newReports.length > 0 || newReportRequests.length > 0 || newReportFailures.length > 0 || wireReportRequests.length > 0,
        reportPersisted: newReports.length > 0,
        reportSource: firstReport?.source ?? null,
        reportRequestCount: newReportRequests.length,
        reportFailureCount: newReportFailures.length,
        newReportFailures,
        reportError: post.timeline.fromService?.reportError ?? null,
        wireReportRequestCount: wireReportRequests.length,
        wireReportRequests: wireReportRequests.map(r => ({ seq: r.seq, time: r.time, marker: r.marker, kind: r.reportPromptKind, preview: r.reportPromptPreview })),
        firstReportCreatedAt: firstCreatedAt,
        firstReportCreatedAtIso: firstCreatedAt ? new Date(firstCreatedAt).toISOString() : null,
        elapsedFromSessionCreatedMs: firstCreatedAt && sessionCreatedAt ? firstCreatedAt - sessionCreatedAt : null,
        elapsedFromWindowStartMs: firstCreatedAt ? firstCreatedAt - timerWindowStart : null,
        elapsedFromHoldStartMs: firstCreatedAt && longStart ? firstCreatedAt - Date.parse(longStart.at) : null,
        ownership: post.ownership,
      }
    }

    const timedOrd = summarizeTimedSide(preTimer.ordinary, postTimer.ordinary, 'ORD_RPT')
    const timedPub = summarizeTimedSide(preTimer.managedPublicOnly, postTimer.managedPublicOnly, 'PUB_RPT')
    const timedClaim = summarizeTimedSide(preTimer.managedInstallationClaim, postTimer.managedInstallationClaim, 'CLM_RPT')
    const timedHistBase = summarizeTimedSide(preTimer.managedHistorical, postTimer.managedHistorical, 'HST_RPT')
    const timedHist = {
      ...timedHistBase,
      hadReportEligibleActivityAfter: timedHistBase.hadReportEligibleActivity,
      reportTriggeredAfter: timedHistBase.reportTriggered,
      reportPersistedAfter: timedHistBase.reportPersisted,
      reportRequestCountAfter: timedHistBase.reportRequestCount,
      reportFailureCountAfter: timedHistBase.reportFailureCount,
      wireReportRequestCountAfter: timedHistBase.wireReportRequestCount,
    }

    const observations = {
      stationVersion,
      hostVersion: dshVersion,
      timelineVersion,
      nodeVersion,
      sessionMeta: { ordS, pubS, claimS, histS, histIso },
      ordinary: {
        hasPlanningPrompt: ordReqs.some(hasPlanningText),
        hasStateContext: hasStateText(ordReqs),
        hasMaintenanceReminder: hasMaintenanceText(ordReqs),
        visibleTimelineTools: visibleTimelineTools(ordReqs[0]),
        treeCreated: ordInsp.timeline.fromService?.treeCount === 1,
        todoWriteBlockedByTimeline: ordInsp.todoCalls.length === 0 && ordInsp.toolResults.some(r => r.name === 'todo_write' && r.isError),
        priorityNoticeInjected: hasPriorityNoticeInWire(reqsForMarker(reqs, 'ORD_PRIO')) || ordInsp.signals.priorityNotices.length > 0,
        priorityNoticeInWire: hasPriorityNoticeInWire(reqsForMarker(reqs, 'ORD_PRIO')),
        priorityNoticeInSession: ordInsp.signals.priorityNotices.length,
        priorityEventStatusBefore: ordPrio.editRes.statusBefore,
        postIsolationOrdinaryIntact:
          ordPostReqs.some(hasPlanningText) &&
          visibleTimelineTools(ordPostReqs[0]).length === TIMELINE_TOOLS.length &&
          hasStateText(ordPostReqs) &&
          hasMaintenanceText(ordPostReqs) &&
          !(ordPostReqs[0]?.tools ?? []).includes('todo_write'),
        historyReadable: ordInsp.timeline.fromService?.treeCount === 1 && ordInsp.timeline.fromProjection?.treeCount === 1,
        ownership: ordInsp.ownership,
      },
      managedPublicOnly: {
        hasPlanningPrompt: pubReqs.some(hasPlanningText),
        hasStateContext: hasStateText(pubReqs),
        hasMaintenanceReminder: hasMaintenanceText(pubReqs),
        visibleTimelineTools: visibleTimelineTools(pubReqs[0]),
        todoWriteVisible: (pubReqs[0]?.tools ?? []).includes('todo_write'),
        timelineToolCallBlocked: Boolean(pubDirectTool.isError) && JSON.stringify(pubDirectTool).includes('Managed Hive session disables duplicate Timeline'),
        directToolCheck: pubDirectTool,
        todoWriteBlockedByTimeline: pubInsp.todoCalls.length === 0 && pubInsp.toolResults.some(r => r.name === 'todo_write' && r.isError && String(r.contentPreview).includes('Timeline replaces Todo')),
        todoCallsCount: pubInsp.todoCalls.length,
        priorityNoticeInjected: hasPriorityNoticeInWire(reqsForMarker(reqs, 'PUB_PRIO')) || pubInsp.signals.priorityNotices.length > 0,
        priorityNoticeInWire: hasPriorityNoticeInWire(reqsForMarker(reqs, 'PUB_PRIO')),
        priorityNoticeInSession: pubInsp.signals.priorityNotices.length,
        priorityEventStatusBefore: pubPrio.editRes.statusBefore,
        historyReadable: pubInsp.timeline.fromService?.treeCount === 1 && pubInsp.timeline.fromProjection?.treeCount === 1,
        ownership: pubInsp.ownership,
      },
      managedInstallationClaim: {
        hasPlanningPrompt: claimReqs.some(hasPlanningText),
        hasStateContext: hasStateText(claimReqs),
        hasMaintenanceReminder: hasMaintenanceText(claimReqs),
        visibleTimelineTools: visibleTimelineTools(claimReqs[0]),
        todoWriteVisible: (claimReqs[0]?.tools ?? []).includes('todo_write'),
        timelineToolCallBlocked: Boolean(claimDirectTool.isError) && JSON.stringify(claimDirectTool).includes('Managed Hive session disables duplicate Timeline'),
        directToolCheck: claimDirectTool,
        todoWriteBlockedByTimeline: claimInsp.todoCalls.length === 0 && claimInsp.toolResults.some(r => r.name === 'todo_write' && r.isError && String(r.contentPreview).includes('Timeline replaces Todo')),
        todoCallsCount: claimInsp.todoCalls.length,
        priorityNoticeInjected: hasPriorityNoticeInWire(reqsForMarker(reqs, 'CLM_PRIO')) || claimInsp.signals.priorityNotices.length > 0,
        priorityNoticeInWire: hasPriorityNoticeInWire(reqsForMarker(reqs, 'CLM_PRIO')),
        priorityNoticeInSession: claimInsp.signals.priorityNotices.length,
        priorityEventStatusBefore: claimPrio.editRes.statusBefore,
        historyReadable: claimInsp.timeline.fromService?.treeCount === 1 && claimInsp.timeline.fromProjection?.treeCount === 1,
        ownership: claimInsp.ownership,
      },
      managedHistorical: {
        beforeHadPlanningPrompt: histBeforeReqs.some(hasPlanningText),
        beforeTreeCreated: histBeforeInsp.timeline.fromService?.treeCount === 1,
        afterPlanningWithdrawn: hasPlanningWithdrawal(histAfterReqs),
        afterPlanningNoticeText: (histAfterReqs.at(-1)?.userTexts ?? []).find(t => t.includes('timeline:planning') && /no longer apply|withdraw|retired|supersed/i.test(t)) ?? null,
        afterHasPlanningPrompt: histAfterSysAdded.includes('Task planning with Timeline'),
        afterRetainedHistoricalSystemPrefix: histBeforeReqs[0]?.systemText === histAfterReqs[0]?.systemText,
        afterHasStateContext: histLastAfterUsers.some(t => t.includes('Current Timeline plan (turn-start state')),
        afterHasMaintenanceReminder: histLastAfterUsers.some(t => t.includes('Task progress checkpoint:')),
        afterVisibleTimelineTools: visibleTimelineTools(histAfterReqs[0]),
        afterTodoWriteVisible: (histAfterReqs[0]?.tools ?? []).includes('todo_write'),
        afterTodoCallsCount: histAfterInsp.todoCalls.length,
        afterTimelineToolCallBlocked: Boolean(histDirectTool.isError) && JSON.stringify(histDirectTool).includes('Managed Hive session disables duplicate Timeline'),
        afterDirectToolCheck: histDirectTool,
        afterPriorityNoticeInjected: histLastAfterUsers.some(t => t.includes('Timeline priority update: P0 changed')) || histAfterInsp.signals.priorityNotices.length > 0,
        afterPriorityNoticeInWire: histLastAfterUsers.some(t => t.includes('Timeline priority update: P0 changed')),
        afterPriorityNoticeInSession: histAfterInsp.signals.priorityNotices.length,
        afterPriorityEventStatusBefore: histPrio.editRes.statusBefore,
        historyReadableAfter: histAfterInsp.timeline.fromService?.treeCount === 1 && histAfterInsp.timeline.fromProjection?.treeCount === 1,
        ownershipAfter: histAfterInsp.ownership,
      },
      timedReport: {
        window: {
          startIso: timerWindowStartIso,
          endIso: timerWindowEndIso,
          elapsedMs: timerWindowEnd - timerWindowStart,
          configuredIntervalMs: 60000,
          warmHoldMs: 300,
          holdMs: 68000,
          waitIdles: timerIdles,
        },
        ordinary: timedOrd,
        managedPublicOnly: timedPub,
        managedInstallationClaim: timedClaim,
        managedHistorical: timedHist,
      },
    }

    const evaluation = evaluateTimelineIsolation(observations)
    const summary = { at: new Date().toISOString(), temp, observations, evaluation }
    fs.writeFileSync(path.join(args.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'inspections.json'), JSON.stringify({ ordInsp, pubInsp, claimInsp, histBeforeInsp, histAfterInsp, preTimer, postTimer }, null, 2) + '\n')

    console.log('=== OBSERVATIONS ===')
    console.log(JSON.stringify(observations, null, 2))
    console.log('=== EVALUATION ===')
    console.log('VERDICT:', evaluation.verdict)
    console.log('PUBLIC_ONLY_TIMED_REPORT_LEAK:', evaluation.publicOnlyTimedReportLeak)
    for (const c of evaluation.checks) console.log((c.pass ? 'PASS' : 'FAIL'), c.id, c.description)
    process.exitCode = evaluation.verdict === 'not-proven' ? 1 : 0
  } finally {
    if (host && host.exitCode === null) { host.kill('SIGTERM'); await sleep(400); if (host.exitCode === null) host.kill('SIGKILL') }
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(200); if (mock.exitCode === null) mock.kill('SIGKILL') }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch(err => { console.error(err); process.exit(1) })
