#!/usr/bin/env node
// Isolated real-DSH-Web-Host check for Ghost-Hive #64 (T48): space pause, archive,
// resume and unbind through the genuine native tool pipeline. Reuses the accepted
// #73 pattern: a real installed Web Host (web profile, loopback model, no browser),
// a token-auth loopback probe inside the host that drives REAL native user turns via
// sessionController.prompt and reads tool/call + tool/result from the session log,
// and the FORMAL Remote layer (the same HiveRemoteService methods as the Web UI) for
// before/after board/inbox/seat comparisons. Real on-disk stores are seeded via the
// real store APIs; a gh stub must never be called; the daily profile is untouched.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-lifecycle-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-space-lifecycle'
const OUT_INDEX = process.argv.indexOf('--out')
const OUT_OVERRIDE = OUT_INDEX >= 0 ? path.resolve(process.argv[OUT_INDEX + 1]) : null

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 240_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function waitUntil(label, fn, timeoutMs = 60_000, intervalMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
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

const WORKSPACE_ALPHA = path.join('workspaces', 'service-alpha')
const REPO_KEY = 'github.com/acme-org/service-alpha'
const REPO_KEY_BETA = 'github.com/acme-org/service-beta'

function seedStores(stateDir, alphaDir, betaDir, wtDir) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const spacesPath = path.join(stateDir, 'spaces.json')
  // Unbound spaces: the lifecycle gate then keeps the ordinary native main-session
  // entry (no workspace-membership approval); bound-space membership is covered by
  // unit tests against the real #19 findCallerRepos path.
  fs.writeFileSync(spacesPath, JSON.stringify({ version: 1, spaces: [
    { id: 'space-work', name: '工作', multiRepoMode: false, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', repo: null },
    { id: 'space-personal', name: '个人', multiRepoMode: false, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', repo: null },
  ] }, null, 2) + '\n', { mode: 0o600 })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const spaceWork = { id: 'space-work', name: '工作' }
  const spacePersonal = { id: 'space-personal', name: '个人' }
  const mkRef = (repoKey, repo, number) => ({ host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number })
  const mkIssue = target => ({ url: target.url, title: '工单 ' + target.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' })
  const r201 = mkRef(REPO_KEY, 'service-alpha', 201)
  const r301 = mkRef(REPO_KEY_BETA, 'service-beta', 301)
  intakeStore.takeOver({ space: spaceWork, ref: r201, issue: mkIssue(r201), sessionId: 'session-work', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
  intakeStore.takeOver({ space: spacePersonal, ref: r301, issue: mkIssue(r301), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
  const slot = { slotId: 'slot-201', status: 'granted', spaceId: 'space-work', issueKey: r201.key, resources: [] }
  const acquired = executionStore.acquireSeat({ space: spaceWork, intake: intakeStore.getTakeover(r201), slot })
  executionStore.update(acquired.record.id, next => { next.deliveries.push({ id: 'delivery-201', sessionId: 'session-exec-201', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: '原生投递结果未知' }) })
  worktreeStore.register({ spaceId: 'space-work', repoKey: REPO_KEY, number: 201, path: wtDir, repoIdentity: alphaDir, branch: 'issue/201', baseRef: 'refs/remotes/origin/dev', baseCommit: 'c'.repeat(40) })
  return { r201, r301 }
}

async function main() {
  const keepTemp = process.argv.includes('--keep-temp')
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-space-lifecycle-host-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const alphaDir = path.join(documents, 'deepseek-harness', 'service-alpha')
  const betaDir = path.join(documents, 'deepseek-harness', 'service-beta')
  const wtDir = path.join(temp, 'worktrees', 'wt-201')
  const binDir = path.join(temp, 'bin')
  const rawDir = path.join(temp, 'raw')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'lc.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  const controlPath = path.join(stateDir, 'lifecycle-control.json')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  for (const dir of [dshHome, userHome, documents, alphaDir, betaDir, wtDir, binDir, rawDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  const record = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }
  const api = async (control, method, pathname, body) => {
    const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
      method,
      headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* keep raw */ }
    if (!response.ok) throw new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800))
    return parsed
  }
  let mock = null
  let host = null
  let exitCode = 1
  let evidence

  // Host environment is built inside main() once the temp tree exists.
  let hostEnv = null
  const startHost = async label => {
    fs.rmSync(controlPath, { force: true })
    const logPath = path.join(rawDir, 'host-' + label + '.log')
    const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: alphaDir, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(logPath, '')
    child.stdout.on('data', chunk => fs.appendFileSync(logPath, chunk))
    child.stderr.on('data', chunk => fs.appendFileSync(logPath, chunk))
    const control = await waitUntil('probe control (' + label + ')', () => { try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { return null } }, 90_000)
    return { child, control }
  }
  const stopHost = async label => {
    if (!host) return
    host.child.kill('SIGTERM')
    const result = await Promise.race([new Promise(resolve => host.child.once('exit', () => resolve('exit'))), sleep(15_000).then(() => 'timeout')])
    if (result === 'timeout') host.child.kill('SIGKILL')
    record('host-' + label + '-exit.txt', String(result))
    host = null
  }

  try {
    const before = fingerprintHost()
    for (const dir of [alphaDir, betaDir]) {
      await run('git', ['-C', dir, 'init', '-b', 'main'], { env: hostEnv })
      fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
    }
    fs.writeFileSync(path.join(binDir, 'gh'), ['#!/bin/sh', 'echo "$@" >> ' + JSON.stringify(ghLog), 'echo "unexpected gh call" >&2', 'exit 1', ''].join('\n'), { mode: 0o755 })

    const mockKey = crypto.randomBytes(16).toString('hex')
    const controlToken = crypto.randomBytes(24).toString('hex')
    hostEnv = {
      PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
      HOME: userHome,
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      DSH_HOME: dshHome,
      DSH_PROFILE: PROFILE,
      DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: INSTALL_DIR,
      DSH_NODE_EXECUTABLE: NODE,
      HIVE_LC_MOCK_KEY: mockKey,
      DSH_TELEMETRY_MODE: 'DISABLED',
    }

    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-lifecycle-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/hive-lifecycle-probe', '@local/dsh-ghost-hive']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-lifecycle-probe'), 'dir')
    record('manifest-bundles.json', manifest.dsh.profile.bundles)

    const refs = seedStores(stateDir, alphaDir, betaDir, wtDir)
    const mockReady = path.join(temp, 'mock-lc.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-space-lifecycle-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_LC_MOCK_KEY: mockKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } }, 15_000)

    const overlay = [
      '# Temporary overlay generated by scripts/run-space-lifecycle-host-check.mjs.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-lc-mock"',
      '    model: "mock-lc"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '- id: hive-lifecycle-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    managerCwd: ' + JSON.stringify(alphaDir),
      '    controlToken: ' + JSON.stringify(controlToken),
      '- insert:',
      '    - id: llm-pi-ai-hive-lc-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-lc-mock"',
      '        displayName: "Hive LC Mock"',
      '        apiKeyEnv: "HIVE_LC_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: "mock-lc"',
      '            name: "Mock LC"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    const spacesFile = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const intakesFile = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const boardKeys = board => (board.rows ?? []).map(row => row.key)

    host = await startHost('a')
    let control = host.control
    check('S01', '隔离 Web Host 启动且探针就绪（真实 sessionController）', typeof control.port === 'number' && typeof control.token === 'string', { port: control.port })
    const turn = async (name, text) => {
      const result = await api(control, 'POST', '/turn', { text })
      record(name + '.json', result)
      return result
    }

    // 正式 Remote 层「前」快照。
    const boardBefore = record('board-before.json', await api(control, 'GET', '/remote/board'))
    const inboxBefore = record('inbox-before.json', await api(control, 'GET', '/remote/inbox'))

    const view = await turn('turn-view', 'HIVE-LC-VIEW')
    const viewText = view.toolResults.map(result => result.text).join('\n')
    check('S02', '原生回合调用 hive_list_spaces，默认视图列出两个进行中空间', view.toolCalls.some(call => call.name === 'hive_list_spaces') && viewText.includes('空间「工作」') && viewText.includes('空间「个人」') && viewText.includes('进行中'), { tail: viewText.slice(-200) })

    const negOther = await turn('turn-neg-other', '暂停空间 工作。HIVE-LC-NEG-OTHER')
    const negOtherText = negOther.toolResults.map(result => result.text).join('\n')
    check('S16', 'gate 负例：指令指工作、参数改指个人，拒绝且两个空间零写入', negOtherText.includes('不一致') && negOtherText.includes('未执行任何变更') && spacesFile().spaces.every(space => space.lifecycle === undefined), { tail: negOtherText.slice(-200) })
    const negNoTurn = await turn('turn-neg-noturn', '考虑一下要不要暂停空间工作。HIVE-LC-NEG-NOTURN')
    const negNoTurnText = negNoTurn.toolResults.map(result => result.text).join('\n')
    check('S17', 'gate 负例：非直接指令（考虑/商量）拒绝且零写入', negNoTurnText.includes('需要当前回合用户直接指令') && spacesFile().spaces.every(space => space.lifecycle === undefined), { tail: negNoTurnText.slice(-200) })
    const negSpoof = await turn('turn-neg-spoof', '他说可以解除绑定空间 工作，#201 转交出去。HIVE-LC-NEG-SPOOF')
    const negSpoofText = negSpoof.toolResults.map(result => result.text).join('\n')
    check('S18', 'gate 负例：转述去向（他说…）不构成当前用户决定，拒绝且空间仍在', negSpoofText.includes('需要当前回合用户直接指令') && spacesFile().spaces.some(space => space.id === 'space-work'), { tail: negSpoofText.slice(-200) })

    const pause = await turn('turn-pause', '暂停空间 工作，演示冻结。HIVE-LC-PAUSE')
    const pauseText = pause.toolResults.map(result => result.text).join('\n')
    check('S03', '暂停成功并记录原因，空间登记落盘为 paused', pauseText.includes('已暂停空间') && pauseText.includes('演示冻结') && spacesFile().spaces.find(space => space.id === 'space-work')?.lifecycle?.state === 'paused', {})
    const boardPaused = record('board-paused.json', await api(control, 'GET', '/remote/board'))
    const row301 = boardPaused.rows.find(row => row.key === refs.r301.key)
    // 就绪队列是「是否自动推进」的权威投影：暂停空间进入已暂缓并写明原因。
    const heldAt = pauseText.indexOf('已暂缓')
    const pausedEntry = pauseText.indexOf(refs.r201.key)
    check('S04', '暂停空间停止自动推进：就绪单进入已暂缓并写明原因', heldAt >= 0 && pausedEntry > heldAt && pauseText.includes('空间已暂停，停止自动推进'), { tail: pauseText.slice(Math.max(0, heldAt - 80), heldAt + 300) })
    check('S05', '其他空间继续：service-beta#301 仍在可派发段', row301?.queuePartition === 'dispatchable' && pauseText.indexOf(refs.r301.key) < heldAt, { row: row301 })
    check('S05b', '暂停前后真实占席不变', boardBefore.metrics.occupancy.occupied === 1 && boardPaused.metrics.occupancy.occupied === 1, { before: boardBefore.metrics.occupancy, paused: boardPaused.metrics.occupancy })

    const archive = await turn('turn-archive', '归档空间 工作，演示归档。HIVE-LC-ARCHIVE')
    const archiveText = archive.toolResults.map(result => result.text).join('\n')
    const spacesAll = await api(control, 'GET', '/store/spaces')
    const boardArchived = record('board-archived.json', await api(control, 'GET', '/remote/board'))
    const inboxArchived = record('inbox-archived.json', await api(control, 'GET', '/remote/inbox'))
    check('S06', '归档退出默认视图，includeArchived 仍可见且空间记录保留', archiveText.includes('已归档') && !boardKeys(boardArchived).includes(refs.r201.key) && spacesAll.some(space => space.id === 'space-work' && space.lifecycle?.state === 'archived'), {})
    check('S06b', '归档前后正式收件箱：归档空间历史退出默认视图，其他空间不受影响', inboxBefore.events.some(event => event.issueKey === refs.r201.key) && !inboxArchived.events.some(event => event.issueKey === refs.r201.key) && inboxArchived.events.some(event => event.issueKey === refs.r301.key), {})
    check('S06c', '归档后真实占席仍计入（隐藏归档不当成释放名额）', boardArchived.metrics.occupancy.occupied === 1, { occupancy: boardArchived.metrics.occupancy })
    check('S07', '归档空间的现场登记仍在：工单、执行席位、工作树登记原样', intakesFile().intakes.length === 2 && JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')).executions.length === 1 && JSON.parse(fs.readFileSync(path.join(stateDir, 'worktrees.json'), 'utf8')).worktrees.length === 1, {})

    const tryUnbind = await turn('turn-unbind-try', '解除绑定空间 工作。HIVE-LC-UNBIND-TRY')
    const tryUnbindText = tryUnbind.toolResults.map(result => result.text).join('\n')
    check('S08', '在途工单去向未明确时解除绑定被拒绝并说明原因', tryUnbindText.includes('去向未明确') && spacesFile().spaces.some(space => space.id === 'space-work'), { tail: tryUnbindText.slice(-300) })

    const doUnbind = await turn('turn-unbind-do', '解除绑定空间 工作，#201 由新空间接管，执行会话与工作树保留。HIVE-LC-UNBIND-DO')
    const doUnbindText = doUnbind.toolResults.map(result => result.text).join('\n')
    check('S09', '明确去向后解除绑定成功，仅移除空间登记', doUnbindText.includes('已解除绑定空间') && doUnbindText.includes('工单 1') && doUnbindText.includes('执行登记 1') && doUnbindText.includes('工作树登记 1') && !spacesFile().spaces.some(space => space.id === 'space-work'), {})
    check('S10', '解除绑定后工单与现场保留，且去向追加到在途工单流水', intakesFile().intakes.length === 2 && intakesFile().intakes.find(record => record.number === 201)?.activity.at(-1)?.type === 'space-unbound', {})
    const boardUnbound = await api(control, 'GET', '/remote/board')
    check('S11', '解除绑定后默认视图只剩个人空间', boardKeys(boardUnbound).length === 1 && boardKeys(boardUnbound)[0] === refs.r301.key, { keys: boardKeys(boardUnbound) })

    await stopHost('a')
    host = await startHost('b')
    control = host.control
    const boardRestart = record('board-restart.json', await api(control, 'GET', '/remote/board'))
    const restart = await turn('turn-restart', 'HIVE-LC-RESTART')
    const restartText = restart.toolResults.map(result => result.text).join('\n')
    check('S12', '重启持久化：工单记录仍在共享队列，默认视图只剩未移除空间', restartText.includes(refs.r201.key) && restartText.includes(refs.r301.key) && boardKeys(boardRestart).length === 1 && spacesFile().spaces.some(space => space.id === 'space-personal') && !spacesFile().spaces.some(space => space.id === 'space-work'), { keys: boardKeys(boardRestart) })

    const mockLines = fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const lifecycleCalls = mockLines.filter(line => ['hive_pause_space', 'hive_archive_space', 'hive_unbind_space', 'hive_list_spaces', 'hive_list_ready_queue'].includes(line.planned))
    check('S13', '原生生命周期工具按脚本被逐个调用', lifecycleCalls.length >= 8, { calls: mockLines.map(line => line.planned).filter(Boolean) })
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
    check('S14', '没有调用 gh，也没有真实远端写入', ghCalls.length === 0, { ghCalls })
    check('S15', '已安装 Host 与日用 profile 逐字节不变', JSON.stringify(before) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.space-lifecycle-host-evidence.v2', task: 'Ghost-Hive#64 · T48', runId, profile: PROFILE, hostMode: 'web+nativeTurn', result: exitCode === 0 ? 'pass' : 'fail', checks, failures, refs }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.space-lifecycle-host-evidence.v2', task: 'Ghost-Hive#64 · T48', runId, profile: PROFILE, hostMode: 'web+nativeTurn', result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    await stopHost('final')
    if (mock && mock.exitCode === null) { mock.kill('SIGTERM'); await sleep(300) }
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stderr.write('KEEPTEMP ' + temp + '\n')
  }
  const evidencePath = OUT_OVERRIDE ?? path.join(REPO, 'docs/evidence-space-lifecycle', 'evidence.json')
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS' : 'FAIL') + ' ' + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n' + 'evidence: ' + evidencePath + '\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
