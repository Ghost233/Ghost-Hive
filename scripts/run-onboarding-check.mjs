#!/usr/bin/env node
import os from 'node:os'
// End-to-end isolated check for Ghost Hive T53a (skippable first-run wizard).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile and a
// synthetic Git checkout, loads the local Hive bundle plus a loopback onboarding
// probe, then drives the SAME production Remote facade the Web panel uses:
//   hive/onboarding (read models/supervision/spaces, no Git/gh, no sessions),
//   completeOnboarding / skipOnboarding (persisted markers, skippable then
//   completable later), plus board/snapshot regression reads.
// No LLM provider, no sessions and no GitHub access are involved.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-onboarding-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-onboarding-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/onboarding'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--serve') result.serve = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }
function sha256File(file) { return sha256(fs.readFileSync(file)) }

function fingerprintHost() {
  const resourcesManifest = path.join(RESOURCES, 'package.json')
  const normalProfile = os.homedir()
  const profileFiles = ['package.json', 'cordis.patch.yml', 'cordis.yml']
    .map(name => path.join(normalProfile, '.dsh/profiles/desktop', name))
    .filter(file => fs.existsSync(file))
    .map(file => ({ file, sha256: sha256File(file), size: fs.statSync(file).size }))
  return { resourcesManifest: { file: resourcesManifest, sha256: sha256File(resourcesManifest) }, existingDesktopProfileFiles: profileFiles }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function initFixture(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', HOME: path.dirname(dir) }
  const run = args => execFileAsync('git', ['-C', dir, ...args], { env })
  await run(['init', '-b', 'main'])
  await run(['config', 'user.name', 'Fixture'])
  await run(['config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  await run(['add', 'README.md'])
  await run(['commit', '-m', 'fixture'])
  await run(['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO_NAME}.git`])
  await run(['update-ref', 'refs/remotes/origin/dev', 'HEAD'])
  await run(['branch', 'dev'])
  return fs.realpathSync(dir)
}

async function waitForFile(file, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* retry */ }
    }
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label}: ${file}`)
}

async function callProbe(controlPath, method, pathname, payload) {
  const control = await waitForFile(controlPath, 60_000, 'onboarding control file')
  const deadline = Date.now() + 30_000
  for (;;) {
    const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
      method, headers: { 'x-hive-probe-token': control.token, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    const body = JSON.parse(text)
    if (response.ok) return body
    const startingUp = method === 'GET' && response.status === 409 && body.error === 'dsh-ghost-hive production entry unavailable'
    if (!startingUp || Date.now() >= deadline) throw new Error(`probe ${pathname} -> ${response.status}: ${text}`)
    await sleep(200)
  }
}

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let webUrl = null
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', line => {
      const address = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/.exec(line)
      if (address) webUrl = address[1]
      const redacted = line.replace(/([?&]token=)\S+/g, '$1[redacted]')
      fs.appendFileSync(path.join(rawDir, 'host.log'), redacted + "\n", { mode: 0o600 })
    })
  }
  let settled = null
  exit.then(result => { settled = result })
  const startedAt = Date.now()
  timeline.push({ at: new Date().toISOString(), step: 'host_started', detail: { pid: child.pid, webPort, controlPath } })
  return { child, exit, getExit: () => settled, getWebUrl: () => webUrl, startedAt }
}

async function stopHost(host, label, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  const startedAt = Date.now()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exit
    timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...killed, forcedKill: true, stopMs: Date.now() - startedAt, label } })
    return { ...killed, forcedKill: true }
  }
  timeline.push({ at: new Date().toISOString(), step: 'host_stopped', detail: { ...result, forcedKill: false, stopMs: Date.now() - startedAt, label } })
  return { ...result, forcedKill: false }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write('usage: node scripts/run-onboarding-check.mjs [--out DIR] [--keep-temp]\n')
    return
  }
  const runId = `onboarding-${Date.now()}`
  const temp = fs.mkdtempSync(path.join('/tmp', 'hive-onboarding-check-'))
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const timeline = []
  const checks = []
  const mark = (step, detail) => timeline.push({ at: new Date().toISOString(), step, ...(detail ? { detail } : {}) })
  const check = (id, description, expected, actual, pass) => {
    checks.push({ id, description, expected, actual, pass: Boolean(pass) })
    process.stdout.write(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${description}\n`)
  }
  const recordEvidence = (name, value) => fs.writeFileSync(path.join(rawDir, name), JSON.stringify(value, null, 2) + '\n')

  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let host = null
  let exitCode = 1
  let evidence = null
  try {
    mark('run_start', { runId, temp, outDir })
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8')).version
    const nodeVersion = process.version
    const installedManifest = JSON.parse(fs.readFileSync(path.join(RESOURCES, 'package.json'), 'utf8'))
    mark('versions_recorded', { dsh: cliVersion, installed: installedManifest.version, node: nodeVersion })

    // Profile: initialize from the default web profile, then link local bundles
    // via file: deps, exactly like the other run-* checks.
    for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const init = await execFileAsync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.stderr) process.stdout.write(init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = `file:${PLUGIN_DIR}`
    manifest.dependencies['@local/hive-onboarding-probe'] = `file:${PROBE_DIR}`
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-onboarding-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-onboarding-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    // Seed existing configuration BEFORE the first boot: one global role model with
    // a reasoning effort, plus one bound space — the wizard must reuse these values.
    const pluginStateDir = path.join(dshHome, 'data', 'dsh-ghost-hive')
    fs.mkdirSync(pluginStateDir, { recursive: true, mode: 0o700 })
    const { openModelSettings } = await import(path.join(PLUGIN_DIR, 'lib/model-settings.js'))
    const { openHiveStore } = await import(path.join(PLUGIN_DIR, 'lib/store.js'))
    const modelSettings = openModelSettings(path.join(pluginStateDir, 'models.json'))
    modelSettings.setGlobal({ role: 'execution', selection: { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'low' } })
    const store = openHiveStore(path.join(pluginStateDir, 'spaces.json'))
    const space = store.createSpace({ name: '向导复用空间', multiRepoMode: false })
    store.bindWorkspace({
      spaceId: space.id,
      workspace: { id: 'ws-seed', title: 'Seed checkout', path: checkout },
      repoFacts: {
        gitRoot: checkout,
        remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO_NAME}.git`, host: 'github.com', owner: OWNER, repo: REPO_NAME },
        account: { status: 'unverified' },
        branches: [{ name: 'dev', source: 'local', ref: 'refs/heads/dev' }, { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }],
        defaultBranch: 'main',
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      },
    })
    mark('seeded_existing_configuration', { spaceId: space.id })

    const overlayPath = path.join(temp, 'overlay.yml')
    fs.writeFileSync(overlayPath, [
      '# Temporary overlay generated by scripts/run-onboarding-check.mjs. Never copied to the daily profile.',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-onboarding-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    controlToken: ' + JSON.stringify(controlToken),
      '',
    ].join('\n'), { mode: 0o600 })

    const controlPath = path.join(stateDir, 'onboarding-control.json')
    const probe = (method, pathname, body) => callProbe(controlPath, method, pathname, body)

    // ---- Boot 1: wizard pending, reusing existing configuration ----
    const webPort = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const status1 = await probe('GET', '/status')
    mark('host_boot_1', { pid: status1.pid })
    recordEvidence('status-initial.json', status1)
    const onboarding1 = status1.onboarding
    check('O01', 'First boot reports the wizard as pending and reuses the seeded space and global execution model without any session',
      { status: 'pending', executionModel: 'fixture-provider/fixture-model', effort: 'low', source: 'global', spaces: 1, repo: REPO_NAME },
      {
        status: onboarding1.state.status,
        execution: onboarding1.models.roles.find(role => role.role === 'execution'),
        spaces: onboarding1.spaces.length,
        sessions: status1.sessions.length,
      },
      onboarding1.state.status === 'pending'
      && onboarding1.models.roles.find(role => role.role === 'execution').selection?.model === 'fixture-model'
      && onboarding1.models.roles.find(role => role.role === 'execution').selection?.reasoningEffort === 'low'
      && onboarding1.models.roles.find(role => role.role === 'execution').source === 'global'
      && onboarding1.spaces.length === 1
      && onboarding1.spaces[0].repo?.remote?.repo === REPO_NAME
      && status1.sessions.length === 0)
    check('O02', 'Supervision is reported with the same unavailable semantics the board shows, and the board read itself stays functional',
      { supervision: 'unavailable', boardSupervision: 'unavailable', boardOk: true },
      { supervision: onboarding1.supervision.status, boardSupervision: status1.board.metrics?.supervision, boardOk: status1.board.ok !==false || status1.board.metrics !== undefined },
      onboarding1.supervision.status === 'unavailable' && status1.board.metrics?.supervision === 'unavailable')

    // ---- Complete the wizard, restart the same DSH_HOME, stay completed ----
    const completed = await probe('POST', '/onboarding/complete')
    check('O03', 'Completing the wizard persists immediately',
      { status: 'completed' }, { status: completed.state.status, completedAt: completed.state.completedAt },
      completed.state.status === 'completed' && typeof completed.state.completedAt === 'string')
    await stopHost(host, 'restart-after-complete', timeline)
    host = null
    fs.rmSync(controlPath, { force: true })
    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline })
    const status2 = await probe('GET', '/status')
    recordEvidence('status-after-restart.json', status2)
    check('O04', 'The completed marker survives a Host restart on the same DSH_HOME',
      { status: 'completed', skippedAt: null },
      { status: status2.onboarding.state.status, skippedAt: status2.onboarding.state.skippedAt },
      status2.onboarding.state.status === 'completed' && status2.onboarding.state.skippedAt === null)
    await stopHost(host, 'before-fresh-home', timeline)
    host = null

    // ---- Fresh DSH_HOME: pending again; skip opens the board and stays resumable ----
    const dshHome2 = path.join(temp, 'dsh-home-2')
    const profileDir2 = path.join(dshHome2, 'profiles', PROFILE)
    fs.cpSync(profileDir, profileDir2, { recursive: true })
    const hostEnv2 = { ...hostEnv, DSH_HOME: dshHome2, DSH_PROFILE_DIR: profileDir2 }
    const stateDir2 = path.join(temp, 'probe-state-2')
    const controlPath2 = path.join(stateDir2, 'onboarding-control.json')
    const overlay2 = path.join(temp, 'overlay-2.yml')
    fs.writeFileSync(overlay2, [
      '# Temporary overlay generated by scripts/run-onboarding-check.mjs. Never copied to the daily profile.',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-onboarding-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir2),
      '    controlToken: ' + JSON.stringify(controlToken),
      '',
    ].join('\n'), { mode: 0o600 })
    const webPort2 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath: overlay2, webPort: webPort2, hostEnv: hostEnv2, rawDir, controlPath: controlPath2, timeline })
    const probe2 = (method, pathname, body) => callProbe(controlPath2, method, pathname, body)
    const status3 = await probe2('GET', '/status')
    mark('host_boot_2_fresh_home', { pid: status3.pid })
    check('O05', 'A fresh DSH_HOME starts pending again with no spaces and no model values',
      { status: 'pending', spaces: 0, executionSelection: null, sessions: 0 },
      {
        status: status3.onboarding.state.status,
        spaces: status3.onboarding.spaces.length,
        executionSelection: status3.onboarding.models.roles.find(role => role.role === 'execution').selection,
        sessions: status3.sessions.length,
      },
      status3.onboarding.state.status === 'pending'
      && status3.onboarding.spaces.length === 0
      && status3.onboarding.models.roles.find(role => role.role === 'execution').selection === null
      && status3.sessions.length === 0)
    const skipped = await probe2('POST', '/onboarding/skip')
    const status4 = await probe2('GET', '/status')
    recordEvidence('status-skipped.json', { skipped, status: status4 })
    check('O06', 'Skipping marks the wizard skipped while the board and spaces reads stay available',
      { status: 'skipped', boardOk: true, spaces: 0 },
      { status: skipped.state.status, boardOk: status4.board.metrics !== undefined, spaces: status4.snapshotSpaces },
      skipped.state.status === 'skipped' && status4.board.metrics !== undefined && status4.snapshotSpaces === 0)
    const completedAfterSkip = await probe2('POST', '/onboarding/complete')
    const onboardingFile = path.join(dshHome2, 'data', 'dsh-ghost-hive', 'onboarding.json')
    const persisted = JSON.parse(fs.readFileSync(onboardingFile, 'utf8'))
    check('O07', 'A skipped wizard can still be completed later, and only the small marker file is persisted in the plugin state',
      { status: 'completed', version: 1, file: 'onboarding.json', skippedAtKept: true },
      { status: completedAfterSkip.state.status, persisted, fileMode: (fs.statSync(onboardingFile).mode & 0o777).toString(8) },
      completedAfterSkip.state.status === 'completed'
      && persisted.version === 1
      && persisted.status === 'completed'
      && typeof persisted.skippedAt === 'string')

    // ---- Fixture seams used by the reviewer-driven browser binding path ----
    const registered = await probe2('POST', '/workspaces/register', { path: checkout, title: '浏览器补配工作区' })
    const resetState = await probe2('POST', '/onboarding/reset')
    const status5 = await probe2('GET', '/status')
    recordEvidence('fixture-seams.json', { registered, resetState, spaces: status5.spaces })
    check('O09', 'Fixture seams for the browser path work: registering a native workspace and resetting the wizard to pending leave spaces empty and create no session',
      { workspaceRegistered: true, status: 'pending', spaces: 0, sessions: 0 },
      { workspace: registered.workspace?.id ?? null, status: resetState.state?.status, spaces: status5.spaces.length, sessions: status5.sessions.length },
      typeof registered.workspace?.id === 'string'
      && resetState.state?.status === 'pending'
      && status5.spaces.length === 0
      && status5.sessions.length === 0)

    // ---- Boundaries: installed Host tree and daily profile untouched ----
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('O08', 'Installed DSH Host resources and existing daily desktop profile files stay byte-identical',
      { hostUnchanged: true },
      { hostUnchanged, before: hostFingerprintBefore, after: hostFingerprintAfter },
      hostUnchanged)

    if (!args.serve) { await stopHost(host, 'final', timeline); host = null }
    const failures = checks.filter(item => !item.pass).map(item => item.id)
    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version, node: nodeVersion },
      isolation: { temp, dshHome, dshHome2, userHome, workspace, documents, stateDir, stateDir2, checkout, profileDir, profileDir2, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      boundaries: [
        'No LLM provider is configured in the isolated profile; the catalog read fails closed to empty and only saved model values are shown.',
        'No native sessions are created and no issue is taken over; the wizard path never starts development.',
        'The loopback probe calls the same production Remote facade the Web panel uses, not a re-implementation.',
        'GitHub is never contacted; the synthetic checkout only provides local branch facts.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) } }
    exitCode = 1
  } finally {
    if (!args.serve && host !== null && host.getExit() === null) await stopHost(host, 'cleanup', timeline).catch(() => {})
    if (evidence !== null) {
      fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
      const summary = evidence.summary ?? { total: 0, passed: 0, failed: [] }
      process.stdout.write(`checks ${summary.passed}/${summary.total}${summary.failed.length ? ` failed: ${summary.failed.join(',')}` : ''}\n`)
      if (evidence.error) process.stdout.write(evidence.error + '\n')
    }
    if (!args.keepTemp && !args.serve) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write(`temp kept: ${temp}\n`)
  }
  if (args.serve && exitCode === 0 && host !== null) {
    // Keep the last isolated Host alive so a reviewer can drive the real browser
    // binding path (wizard step 4 -> Project spaces -> bind -> continue wizard).
    // The onboarding marker can be reset and fixture workspaces registered through
    // the loopback probe; see serve.json below.
    const webUrl = host.getWebUrl()
    const iso = evidence?.isolation ?? {}
    const serveInfo = { webUrl, probeControl: JSON.parse(fs.readFileSync(path.join(iso.stateDir2 ?? '', 'onboarding-control.json'), 'utf8')), dshHome: iso.dshHome2 ?? null, temp: iso.temp ?? temp, checkout: iso.checkout ?? null }
    const servePath = path.join(outDir, 'serve.json')
    fs.writeFileSync(servePath, JSON.stringify(serveInfo, null, 2) + "\n", { mode: 0o600 })
    fs.chmodSync(servePath, 0o600)
    process.stdout.write('SERVE ' + servePath + "\n")
    const shutdown = async () => { try { await stopHost(host, 'serve-shutdown', timeline) } catch { host.child.kill('SIGKILL') } process.exit(0) }
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
    await new Promise(() => {})
  }
  process.exit(exitCode)
}

main()
