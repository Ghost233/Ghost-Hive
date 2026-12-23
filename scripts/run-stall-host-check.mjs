#!/usr/bin/env node
// T51 isolated Host check: a real DSH Host, native sessions and the registered
// hive_confirm_stall_stop tool. Repeated rounds are clearly-labelled fixture
// deliveries appended to the real execution record; the stall decision,
// correction delivery, owner verification and stop gate are production code.
// GitHub is never contacted and no Chrome instance is used.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openReviewStore } from '../plugin/dsh-ghost-hive/lib/review-store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-dispatch-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-dispatch-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 22
const ISSUE_TITLE = 'Stall correction and review isolation'
const SHORT_REF = OWNER + '/' + REPO_NAME + '#' + ISSUE_NUMBER
const ISSUE_KEY = 'github.com/' + SHORT_REF
const CONFIRM_TEXT = '确认 ' + SHORT_REF + ' 的停滞并停止自动推进'
const DISCUSSION_TEXT = '我们讨论一下 ' + SHORT_REF + ' 的停滞，先不要停止。'
const SLEEP = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/stall-host'), keepTemp: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') result.out = path.resolve(argv[++index])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 250) {
  const start = Date.now()
  let lastError = null
  while (Date.now() - start < timeoutMs) {
    try { const value = await fn(); if (value) return value } catch (error) { lastError = error }
    await SLEEP(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function waitForFile(file, timeoutMs, label) {
  return waitUntil(label, async () => {
    if (!fs.existsSync(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }, timeoutMs, 120)
}

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(180_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 1200)); error.body = parsed; throw error }
  return parsed
}

async function execChecked(file, args, options) {
  try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options }); return { stdout, stderr, code: 0 } }
  catch (error) { return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 } }
}

async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }

async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# stall fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'])
  return fs.realpathSync(checkout)
}

async function startHost({ workspace, overlayPath, hostEnv, rawDir, controlPath }) {
  const logPath = path.join(rawDir, 'host.log')
  fs.writeFileSync(logPath, '')
  fs.rmSync(controlPath, { force: true })
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  const control = await waitUntil('host startup', async () => {
    if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout + '\n' + stderr)
    if (!fs.existsSync(controlPath)) return null
    try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null }
  }, 45_000, 200)
  return { child, exit, getExit: () => exitInfo, control, logPath }
}

