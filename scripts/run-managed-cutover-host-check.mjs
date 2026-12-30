#!/usr/bin/env node
// Ghost Hive #276 real Host check using the unmodified #275 observer.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { TIMELINE_TOOLS } from './lib/timeline-isolation-eval.mjs'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROBE_DIR = path.join(REPO, 'scripts/hive-timeline-isolation-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const TIMELINE_PKG = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-timeline/package.json')
const PROFILE = 'hive-cutover-probe'
const EVIDENCE = path.join(REPO, 'docs/evidence/276-managed-cutover.json')
const ISSUE_NUMBERS = [12, 13]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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

function hasPlanningText(req) {
  return typeof req?.systemText === 'string' && req.systemText.includes('Task planning with Timeline')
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

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const kill = setTimeout(() => child.kill('SIGKILL'), 1000)
  try { await exited } finally { clearTimeout(kill) }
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
  const temp = fs.mkdtempSync('/tmp/ghost-hive-cutover-')
  const rawDir = path.join(temp, 'raw')
  fs.mkdirSync(rawDir)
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

  const fixtureDir = path.join(temp, 'fixture')
  fs.mkdirSync(fixtureDir)
  fs.copyFileSync(path.join(REPO, 'scripts/fixtures/hive-cutover-host.mjs'), path.join(fixtureDir, 'index.mjs'))
  fs.writeFileSync(path.join(fixtureDir, 'package.json'), JSON.stringify({ name: '@local/hive-cutover-fixture', version: '1.0.0', exports: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  fs.writeFileSync(path.join(fixtureDir, 'cordis.patch.yml'), '- insert:\n    - id: hive-cutover-fixture\n      name: "@local/hive-cutover-fixture"\n      config: {}\n')
  const hiveControlPath = path.join(temp, 'hive-control.json')
  let mock = null
  let host = null
  const evidence = { passed: false, baseline: null }
  try {
    evidence.baseline = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: REPO })).stdout.trim()
    const dshVersion = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8')).version
    const timelineVersion = JSON.parse(fs.readFileSync(TIMELINE_PKG, 'utf8')).version
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const stationPlist = path.resolve(RESOURCES, '../Info.plist')
    const stationVersion = fs.existsSync(stationPlist)
      ? (await execChecked('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', stationPlist], { env: hostEnv })).stdout.trim() || null
      : null
    const scopeVersion = JSON.parse(fs.readFileSync(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-scope/package.json'), 'utf8')).version
    evidence.versions = { stationVersion, dshVersion, timelineVersion, scopeVersion, nodeVersion }

    const binDir = path.join(temp, 'bin')
    fs.mkdirSync(binDir)
    fs.writeFileSync(path.join(binDir, 'gh'), ['#!/usr/bin/env node', 'const args = process.argv.slice(2)', "if (args[0] === 'api' && args.includes('user')) console.log('fixture')", "else if (args[0] === 'issue' && args[1] === 'view' && ['12', '13'].includes(args[2])) {", "  const n = Number(args[2])", "  console.log(JSON.stringify({ number: n, title: 'Cutover issue ' + n, state: 'OPEN', labels: [], body: '## 验收标准\\n- [ ] Verify the local fixture.', comments: [], url: 'https://github.com/acme/repo/issues/' + n, updatedAt: '2026-12-20T10:00:00Z', author: { login: 'fixture' } }))", "} else { console.error('Unexpected fixture gh action: ' + args.join(' ')); process.exitCode = 2 }", ''].join('\n'), { mode: 0o700 })
    hostEnv.PATH = binDir + ':' + hostEnv.PATH
    hostEnv.NODE_OPTIONS = '--import=' + pathToFileURL(path.join(REPO, 'scripts/h217-resolve-hooks.mjs')).href
    hostEnv.GIT_TERMINAL_PROMPT = '0'
    hostEnv.GIT_ALLOW_PROTOCOL = 'file'
    hostEnv.GIT_CONFIG_NOSYSTEM = '1'
    hostEnv.GIT_CONFIG_GLOBAL = '/dev/null'
    for (const args of [
      ['init', '-b', 'dev'],
      ['-c', 'user.name=Hive Fixture', '-c', 'user.email=hive@example.test', 'commit', '--allow-empty', '-m', 'fixture'],
      ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'],
      ['update-ref', 'refs/remotes/origin/dev', 'HEAD'],
    ]) {
      await execFileAsync('git', args, { cwd: workspace, env: hostEnv })
    }
    fs.writeFileSync(path.join(workspace, '.ghswitch'), 'fixture\n')
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-timeline-isolation-probe'] = 'file:' + PROBE_DIR
    if (!manifest.dsh.profile.bundles.includes('@local/hive-timeline-isolation-probe')) manifest.dsh.profile.bundles.push('@local/hive-timeline-isolation-probe')
    for (const [name, dir] of [['dsh-ghost-hive', path.join(REPO, 'plugin/dsh-ghost-hive')], ['hive-cutover-fixture', fixtureDir]]) {
      manifest.dependencies['@local/' + name] = 'file:' + dir
      manifest.dsh.profile.bundles.push('@local/' + name)
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-timeline-isolation-probe'), 'dir')

    fs.symlinkSync(path.join(REPO, 'plugin/dsh-ghost-hive'), path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(fixtureDir, path.join(profileDir, 'node_modules/@local/hive-cutover-fixture'), 'dir')
    // Extend the mock in the temporary directory. The #275 fixture stays intact.
    const mockSource = fs.readFileSync(path.join(REPO, 'scripts/mock-timeline-isolation-llm.mjs'), 'utf8')
    const mockAnchor = '  const reportInfo = classifyReportRequest(messages)'
    const logAnchor = '      lastRole: messages.at(-1)?.role ?? null,'
    assert.ok(mockSource.includes(mockAnchor))
    assert.ok(mockSource.includes(logAnchor))
    const mockPath = path.join(temp, 'mock.mjs')
    fs.writeFileSync(mockPath, mockSource.replace(mockAnchor, () => [
      "  const current = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1)",
      "  if (lastMsg?.role === 'user' && extractToolNames(body).includes('hive_lifecycle') && current.some(message => textOf(message.content).split('\\n').some(line => line.trim() === '继续 Hive 调度'))) return { kind: 'tool_call', name: 'hive_lifecycle', args: { action: 'resume' }, callId: 'call_resume_' + requestSeq }",
      "  const takeover = lastMsg?.role === 'user' && extractToolNames(body).includes('hive_takeover_issue') && current.map(message => textOf(message.content).trim().match(new RegExp('^接管 (acme/repo#[0-9]+)(?: 并开工)?。?$', 'm'))).find(Boolean)",
      "  if (takeover) return { kind: 'tool_call', name: 'hive_takeover_issue', args: { reference: takeover[1], worktreeMode: 'no-worktree', workKind: 'verification' }, callId: 'call_takeover_' + requestSeq }",
      mockAnchor,
    ].join('\n')).replace(logAnchor, () => [
      logAnchor,
      "      dispatchUserTexts: messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1).filter(message => message.role === 'user').map(message => textOf(message.content)).filter(text => text.includes('[HIVE-DISPATCH issue=')),",
    ].join('\n')))
    mock = spawn(NODE, [mockPath, '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, TIMELINE_PROBE_MOCK_KEY: mockKey }, stdio: ['ignore', 'ignore', 'inherit'],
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
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(path.join(temp, 'hive-state')),
      '- id: hive-cutover-fixture',
      '  config:',
      '    root: ' + JSON.stringify(REPO),
      '    workspace: ' + JSON.stringify(fs.realpathSync(workspace)),
      '    controlPath: ' + JSON.stringify(hiveControlPath),
      '    token: ' + JSON.stringify(controlToken),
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

    const fixture = await waitForFile(hiveControlPath, 30000)
    const ordinary = (await api(control, 'POST', '/session', { mode: 'ordinary' })).sessionId
    const { sessionId: historical, workspaceId } = await api(fixture, 'POST', '/historical-session')
    const prompt = (sessionId, text, extra = {}) => api(control, 'POST', '/prompt', { sessionId, text, ...extra })
    const inspectSession = sessionId => api(control, 'GET', '/inspect/' + sessionId)
    const direct = (sessionId, toolName, args) => api(control, 'POST', '/direct-tool-check', { sessionId, toolName, args })
    for (const [sessionId, marker] of [[ordinary, 'ORD_BEFORE'], [historical, 'HIST_BEFORE']]) {
      await prompt(sessionId, '[MARKER:' + marker + '] [CALL_TIMELINE_TREE] [CALL_TIMELINE_TASKS] create historical plan')
    }
    const before = await inspectSession(historical)
    const oldTree = before.timeline.fromService.activeTreeId
    assert.ok(oldTree)
    const oldTasks = before.timeline.fromService.trees.find(tree => tree.id === oldTree)?.tasks
    assert.ok(oldTasks?.some(task => task.id === 't1'), 'ordinary history must include a real task before cutover')
    const setup = await api(fixture, 'POST', '/setup', { sessionId: historical, workspaceId })
    assert.ok(setup.spaceId)
    await prompt(historical, '[MARKER:HIST_SCOPED] verify managed issue planning')
    const after = await inspectSession(historical)
    const ord = await inspectSession(ordinary)
    assert.ok(after.ownership.some(item => item.isAgentScope))
    assert.ok(ord.ownership.every(item => item.isGlobal && !item.isAgentScope))
    assert.equal(after.timeline.fromService.activeTreeId, oldTree)
    assert.deepEqual(after.timeline.fromService.trees, before.timeline.fromService.trees)
    assert.deepEqual(after.timeline.fromProjection.trees, before.timeline.fromProjection.trees)
    const blocked = await direct(historical, 'timeline_tree', { action: 'start', title: 'Must not exist' })
    assert.equal(blocked.isError, true)
    const read = await direct(ordinary, 'timeline_read', { tree: ord.timeline.fromService.activeTreeId })
    assert.equal(read.isError, false)
    evidence.history = { preserved: true, tasks: oldTasks.length, managedDirectToolDenied: true, ordinaryDirectReadAllowed: true }
    console.log('PASS isolated ownership, historical tree retained, managed direct tool denied', JSON.stringify({ ordinaryReadAllowed: !read.isError }))
    await prompt(historical, '接管 acme/repo#12')
    const prior = await api(fixture, 'GET', '/state')
    await prompt(historical, '接管 acme/repo#12 并开工')
    await prompt(historical, '接管 acme/repo#13 并开工')
    const intake = await api(fixture, 'GET', '/state')
    const takeoverCalls = (await inspectSession(historical)).toolResults.filter(result => result.name === 'hive_takeover_issue')
    const old = prior.intakes.find(record => record.number === 12)
    const currentOld = intake.intakes.find(record => record.number === 12)
    evidence.takeover = { previous: prior.intakes.map(record => record.number), current: intake.intakes.map(record => ({ number: record.number, startRequested: record.startIntent?.requested === true })), oldIdentityRetained: Boolean(old && currentOld?.id === old.id), toolResults: takeoverCalls.map(result => ({ isError: result.isError })), prematureDeliveries: intake.executions.length }
    console.log('INTAKE', JSON.stringify(evidence.takeover))
    assert.deepEqual(evidence.takeover.previous, [12])
    assert.equal(old.startIntent?.requested, false)
    assert.deepEqual(evidence.takeover.current.sort((a, b) => a.number - b.number), ISSUE_NUMBERS.map(number => ({ number, startRequested: true })))
    assert.ok(evidence.takeover.oldIdentityRetained)
    assert.deepEqual(takeoverCalls.map(result => result.isError), [false, false, false])
    assert.equal(intake.executions.length, 0)
    const authorized = await api(fixture, 'POST', '/allow-start', { sessionId: historical })
    assert.equal(authorized.kind, 'success')
    assert.equal((await direct(historical, 'hive_tools', { group: 'lifecycle' })).isError, false)
    await prompt(historical, '继续 Hive 调度')
    const resume = (await inspectSession(historical)).toolResults.filter(result => result.name === 'hive_lifecycle')
    assert.equal(resume.length, 1, 'resume must run through the native lifecycle tool')
    assert.equal(resume[0].isError, false, JSON.stringify(resume[0].error))
    let dispatched
    const dispatchDeadline = Date.now() + 30000
    do {
      dispatched = await api(fixture, 'GET', '/state')
      if (ISSUE_NUMBERS.every(number => dispatched.executions.some(record => record.number === number && record.deliveries.some(delivery => delivery.eventId)))) break
      await sleep(250)
    } while (Date.now() < dispatchDeadline)
    const deliverySessions = new Set()
    const deliveryKeys = new Map()
    const deliveries = []
    for (const record of dispatched.executions) {
      for (const delivery of record.deliveries) {
        const native = await api(fixture, 'POST', '/native-delivery-count', { sessionId: delivery.sessionId, deliveryId: delivery.id })
        deliverySessions.add(delivery.sessionId)
        deliveryKeys.set(record.number, delivery.id)
        deliveries.push({ number: record.number, event: delivery.eventId, status: delivery.status, nativeCount: native.count })
      }
    }
    evidence.dispatch = { executions: dispatched.executions.map(record => ({ number: record.number, status: record.status })), deliveries, separateSessions: deliverySessions.size, previewReasons: dispatched.preview.skipped.map(item => ({ reason: item.reason, detail: item.reason === 'authorization-pending' ? item.detail : undefined })) }
    console.log('DISPATCH', JSON.stringify(evidence.dispatch))
    const ordTree = ord.timeline.fromService.activeTreeId
    await prompt(ordinary, '[MARKER:ORD_MAINTENANCE1] check ordinary reminders')
    await prompt(ordinary, '[MARKER:ORD_MAINTENANCE2] check ordinary reminders')
    await prompt(historical, '[MARKER:HIST_MAINTENANCE1] check managed reminders')
    await prompt(historical, '[MARKER:HIST_MAINTENANCE2] check managed reminders')
    await runPriorityTest(control, ordinary, ordTree, 't1', 'ORD_PRIORITY')
    await runPriorityTest(control, historical, oldTree, 't1', 'HIST_PRIORITY')
    const preTimer = await Promise.all([inspectSession(ordinary), inspectSession(historical)])
    const timerStart = Date.now()
    await Promise.all([[ordinary, 'ORD_TIMER'], [historical, 'HIST_TIMER']].map(([id, marker]) =>
      prompt(id, '[MARKER:' + marker + '] [PROBE_HOLD_TIMER] observe real timer', { waitIdle: false, timeoutMs: 120000 })))
    await Promise.all([ordinary, historical].map(sessionId => api(control, 'POST', '/wait-idle', { sessionId, timeoutMs: 120000 })))
    const postTimer = await Promise.all([inspectSession(ordinary), inspectSession(historical)])
    const settled = await api(fixture, 'GET', '/state')
    const finalDeliveries = settled.executions.flatMap(record => record.deliveries.map(delivery => ({ number: record.number, delivery })))
    evidence.dispatch.finalDeliveryCount = finalDeliveries.length
    assert.equal(finalDeliveries.length, ISSUE_NUMBERS.length)
    for (const { number, delivery } of finalDeliveries) {
      assert.equal(delivery.id, deliveryKeys.get(number))
      const native = await api(fixture, 'POST', '/native-delivery-count', { sessionId: delivery.sessionId, deliveryId: delivery.id })
      assert.equal(native.count, 1)
    }
    const requests = readMockLog(mockLog)
    for (const item of deliveries) {
      const wire = requests.filter(req => req.authOk && req.dispatchUserTexts.some(text =>
        text.includes(`[HIVE-DISPATCH issue=github.com/acme/repo#${item.number} `)
        && text.includes(` delivery=${deliveryKeys.get(item.number)} `)))
      item.modelRequests = wire.length
      item.firstTimelineTools = visibleTimelineTools(wire[0])
      item.firstPlanning = hasPlanningText(wire[0])
      item.firstState = hasStateText(wire.slice(0, 1))
      item.firstMaintenance = hasMaintenanceText(wire.slice(0, 1))
    }
    const facts = (prefix, historicalHistory = false) => {
      const turns = requests.filter(req => req.marker?.startsWith(prefix))
      const context = historicalHistory ? turns.map(req => ({ ...req, userTexts: req.userTexts.slice(req.userTexts.findIndex(text => text.includes('[MARKER:' + prefix))) })) : turns
      return { requests: turns.length, firstTimelineTools: visibleTimelineTools(turns[0]), timelineTools: [...new Set(turns.flatMap(visibleTimelineTools))], planning: turns.some(hasPlanningText), state: hasStateText(context), maintenance: hasMaintenanceText(context), priority: hasPriorityNoticeInWire(context), reports: turns.filter(req => req.isTimelineReportRequest).length }
    }
    const ordFacts = facts('ORD_')
    const histFacts = facts('HIST_SCOPED', true)
    const histFollowups = facts('HIST_MAINTENANCE', true)
    const histPriority = facts('HIST_PRIORITY', true)
    const planningWithdrawn = requests.filter(req => req.marker === 'HIST_SCOPED').some(req =>
      req.userTexts.some(text => text.includes('timeline:planning') && /no longer apply|withdraw|retired|supersed/i.test(text)))
    const timer = postTimer.map((post, i) => ({
      reports: post.timelineReportEvents.length - preTimer[i].timelineReportEvents.length,
      requests: post.timelineReportRequests.length - preTimer[i].timelineReportRequests.length,
      held: post.holdEvents.slice(preTimer[i].holdEvents.length).some(event => event.ms >= 60000 && event.phase === 'end'),
    }))
    evidence.timeline = { ordinary: ordFacts, managed: histFacts, planningWithdrawn, followups: histFollowups, priority: histPriority, timer, elapsedMs: Date.now() - timerStart, wireReports: [facts('ORD_TIMER').reports, facts('HIST_TIMER').reports] }
    console.log('OBSERVED', JSON.stringify(evidence.timeline))
    assert.ok(ordFacts.planning && ordFacts.state && ordFacts.maintenance && ordFacts.priority && ordFacts.timelineTools.length)
    assert.ok(histFacts.requests > 0 && histFollowups.requests > 0)
    assert.equal(histFacts.timelineTools.length, 0)
    assert.equal(histFollowups.timelineTools.length + histPriority.timelineTools.length, 0)
    assert.ok(planningWithdrawn)
    assert.equal(histFacts.state || histFacts.maintenance || histFollowups.maintenance || histFollowups.state || histPriority.priority, false)
    assert.ok(timer[0].held && timer[1].held && timer[0].reports > 0 && timer[0].requests > 0)
    assert.equal(timer[1].reports + timer[1].requests + facts('HIST_TIMER').reports, 0)
    assert.deepEqual(evidence.dispatch.executions.map(record => record.number).sort((a, b) => a - b), ISSUE_NUMBERS)
    assert.deepEqual(deliveries.map(delivery => delivery.number).sort((a, b) => a - b), ISSUE_NUMBERS)
    assert.equal(deliverySessions.size, ISSUE_NUMBERS.length)
    for (const item of deliveries) {
      assert.equal(item.event, `formal-dispatch:github.com/acme/repo#${item.number}:start:1`)
      assert.ok(['accepted', 'observed'].includes(item.status))
      assert.equal(item.nativeCount, 1)
      assert.equal(item.modelRequests, 1)
      assert.deepEqual(item.firstTimelineTools, [])
      assert.equal(item.firstPlanning || item.firstState || item.firstMaintenance, false)
    }
    evidence.passed = true
    console.log('PASS both formal dispatches and scoped Timeline positive controls')
  } catch (error) {
    evidence.failure = error instanceof assert.AssertionError ? 'assertion' : 'host-or-fixture'
    const hostLog = path.join(rawDir, 'host.log')
    if (process.env.HIVE_CUTOVER_DEBUG === '1' && fs.existsSync(hostLog)) console.error(fs.readFileSync(hostLog, 'utf8').split('\n').slice(-24).join('\n'))
    throw error
  } finally {
    await Promise.all([host, mock].map(stopChild))
    fs.rmSync(temp, { recursive: true, force: true })
    evidence.cleanup = { tempRemoved: !fs.existsSync(temp), ownedProcessesExited: [host, mock].every(child => !child || child.exitCode !== null || child.signalCode !== null), pageClientsUsed: 0 }
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true })
    fs.writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
    console.log('CLEANUP', JSON.stringify(evidence.cleanup))
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
