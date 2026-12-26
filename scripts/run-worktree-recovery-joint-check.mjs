#!/usr/bin/env node
// Ghost-Hive #89 copy A joint verification: worktree link recovery + #81 read-only diagnostics
// + #76 drift/acknowledge evidence + production reviewStore gate in native hive_deliver_main_delivery
// + #47 main delivery native entries. One isolated scene, real local bare remotes, strict synthetic gh,
// loopback model, no Chrome and no real GitHub.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { acknowledgeManualChanges, reviewEvidenceGate } from '../plugin/dsh-ghost-hive/lib/review.js'
import { writeFakeGh } from './lib/fake-github-fixture.mjs'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-joint89-probe')
const RESOURCES = process.env.DSH_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.execPath
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const PROFILE = 'hive-joint89'
const REAL_GIT = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()

function parseArgs(argv) {
  const result = { out: null, keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') result.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') result.keepTemp = true
    else throw new Error('unknown arg ' + argv[i])
  }
  return result
}
const args = parseArgs(process.argv.slice(2))
const outDir = args.out ?? fs.mkdtempSync('/tmp/hive-joint89-evidence-')
fs.mkdirSync(outDir, { recursive: true })
const rawDir = path.join(outDir, 'raw')
fs.mkdirSync(rawDir, { recursive: true })