async function stopHost(host) {
  if (host.getExit() !== null) return host.getExit()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, SLEEP(10_000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); return host.exit }
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-stall-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-stall-host-' + runId
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  const check = (id, description, expected, actual, pass) => {
    checks.push({ id, description, expected, actual, pass: Boolean(pass) })
    process.stdout.write((pass ? '✔ ' : '✖ ') + id + ' ' + description + '\n')
  }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    HIVE_DISPATCH_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let exitCode = 1
  try {
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-dispatch-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-dispatch-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')

    const checkout = await initFixture(workspace)
    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-dispatch-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], { cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')

    const modelLines = (id, name) => [
      '          - id: ' + JSON.stringify(id),
      '            name: ' + JSON.stringify(name),
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
    ]
    const overlay = [
      '# Temporary overlay generated by scripts/run-stall-host-check.mjs.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-dispatch-mock"',
      '    model: "mock-a"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: compaction-basic',
      '  disabled: false',
      '  config:',
      '    thresholdRatio: 0.6',
      '    retainRatio: 0.1',
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '- id: hive-dispatch-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-stall-probe"',
      '    issueNumber: ' + ISSUE_NUMBER,
      '    issueTitle: ' + JSON.stringify(ISSUE_TITLE),
      '    slotId: "slot-1"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '    remoteUrl: ' + JSON.stringify('https://github.com/' + OWNER + '/' + REPO_NAME + '.git'),
      '    supervisorEnabled: true',
      '    supervisorProvider: "hive-dispatch-mock"',
      '    supervisorModel: "mock-b"',
      '    supervisorTimeoutMs: 15000',
      '- insert:',
      '    - id: llm-pi-ai-hive-dispatch-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-dispatch-mock"',
      '        displayName: "Hive Dispatch Mock"',
      '        apiKeyEnv: "HIVE_DISPATCH_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      ...modelLines('mock-a', 'Mock A'),
      ...modelLines('mock-b', 'Mock B'),
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ workspace: checkout, overlayPath, hostEnv, rawDir, controlPath })
    let control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-initial.json', status0)
    check('H01', 'Isolated DSH Host boots with the Hive plugin and the dispatch probe', 'ok; isolated dshHome; expected issueKey', { ok: status0.ok, dshHome: status0.dshHome, issueKey: status0.issueKey }, status0.ok === true && status0.dshHome === dshHome && status0.issueKey === ISSUE_KEY)

    await api(control, 'POST', '/dispatch', { deliveryId: 'stall-delivery-1', slotId: 'slot-1', instruction: 'STALL：第一轮。' })
    const record1 = await waitUntil('first delivery settles', async () => {
      const record = await api(control, 'GET', '/record')
      return record.deliveries.find(item => item.id === 'stall-delivery-1')?.status === 'observed' && record.seats.at(-1)?.status === 'released' ? record : null
    }, 90_000, 300)
    recordEvidence('record-after-dispatch.json', record1)
    check('H02', 'Real Host round settles and leaves a native execution session', 'delivery observed; seat released; session id present', { sessionId: record1.sessionId, deliveries: record1.deliveries.map(item => ({ id: item.id, status: item.status, endKind: item.endKind })), seat: record1.seats.at(-1)?.status }, record1.deliveries.some(item => item.id === 'stall-delivery-1' && item.status === 'observed') && record1.seats.at(-1)?.status === 'released' && typeof record1.sessionId === 'string')

    // Phase B: reboot so the production plugin's own execution store loads the
    // dispatched record; fixtures and reads then share that instance.
    await stopHost(host)
    host = await startHost({ workspace: checkout, overlayPath, hostEnv, rawDir, controlPath })
    control = host.control

    // Establish the event baseline first so historical round events are not
    // mistaken for fresh progress on the first stall assessment.
    const baselineScan = await api(control, 'POST', '/stall/supervise')
    recordEvidence('baseline-scan.json', baselineScan)
    const prepared = await api(control, 'POST', '/stall/prepare', { rounds: 2 })
    recordEvidence('stall-prepare-2.json', prepared)
    const seatBefore = prepared.record.seats.at(-1)?.status
    const sessionBefore = prepared.record.sessionId
    check('H03', 'Clearly-labelled fixture rounds are appended and the real manager session is bound', 'two fixture deliveries; registered main session; real workspace', { appended: prepared.appended, mainSessionId: prepared.mainSessionId, workspaceId: prepared.workspaceId, seat: seatBefore }, prepared.appended.length === 2 && typeof prepared.mainSessionId === 'string' && prepared.mainSessionId !== '' && typeof prepared.workspaceId === 'string')

    const firstScan = await api(control, 'POST', '/stall/supervise')
    const entryAfterFirst = firstScan.entries.find(item => item.issueKey === ISSUE_KEY)
    const executorEvents = await api(control, 'GET', '/events?sessionId=' + encodeURIComponent(sessionBefore))
    const corrections = (Array.isArray(executorEvents) ? executorEvents : []).flatMap(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted : []).filter(message => message.source?.kind === 'hive-stall-correction')
    recordEvidence('first-scan.json', { summary: firstScan.summary, entry: entryAfterFirst, corrections: corrections.map(message => ({ source: message.source, text: message.content?.[0]?.text?.slice(0, 200) })) })
    check('H04', 'One non-waking correction is actually delivered to the same managed session', 'stage correct; delivery delivered; exactly one spliced hive-stall-correction; seat and session unchanged', { stage: entryAfterFirst?.stall?.stage, delivery: entryAfterFirst?.stall?.correction?.delivery?.status, corrections: corrections.length, seat: firstScan.record.seats.at(-1)?.status, sessionId: firstScan.record.sessionId }, entryAfterFirst?.stall?.stage === 'correct' && entryAfterFirst?.stall?.correction?.delivery?.status === 'delivered' && corrections.length === 1 && firstScan.record.seats.at(-1)?.status === seatBefore && firstScan.record.sessionId === sessionBefore)

    const preparedMore = await api(control, 'POST', '/stall/prepare', { rounds: 2 })
    const secondScan = await api(control, 'POST', '/stall/supervise')
    const entryAfterSecond = secondScan.entries.find(item => item.issueKey === ISSUE_KEY)
    const executorEvents2 = await api(control, 'GET', '/events?sessionId=' + encodeURIComponent(sessionBefore))
    const corrections2 = (Array.isArray(executorEvents2) ? executorEvents2 : []).flatMap(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted : []).filter(message => message.source?.kind === 'hive-stall-correction')
    const newExecutorEvents = executorEvents2.filter(event => event.seq > (entryAfterFirst?.eventSeq ?? 0)).map(event => ({
      seq: event.seq, type: event.type, fields: Object.keys(event.data ?? {}),
      source: event.data?.source?.kind,
      inserted: event.data?.inserted?.map?.(message => message.source?.kind),
    }))
    recordEvidence('second-scan.json', { appended: preparedMore.appended, summary: secondScan.summary, entry: entryAfterSecond, corrections: corrections2.length, newExecutorEvents })
    check('H05', 'A third and fourth failure continue the same episode: analysis is requested and no second correction is sent', 'stage analyze; same repeatKey; correction count still one', { stage: entryAfterSecond?.stall?.stage, repeatKey: entryAfterSecond?.stall?.repeatKey, corrections: corrections2.length }, entryAfterSecond?.stall?.stage === 'analyze' && entryAfterSecond?.stall?.repeatKey === entryAfterFirst?.stall?.repeatKey && corrections2.length === 1)

    const ownerTurn = await api(control, 'POST', '/native/turn', { sessionId: prepared.mainSessionId, text: CONFIRM_TEXT })
    recordEvidence('native-turn-owner-confirm.json', ownerTurn)
    const userSource = ownerTurn.userMessages.map(message => message.source)
    const confirmCall = ownerTurn.toolCalls.some(call => call.name === 'hive_confirm_stall_stop')
    const statusAfterConfirm = await api(control, 'GET', '/stall/status')
    recordEvidence('stall-status-after-confirm.json', statusAfterConfirm)
    const afterConfirm = statusAfterConfirm.record
    check('H06', 'A real user turn in the registered manager calls the official tool and stops auto-advance', 'user/message source=user; tool hive_confirm_stall_stop; autoResendBlocked; seat and session preserved', { userSource, confirmCall, toolResults: ownerTurn.toolResults.map(item => ({ tool: item.tool, text: String(item.text ?? '').slice(0, 300) })), autoResendBlocked: afterConfirm.autoResendBlocked, seat: afterConfirm.seats.at(-1)?.status, sessionId: afterConfirm.sessionId }, userSource.includes('user') && confirmCall && afterConfirm.autoResendBlocked === true && afterConfirm.seats.at(-1)?.status === seatBefore && afterConfirm.sessionId === sessionBefore)

    const discussionTurn = await api(control, 'POST', '/native/turn', { sessionId: prepared.mainSessionId, text: DISCUSSION_TEXT })
    recordEvidence('native-turn-discussion.json', discussionTurn)
    check('H07', 'Ordinary discussion is not an authorization: no stall tool call', 'no hive_confirm_stall_stop call; no stop change', { toolCalls: discussionTurn.toolCalls.map(call => call.name), userSource: discussionTurn.userMessages.map(message => message.source) }, discussionTurn.userMessages.some(message => message.source === 'user') && !discussionTurn.toolCalls.some(call => call.name === 'hive_confirm_stall_stop'))

    const otherRepo = await api(control, 'POST', '/native/turn', { sessionId: prepared.mainSessionId, text: '确认 acme-org/other#22 的停滞并停止自动推进' })
    recordEvidence('native-turn-other-repo.json', otherRepo)
    const otherText = otherRepo.toolResults.map(item => String(item.text ?? '')).join('\n')
    check('H08', 'The same number in another repository is refused by the official tool', 'tool called; error mentions no managed intake / not found', { toolCalls: otherRepo.toolCalls.map(call => call.name), results: otherText.slice(0, 400) }, otherRepo.toolCalls.some(call => call.name === 'hive_confirm_stall_stop') && /intake|不存在|not found|没有/.test(otherText))

    const executorTurn = await api(control, 'POST', '/native/turn', { sessionId: sessionBefore, text: CONFIRM_TEXT })
    recordEvidence('native-turn-executor.json', executorTurn)
    const executorText = executorTurn.toolResults.map(item => String(item.text ?? '')).join('\n')
    check('H09', 'The original executor cannot confirm its own stall', 'tool called; error mentions executor / independent', { toolCalls: executorTurn.toolCalls.map(call => call.name), results: executorText.slice(0, 400) }, executorTurn.toolCalls.some(call => call.name === 'hive_confirm_stall_stop') && /总管|协调工作区|执行者|executor|独立|owner/.test(executorText))

    const reviewed = await api(control, 'POST', '/stall/assess', { rounds: 4, review: { status: 'fix-requested', issueKey: ISSUE_KEY } })
    recordEvidence('review-isolation-assess.json', reviewed)
    check('H10', 'During an independent review supervision only reports: no correction or stop, major anomalies still surface', 'stage report-only; correctionAllowed false; stopped false; fake-completion present; durationUsed false', { stage: reviewed.assessment.stage, correctionAllowed: reviewed.assessment.correctionAllowed, stopped: reviewed.assessment.stopped, anomalies: reviewed.anomalies, durationUsed: reviewed.assessment.durationUsed }, reviewed.assessment.stage === 'report-only' && reviewed.assessment.correctionAllowed === false && reviewed.assessment.stopped === false && reviewed.assessment.durationUsed === false && reviewed.anomalies.includes('fake-completion'))

    const activeReview = openReviewStore(path.join(stateDir, 'reviews.json')).start({
      space: { id: afterConfirm.spaceId },
      intake: { repoKey: afterConfirm.repoKey, number: afterConfirm.number },
      executionId: afterConfirm.id, executorSessionId: sessionBefore,
      worktreePath: afterConfirm.worktreePath, branch: afterConfirm.branch, baseCommit: afterConfirm.baseCommit,
      candidateCommit: afterConfirm.baseCommit,
      requirements: { source: 'isolated acceptance fixture', title: ISSUE_TITLE, body: 'Verify isolation with a review in progress.' },
      reviewer: { sessionId: prepared.mainSessionId },
    })
    // The running plugin's review store loaded this ledger before the fixture
    // write above; reboot so fixture and Host share one instance (same reason as
    // the Phase B reboot). The assertions below stay unchanged.
    await stopHost(host)
    host = await startHost({ workspace: checkout, overlayPath, hostEnv, rawDir, controlPath })
    control = host.control
    // Consume the earlier executor authorization test events before adding more fixture rounds.
    await api(control, 'POST', '/stall/supervise')
    await api(control, 'POST', '/stall/prepare', { rounds: 2 })
    const activeScan = await api(control, 'POST', '/stall/supervise')
    const activeStall = activeScan.entries.find(item => item.issueKey === ISSUE_KEY)?.stall
    const duringReview = await api(control, 'POST', '/native/turn', { sessionId: prepared.mainSessionId, text: CONFIRM_TEXT })
    const rejection = duringReview.toolResults.map(item => String(item.text ?? '')).join('\n')
    const afterReviewAttempt = await api(control, 'GET', '/stall/status')
    const reviewLive = { status: activeReview.status, stage: activeStall?.stage, toolCalled: duringReview.toolCalls.some(item => item.name === 'hive_confirm_stall_stop'), rejection, stopGate: afterReviewAttempt.record.autoResendBlocked, sessionId: afterReviewAttempt.record.sessionId }
    recordEvidence('active-review-native-confirmation.json', reviewLive)
    check('H12', 'An active review in the real ledger rejects the registered manager through the native tool', 'report-only; active review rejection; same stop gate and session', reviewLive,
      reviewLive.stage === 'report-only' && reviewLive.toolCalled && /active independent review/.test(rejection)
      && reviewLive.stopGate === afterConfirm.autoResendBlocked && reviewLive.sessionId === sessionBefore)

    exitCode = checks.every(item => item.pass) ? 0 : 1
  } catch (error) {
    process.stderr.write('[stall-host] fatal: ' + String(error?.stack ?? error) + '\n')
    recordEvidence('fatal-error.txt', String(error?.stack ?? error))
    exitCode = 1
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host)
    if (mock !== null && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(resolve => mock.once('exit', resolve)), SLEEP(3000)]) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const cleaned = args.keepTemp || !fs.existsSync(temp)
    check('H11', 'Temporary Host environment reclaimed', 'temp removed', { temp, kept: args.keepTemp, cleaned }, cleaned)
    exitCode = checks.every(item => item.pass) ? 0 : 1
  }

  const evidence = {
    runId, at: new Date().toISOString(), node: process.version,
    command: 'node scripts/run-stall-host-check.mjs --out ' + outDir,
    exitCode, checks,
    summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) },
  }
  fs.writeFileSync(path.join(outDir, 'evidence-host.json'), JSON.stringify(evidence, null, 2) + '\n')
  process.stdout.write('host checks ' + evidence.summary.passed + '/' + evidence.summary.total + '\n')
  if (evidence.summary.failed.length > 0) process.stdout.write('failed: ' + evidence.summary.failed.join(', ') + '\n')
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 1 })
