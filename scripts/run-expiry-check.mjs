#!/usr/bin/env node
// Isolated real-DSH-Host verification for Ghost-Hive #61 (T46b / Q81-82):
// 30-day Hive history expiry without losing pending work.
//
// Real installed DSH Host (Web profile) in a throwaway DSH_HOME, loopback model,
// isolated Hive state under /tmp, no browser and no real GitHub: inbox reads go
// through the probe control endpoint, which calls the SAME production inbox
// derivation as the hive/inbox Remote. Day 1/31/45 is simulated by timestamping
// fixture records relative to the real clock (never by changing the system clock).
// Only the self-created isolated fixture is pruned; the daily Host, the main
// checkout and other worktrees are never touched.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { HISTORY_RETENTION_MS } from '../plugin/dsh-ghost-hive/lib/retention.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-inbox-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-expiry'
const DAY = 24 * 60 * 60 * 1000
const ALPHA = 'github.com/acme-org/service-alpha'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { keepTemp: false, outDir: path.join(REPO, 'docs/evidence-expiry') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--out') { out.outDir = path.resolve(argv[++i]); if (!argv[i]) throw new Error('--out needs a directory') }
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 180_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
    server.on('error', reject)
  })
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) entries.push(path.relative(root, full) + '\0' + sha256File(full))
    }
  }
  walk(root)
  return sha256(entries.join('\n'))
}

function fingerprintHost() {
  const desktop = path.join(os.homedir(), '.dsh/profiles/desktop')
  return {
    dshPackage: hashTree(INSTALL_DIR),
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(file => fs.existsSync(path.join(desktop, file))).map(file => sha256File(path.join(desktop, file))),
  }
}

async function startHost({ cwd, overlayPath, port, hostEnv, rawDir, label }) {
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { err += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host ' + label, async () => {
    if (exitInfo) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + out + '\n' + err)
    const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\??\S*)/)
    if (match) { url = match[1].trim(); return true }
    return false
  }, 40_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}

async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