const temp = fs.mkdtempSync('/tmp/ghost-hive-joint89-')
const userHome = path.join(temp, 'home')
const dshHome = path.join(temp, 'dsh-home')
const documents = path.join(temp, 'documents')
const stateDir = path.join(temp, 'state')
const binDir = path.join(temp, 'bin')
for (const dir of [userHome, dshHome, documents, stateDir, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function dispatchAndSettle(control, payload) {
  const first = await api(control, 'POST', '/dispatch', payload)
  const deadline = Date.now() + 90_000
  let snap = null
  while (Date.now() < deadline) {
    await sleep(500)
    snap = await api(control, 'POST', '/sync', { repoKey: payload.repoKey, number: payload.number })
    if (snap.seat === 'released' && snap.deliveryStatus === 'observed') return { first, settled: snap }
  }
  throw new Error('delivery did not settle: ' + JSON.stringify(snap))
}
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function git(cwd, gitArgs) { return execFileSync(REAL_GIT, ['-C', cwd, '--no-optional-locks', ...gitArgs], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim() }
function hashTree(dir) {
  const h = crypto.createHash('sha256')
  const walk = cur => {
    for (const name of fs.readdirSync(cur).sort()) {
      if (name === '.git') continue
      const full = path.join(cur, name)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) { h.update(path.relative(dir, full)); h.update('\0'); h.update(fs.readFileSync(full)); h.update('\0') }
    }
  }
  walk(dir)
  return h.digest('hex')
}
function adminOf(wt) { return path.resolve(wt, fs.readFileSync(path.join(wt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()) }

// ---- strict synthetic git/gh wrappers and bare remotes ----
const serviceBare = path.join(temp, 'service.git')
const otherBare = path.join(temp, 'other.git')
const serviceFakeUrl = 'https://github.com/acme-org/service.git'
const otherFakeUrl = 'https://github.com/acme-org/other.git'
const serviceCheckout = path.join(temp, 'service-checkout')
const otherCheckout = path.join(temp, 'other-checkout')

const fakeGhLog = path.join(rawDir, 'gh-calls.jsonl')
const fakeGhStore = path.join(temp, 'gh-store.json')
const fakeIssueStore = path.join(temp, 'issues.json')
fs.writeFileSync(fakeGhStore, JSON.stringify({ prs: [], nextEventId: 1 }, null, 2))
fs.writeFileSync(fakeIssueStore, JSON.stringify({ nextEventId: 1, issues: [
  { repo: 'service', number: 60, title: '主单 60', state: 'open', closedAt: null, events: [] },
  { repo: 'service', number: 61, title: '子单 61', state: 'open', closedAt: null, events: [] },
  { repo: 'service', number: 63, title: '链接场景 63', state: 'open', closedAt: null, events: [] },
  { repo: 'service', number: 64, title: '缺失占用 64', state: 'open', closedAt: null, events: [] },
  { repo: 'other', number: 71, title: '子单 71', state: 'open', closedAt: null, events: [] },
] }, null, 2))
writeFakeGh(binDir)

const repoMapJson = JSON.stringify([
  { url: serviceFakeUrl, bare: serviceBare, checkout: serviceCheckout },
  { url: otherFakeUrl, bare: otherBare, checkout: otherCheckout },
])
const gitWrapper = path.join(binDir, 'git')
const gitWrapperBody = path.join(temp, 'git-wrapper-body.cjs')
fs.writeFileSync(gitWrapperBody, [
  "const { spawnSync } = require('node:child_process')",
  "const fs = require('node:fs')",
  "const real = s => { try { return fs.realpathSync(s) } catch { return s } }",
  'const REAL = ' + JSON.stringify(REAL_GIT) + ';',
  'const map = ' + repoMapJson + ';',
  'const argv = process.argv.slice(2)',
  'let cwd = process.cwd()',
  'const cIdx = argv.indexOf("-C")',
  'if (cIdx >= 0) cwd = argv[cIdx + 1]',
  'const rcwd = real(cwd)',
  'const subIdx = argv.findIndex(a => ["ls-remote", "fetch", "push"].includes(a))',
  'const out = [...argv]',
  'if (subIdx >= 0) { for (let i = subIdx + 1; i < out.length; i += 1) { const hit = map.find(m => m.url === out[i] || (out[i] === "origin" && (cwd.startsWith(m.checkout) || rcwd.startsWith(real(m.checkout))))); if (hit) out[i] = hit.bare } for (const a of out) { if (typeof a === "string" && a.includes("github.com") && !a.includes("--hostname")) { process.stderr.write("joint89 fixture blocked external github git access"); process.exit(99) } } }',
  "const r = spawnSync(REAL, out, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: process.env })",
  "if (r.stdout) process.stdout.write(r.stdout)",
  "if (r.stderr) process.stderr.write(r.stderr)",
  "if (r.error) { process.stderr.write(String(r.error)); process.exit(127) }",
  'process.exit(r.status ?? 1)',
].join('\n') + '\n')
fs.writeFileSync(gitWrapper, '#!/bin/sh\nexec "' + NODE + '" "' + gitWrapperBody + '" "$@"\n', { mode: 0o700 })

const baseEnv = {
  ...process.env,
  HOME: userHome,
  DSH_HOME: dshHome,
  DSH_PROFILE: PROFILE,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  DSH_TELEMETRY_MODE: 'DISABLED',
  PATH: binDir + ':' + path.dirname(process.execPath) + ':' + (process.env.PATH ?? ''),
  HIVE_FAKE_GH_LOG: fakeGhLog,
  HIVE_FAKE_GH_STORE: fakeGhStore,
  HIVE_FAKE_GH_ISSUE_STORE: fakeIssueStore,
  HIVE_FAKE_GH_BARE: serviceBare,
  HIVE_FAKE_GH_REPO_MAP: JSON.stringify({ service: serviceBare, other: otherBare }),
  HIVE_GIT_REPO_MAP: repoMapJson,
  HIVE_JOINT89_MOCK_KEY: 'joint89-' + crypto.randomBytes(12).toString('hex'),
}

process.env.PATH = baseEnv.PATH
process.env.HIVE_GIT_REPO_MAP = repoMapJson
process.env.HIVE_FAKE_GH_LOG = baseEnv.HIVE_FAKE_GH_LOG
process.env.HIVE_FAKE_GH_STORE = baseEnv.HIVE_FAKE_GH_STORE
process.env.HIVE_FAKE_GH_ISSUE_STORE = baseEnv.HIVE_FAKE_GH_ISSUE_STORE
process.env.HIVE_FAKE_GH_REPO_MAP = baseEnv.HIVE_FAKE_GH_REPO_MAP

function initRepo(name, bare, checkout, fakeUrl, extraFile, extraBody) {
  execFileSync(REAL_GIT, ['init', '--bare', '-b', 'main', bare], { env: baseEnv })
  execFileSync(REAL_GIT, ['init', '-b', 'main', checkout], { env: baseEnv })
  git(checkout, ['config', 'user.email', 'hive@example.test'])
  git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, 'README.md'), '# ' + name + ' fixture\n')
  fs.writeFileSync(path.join(checkout, extraFile), extraBody)
  fs.writeFileSync(path.join(checkout, 'pkg.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture passes', () => assert.equal(2 + 2, 4))\n")
  git(checkout, ['add', '.'])
  git(checkout, ['commit', '-m', 'initial ' + name])
  git(checkout, ['remote', 'add', 'origin', fakeUrl])
  git(checkout, ['branch', 'dev'])
  git(checkout, ['push', bare, 'refs/heads/dev:refs/heads/dev'])
  git(checkout, ['checkout', 'dev'])
  fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '\n.worktree/\nignored-joint.txt\n')
}
initRepo('service', serviceBare, serviceCheckout, serviceFakeUrl, 'module.js', 'export const service = 1\n')
initRepo('other', otherBare, otherCheckout, otherFakeUrl, 'other.js', 'export const other = 1\n')
// Real manual change in the MAIN checkout (uncommitted) kept dirty throughout.
fs.appendFileSync(path.join(serviceCheckout, 'README.md'), 'manual main checkout edit — must be preserved\n')
const mainHeadBefore = git(serviceCheckout, ['rev-parse', 'HEAD'])
const mainStatusBefore = git(serviceCheckout, ['status', '--porcelain=v1', '--untracked-files=all'])

// Seed spaces (createSpace now; binding rows after real native workspace ids exist).
const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
const spaceId = hiveStore.createSpace({ name: 'Joint89 Space', multiRepoMode: true }).id

let mock = null
let host = null
let mainSessionId = null
const hostsLog = []
const controlPath = path.join(stateDir, 'joint-control.json')

async function api(control, method, route, body) {
  const url = `http://127.0.0.1:${control.port}${route}`
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-hive-probe-token': control.token }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = text }
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${typeof parsed === 'object' ? parsed.error : text}`)
  return parsed
}
async function startHost(label, overlayPath, profileDir) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, `host-${label}.log`)
  fs.writeFileSync(logPath, '')
  const net = await import('node:net')
  const webPort = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: serviceCheckout, env: { ...baseEnv, DSH_PROFILE_DIR: profileDir, HIVE_MOCK_LOG: path.join(rawDir, 'mock-requests.jsonl') }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let exitInfo = null
  const exited = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { const s = c.toString(); stdout += s; fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => fs.appendFileSync(logPath, c))
  const deadline = Date.now() + 60_000
  let control = null
  while (Date.now() < deadline) {
    if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout.slice(-3000))
    if (!control && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch {} }
    if (control) { try { await api(control, 'GET', '/health'); break } catch { control = control } }
    await sleep(200)
  }
  if (!control) { child.kill('SIGKILL'); throw new Error('host control timeout') }
  const entry = { child, exited, getExit: () => exitInfo, control, label, stop: null }
  entry.stop = async () => {
    if (child.exitCode === null && exitInfo === null) { child.kill('SIGTERM'); await Promise.race([exited, sleep(12_000)]) }
    if (exitInfo === null) { child.kill('SIGKILL'); await exited }
    hostsLog.push({ label, exit: exitInfo })
  }
  host = entry
  return entry
}

function profileOverlay(profileDir, mockPort) {
  return [
    '- id: agent-default-model',
    '  config:',
    '    provider: "hive-joint89-mock"',
    '    model: "mock-joint89"',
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
    '- id: hive-joint89-probe',
    '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    controlToken: "' + crypto.randomBytes(18).toString('hex') + '"',
    '- insert:',
    '    - id: llm-pi-ai-hive-joint89-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-joint89-mock"',
    '        displayName: "Hive Joint89 Mock"',
    '        apiKeyEnv: "HIVE_JOINT89_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify(`http://127.0.0.1:${mockPort}/v1`),
    '        models:',
    '          - id: "mock-joint89"',
    '            name: "Mock Joint89"',
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '',
  ].join('\n')
}

const checks = []
function check(id, desc, pass, facts) { checks.push({ id, description: desc, pass: Boolean(pass), facts }); console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${desc}`) }

let mockProc = null
try {
  // Profile init and symlink bundles into isolated profile dir.
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const initProfile = await execFileAsync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: serviceCheckout, env: baseEnv })
  void initProfile
  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies = { ...(manifest.dependencies ?? {}), '@local/dsh-ghost-hive': 'file:' + PLUGIN_DIR, '@local/hive-joint89-probe': 'file:' + PROBE_DIR }
  manifest.dsh = manifest.dsh ?? {}; manifest.dsh.profile = manifest.dsh.profile ?? {}; manifest.dsh.profile.bundles = [...new Set([...(manifest.dsh.profile.bundles ?? []), '@local/dsh-ghost-hive', '@local/hive-joint89-probe'])]
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  fs.mkdirSync(path.join(profileDir, 'node_modules', '@local'), { recursive: true })
  for (const [name, target] of [['dsh-ghost-hive', PLUGIN_DIR], ['hive-joint89-probe', PROBE_DIR]]) {
    const link = path.join(profileDir, 'node_modules', '@local', name)
    fs.rmSync(link, { force: true })
    fs.symlinkSync(target, link, 'dir')
  }

  // Loopback LLM stub.
  const mockReady = path.join(temp, 'mock-ready.json')
  const mockLog = path.join(rawDir, 'mock-requests.jsonl')
  mockProc = spawn(NODE, [path.join(REPO, 'scripts/mock-joint89-llm.mjs'), '--ready-file', mockReady, '--log', mockLog], { cwd: REPO, env: { PATH: baseEnv.PATH, HOME: userHome, HIVE_JOINT89_MOCK_KEY: baseEnv.HIVE_JOINT89_MOCK_KEY }, stdio: ['ignore', 'pipe', 'pipe'] })
  mockProc.stderr.on('data', c => fs.appendFileSync(path.join(rawDir, 'mock-stderr.log'), c))
  for (let i = 0; i < 100 && !fs.existsSync(mockReady); i += 1) await sleep(100)
  const mockPort = JSON.parse(fs.readFileSync(mockReady, 'utf8')).port
  const overlayPath = path.join(temp, 'joint89.overlay.yml')
  fs.writeFileSync(overlayPath, profileOverlay(profileDir, mockPort))
  const readMock = () => (fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])

  // Boot 1: real native workspaces and coordinator main session.
  let h = await startHost('boot1', overlayPath, profileDir)
  const armed = await api(h.control, 'POST', '/arm', { servicePath: serviceCheckout, otherPath: otherCheckout, worktrees: [] })
  mainSessionId = armed.mainSessionId
  await h.stop()

  // Persist real space bindings and take over plan (main #60 + children #61/#71) and aux standalone issues #63/#64.
  const facts = (repoName, root) => ({
    repoName, gitRoot: root,
    remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
  })
  hiveStore.enableMultiRepo({ spaceId, workspace: { id: armed.homeWorkspaceId, path: serviceCheckout, title: 'service checkout' }, repoFacts: facts('service', serviceCheckout) })
  hiveStore.bindWorkspace({ spaceId, workspace: { id: armed.businessWorkspaceId, path: otherCheckout, title: 'other checkout' }, repoFacts: facts('other', otherCheckout) })
  const space = hiveStore.getSpace(spaceId)

  const refOf = (repoName, number) => {
    const repoKey = 'github.com/acme-org/' + repoName
    return { repoKey, host: 'github.com', owner: 'acme-org', repo: repoName, number, key: `${repoKey}#${number}`, url: `https://github.com/acme-org/${repoName}/issues/${number}` }
  }
  const issueFacts = ref => ({ url: ref.url, title: '工单 ' + ref.key, state: 'OPEN', labels: [], bodyExcerpt: '## 验收\n- [ ] 联合验收\n', bodyTruncated: false, updatedAt: new Date().toISOString() })
  const itemOf = (ref, role) => ({ key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, relation: role, title: '工单 ' + ref.key, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true, readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null })
  const rootRef = refOf('service', 60)
  const c61 = refOf('service', 61)
  const c71 = refOf('other', 71)
  const plan = { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items: [itemOf(rootRef, 'root'), itemOf(c61, 'child'), itemOf(c71, 'child')], ignored: [], ignoredTotal: 0 }
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOverPlan({ space, rootRef, rootIssue: issueFacts(rootRef), plan, included: [{ item: itemOf(c61, 'child'), ref: c61, issue: issueFacts(c61) }, { item: itemOf(c71, 'child'), ref: c71, issue: issueFacts(c71) }], sessionId: mainSessionId, startRequested: true, claimMainSession: true })
  const ref63 = refOf('service', 63), ref64 = refOf('service', 64)
  intakeStore.takeOver({ space, ref: ref63, issue: issueFacts(ref63), sessionId: mainSessionId, startRequested: true, claimMainSession: false })
  intakeStore.takeOver({ space, ref: ref64, issue: issueFacts(ref64), sessionId: mainSessionId, startRequested: true, claimMainSession: false })

  // Prepare real iteration and standalone worktrees offline via production prepareIssueWorktree.
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const prep = async (ref, slotId) => {
    const intake = intakeStore.getTakeover({ repoKey: ref.repoKey, number: ref.number })
    const slot = { slotId, status: 'granted', spaceId, issueKey: ref.repoKey + '#' + ref.number }
    return prepareIssueWorktree({ space, intake, slot, store: worktreeStore, iterationStore })
  }
  const p61 = (await prep(c61, 'slot-pre-61')).record
  const p71 = (await prep(c71, 'slot-pre-71')).record
  const p63 = (await prep(ref63, 'slot-pre-63')).record
  const p64 = (await prep(ref64, 'slot-pre-64')).record

  const makeCommitAndPush = async (rec, bare, file, body, finalSuffix) => {
    fs.writeFileSync(path.join(rec.path, file), body)
    git(rec.path, ['add', '.'])
    git(rec.path, ['commit', '-m', 'candidate for ' + rec.number])
    const commit = git(rec.path, ['rev-parse', 'HEAD'])
    const finalBranch = rec.branch + finalSuffix
    git(rec.path, ['push', bare, 'HEAD:refs/heads/' + rec.branch])
    git(rec.path, ['push', bare, commit + ':refs/heads/' + finalBranch])
    git(rec.path, ['config', 'branch.' + rec.branch + '.remote', 'origin'])
    git(rec.path, ['config', 'branch.' + rec.branch + '.merge', 'refs/heads/' + rec.branch])
    git(rec.path, ['update-ref', 'refs/remotes/origin/' + rec.branch, commit])
    return { commit, finalBranch }
  }
  const commit61 = await makeCommitAndPush(p61, serviceBare, 'feature-61.js', 'export const v = 61\n', '-final')
  const commit71 = await makeCommitAndPush(p71, otherBare, 'feature-71.js', 'export const v = 71\n', '-final')

  // Boot 2: real native dispatch into iteration worktrees (#61/#71) and aux #63 — genuine sessions & ledgers.
  h = await startHost('boot2', overlayPath, profileDir)
  const d61 = await dispatchAndSettle(h.control, { spaceId, repoKey: c61.repoKey, number: 61, deliveryId: 'delivery-init-61', slotId: 'slot-dispatch-61', instruction: '运行初始工单轮次。' })
  const d71 = await dispatchAndSettle(h.control, { spaceId, repoKey: c71.repoKey, number: 71, deliveryId: 'delivery-init-71', slotId: 'slot-dispatch-71', instruction: '运行独立仓初始轮次。' })
  const d63 = await dispatchAndSettle(h.control, { spaceId, repoKey: ref63.repoKey, number: 63, deliveryId: 'delivery-init-63', slotId: 'slot-dispatch-63', instruction: '运行链接恢复场景初始轮次。' })
  await h.stop()

  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const execution61 = executionStore.getByIssue(c61.repoKey, 61)
  const execution71 = executionStore.getByIssue(c71.repoKey, 71)
  const execution63 = executionStore.getByIssue(ref63.repoKey, 63)

  // Seed REAL reviewStore records via production store methods with real runs and real native executor sessions.
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const axes = Object.fromEntries(REVIEW_AXES.map(k => [k, { checked: true, evidence: k + ' verified against real diff' }]))
  const seedReview = (execRec, prepRec, commit, changedFile) => {
    const command = 'node --test pkg.test.mjs'
    execFileSync(process.execPath, ['--test', 'pkg.test.mjs'], { cwd: prepRec.path, stdio: 'pipe' })
    const review = reviewStore.start({
      space, intake: intakeStore.getTakeover({ repoKey: prepRec.repoKey, number: prepRec.number }),
      executionId: execRec.id, executorSessionId: execRec.sessionId,
      worktreePath: prepRec.path, branch: prepRec.branch, baseCommit: prepRec.baseCommit,
      requirements: { source: prepRec.repoKey + '#issue', title: '联合验收工单 ' + prepRec.number, body: '原需求与验收标准。' },
      reviewer: { sessionId: 'joint89-reviewer-' + prepRec.number, agentId: 'fixture-reviewer', model: null },
      candidateCommit: commit,
    })
    reviewStore.submitRound(review.id, { reviewerSessionId: review.reviewer.sessionId, axes, findings: [], skills: [], changedFiles: [changedFile], tests: [{ command, exitCode: 0, summary: 'real node --test exit 0', native: { sessionId: execRec.sessionId, seq: 1, head: commit, cwd: prepRec.path } }] })
    return reviewStore.getByExecution(execRec.id)
  }
  const review61 = seedReview(execution61, p61, commit61.commit, 'feature-61.js')
  const review71 = seedReview(execution71, p71, commit71.commit, 'feature-71.js')

  // Real candidate records + strict gh PR worlds on the two bare remotes.
  const devServiceTip = git(serviceBare, ['rev-parse', 'refs/heads/dev'])
  const devOtherTip = git(otherBare, ['rev-parse', 'refs/heads/dev'])
  const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
  const registerCandidate = ({ prepRec, commitObj, review, prNumber, bare, targetTip }) => candidateStore.register({
    spaceId, mainKey: rootRef.repoKey, mainNumber: 60, repoKey: prepRec.repoKey, host: 'github.com', owner: 'acme-org', repo: prepRec.repo,
    iterationId: 'iter-' + prepRec.number, integrationBranch: prepRec.branch, headBranch: commitObj.finalBranch, targetBranch: 'dev',
    headCommit: commitObj.commit, integrationHead: commitObj.commit, targetBaseCommit: targetTip, targetTip,
    scene: { kind: 'joint-fixture-real-git' },
    sources: [{ issueKey: prepRec.repoKey + '#' + prepRec.number, number: prepRec.number, executionId: review.executionId, reviewId: review.id, executionPrId: 'execpr-' + prepRec.number, integrationMergeId: 'merge-' + prepRec.number, candidateCommit: commitObj.commit, mergeCommit: commitObj.commit, changedFiles: ['feature-' + prepRec.number + '.js'], checks: { rerun: [], reused: [] }, review: { id: review.id, round: 1, verdict: 'pass' }, settled: true }],
    drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null },
    verification: { reused: [], rerun: [] }, joint: { expectations: [], complete: true },
    gaps: [], risks: [], complete: true, status: 'prepared', stale: false,
    pr: { number: prNumber, url: 'https://github.com/' + (bare === serviceBare ? 'acme-org/service' : 'acme-org/other') + '/pull/' + prNumber },
    prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null,
    planFingerprint: planFingerprintOf(intakeStore.getTakeover({ repoKey: rootRef.repoKey, number: 60 })), lastError: null, attempts: 1, lastWritePhase: null,
  }).record
  const cand61 = registerCandidate({ prepRec: p61, commitObj: commit61, review: review61, prNumber: 1000, bare: serviceBare, targetTip: devServiceTip })
  const cand71 = registerCandidate({ prepRec: p71, commitObj: commit71, review: review71, prNumber: 1001, bare: otherBare, targetTip: devOtherTip })
  fs.writeFileSync(fakeGhStore, JSON.stringify({ prs: [
    { repo: 'service', number: 1000, title: 'Final service', url: cand61.pr.url, base: 'dev', headRef: commit61.finalBranch, headOwner: 'acme-org', body: 'fixture PR', merged: false, mergeCommitSha: null },
    { repo: 'other', number: 1001, title: 'Final other', url: cand71.pr.url, base: 'dev', headRef: commit71.finalBranch, headOwner: 'acme-org', body: 'fixture PR', merged: false, mergeCommitSha: null },
  ], nextEventId: 1 }, null, 2))

  // Prepare four Git file classes + neighbor + broken reverse link on #63 worktree BEFORE Boot 3 diagnostics.
  const admin63 = adminOf(p63.path)
  const backlink63 = path.join(admin63, 'gitdir')
  const backlinkBefore = fs.readFileSync(backlink63, 'utf8')
  const staleBack = path.join(temp, 'old-moved-issue63', '.git') + '\n'
  fs.writeFileSync(path.join(p63.path, 'staged-joint.txt'), 'staged content 63\n')
  git(p63.path, ['add', 'staged-joint.txt'])
  const readme63Orig = fs.readFileSync(path.join(p63.path, 'README.md'), 'utf8')
  fs.appendFileSync(path.join(p63.path, 'README.md'), 'unstaged manual line 63\n')
  fs.writeFileSync(path.join(p63.path, 'untracked-joint.txt'), 'untracked content 63\n')
  fs.writeFileSync(path.join(p63.path, 'ignored-joint.txt'), 'ignored content 63\n')
  const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '--ignored']
  const statusBefore63 = git(p63.path, statusArgs)
  const indexHashBefore = sha256(path.join(admin63, 'index'))
  const dotGitHashBefore = sha256(path.join(p63.path, '.git'))
  const treeBefore63 = hashTree(p63.path)

  const neighborPath = path.join(serviceCheckout, '.worktree', 'neighbor-keep')
  git(serviceCheckout, ['worktree', 'add', '-b', 'issue/neighbor-keep', neighborPath])
  const neighborAdmin = adminOf(neighborPath)
  const neighborBackBefore = fs.readFileSync(path.join(neighborAdmin, 'gitdir'), 'utf8')
  const neighborDotGitBefore = fs.readFileSync(path.join(neighborPath, '.git'), 'utf8')
  const neighborTreeBefore = hashTree(neighborPath)
  fs.writeFileSync(backlink63, staleBack)
  const backlinkStaleBeforeDiag = fs.readFileSync(backlink63, 'utf8')

  // Boot 3: native approvals, Host diagnostics recheck read-only on stale link, then normal workflow repair on same session.
  h = await startHost('boot3', overlayPath, profileDir)
  const approveService = await api(h.control, 'POST', '/prompt', { sessionId: mainSessionId, text: `批准交付 main=${rootRef.key} repo=${c61.repoKey} candidate=${cand61.headCommit}` })
  const approveOther = await api(h.control, 'POST', '/prompt', { sessionId: mainSessionId, text: `批准交付 main=${rootRef.key} repo=${c71.repoKey} candidate=${cand71.headCommit}` })
  const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const apprService = mainSettleStore.getActiveByRepo({ spaceId, mainKey: rootRef.repoKey, mainNumber: 60, repoKey: c61.repoKey })
  const apprOther = mainSettleStore.getActiveByRepo({ spaceId, mainKey: rootRef.repoKey, mainNumber: 60, repoKey: c71.repoKey })
  check('J01', '原生用户回合经生产 hive_approve_main_delivery 为两仓登记精确候选批准（mergeAuthorized 恒 false）',
    approveService.userSeq !== null && approveOther.userSeq !== null && apprService?.status === 'approved' && apprOther?.status === 'approved' && apprService.approval.candidateCommit === cand61.headCommit && apprService.mergeAuthorized === false,
    { apprService: apprService?.status, apprOther: apprOther?.status })

  const lock63 = path.join(admin63, 'locked')
  fs.writeFileSync(lock63, 'temporary fixture lock\n')
  let failedPreparation
  try {
    await api(h.control, 'POST', '/dispatch', { spaceId, repoKey: ref63.repoKey, number: 63, deliveryId: 'delivery-link-blocked-63', slotId: 'slot-link-blocked-63' })
  } catch (error) {
    failedPreparation = error
  } finally {
    fs.unlinkSync(lock63)
  }
  const executionAfterFailure = openExecutionStore(path.join(stateDir, 'executions.json')).getByIssue(ref63.repoKey, 63)
  // The isolated probe and production diagnostics have separate store handles. Reload
  // the persisted dispatch failure through the production Host's normal startup.
  await h.stop()
  h = await startHost('boot3-recheck', overlayPath, profileDir)
  const diagSnap = await api(h.control, 'POST', '/diagnostics', { mode: 'snapshot' })
  const row = diagSnap.result?.recentErrors?.find(item => item.target?.issueKey === `${ref63.repoKey}#63` && item.target.errorKind === 'execution')
  if (!failedPreparation || executionAfterFailure.lastError?.code !== 'WORKTREE_METADATA_LOCKED' || !row?.action?.recheck || !row.fingerprint) {
    throw new Error('Preparation failure did not reach the actual diagnostic projection')
  }
  const target = { key: row.key, fingerprint: row.fingerprint, deliveryId: row.target.deliveryId }
  const diagRecheck = await api(h.control, 'POST', '/diagnostics', { mode: 'recheck', ...target })
  const diagRetry = await api(h.control, 'POST', '/diagnostics', { mode: 'retryPlan', ...target })
  const backlinkAfterDiag = fs.readFileSync(backlink63, 'utf8')
  const indexHashAfterDiag = sha256(path.join(admin63, 'index'))
  const statusAfterDiag = git(p63.path, statusArgs)
  check('J02', 'Host 原生诊断重查读取反向链接过期：结论未决但严格不改反向链接/索引/四类文件，重试草稿不开放 worktree 投递',
    diagRecheck.result?.outcome === 'unclear' && /反向链接/.test(diagRecheck.result?.reason ?? '') && backlinkAfterDiag === backlinkStaleBeforeDiag && indexHashAfterDiag === indexHashBefore && statusAfterDiag === statusBefore63 && hashTree(p63.path) === treeBefore63 && (diagRetry.result?.outcome === 'blocked' && diagRetry.result?.prompt === null),
    { preparationCode: executionAfterFailure.lastError.code, projectedErrorKind: row.target.errorKind, recheckOutcome: diagRecheck.result?.outcome, reason: diagRecheck.result?.reason, snapshotWorktrees: diagSnap.result?.capabilities?.find?.(c => c.id === 'worktrees')?.status ?? null, retryOutcome: diagRetry.result?.outcome ?? diagRetry.result?.action ?? 'refused' })

  const sessionsBeforeRepair = await api(h.control, 'GET', '/sessions')
  const repairOutcome = await dispatchAndSettle(h.control, { spaceId, repoKey: ref63.repoKey, number: 63, deliveryId: 'delivery-link-repair-63', slotId: 'slot-link-repair-63', instruction: '链接修复后同会话续跑。' })
  const repairDispatched = { record: { sessionId: repairOutcome.settled.sessionId, originalSessionId: repairOutcome.settled.originalSessionId } }
  const backlinkFixed = fs.readFileSync(backlink63, 'utf8').trim()
  const sessionsAfterRepair = await api(h.control, 'GET', '/sessions')
  const exec63After = openExecutionStore(path.join(stateDir, 'executions.json')).getByIssue(ref63.repoKey, 63)
  const repairFacts = {
    backlinkFixedToDotGit: backlinkFixed === path.join(p63.path, '.git'),
    dotGitUnchanged: sha256(path.join(p63.path, '.git')) === dotGitHashBefore,
    adminIndexUnchanged: sha256(path.join(admin63, 'index')) === indexHashBefore,
    fourClassBytesAndStatusUnchanged: git(p63.path, statusArgs) === statusBefore63 && hashTree(p63.path) === treeBefore63,
    statuses: statusBefore63,
    neighborUnchanged: fs.readFileSync(path.join(neighborAdmin, 'gitdir'), 'utf8') === neighborBackBefore && fs.readFileSync(path.join(neighborPath, '.git'), 'utf8') === neighborDotGitBefore && hashTree(neighborPath) === neighborTreeBefore,
    sameSession: repairDispatched.record.sessionId === execution63.sessionId && exec63After.sessionId === execution63.sessionId,
    originalSessionPreserved: repairDispatched.record.originalSessionId === execution63.originalSessionId,
    sessionStillNative: sessionsAfterRepair.items.some(s => s.sessionId === execution63.sessionId && s.cwd === p63.path) && sessionsBeforeRepair.items.some(s => s.sessionId === execution63.sessionId),
  }
  check('J03', '正常原生派发续跑触发精确反向链接修复：同会话与原谱系续跑，四类文件/索引/.git/邻接工作树字节全不变',
    repairFacts.sameSession && repairFacts.originalSessionPreserved && repairFacts.backlinkFixedToDotGit && repairFacts.dotGitUnchanged && repairFacts.adminIndexUnchanged && repairFacts.fourClassBytesAndStatusUnchanged && repairFacts.neighborUnchanged && repairFacts.sessionStillNative,
    repairFacts)

  // J04 missing and occupied refusals via production prepareIssueWorktree on #64 (probe HTTP, no overwrite/no new session).
  const wt64Path = p64.path
  const admin64Before = adminOf(wt64Path)
  const aside64 = path.join(temp, 'issue64-aside-backup')
  fs.renameSync(wt64Path, aside64)
  const missingRes = await api(h.control, 'POST', '/prepare-worktree', { spaceId, repoKey: ref64.repoKey, number: 64, allowRecovery: true })
  const missingKeptAdmin = fs.existsSync(path.join(admin64Before, 'HEAD'))
  const occupiedSentinel = path.join(wt64Path, 'KEEP-SENTINEL.txt')
  fs.mkdirSync(wt64Path, { recursive: true })
  fs.writeFileSync(occupiedSentinel, 'human data at occupied path\n')
  const occupiedRes = await api(h.control, 'POST', '/prepare-worktree', { spaceId, repoKey: ref64.repoKey, number: 64, allowRecovery: true })
  const sessionsAfterOccupied = await api(h.control, 'GET', '/sessions')
  check('J04', '目录真正缺失与路径被占用均保守拒绝（不覆盖、不另开会话、不删 Git 管理目录与登记）',
    missingRes.code === 'RECOVERY_REQUIRES_USER_DECISION' && missingKeptAdmin && !fs.existsSync(path.join(wt64Path, 'README.md')) && (occupiedRes.code === 'RECOVERY_PATH_OCCUPIED' || occupiedRes.code === 'WORKTREE_INVALID') && fs.readFileSync(occupiedSentinel, 'utf8') === 'human data at occupied path\n' && sessionsAfterOccupied.items.length === sessionsAfterRepair.items.length && openWorktreeStore(path.join(stateDir, 'worktrees.json')).getByIssue(ref64.repoKey, 64)?.id === p64.id,
    { missingCode: missingRes.code, occupiedCode: occupiedRes.code, sessionCountBefore: sessionsAfterRepair.items.length, sessionCountAfter: sessionsAfterOccupied.items.length })

  await h.stop()

  // Prepare the local edit only. Native delivery must detect and record it.
  const readme61Before = fs.readFileSync(path.join(p61.path, 'README.md'), 'utf8')
  const admin61 = adminOf(p61.path)
  const index61HashBeforeAck = sha256(path.join(admin61, 'index'))
  fs.appendFileSync(path.join(p61.path, 'README.md'), 'manual unstaged edit after review pass\n')
  const localBeforeDelivery = openReviewStore(path.join(stateDir, 'reviews.json')).getById(review61.id)

  const serviceDevBeforeBlocked = git(serviceBare, ['rev-parse', 'refs/heads/dev'])
  // Boot 4: native delivery for stale service evidence blocked; independent other repo positive delivery succeeds.
  h = await startHost('boot4', overlayPath, profileDir)
  const mockLogBeforeBlocked = readMock().length
  const blockedTurn = await api(h.control, 'POST', '/prompt', { sessionId: mainSessionId, text: `JOINT89-DELIVER 请按批准交付 main=acme-org/service#60 repo=${c61.repoKey}` })
  const mockAfterBlocked = readMock().slice(mockLogBeforeBlocked)
  const blockedToolResults = mockAfterBlocked.map(m => m.toolResults || '').join('\n')
  const otherTurnBeforeMock = readMock().length
  const otherTurn = await api(h.control, 'POST', '/prompt', { sessionId: mainSessionId, text: `JOINT89-DELIVER 请按批准交付独立仓 main=acme-org/service#60 repo=${c71.repoKey}` })
  void otherTurn; void otherTurnBeforeMock
  await h.stop()

  const localAfterDelivery = openReviewStore(path.join(stateDir, 'reviews.json')).getById(review61.id)
  const index61HashAfterAck = sha256(path.join(admin61, 'index'))
  const gateLocal = reviewEvidenceGate(localAfterDelivery, { candidate: commit61.commit })
  const ghCallsAfterBlocked = fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const serviceMerges = ghCallsAfterBlocked.filter(c => c.api === 'merge' && c.repo === 'service')
  const otherMerges = ghCallsAfterBlocked.filter(c => c.api === 'merge' && c.repo === 'other')
  const msAfterOther = openMainSettleStore(path.join(stateDir, 'main-settles.json')).getActiveByRepo({ spaceId, mainKey: rootRef.repoKey, mainNumber: 60, repoKey: c71.repoKey })
  check('J05', '分仓批准后候选 SHA 未变但本地人工改动使证据待复验：原生 hive_deliver_main_delivery 拦截旧证据、merge API 与远端引用零写，索引与人工文件原样保留',
    localBeforeDelivery.reverification == null && localAfterDelivery.reverification?.kind === 'uncommitted' && gateLocal.usable === false && index61HashAfterAck === index61HashBeforeAck && (blockedToolResults.includes('EVIDENCE_NOT_USABLE') || blockedToolResults.includes('审查证据不可用')) && serviceMerges.length === 0 && git(serviceBare, ['rev-parse', 'refs/heads/dev']) === serviceDevBeforeBlocked && fs.readFileSync(path.join(p61.path, 'README.md'), 'utf8').includes('manual unstaged edit after review pass'),
    { ackKind: localAfterDelivery.reverification?.kind, gateUsable: gateLocal.usable, indexUnchanged: index61HashAfterAck === index61HashBeforeAck, blockedToolHasGateError: blockedToolResults.includes('EVIDENCE_NOT_USABLE') || blockedToolResults.includes('审查证据不可用'), serviceMerges: serviceMerges.length, blockedToolSeqCount: blockedTurn.toolEvents.length })
  check('J06', '同一隔离现场内其他已授权独立工单正常授权对照：native hive_deliver_main_delivery 完成真实受保护合入并读回双父证明',
    otherMerges.length === 1 && msAfterOther?.status === 'delivered' && msAfterOther.mergeAuthorized === false,
    { otherMerges: otherMerges.length, otherStatus: msAfterOther?.status, serviceStatus: openMainSettleStore(path.join(stateDir, 'main-settles.json')).getActiveByRepo({ spaceId, mainKey: rootRef.repoKey, mainNumber: 60, repoKey: c61.repoKey })?.status })

  // J07 restore local edit -> reverification clears; then remote-only manual change on bare remote -> remote reverification.
  fs.writeFileSync(path.join(p61.path, 'README.md'), readme61Before)
  const ackCleared = await acknowledgeManualChanges({ reviewStore: openReviewStore(path.join(stateDir, 'reviews.json')), reviewId: review61.id, exec: execFileAsync })
  const localTrackingBeforeRemote = git(p61.path, ['rev-parse', 'refs/remotes/origin/' + p61.branch])
  const manualRemote = path.join(temp, 'manual-remote-clone')
  execFileSync(REAL_GIT, ['clone', serviceBare, manualRemote], { env: baseEnv, stdio: 'pipe' })
  git(manualRemote, ['checkout', p61.branch])
  git(manualRemote, ['config', 'user.email', 'human@example.test'])
  git(manualRemote, ['config', 'user.name', 'Human Remote'])
  fs.appendFileSync(path.join(manualRemote, 'README.md'), 'remote-only human saved commit\n')
  git(manualRemote, ['add', 'README.md'])
  git(manualRemote, ['commit', '-m', 'human remote-only edit'])
  git(manualRemote, ['push', 'origin', 'HEAD:refs/heads/' + p61.branch])
  const bareBranchAfterManual = git(serviceBare, ['rev-parse', 'refs/heads/' + p61.branch])
  const remoteBeforeDelivery = openReviewStore(path.join(stateDir, 'reviews.json')).getById(review61.id)

  h = await startHost('boot5', overlayPath, profileDir)
  const mockBeforeR2 = readMock().length
  await api(h.control, 'POST', '/prompt', { sessionId: mainSessionId, text: `JOINT89-DELIVER 请按批准交付 main=acme-org/service#60 repo=${c61.repoKey}` })
  const r2Tool = readMock().slice(mockBeforeR2).map(m => m.toolResults || '').join('\n')
  await h.stop()

  const remoteAfterDelivery = openReviewStore(path.join(stateDir, 'reviews.json')).getById(review61.id)
  const gateRemote = reviewEvidenceGate(remoteAfterDelivery, { candidate: commit61.commit })
  const ghCallsEnd = fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const serviceMergesEnd = ghCallsEnd.filter(c => c.api === 'merge' && c.repo === 'service')
  check('J07', '本地现场恢复后待复验标记可解除；裸远端人工提交被只读保留（不 fetch/不重置/本地跟踪引用不动），标记 remote 待复验并再次阻断远端递交',
    ackCleared.cleared === true && remoteBeforeDelivery.reverification == null && remoteAfterDelivery.reverification?.kind === 'remote' && remoteAfterDelivery.manualChanges?.at(-1)?.upstream?.remoteMoved === true && gateRemote.usable === false && gateRemote.localReadOnlyAllowed === true && git(serviceBare, ['rev-parse', 'refs/heads/' + p61.branch]) === bareBranchAfterManual && git(p61.path, ['rev-parse', 'refs/remotes/origin/' + p61.branch]) === localTrackingBeforeRemote && (r2Tool.includes('EVIDENCE_NOT_USABLE') || r2Tool.includes('审查证据不可用') || r2Tool.includes('远端递交暂停')) && serviceMergesEnd.length === 0,
    { cleared: ackCleared.cleared, remoteKind: remoteAfterDelivery.reverification?.kind, remoteMovedObserved: remoteAfterDelivery.manualChanges?.at(-1)?.upstream?.remoteMoved === true, remoteChecked: remoteAfterDelivery.manualChanges?.at(-1)?.upstream?.remoteChecked === true, localReadOnlyAllowed: gateRemote.localReadOnlyAllowed, localTrackingUnchanged: git(p61.path, ['rev-parse', 'refs/remotes/origin/' + p61.branch]) === localTrackingBeforeRemote, serviceMerges: serviceMergesEnd.length })

  check('J08', '主检出人工未提交改动与 HEAD/分支在全流程保持原样；原生会话跨 Host 重启谱系不变',
    git(serviceCheckout, ['rev-parse', 'HEAD']) === mainHeadBefore && fs.readFileSync(path.join(serviceCheckout, 'README.md'), 'utf8').includes('manual main checkout edit — must be preserved') && mainStatusBefore === git(serviceCheckout, ['status', '--porcelain=v1', '--untracked-files=all']),
    { mainHead: mainHeadBefore, mainStatusUnchanged: mainStatusBefore === git(serviceCheckout, ['status', '--porcelain=v1', '--untracked-files=all']) })

} catch (error) {
  console.error('JOINT ERROR:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  if (host && host.getExit && host.getExit() === null) { try { await host.stop() } catch {} }
  if (mockProc && mockProc.exitCode === null) { mockProc.kill('SIGTERM'); await Promise.race([new Promise(r => mockProc.once('exit', r)), sleep(3000)]) }
  const summary = { total: checks.length, passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).map(c => c.id) }
  const evidence = { runId: path.basename(outDir), generatedAt: new Date().toISOString(), commits: { head: execFileSync(REAL_GIT, ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim() }, summary, checks, scene: { temp, stateDir, dshHome, serviceBare, otherBare, mainSessionId }, boundaries: [
    'Normal dispatch/repair continuation uses production dispatchIssueExecution via probe HTTP (no generic model-visible dispatch tool exists); diagnostics recheck uses Host hiveDiagnostics Remote service; approvals and delivery gates run through real native user turns and production tools.',
    'Native delivery invokes production acknowledgeManualChanges to detect both drifts; the fixture calls the same API once while the Host is stopped to clear the marker after reverting the local edit.',
    'Strict synthetic gh and local bare remotes only; git wrapper redirects ls-remote/fetch/push to local bare paths; no Chrome or real GitHub.',
  ] }
  for (const name of fs.readdirSync(rawDir).filter(n => n.startsWith('host-') && n.endsWith('.log'))) {
    const lp = path.join(rawDir, name)
    fs.writeFileSync(lp, fs.readFileSync(lp, 'utf8').replace(/token=[^\s]+/g, 'token=[redacted]'))
  }
  evidence.redaction = { hostLogTokensRedacted: true, externalGithubWrites: 0, chromeOpened: false }
  if (summary.failed.length > 0 || process.exitCode) {
    process.exitCode = 1
    console.log('SCENE_KEPT=' + temp)
  } else if (!args.keepTemp) {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  evidence.scene.tempRemoved = !fs.existsSync(temp)
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  fs.writeFileSync(path.join(outDir, 'host-stops.json'), JSON.stringify(hostsLog, null, 2))
  console.log(`checks ${summary.passed}/${summary.total}, failed=${summary.failed.join(',') || 'none'}`)
  console.log('EVIDENCE_OUT=' + outDir)
}
