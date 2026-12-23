// T54a real isolated Host check. Two Host boots share one fixture state directory:
// boot A dispatches a real round (real native session, worktree, execution record)
// and persists a faithful fixture (real bound workspace, saved main issue with a
// dependency in its plan, durable offline episode). Boot B loads the SAME temp
// profile where the production plugin's own registered tools and capacity
// service read those records.
//
// Two independent proofs are recorded separately:
//  - native-turn proof: real user turns in the existing native session call the
//    registered hive_query_issue_progress tool (explicit narrow command vs an
//    ordinary discussion) and its rendered result is read back from the session log.
//  - capacity-gate proof: the production capacityService tick reaches
//    dispatchDefault (granted entry, per-item result) and the recorded offline
//    episode blocks the resume with an explicit reconnect-pending reason.
// GitHub is the strict synthetic gh (read-only only) and the model is a loopback
// fixture; real GitHub is never contacted and local network is not disabled.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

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
const ISSUE_NUMBER = 73
const REPO_KEY = `github.com/${OWNER}/${REPO_NAME}`
const ISSUE_KEY = `${REPO_KEY}#${ISSUE_NUMBER}`
const ACCEPTANCE_BODY = '## 验收\n- [x] one\n- [ ] two\n'
const EDITED_BODY = '## 验收\n- [x] one\n- [ ] two\n\n补充：需求在离线期间被修改。'
const EXPLICIT_COMMAND = '核对 acme-org/service#73 的离线现场'
const DISCUSSION_TEXT = '我们讨论一下 acme-org/service#73 的离线现场，先不核对。'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 200) {
  const start = Date.now()
  let lastError = null
  while (Date.now() - start < timeoutMs) {
    try { const value = await fn(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function waitForFile(file, timeoutMs, label) {
  return waitUntil(label, async () => {
    if (!fs.existsSync(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }, timeoutMs, 120)
}

async function api(control, method, pathname, body) {
  const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(180_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error(`control ${method} ${pathname} -> ${response.status}: ${text.slice(0, 1200)}`); error.body = parsed; throw error }
  return parsed
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }

async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# offline fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO_NAME}.git`])
  return fs.realpathSync(checkout)
}

async function startHost({ label, workspace, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, `host-${label}.log`)
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  await waitUntil(`host ${label} startup`, async () => {
    if (exitInfo !== null) throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stdout}\n${stderr}`)
    if (!fs.existsSync(controlPath)) return null
    try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null }
  }, 45_000, 200)
  return { child, exit, control: JSON.parse(fs.readFileSync(controlPath, 'utf8')), getExit: () => exitInfo, logPath }
}

async function stopHost(host) {
  if (host.getExit() !== null) return host.getExit()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); return host.exit }
  return result
}

export async function runOfflineHostChecks(args) {
  const outDir = path.resolve(args.out)
  const rawDir = path.join(outDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-offline-host-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, `profiles/${PROFILE}`)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  let currentPhase = null
  const check = (id, description, expected, actual, pass) => {
    const entry = { id, phase: currentPhase, description, expected, actual, pass: Boolean(pass) }
    checks.push(entry)
    process.stdout.write(`${pass ? '✔' : '✖'} ${id} ${description}\n`)
  }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }
  const mockKey = `probe-${crypto.randomBytes(12).toString('hex')}`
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
    if (init.code !== 0) throw new Error(`profile init failed: ${init.stderr}`)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`
    manifest.dependencies['@local/hive-dispatch-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/hive-dispatch-probe', '@local/dsh-ghost-hive']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    recordEvidence('manifest-bundles.json', manifest.dsh.profile.bundles)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')

    const checkout = await initFixture(workspace)

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-offline-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], { cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')

    const issueSeed = { number: ISSUE_NUMBER, title: 'T54a GitHub offline', body: ACCEPTANCE_BODY, state: 'OPEN', labels: [], url: `https://github.com/${OWNER}/${REPO_NAME}/issues/${ISSUE_NUMBER}`, author: { login: 'alice' }, updatedAt: '2026-12-22T01:00:00Z', closedAt: null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } }
    fs.mkdirSync(path.join(stateDir, 'issues'), { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'issues', `${ISSUE_NUMBER}.json`), JSON.stringify(issueSeed))

    const overlay = [
      '# Temporary overlay generated by scripts/run-offline-host-check.mjs.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-dispatch-mock"',
      '    model: "mock-dispatch"',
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
      '- id: hive-dispatch-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-offline-probe"',
      `    issueNumber: ${ISSUE_NUMBER}`,
      '    issueTitle: "T54a GitHub offline"',
      '    slotId: "slot-1"',
      '    controlToken: ' + JSON.stringify(controlToken),
      `    owner: ${JSON.stringify(OWNER)}`,
      `    repo: ${JSON.stringify(REPO_NAME)}`,
      '    remoteUrl: ' + JSON.stringify(`https://github.com/${OWNER}/${REPO_NAME}.git`),
      '    productionCapacityPath: true',
      '    capacityDefaultBinding: false',
      '    capacityIntakesFromDisk: true',
      '    capacityLimit: 1',
      '    capacityIssueNumbers: []',
      '    offlineAcceptanceBody: ' + JSON.stringify(ACCEPTANCE_BODY),
      '    offlineDependencyNumber: 1',
      '- insert:',
      '    - id: llm-pi-ai-hive-dispatch-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-dispatch-mock"',
      '        displayName: "Hive Dispatch Mock"',
      '        apiKeyEnv: "HIVE_DISPATCH_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify(`http://127.0.0.1:${mockReady.port}/v1`),
      '        models:',
      '          - id: "mock-dispatch"',
      '            name: "Mock Dispatch"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    // ---------- Phase A: one real dispatch creates the native session/worktree/record ----------
    currentPhase = 'A'
    host = await startHost({ label: 'a', workspace: checkout, overlayPath, webPort: 0, hostEnv, rawDir, controlPath })
    let control = host.control
    const statusA0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-initial.json', statusA0)
    check('H01', 'Installed DSH Host (phase A) boots with the plugin and strict synthetic gh',
      'status ok; expected issueKey; isolated dshHome',
      { ok: statusA0.ok, dshHome: statusA0.dshHome, issueKey: statusA0.issueKey },
      statusA0.ok === true && statusA0.dshHome === dshHome && statusA0.issueKey === ISSUE_KEY)

    await api(control, 'POST', '/dispatch', { deliveryId: 'delivery-1', slotId: 'slot-1', instruction: 'OFFLINE-HOST：完成第一轮派单。' })
    const record1 = await waitUntil('first delivery settles', async () => {
      const record = await api(control, 'GET', '/record')
      return record.deliveries.find(d => d.id === 'delivery-1')?.status === 'observed' && record.seats.at(-1)?.status === 'released' ? record : null
    }, 90_000, 300)
    recordEvidence('record-after-dispatch-1.json', record1)
    check('H02', '真实 Host 正常路径：原执行会话收到首轮投递并停稳释放席位',
      'delivery-1 observed; seat released; native session id present',
      { sessionId: record1.sessionId, deliveries: record1.deliveries.map(d => ({ id: d.id, status: d.status, endKind: d.endKind })), seat: record1.seats.at(-1)?.status },
      record1.deliveries.some(d => d.id === 'delivery-1' && d.status === 'observed' && d.endKind === 'completed') && record1.seats.at(-1)?.status === 'released' && typeof record1.sessionId === 'string')

    // Trusted new evidence for the T21 screen: a new commit on the recorded worktree.
    await git(record1.worktreePath, ['config', 'user.email', 'hive@example.test'])
    await git(record1.worktreePath, ['config', 'user.name', 'Hive Test'])
    fs.writeFileSync(path.join(record1.worktreePath, 'resume-trigger.txt'), 'trusted local progress\n')
    await git(record1.worktreePath, ['add', '.'])
    await git(record1.worktreePath, ['commit', '-m', 'offline: trusted local progress'])
    const triggerHead = (await git(record1.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()

    const prepared = await api(control, 'POST', '/native-offline/prepare')
    const prepareEvidence = { ...prepared, intake: { ...prepared.intake, activity: (prepared.intake?.activity ?? []).length } }
    recordEvidence('native-offline-prepare.json', prepareEvidence)
    const sessionId = record1.sessionId
    const nativeSessionId = prepared.sessionId
    recordEvidence('phase-a-gh-calls.jsonl', fs.readFileSync(path.join(stateDir, 'gh-calls.log'), 'utf8'))
    check('H03', '真实 Host：持久化可信夹具（真实绑定工作区 + 带依赖的已保存主单 + 离线 episode）',
      'episode started offline; workspace/session real; plan root has a real dependency',
      { started: prepared.started, state: prepared.state, workspaceId: prepared.workspaceId, sessionId: prepared.sessionId, intakeKey: prepared.intakeKey, dependencies: prepared.intake?.plan?.items?.[0]?.dependencies, worktreeHead: prepared.episode?.worktree?.head, triggerHead },
      prepared.started === true && prepared.state === 'offline' && prepared.episode?.issueKey === ISSUE_KEY && prepared.episode?.worktree?.head === triggerHead && prepared.intake?.plan?.items?.[0]?.dependencies?.includes(`${REPO_KEY}#1`) && typeof prepared.workspaceId === 'string')

    await stopHost(host)
    host = null

    // ---------- Phase B: fresh Host boot over the SAME shared fixture state ----------
    currentPhase = 'B'
    host = await startHost({ label: 'b', workspace: checkout, overlayPath, webPort: 0, hostEnv, rawDir, controlPath })
    control = host.control
    const statusB0 = await api(control, 'GET', '/status')
    recordEvidence('host-status-phase-b.json', statusB0)
    const episodeB0 = await api(control, 'GET', '/offline/status')
    check('H04', '重启后的 Host 读回同一持久 episode 与原执行会话',
      'episode offline persisted; execution record reloads with same session',
      { hostOk: statusB0.ok, recordSession: statusB0.record?.sessionId, recordDeliveries: statusB0.record?.deliveries?.length, episodeState: episodeB0?.state, episodeReconnects: episodeB0?.reconnects?.length, rows: statusB0.rows?.map(r => r.sessionId) },
      statusB0.ok === true && statusB0.record?.sessionId === sessionId && statusB0.record?.deliveries?.length === 1 && episodeB0?.state === 'offline' && episodeB0?.reconnects?.length === 0)

    // The requirement was edited while the Host was offline.
    await api(control, 'POST', '/offline/set-issue', { issue: { ...issueSeed, body: EDITED_BODY } })

    // ---- Registered production tool in a real user turn: explicit narrow command ----
    const explicitTurn = await api(control, 'POST', '/native-offline/turn', { sessionId: nativeSessionId, text: EXPLICIT_COMMAND })
    recordEvidence('native-turn-explicit.json', explicitTurn)
    const explicitText = (explicitTurn.toolResults ?? []).map(item => item.text).join('\n')
    const episodeAfterExplicit = await api(control, 'GET', '/offline/status')
    recordEvidence('episode-after-explicit-turn.json', episodeAfterExplicit)
    const recordAfterExplicit = await api(control, 'GET', '/record')
    const explicitReconnect = episodeAfterExplicit?.reconnects?.at(-1) ?? null
    check('H05', '正式注册工具 native 回合（显式窄指令）：同一会话回读离线核对原因，持久 episode 新增真实核对记录',
      'tool hive_query_issue_progress called in user turn; text shows offline reconcile with requirement-changed note; reconnects 0->1; no auto-advance',
      { tool: (explicitTurn.toolResults ?? []).map(item => item.tool), resultText: explicitText.slice(0, 500), reconnectsBefore: episodeB0.reconnects.length, reconnectsAfter: episodeAfterExplicit.reconnects.length, episodeState: episodeAfterExplicit.state, lastRequirementChanged: explicitReconnect?.requirement?.changed, deliveries: recordAfterExplicit.deliveries.length },
      (explicitTurn.toolCalls ?? []).some(item => item.name === 'hive_query_issue_progress') && explicitText.includes(`${OWNER}/${REPO_NAME}#${ISSUE_NUMBER}`) && explicitText.includes('离线核对：') && explicitText.includes('需求已变化，交当前用户决定') && explicitText.includes('已知成功（不重发）：delivery:delivery-1') && episodeAfterExplicit.reconnects.length === 1 && episodeAfterExplicit.state === 'user-decision' && explicitReconnect?.requirement?.changed === true && recordAfterExplicit.deliveries.length === 1)

    // ---- Same registered tool in an ordinary discussion turn: no offline reconcile ----
    const discussionTurn = await api(control, 'POST', '/native-offline/turn', { sessionId: nativeSessionId, text: DISCUSSION_TEXT })
    recordEvidence('native-turn-discussion.json', discussionTurn)
    const discussionText = (discussionTurn.toolResults ?? []).map(item => item.text).join('\n')
    const episodeAfterDiscussion = await api(control, 'GET', '/offline/status')
    recordEvidence('episode-after-discussion-turn.json', episodeAfterDiscussion)
    check('H06', '正式注册工具 native 回合（普通讨论）：不触发离线核对，保持原有进度刷新，episode 不变',
      'tool called; no 离线核对 in result; ordinary progress/refresh text; reconnects unchanged; state unchanged',
      { tool: (discussionTurn.toolResults ?? []).map(item => item.tool), resultText: discussionText.slice(0, 500), reconnects: episodeAfterDiscussion.reconnects.length, episodeState: episodeAfterDiscussion.state },
      (discussionTurn.toolCalls ?? []).some(item => item.name === 'hive_query_issue_progress') && discussionText.length > 0 && !discussionText.includes('离线核对') && !discussionText.includes('离线核对：') && (discussionText.includes('已更新关联流水') || discussionText.includes('依赖复核')) && episodeAfterDiscussion.reconnects.length === 1 && episodeAfterDiscussion.state === 'user-decision')

    // ---- Production capacity gate: the tick must actually reach dispatchDefault ----
    // (a) GitHub still unreachable: the recorded episode blocks with an explicit offline reason.
    await api(control, 'POST', '/offline/set-flag', { on: true })
    const gateOffline = await api(control, 'POST', '/capacity/backfill')
    recordEvidence('capacity-gate-github-offline.json', gateOffline)
    const episodeAfterOfflineGate = await api(control, 'GET', '/offline/status')
    const recordAfterOfflineGate = await api(control, 'GET', '/record')
    check('H07', '生产容量门实际到达：GitHub 仍不可达时本轮续做被 episode 拒绝（进入 dispatchDefault 后返回 offline）',
      'granted contains issue; one result ok=false with resume-screen-changed:offline; reconnect recorded; no new delivery',
      { granted: gateOffline.granted, results: (gateOffline.results ?? []).map(item => ({ ok: item.ok, error: item.error })), reconnects: episodeAfterOfflineGate.reconnects.length, episodeState: episodeAfterOfflineGate.state, deliveries: recordAfterOfflineGate.deliveries.length },
      Array.isArray(gateOffline.granted) && gateOffline.granted.includes(ISSUE_KEY) && (gateOffline.results ?? []).length === 1 && gateOffline.results[0].ok === false && String(gateOffline.results[0].error ?? '').includes('resume-screen-changed:offline') && episodeAfterOfflineGate.reconnects.length === 2 && episodeAfterOfflineGate.state === 'offline' && recordAfterOfflineGate.deliveries.length === 1)
    await api(control, 'POST', '/offline/set-flag', { on: false })

    // (b) GitHub reachable again but evidence/demand changed: gate hits dispatchDefault
    // and rejects with reconnect-pending; a real reconnect record is appended.
    const gatePending = await api(control, 'POST', '/capacity/backfill')
    recordEvidence('capacity-gate-reconnect-pending.json', gatePending)
    const episodeAfterPendingGate = await api(control, 'GET', '/offline/status')
    const recordAfterPendingGate = await api(control, 'GET', '/record')
    const pendingError = String(gatePending.results?.[0]?.error ?? '')
    check('H08', '生产容量门实际到达：GitHub 可达但需求变化时，dispatchDefault 明确返回 reconnect-pending，持久重连记录新增，零新投递',
      'granted contains issue; result ok=false error includes resume-screen-changed:reconnect-pending and requirement-changed note; reconnects 2->3; state user-decision; deliveries still 1',
      { granted: gatePending.granted, result: (gatePending.results ?? []).map(item => ({ ok: item.ok, error: item.error })), reconnectsBefore: episodeAfterOfflineGate.reconnects.length, reconnectsAfter: episodeAfterPendingGate.reconnects.length, lastReconnect: { state: episodeAfterPendingGate.reconnects?.at(-1)?.state, requirementChanged: episodeAfterPendingGate.reconnects?.at(-1)?.requirement?.changed }, episodeState: episodeAfterPendingGate.state, deliveries: recordAfterPendingGate.deliveries.length },
      Array.isArray(gatePending.granted) && gatePending.granted.includes(ISSUE_KEY) && (gatePending.results ?? []).length === 1 && gatePending.results[0].ok === false && pendingError.includes('resume-screen-changed:reconnect-pending') && pendingError.includes('需求已变化，交当前用户决定') && episodeAfterPendingGate.reconnects.length === 3 && episodeAfterPendingGate.state === 'user-decision' && episodeAfterPendingGate.reconnects.at(-1)?.requirement?.changed === true && recordAfterPendingGate.deliveries.length === 1)

    // ---- Contrast: the user accepts the new requirement; a later tick reconciles cleanly and dispatches a real new round ----
    const confirmed = await api(control, 'POST', '/offline/user-confirms-requirement')
    recordEvidence('user-confirms-requirement.json', { ok: confirmed.ok, episodeState: confirmed.episode?.state, requirementDigest: confirmed.episode?.requirement?.digest })
    const resumeTick = await api(control, 'POST', '/capacity/backfill')
    recordEvidence('capacity-resume-after-user-confirm.json', resumeTick)
    const recordAfterResume = await waitUntil('new resume delivery observed', async () => {
      const record = await api(control, 'GET', '/record')
      return record.deliveries.length >= 2 && record.deliveries.at(-1)?.status === 'observed' ? record : null
    }, 30_000, 300)
    const episodeAfterResume = await api(control, 'GET', '/offline/status')
    recordEvidence('episode-after-resume.json', episodeAfterResume)
    const newDelivery = recordAfterResume.deliveries.at(-1)
    check('H09', '对照：用户确认新需求后，下一次自动补位先只读核对一致再产生真实新一轮投递（同一原会话、同一工作树）',
      'result ok=true; new hive-resume delivery observed; same session lineage; episode reconciled-ready; reconnects +1',
      { result: (resumeTick.results ?? []).map(item => ({ ok: item.ok, deliveryId: item.deliveryId, seat: item.seat, error: item.error })), deliveries: recordAfterResume.deliveries.map(d => ({ id: d.id, status: d.status, endKind: d.endKind })), sessions: recordAfterResume.sessions.map(s => s.sessionId), sessionId: recordAfterResume.sessionId, episodeState: episodeAfterResume.state, reconnects: episodeAfterResume.reconnects.length },
      (resumeTick.results ?? []).length === 1 && resumeTick.results[0].ok === true && typeof newDelivery?.id === 'string' && newDelivery.id.startsWith('hive-resume-73-') && newDelivery.id !== 'delivery-1' && newDelivery.status === 'observed' && newDelivery.endKind === 'completed' && recordAfterResume.sessionId === sessionId && recordAfterResume.sessions.length === 1 && episodeAfterResume.state === 'reconciled-ready' && episodeAfterResume.reconnects.length === 4)

    // ---- Remote safety: strict synthetic gh only saw read-only commands ----
    const ghCallsB = fs.readFileSync(path.join(stateDir, 'gh-calls.log'), 'utf8').split('\n').filter(Boolean)
    recordEvidence('phase-b-gh-calls.jsonl', ghCallsB.join('\n') + (ghCallsB.length ? '\n' : ''))
    const ghWrites = ghCallsB.filter(line => !/^(issue view |api user$)/.test(line));
    const ghReads = ghCallsB.filter(line => /^issue view /.test(line));
    check('H10', '真实 Host：gh 仅只读调用（issue view / api user），零远端写；无待核外部写',
      'all gh calls read-only; at least one issue view; zero write commands',
      { total: ghCallsB.length, reads: ghReads.length, unexpected: ghWrites },
      ghCallsB.length > 0 && ghReads.length > 0 && ghWrites.length === 0)

    recordEvidence('mock-requests-summary.json', fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean));
    exitCode = checks.every(c => c.pass) ? 0 : 1
  } catch (error) {
    process.stderr.write(`[offline-host] fatal: ${String(error?.stack ?? error)}\n`)
    recordEvidence('fatal-error.txt', String(error?.stack ?? error));
    exitCode = 1;
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host);
    if (mock !== null && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(resolve => mock.once('exit', resolve)), sleep(3000)]) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true });
    const cleaned = args.keepTemp || !fs.existsSync(temp);
    currentPhase = 'cleanup';
    check('H11', '临时 Host 环境回收', 'temp removed', { temp, kept: args.keepTemp, cleaned }, cleaned);
    exitCode = checks.every(c => c.pass) ? 0 : 1;
  }

  const evidence = {
    runId,
    at: new Date().toISOString(),
    node: process.version,
    command: 'node scripts/run-offline-check.mjs --host',
    exitCode,
    checks,
    summary: { total: checks.length, passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).map(c => c.id) },
    proofSplit: {
      nativeTurn: { scene: 'H05/H06', how: 'Real user turns on the persisted native execution session; the loopback fixture model only chooses to call the registered production tool hive_query_issue_progress; its rendered result is read from the native session log.' },
      capacityGate: { scene: 'H07/H08/H09', how: 'HTTP control calls the production capacityService.tick() of the loaded plugin host; the granted entry reaches dispatchDefault, whose recorded-episode gate rejects resume with offline / reconnect-pending before any new delivery. H09 is the ready contrast after user confirmation.' },
    },
    boundaries: [
      '真实隔离 DSH Host（两次启动共享同一临时 profile/state），原生会话、工作区、执行记录与持久存储；Hive 插件与 probe 仅安装到临时 profile，未触碰日用 profile。',
      'GitHub 由严格合成 gh 提供：只接受 issue view 与 api user 两条只读命令，其余（含任何写）退出 9 并留痕；离线用本地标志模拟，未关闭本机网络；真实 GitHub 零连接、零写入。',
      '模型为回环 stub，只决定「是否调用已注册的 hive_query_issue_progress 工具」，参数中的 reference 取自真实用户原话；命令解析、权限校验、核对与渲染均为生产代码。',
      '探针预置并持久化夹具：原生派单、真实绑定工作区、带依赖的已保存主单、离线 episode；探针 HTTP 控制只触发生产 capacityService.tick()/只读/原始会话 prompt，未替换 dispatcher、resolveSpace 或 tool 执行。',
      '日登录/真实 DSH 定时器与 settle 触发不在本检查范围：容量 tick 由控制端点显式触发；settle 驱动的补位由既有 run-dispatch-check.mjs 覆盖。',
    ],
  };
  fs.writeFileSync(path.join(outDir, 'evidence-host.json'), JSON.stringify(evidence, null, 2) + '\n');
  process.stdout.write(`host checks ${evidence.summary.passed}/${evidence.summary.total}\n`);
  if (evidence.summary.failed.length > 0) process.stdout.write(`failed: ${evidence.summary.failed.join(', ')}\n`);
  return exitCode;
}