async function controlCall(base, token, route, method = 'GET') {
  const response = await fetch(base + route, { method, headers: { 'x-hive-probe-token': token } })
  const body = await response.json()
  if (!response.ok) throw new Error(route + ' -> ' + response.status + ' ' + JSON.stringify(body))
  return body
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.outDir
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-expiry-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const stateDir = path.join(temp, 'hive-state')
  const binDir = path.join(temp, 'bin')
  const overlayPath = path.join(temp, 'expiry.overlay.yml')
  for (const dir of [dshHome, userHome, documents, stateDir, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const intakeFile = path.join(stateDir, 'intakes.json')
  const executionFile = path.join(stateDir, 'executions.json')
  const reminderFile = path.join(stateDir, 'reminders.json')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  fs.writeFileSync(path.join(binDir, 'gh'), ['#!/bin/sh', 'echo "$@" >> ' + JSON.stringify(ghLog), 'echo "unexpected gh call" >&2', 'exit 1', ''].join('\n'), { mode: 0o755 })

  const env = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED',
  }

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null
  let exitCode = 1
  let evidence
  const started = Date.now()
  const at = days => new Date(started - days * DAY).toISOString()
  const nowMs = () => Date.now()

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env })).stdout.trim()

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + '\n' + install.stderr)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), [install.stdout.trimEnd(), install.stderr.trimEnd()].filter(Boolean).join('\n') + '\n', { mode: 0o600 })
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = readJson(manifestPath)
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-inbox-probe'] = 'file:' + PROBE_DIR
    if (!manifest.dsh.profile.bundles.includes('@local/hive-inbox-probe')) manifest.dsh.profile.bundles.push('@local/hive-inbox-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-inbox-probe'), 'dir') } catch { /* already linked */ }

    // --- self-created isolated fixture: day 45/31 history + day 1 current work ---
    const intakeStore = openIntakeStore(intakeFile)
    const space = { id: 'space-expiry', name: 'Expiry 空间' }
    for (const [number, startRequested] of [[18, true], [19, false]]) {
      intakeStore.takeOver({
        space,
        ref: { repoKey: ALPHA, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, key: ALPHA + '#' + number },
        issue: { url: 'https://github.com/acme-org/service-alpha/issues/' + number, title: '待办工单 ' + number, state: 'OPEN', labels: [], bodyExcerpt: '正文', bodyTruncated: false, updatedAt: at(45), closedAt: null },
        sessionId: 'session-manager', startRequested, queue: { ready: true }, claimMainSession: number === 18,
      })
    }
    const intakeRaw = readJson(intakeFile)
    intakeRaw.intakes[0].activity = [
      { type: 'takeover', at: at(45), sessionId: 'session-manager' },
      { type: 'start-requested', at: at(45), sessionId: 'session-manager' },
      { type: 'progress-query', at: at(31), sessionId: 'session-manager' },
      { type: 'progress-query', at: at(1), sessionId: 'session-manager' },
    ]
    intakeRaw.intakes[0].updatedAt = at(1)
    intakeRaw.intakes[1].activity = [{ type: 'takeover', at: at(31), sessionId: 'session-manager' }]
    intakeRaw.intakes[1].startIntent = { requested: false, requestedAt: null, sessionId: null, model: null }
    fs.writeFileSync(intakeFile, JSON.stringify(intakeRaw, null, 2) + '\n')

    const executionStore = openExecutionStore(executionFile)
    const acquired = executionStore.acquireSeat({
      space,
      intake: { repoKey: ALPHA, number: 18 },
      slot: { status: 'granted', slotId: 'slot-held', issueKey: ALPHA + '#18', spaceId: space.id, resources: [] },
    })
    const executionRaw = readJson(executionFile)
    const execution = executionRaw.executions[0]
    execution.seats = [
      { id: 'seat-old', slotId: 'slot-old', status: 'released', deliveryId: 'delivery-old', acquiredAt: at(50), releasedAt: at(45), releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: null },
      execution.seats[0],
    ]
    execution.seats.at(-1).deliveryId = 'delivery-held'
    execution.seats.at(-1).acquiredAt = at(45)
    execution.status = 'waiting-input'
    execution.deliveries = [
      { id: 'delivery-old', sessionId: execution.sessionId, requestedAt: at(45), acceptedAt: at(45), userSeq: 1, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null },
      { id: 'delivery-unknown', sessionId: execution.sessionId, requestedAt: at(45), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' },
      { id: 'delivery-held', sessionId: execution.sessionId, requestedAt: at(10), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'requested', error: null },
    ]
    fs.writeFileSync(executionFile, JSON.stringify(executionRaw, null, 2) + '\n')

    fs.writeFileSync(reminderFile, JSON.stringify({ version: 1, reminders: {
      old_delivered: { id: 'old_delivered', status: 'delivered', firstAlertAt: at(45), deliveredAt: at(1), updatedAt: at(1) },
      old_pending: { id: 'old_pending', status: 'pending', firstAlertAt: at(31), updatedAt: at(1) },
      old_sending: { id: 'old_sending', status: 'sending', firstAlertAt: at(45), updatedAt: at(45) },
      recent: { id: 'recent', status: 'delivered', firstAlertAt: at(1), deliveredAt: at(1), updatedAt: at(1) },
    } }, null, 2) + '\n')

    const fixture = {
      cutoffHours: HISTORY_RETENTION_MS / 3600000,
      day1: at(1), day31: at(31), day45: at(45),
      intake: { number18Activity: ['takeover@45', 'start@45', 'progress@31', 'progress@1'], number19Activity: ['takeover@31'] },
      execution: { seats: ['seat-old(released@45)', 'seat-held(held@45, waiting-input)'], deliveries: ['delivery-old(observed@45)', 'delivery-unknown@45', 'delivery-held(requested@10)'] },
      reminders: ['old_delivered(firstAlert@45, updated@1)', 'old_pending(firstAlert@31, updated@1)', 'old_sending@45', 'recent@1'],
    }
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify(fixture, null, 2) + '\n')
    check('X01', '隔离夹具在 Host 启动前确实含第 31/45 天历史与待办状态', readJson(intakeFile).intakes[0].activity.length === 4 && readJson(executionFile).executions[0].seats.length === 2 && Object.keys(readJson(reminderFile).reminders).length === 4, fixture)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-inbox-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: env.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return readJson(mockReady) } catch { return null } })
    const token = crypto.randomBytes(16).toString('hex')
    const q = value => JSON.stringify(value)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: hive-expiry-mock',
      '    model: mock-echo',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + q(stateDir),
      '- id: hive-inbox-probe',
      '  config:',
      '    stateDir: ' + q(stateDir),
      '    controlToken: ' + q(token),
      '- insert:',
      '    - id: llm-pi-ai-hive-expiry-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: hive-expiry-mock',
      '        displayName: Hive Expiry Mock',
      '        apiKeyEnv: HIVE_MOCK_KEY',
      '        api: openai-completions',
      '        baseURL: ' + q('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: mock-echo',
      '            name: Mock Echo',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...env, HIVE_MOCK_KEY: mockKey }
    host1 = await startHost({ cwd: userHome, overlayPath, port: await getFreePort(), hostEnv, rawDir, label: '1' })
    check('X02', '隔离真实 DSH Host 启动（0.3.0-rc.4）并加载 Ghost Hive 与探针', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })
    const control1 = await waitUntil('probe control', () => { try { return readJson(path.join(stateDir, 'inbox-control.json')) } catch { return null } })
    const base1 = 'http://127.0.0.1:' + control1.port

    // Startup sweep is synchronous in plugin apply; poll the isolated stores to prove
    // it finished before we accept the read below.
    const pruned = await waitUntil('startup history sweep', () => {
      const intakeNow = readJson(intakeFile)
      const executionNow = readJson(executionFile)
      const remindersNow = readJson(reminderFile)
      return intakeNow.intakes[0].activity.length === 1 && intakeNow.intakes[1].activity.length === 0
        && executionNow.executions[0].seats.length === 1 && executionNow.executions[0].deliveries.length === 2
        && !('old_delivered' in remindersNow.reminders) && !('old_pending' in remindersNow.reminders) ? { intakeNow, executionNow, remindersNow } : null
    }, 15_000, 250)
    const inbox = await controlCall(base1, token, '/inbox')
    const status = await controlCall(base1, token, '/status')
    fs.writeFileSync(path.join(rawDir, 'inbox-after-start.json'), JSON.stringify(inbox, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'status-after-start.json'), JSON.stringify(status, null, 2) + '\n')

    const activity18 = pruned.intakeNow.intakes[0].activity
    check('X03', '启动先做物理清理：第 31/45 天活动流水删除，第 1 天保留', activity18.length === 1 && activity18[0].at === fixture.day1, { activity18 })
    check('X04', '启动清理保留待办与授权/主会话/队列状态，不自动关闭或授权', pruned.intakeNow.intakes.length === 2 && pruned.intakeNow.intakes[0].startIntent.requested === true && pruned.intakeNow.intakes[1].startIntent.requested === false && pruned.intakeNow.intakes[0].mainSessionId === 'session-manager' && pruned.intakeNow.intakes[0].takeover.state === 'taken-over' && pruned.intakeNow.intakes[0].queue.ready === true)
    const seats = pruned.executionNow.executions[0].seats
    const deliveries = pruned.executionNow.executions[0].deliveries.map(delivery => delivery.id).sort()
    check('X05', '执行历史清理保留 held 席位、当前回执归因与未知写防重身份', seats.length === 1 && seats[0].status === 'held' && seats[0].deliveryId === 'delivery-held' && JSON.stringify(deliveries) === JSON.stringify(['delivery-held', 'delivery-unknown']), { seats: seats.map(seat => ({ id: seat.id, status: seat.status })), deliveries })
    const executionAfter = pruned.executionNow.executions[0]
    check('X06', '清理不改变任务状态或原生会话谱系（不自动恢复/关闭）', executionAfter.status === 'waiting-input' && executionAfter.seats.at(-1).status === 'held' && executionAfter.sessionId === null)
    check('X07', '提醒台账按事件时间到期（旧行回退 firstAlertAt）：旧已送达/待发删除，封条发送与近期保留', !('old_delivered' in pruned.remindersNow.reminders) && !('old_pending' in pruned.remindersNow.reminders) && pruned.remindersNow.reminders.old_sending.status === 'sending' && Boolean(pruned.remindersNow.reminders.recent))
    check('X08', '读取不返回过期记录：收件箱事件全部在 30 天窗口内，且保留第 1 天事件', inbox.events.length > 0 && inbox.events.every(event => Date.parse(event.at) > nowMs() - HISTORY_RETENTION_MS) && inbox.events.some(event => event.at === fixture.day1), { events: inbox.events.map(event => ({ id: event.id, at: event.at })) })
    check('X08b', '第 31/45 天仍 unknown/持席待答的事项从当前状态读回为待我处理', inbox.pending.length >= 2 && inbox.pending.some(item => item.id.endsWith('/delivery/delivery-unknown')) && inbox.pending.some(item => item.type === 'seat-held') && inbox.pending.every(item => item.current === true && item.at === fixture.day45), { pending: inbox.pending.map(item => ({ id: item.id, type: item.type, at: item.at, current: item.current })) })
    check('X09', '留存的操作性旧回执/席位不被重新投影成过期历史', !inbox.events.some(event => event.id?.includes('delivery-old') || event.id?.includes('seat-old')), { ids: inbox.events.map(event => event.id) })
    check('X10', '待办仍按当前任务展示（两条接管记录都在），且没有新会话或自动派发', status.intakes.length === 2 && status.records.length === 1 && status.records[0].status === 'waiting-input' && status.records[0].seats.at(-1).status === 'held', { intakes: status.intakes.length, records: status.records.length })
    await sleep(2200)
    const afterScan = await controlCall(base1, token, '/status')
    check('X10b', '待办投影与清理不令旧提醒重发（台账无新键）', afterScan.ledger.length === 2 && !afterScan.ledger.some(row => String(row.id).includes('delivery-unknown') || String(row.id).includes('/seat/')), { ledger: afterScan.ledger.map(row => ({ id: row.id, status: row.status })) })

    const sweep = await controlCall(base1, token, '/retention/sweep', 'POST')
    check('X11', '运行时再次清理幂等（无新增可删历史）', sweep.ok === true && sweep.result.intakeActivity === 0 && sweep.result.seats === 0 && sweep.result.deliveries === 0, sweep)

    const firstStop = await stopHost(host1)
    host1 = null
    check('X12', 'Host 1 优雅退出', firstStop?.code === 0, firstStop)

    // Host 停机期间新增一条过期流水，再启动：必须再次先清理再读取。
    const offlineRaw = readJson(intakeFile)
    offlineRaw.intakes[0].activity.push({ type: 'progress-query', at: at(44), sessionId: 'session-manager' })
    fs.writeFileSync(intakeFile, JSON.stringify(offlineRaw, null, 2) + '\n')
    host2 = await startHost({ cwd: userHome, overlayPath, port: await getFreePort(), hostEnv, rawDir, label: '2' })
    const control2 = await waitUntil('probe control 2', () => { try { return readJson(path.join(stateDir, 'inbox-control.json')) } catch { return null } })
    const base2 = 'http://127.0.0.1:' + control2.port
    const prunedAgain = await waitUntil('second startup sweep', () => readJson(intakeFile).intakes[0].activity.length === 1 ? readJson(intakeFile) : null, 15_000, 250)
    const inbox2 = await controlCall(base2, token, '/inbox')
    check('X13', '停机期间延迟的物理清理在下次启动先执行，再提供读取', prunedAgain.intakes[0].activity.length === 1 && inbox2.events.every(event => Date.parse(event.at) > nowMs() - HISTORY_RETENTION_MS), { activity: prunedAgain.intakes[0].activity })
    const secondStop = await stopHost(host2)
    host2 = null
    check('X14', 'Host 2 优雅退出', secondStop?.code === 0, secondStop)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
    check('X15', '真实 GitHub 零写：未调用 gh', ghCalls.length === 0, { ghCalls })
    check('X16', '已安装 Host 与日用桌面 profile 逐字节不变', JSON.stringify(hostFingerprintBefore) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = {
      schema: 'dsh-ghost-hive.expiry-evidence.v1', task: 'Ghost-Hive#61 · T46b', runId, profile: PROFILE,
      result: exitCode === 0 ? 'pass' : 'fail', retentionDays: 30, simulated: 'timestamps relative to the real clock (isolated fixture only)',
      fixture, checks, failures,
      preserved: {
        intakes: pruned.intakeNow.intakes.map(record => ({ number: record.number, startRequested: record.startIntent.requested, takeover: record.takeover.state })),
        execution: { status: executionAfter.status, seats: executionAfter.seats.map(seat => seat.status), deliveries },
        reminders: Object.keys(pruned.remindersNow.reminders),
      },
      inbox: { events: inbox.events.map(event => ({ id: event.id, type: event.type, lane: event.lane, at: event.at })), filters: inbox.filters },
    }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.expiry-evidence.v1', task: 'Ghost-Hive#61 · T46b', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host1) await stopHost(host1)
    if (host2) await stopHost(host2)
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(300) }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  const evidencePath = path.join(outDir, 'evidence.json')
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS' : 'FAIL') + ' ' + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n' + 'evidence: ' + evidencePath + '\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
