#!/usr/bin/env node
// End-to-end isolated HOST check for Ghost Hive T38 (#47) 分仓批准与整体关单.
//
// Boots the real installed DSH Host against a throwaway profile with the REAL
// production dsh-ghost-hive plugin (its hive_approve_main_delivery tool is the entry
// under test), a control probe and a loopback model. The coordination repository
// and two business repositories use temporary bare remotes and a synthetic gh.
// The production ledgers (spaces/intakes/final-candidates) are imported into the
// isolated state dir, then native user turns drive the production tool: one real
// per-repo approval, plus ordinary discussion / wrong space / unapproved repo which
// must stay write-free. No real GitHub access.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { buildDeliveryInbox } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openCleanupStore } from '../plugin/dsh-ghost-hive/lib/cleanup-store.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openJointSource } from '../plugin/dsh-ghost-hive/lib/joint-source.js'
import { planDeliveredCleanup, reclaimDeliveredResources, summarizeCleanupPlan } from '../plugin/dsh-ghost-hive/lib/cleanup.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-main-settle-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const PROFILE = 'hive-main-settle-host'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const BUSINESS_REPO = 'other'
const COORD = 'coord'
const ISSUE_NUMBER = 60
const TARGET = 'main'
const CANDIDATE_BRANCH = 'dev-acme--org-service-60-final'
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/main-settle-host'), keepTemp: false, browser: false, cleanupPreview: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--browser') result.browser = true
    else if (arg === '--cleanup-preview') result.cleanupPreview = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env });
  return stdout.trim()
}

/** Strict git wrapper: maps ONLY the two fixture https URLs to this run's throwaway bare remotes; rejects every other network URL. */
function writeFakeGit(binDir) {
  const wrapper = path.join(binDir, 'git')
  const src = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    "import { spawnSync } from 'node:child_process'",
    'const argv = process.argv.slice(2)',
    'const mapRaw = process.env.HIVE_FAKE_GIT_REMOTE_MAP || "{}" ',
    'const remoteMap = JSON.parse(mapRaw)',
    'const logPath = process.env.HIVE_FAKE_GIT_LOG',
    'const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n") }',
    'const isNetworkUrl = (value) => /^(?:https?|ssh|git):\\/\\//i.test(value) || /^git@[^:/\\s]+:/i.test(value)',
    'const rewritten = argv.map((arg) => {',
    '  if (Object.prototype.hasOwnProperty.call(remoteMap, arg)) {',
    '    log({ event: "rewrite", from: arg, to: remoteMap[arg] })',
    '    return remoteMap[arg]',
    '  }',
    '  if (isNetworkUrl(arg)) {',
    '    log({ event: "reject-network", url: arg })',
    '    process.stderr.write("fake git: network URL blocked in isolated host check: " + arg + "\\n")',
    '    process.exit(2)',
    '  }',
    '  return arg',
    '})',
    'const result = spawnSync("/usr/bin/git", rewritten, { stdio: "inherit", env: process.env })',
    'if (result.error) { process.stderr.write(String(result.error) + "\\n"); process.exit(1) }',
    'process.exit(result.status ?? 1)',
  ].join('\n')
  fs.writeFileSync(wrapper, src, { mode: 0o700 })
  return wrapper
}

/** Strict synthetic gh matching run-main-settle-check.mjs REST contract; maps repo -> throwaway bare remote via HIVE_FAKE_GH_BARE_MAP. */
function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  const src = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    "import os from 'node:os'",
    "import { execFileSync } from 'node:child_process'",
    'const argv = process.argv.slice(2)',
    'const logPath = process.env.HIVE_FAKE_GH_LOG',
    'const storePath = process.env.HIVE_FAKE_GH_STORE',
    'const bareMap = JSON.parse(process.env.HIVE_FAKE_GH_BARE_MAP || "{}")',
    'const issueStorePath = process.env.HIVE_FAKE_GH_ISSUE_STORE',
    'const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : { prs: [], nextEventId: 1 }',
    'const save = () => fs.writeFileSync(storePath, JSON.stringify(store, null, 2))',
    'const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n")',
    'const fail = (message, code = 2) => { process.stderr.write(message + "\\n"); process.exit(code) }',
    'if (argv[0] !== "api") fail("fake gh: only gh api REST paths are supported, got: " + argv.join(" "))',
    'const tokens = argv.slice(1)',
    'const pathIndex = tokens.findIndex((token) => token.startsWith("repos/") || token === "user")',
    'const pathArg = pathIndex >= 0 ? tokens[pathIndex] : ""',
    'if (pathArg === "user") {',
    '  log({ api: "user" })',
    '  if (tokens.includes("--jq")) process.stdout.write("alice")',
    '  else process.stdout.write(JSON.stringify({ login: "alice" }))',
    '  process.exit(0)',
    '}',
    'const match = /^repos\\/([^/]+)\\/([^/]+)\\/(pulls|issues|branches|rules\\/branches|commits)(?:\\/(.+))?$/.exec(pathArg)',
    'if (!match) fail("fake gh: unsupported REST path: " + pathArg)',
    'const owner = match[1], baseRepo = match[2], kind = match[3], sub = match[4] ?? null',
    'const bare = Object.prototype.hasOwnProperty.call(bareMap, baseRepo) ? bareMap[baseRepo] : null',
    'if (!bare) fail("fake gh: unmapped repository: " + baseRepo)',
    'const rest = tokens.filter((_, index) => index !== pathIndex)',
    'const fields = {}',
    'let inputFile = null, method = null, hostname = null, slurp = false, paginate = false',
    'for (let i = 0; i < rest.length; i += 1) {',
    '  const flag = rest[i]',
    '  if (flag === "--input") inputFile = rest[++i]',
    '  else if (flag === "--method") method = rest[++i]',
    '  else if (flag === "--hostname") hostname = rest[++i]',
    '  else if (flag === "--slurp") slurp = true',
    '  else if (flag === "--paginate" || flag === "--paginate=true") paginate = true',
    '  else if (flag === "-f" || flag === "--raw-field") {',
    '    const pair = rest[++i] || ""',
    '    const eq = pair.indexOf("=")',
    '    if (eq <= 0) fail("fake gh: malformed -f: " + pair)',
    '    fields[pair.slice(0, eq)] = pair.slice(eq + 1)',
    '  } else fail("fake gh: unsupported flag for this REST path: " + flag)',
    '}',
    'if (!method) fail("fake gh: implicit method inference is not accepted; pass --method explicitly")',
    'if (hostname !== "github.com") fail("fake gh: --hostname must name the bound host, got: " + hostname)',
    'const headShaOf = (ref) => { try { return execFileSync("/usr/bin/git", ["-C", bare, "rev-parse", "--verify", "refs/heads/" + ref]).toString().trim() } catch { return null } }',
    'const restShape = (pr) => ({',
    '  number: pr.number, html_url: pr.url, state: pr.merged ? "closed" : "open",',
    '  merged: Boolean(pr.merged), merge_commit_sha: pr.mergeCommitSha ?? null,',
    '  mergeable: store.mergeableNull ? null : true, title: pr.title, body: pr.body ?? null,',
    '  base: { ref: pr.base, repo: { full_name: owner + "/" + baseRepo } },',
    '  head: { ref: pr.headRef, sha: headShaOf(pr.headRef), repo: { full_name: pr.headOwner + "/" + baseRepo } },',
    '})',
    'if (kind === "branches") {',
    '  const branchMatch = /^([^/]+)\\/protection$/.exec(sub ?? "")',
    '  if (!branchMatch || method !== "GET" || inputFile || Object.keys(fields).length > 0) fail("fake gh: protection read must be a plain GET")',
    '  log({ api: "protection", repo: baseRepo, method, branch: branchMatch[1] })',
    '  process.stdout.write(JSON.stringify({ required_status_checks: { strict: false, contexts: ["ci"] } }))',
    '} else if (kind === "rules/branches") {',
    '  if (method !== "GET" || !paginate || !slurp) fail("fake gh: rulesets listing requires GET --paginate --slurp")',
    '  log({ api: "rulesets", repo: baseRepo, method, branch: sub })',
    '  process.stdout.write(JSON.stringify([[]]))',
    '} else if (kind === "commits") {',
    '  const shaMatch = /^([0-9a-f]{40,64})\\/check-runs$/.exec(sub ?? "")',
    '  if (!shaMatch || method !== "GET" || inputFile || Object.keys(fields).length > 0) fail("fake gh: check-runs read must be a plain GET")',
    '  log({ api: "check-runs", repo: baseRepo, method, sha: shaMatch[1].slice(0, 7) })',
    '  process.stdout.write(JSON.stringify({ check_runs: [{ name: "ci", conclusion: "success" }] }))',
    '} else if (kind === "issues") {',
    '  const number = Number(String(sub).split("/")[0])',
    '  const loadIssues = () => JSON.parse(fs.readFileSync(issueStorePath, "utf8"))',
    '  const findIssue = (doc) => doc.issues.find((item) => item.number === number && item.repo === baseRepo)',
    '  const restIssue = (issue) => ({ number: issue.number, html_url: "https://github.com/" + owner + "/" + baseRepo + "/issues/" + issue.number, state: issue.state, closed_at: issue.closedAt || null, title: issue.title })',
    '  if (sub !== null && sub.endsWith("/events")) {',
    '    if (method !== "GET" || inputFile || !paginate || !slurp) fail("fake gh: issue events require GET --paginate --slurp")',
    '    const issue = findIssue(loadIssues())',
    '    if (!issue) fail("gh: Not Found (HTTP 404)", 1)',
    '    log({ api: "issue-events", repo: baseRepo, method, number })',
    '    process.stdout.write(JSON.stringify([issue.events || []]))',
    '  } else if (method === "GET" && !inputFile && Object.keys(fields).length === 0) {',
    '    const issue = findIssue(loadIssues())',
    '    if (!issue) fail("gh: Not Found (HTTP 404)", 1)',
    '    log({ api: "issue-view", repo: baseRepo, method, number })',
    '    process.stdout.write(JSON.stringify(restIssue(issue)))',
    '  } else {',
    '    log({ api: "unexpected-issue-write", repo: baseRepo, method, sub })',
    '    fail("fake gh: unexpected issue write in partial-delivery host check: " + method + " " + pathArg, 1)',
    '  }',
    '} else if (sub !== null && sub.includes("/merge")) {',
    '  const number = Number(sub.split("/")[0])',
    '  const pr = store.prs.find((item) => item.repo === baseRepo && item.number === number)',
    '  if (method !== "PUT" || !inputFile) fail("fake gh: merge requires explicit PUT --input")',
    '  const payload = JSON.parse(fs.readFileSync(inputFile, "utf8"))',
    '  if (Object.keys(payload).sort().join(",") !== "merge_method,sha") fail("fake gh: unexpected merge payload keys")',
    '  if (!pr) fail("not found", 1)',
    '  if (pr.merged) fail("fake gh: pull request already merged", 1)',
    '  const headSha = headShaOf(pr.headRef)',
    '  if (!payload.sha || payload.sha !== headSha) fail("fake gh: merge sha must equal current PR head (" + headSha + ")", 1)',
    '  const dir = os.tmpdir() + "/fake-gh-host-merge-" + process.pid',
    '  execFileSync("/usr/bin/git", ["clone", bare, dir], { stdio: "pipe" })',
    '  execFileSync("/usr/bin/git", ["-C", dir, "config", "user.email", "hive@example.test"])',
    '  execFileSync("/usr/bin/git", ["-C", dir, "config", "user.name", "Hive Test"])',
    '  try {',
    '    execFileSync("/usr/bin/git", ["-C", dir, "checkout", "--quiet", pr.base], { stdio: "pipe" })',
    '    execFileSync("/usr/bin/git", ["-C", dir, "merge", "--no-ff", "--no-edit", payload.sha], { stdio: "pipe" })',
    '  } catch {',
    '    fs.rmSync(dir, { recursive: true, force: true })',
    '    fail("fake gh: 409 Conflict: Pull Request is not mergeable", 1)',
    '  }',
    '  execFileSync("/usr/bin/git", ["-C", dir, "push", "origin", "HEAD:" + pr.base], { stdio: "pipe" })',
    '  pr.merged = true',
    '  pr.mergeCommitSha = execFileSync("/usr/bin/git", ["-C", dir, "rev-parse", "HEAD"]).toString().trim()',
    '  fs.rmSync(dir, { recursive: true, force: true })',
    '  save()',
    '  log({ api: "merge", repo: baseRepo, method, number, sha: payload.sha, merge_commit: pr.mergeCommitSha, base: pr.base })',
    '  process.stdout.write(JSON.stringify({ merged: true, sha: pr.mergeCommitSha }))',
    '} else if (sub !== null && method === "GET" && !inputFile && Object.keys(fields).length === 0) {',
    '  const number = Number(sub)',
    '  const pr = store.prs.find((item) => item.repo === baseRepo && item.number === number)',
    '  if (!pr) fail("not found", 1)',
    '  log({ api: "pull-view", repo: baseRepo, method, number })',
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else {',
    '  log({ api: "unexpected-call", repo: baseRepo, method, path: pathArg })',
    '  fail("fake gh: unexpected REST call: " + method + " " + pathArg, 1)',
    '}',
  ].join('\n')
  fs.writeFileSync(cli, src, { mode: 0o700 })
  return cli
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try { if (await fn()) return } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error('timeout waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function waitForFile(file, timeoutMs, label) {
  await waitUntil(label, () => fs.existsSync(file), timeoutMs)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)) })
  })
}

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(300_000),
  })
  const text = await response.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { parsed = text }
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 1200)); error.body = parsed; throw error }
  return parsed
}

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, label }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => fs.appendFileSync(logPath, chunk))
  let url = null
  let control = null
  try {
    await waitUntil('host startup (' + label + ')', async () => {
      if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout)
      if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
      if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
      return url !== null && control !== null
    }, 45_000, 200)
  } catch (error) {
    child.kill('SIGTERM')
    await Promise.race([exit, sleep(5000)])
    if (exitInfo === null) child.kill('SIGKILL')
    throw error
  }
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control }
}

async function stopHost(host) {
  if (!host) return null
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); return { ...(await host.exit), forcedKill: true } }
  return { ...result, forcedKill: false }
}

class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await execChecked(AGENT_BROWSER, full, { env: this.env })
    if (r.code !== 0) throw new Error('agent-browser ' + args[0] + ' failed: ' + (r.stderr || r.stdout).slice(0, 1200))
    return r.stdout
  }
  async open(url) {
    await this.raw(['open', url])
    const file = path.join(AGENT_BROWSER_SOCKET_DIR, this.session + '.target')
    let info = null
    await waitUntil('browser target', () => { try { info = JSON.parse(fs.readFileSync(file, 'utf8')); return true } catch { return false } })
    this.targetId = info.targetId
  }
  async snapshot() { return this.raw(['snapshot', '-i']) }
  async click(ref) {
    try { await this.raw(['click', '@' + ref]) } catch {
      await this.raw(['scrollintoview', '@' + ref])
      await sleep(300)
      await this.raw(['click', '@' + ref])
    }
  }
  async fill(ref, text) { await this.raw(['fill', '@' + ref, text]) }
  async evalJs(code) { return this.raw(['eval', code]) }
  async bodyText() {
    const out = (await this.raw(['eval', 'document.body.innerText'])).trim()
    try { const value = JSON.parse(out); return typeof value === 'string' ? value : out } catch { return out }
  }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch { /* own tab only */ } this.targetId = null } }
}

const refOf = line => { const match = /\bref=(e\d+)/.exec(line ?? ''); if (!match) throw new Error('no ref in ' + line); return match[1] }

async function dismissPreview(browser) {
  let snap = null
  await waitUntil('first paint', async () => { snap = await browser.snapshot(); return snap.includes('预览版说明') || snap.includes('添加工作区') })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i += 1) {
    const line = snap.split('\n').find(item => item.includes('button "继续"') || item.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0
    await browser.click(refOf(line))
    await sleep(800)
    snap = await browser.snapshot()
  }
}

async function clickByText(browser, text, role = 'button') {
  let found = null
  await waitUntil('control ' + text, async () => {
    const snap = await browser.snapshot()
    found = snap.split('\n').find(line => line.includes(role + ' "') && line.includes(text) && !line.includes('disabled')) ?? null
    return found
  })
  if (role === 'tab') {
    await browser.raw(['focus', '@' + refOf(found)])
    await browser.raw(['press', 'Enter'])
    return
  }
  await browser.click(refOf(found))
}

async function draftText(browser) {
  const out = await browser.evalJs("(() => { const el = document.querySelector('textarea') || document.querySelector('[contenteditable=\"true\"]'); return el ? (el.value ?? el.innerText) : '' })()")
  try { const value = JSON.parse(out.trim()); return typeof value === 'string' ? value : out } catch { return out.trim() }
}


async function isoGit(cwd, gitArgs) {
  return execFileAsync('git', ['-C', cwd, ...gitArgs], { maxBuffer: 8 * 1024 * 1024 })
}

function isoLocalFetchExec(localRemote) {
  return async (file, argv, options) => {
    if (file !== 'git' || !argv.includes('fetch')) return execFileAsync(file, argv, options)
    const fetchIndex = argv.indexOf('fetch')
    const remote = argv[fetchIndex + 2]
    const branch = argv[fetchIndex + 3]
    const cwd = argv[argv.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...argv.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], options)
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head])
    return result
  }
}

async function isoFixture(root, name) {
  const dir = path.join(root, name)
  const remote = path.join(dir, 'remote.git')
  const seed = path.join(dir, 'seed')
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(seed, { recursive: true })
  await execFileAsync('git', ['init', '--bare', remote])
  await isoGit(seed, ['init', '-b', 'main'])
  await isoGit(seed, ['config', 'user.email', 'hive@example.test'])
  await isoGit(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n*.log\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# isolated cleanup fixture\n')
  await isoGit(seed, ['add', '.'])
  await isoGit(seed, ['commit', '-m', 'initial'])
  await isoGit(seed, ['remote', 'add', 'origin', remote])
  await isoGit(seed, ['push', 'origin', 'main'])
  await isoGit(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await isoGit(seed, ['add', '.'])
  await isoGit(seed, ['commit', '-m', 'dev base'])
  await isoGit(seed, ['push', 'origin', 'dev'])
  await isoGit(seed, ['checkout', 'main'])
  await execFileAsync('git', ['clone', remote, checkout])
  await isoGit(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/' + name + '.git'])
  await isoGit(checkout, ['config', 'user.email', 'hive@example.test'])
  await isoGit(checkout, ['config', 'user.name', 'Hive Test'])
  await isoGit(checkout, ['branch', 'dev', 'refs/remotes/origin/dev'])
  return { name, root: dir, remote, checkout: fs.realpathSync(checkout), repoKey: 'github.com/acme-org/' + name, devTip: (await isoGit(checkout, ['rev-parse', 'dev'])).stdout.trim() }
}

function isoBinding(fx) {
  return {
    workspaceId: 'ws-' + fx.name, workspaceTitle: path.basename(fx.checkout), workspacePath: fx.checkout,
    repoName: fx.name, displayName: fx.name,
    remote: { name: 'origin', url: 'https://' + fx.repoKey + '.git', host: 'github.com', owner: 'acme-org', repo: fx.name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-' + fx.name, role: 'repo-owner', displayName: fx.name + ' owner', sessionId: null },
  }
}

function isoIntake(space, repoKey, number, parentKey, plan) {
  const [, owner, repo] = repoKey.split('/')
  return {
    id: 'intake-' + number, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-iso',
    repoKey, host: 'github.com', owner, repo, number, url: 'https://' + repoKey + '/issues/' + number,
    title: 'Ticket ' + number, issueState: 'OPEN', parentKey, plan,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T03:00:00.000Z', sessionId: 'session-main-iso', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-22T03:00:00.000Z', sessionId: 'session-main-iso', model: null },
    activity: [], createdAt: '2026-12-22T03:00:00.000Z', updatedAt: '2026-12-22T03:00:00.000Z',
  }
}

function isoSlot(item, id) {
  return { slotId: id, status: 'granted', spaceId: item.spaceId, issueKey: item.repoKey + '#' + item.number, acquiredAt: '2026-12-22T03:00:00.000Z' }
}

function isoSettleExecution(executionStore, record, opts) {
  executionStore.update(record.id, next => {
    next.status = 'settled'
    next.worktreeId = opts.worktreeId
    next.worktreePath = opts.worktree
    next.branch = opts.branch
    next.sessionId = opts.sessionId
    next.originalSessionId = opts.sessionId
    next.sessions = [{ sessionId: opts.sessionId, replaces: null, reason: 'initial' }]
  })
  executionStore.releaseSeat(record.id, { reason: '交付完成' })
}

function isoTrimPlan(plan) {
  const brief = item => ({ kind: item.kind, id: item.id, issueKey: item.issueKey, repoKey: item.repoKey, path: item.path ?? null, branch: item.branch ?? null, action: item.action, reasons: item.reasons.map(r => r.code) })
  return { mainRef: plan.mainRef, deliverySettled: plan.delivery.settled, deliveryBlocked: plan.delivery.blocked, summary: summarizeCleanupPlan(plan), resources: plan.resources.map(brief), untouchedCount: plan.untouched.length }
}

function isoTrimResult(res) {
  const brief = item => ({ kind: item.kind, id: item.id, issueKey: item.issueKey, branch: item.branch ?? null, path: item.path ?? null, outcomeState: item.outcome?.state ?? null, outcomeDetail: item.outcome?.detail ?? null, reasons: (item.reasons ?? []).map(r => r.code ?? r) })
  return { status: res.status, reclaimedCount: res.reclaimed.length, preservedCount: res.preserved.length, absentCount: res.absent.length, reclaimed: res.reclaimed.map(brief), preserved: res.preserved.map(brief), absent: res.absent.map(brief) }
}

async function runIsolatedCleanupReclaim({ root, check, record }) {
  const now = '2026-12-22T03:00:00.000Z'
  const isoRoot = path.join(root, 'isolated-cleanup-module')
  fs.mkdirSync(isoRoot, { recursive: true })
  const home = await isoFixture(isoRoot, 'service')
  const biz = await isoFixture(isoRoot, 'other')
  const space = { id: 'space-iso-cleanup', name: '隔离清理模块空间', multiRepoMode: true, coordinationRepo: isoBinding(home), businessRepos: [isoBinding(biz)] }
  const mainKey = home.repoKey
  const plan = { items: [
    { role: 'root', included: true, cancelled: false, key: mainKey + '#20', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: mainKey + '#21', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: mainKey + '#22', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: biz.repoKey + '#23', repoKey: biz.repoKey },
  ] }
  const rootIntake = isoIntake(space, mainKey, 20, null, plan)
  const items = [
    { fx: home, item: isoIntake(space, mainKey, 21, mainKey + '#20', plan), sessionId: 'session-iso-exec-21' },
    { fx: home, item: isoIntake(space, mainKey, 22, mainKey + '#20', plan), sessionId: 'session-iso-exec-22' },
    { fx: biz, item: isoIntake(space, biz.repoKey, 23, mainKey + '#20', plan), sessionId: 'session-iso-exec-23' },
  ]
  const worktreeStore = openWorktreeStore(path.join(isoRoot, 'state', 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(isoRoot, 'state', 'iterations.json'))
  const executionStore = openExecutionStore(path.join(isoRoot, 'state', 'executions.json'))
  const mainSettleStore = openMainSettleStore(path.join(isoRoot, 'state', 'main-settles.json'))
  const cleanupStore = openCleanupStore(path.join(isoRoot, 'state', 'cleanups.json'))

  const done = []
  const currentDev = { [home.repoKey]: home.devTip, [biz.repoKey]: biz.devTip }
  for (const entry of items) {
    const slot = isoSlot(entry.item, 'slot-iso-' + entry.item.number)
    const prepared = await prepareIssueWorktree({
      space, intake: entry.item, slot, store: worktreeStore, iterationStore,
      exec: isoLocalFetchExec(entry.fx.remote),
      env: { PATH: process.env.PATH, HOME: entry.fx.root },
    })
    const wtPath = prepared.record.path
    fs.writeFileSync(path.join(wtPath, 'work-' + entry.item.number + '.txt'), 'work ' + entry.item.number + '\n')
    await isoGit(wtPath, ['add', '.'])
    await isoGit(wtPath, ['commit', '-m', 'work ' + entry.item.number])
    const source = (await isoGit(wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
    const iteration = iterationStore.list().find(r => r.repoKey === entry.item.repoKey)
    await isoGit(entry.fx.checkout, ['update-ref', 'refs/heads/' + iteration.branch, source])
    const baseDev = currentDev[entry.item.repoKey]
    const tree = (await isoGit(entry.fx.checkout, ['merge-tree', '--write-tree', baseDev, source])).stdout.trim().split('\n')[0]
    const delivered = (await isoGit(entry.fx.checkout, ['commit-tree', tree, '-p', baseDev, '-p', source, '-m', 'deliver ' + source.slice(0, 8)])).stdout.trim()
    await isoGit(entry.fx.checkout, ['update-ref', 'refs/heads/dev', delivered])
    currentDev[entry.item.repoKey] = delivered
    const execution = executionStore.acquireSeat({ space, intake: entry.item, slot }).record
    isoSettleExecution(executionStore, execution, { worktree: wtPath, branch: prepared.record.branch, worktreeId: prepared.record.id, sessionId: entry.sessionId })
    done.push({ ...entry, prepared, wtPath, source, delivered, iteration, execution })
  }
  const repoSummaries = []
  for (const [idx, fx] of [home, biz].entries()) {
    const repoEntries = done.filter(d => d.fx === fx)
    const approvedSource = repoEntries[repoEntries.length - 1].source
    const devTipNow = currentDev[fx.repoKey]
    const pr = { number: 1000 + idx, url: 'https://' + fx.repoKey + '/pull/' + (1000 + idx) }
    const delivery = mainSettleStore.approve({
      spaceId: space.id, mainKey, mainNumber: 20, repoKey: fx.repoKey, candidateId: 'final-candidate-repo-' + fx.name,
      pr,
      approval: { candidateCommit: approvedSource, targetBranch: 'dev', approvedBy: 'alice', approvedAt: now, instruction: 'approve', source: { kind: 'native-user-turn', sessionId: 'session-main-iso', seq: 5, at: now } },
      target: { branch: 'dev', head: fx.devTip, verifiedAt: now },
    })
    mainSettleStore.recordReceipt(delivery.id, { state: 'confirmed', phase: 'merge', prNumber: pr.number, prUrl: pr.url, head: devTipNow, base: fx.devTip, detail: 'merged' })
    repoSummaries.push({ repoKey: fx.repoKey, candidateId: 'final-candidate-repo-' + fx.name, status: 'delivered', pr, approvedVersion: approvedSource, deliveredVersion: devTipNow, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' })
  }
  const archiveDir = path.join(isoRoot, 'session-archive')
  fs.mkdirSync(archiveDir, { recursive: true })
  // These markers exercise the recovery predicate contract without claiming that
  // this module fixture reopened a persisted native session.
  for (const d of done) fs.writeFileSync(path.join(archiveDir, d.sessionId + '.json'), '{}\n')
  const sessionRecovery = async ({ sessionIds, worktreePath }) => {
    const outside = !archiveDir.startsWith(worktreePath + path.sep) && !worktreePath.startsWith(archiveDir + path.sep)
    const present = sessionIds.every(id => fs.existsSync(path.join(archiveDir, id + '.json')))
    return outside && present ? { recoverable: true, evidence: 'synthetic session markers verified outside worktree' } : { recoverable: false, reason: 'fixture markers incomplete or inside worktree' }
  }
  const mainSnap = async fx => {
    const head = (await isoGit(fx.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
    const branch = (await isoGit(fx.checkout, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim()
    const status = (await isoGit(fx.checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout
    return { head, branch, status }
  }
  const mainBefore = [await mainSnap(home), await mainSnap(biz)]

  // Stage 1: partial delivery summary (other repo not delivered) -> whole delivery not settled, nothing reclaimable.
  mainSettleStore.saveSummary({
    id: 'main-summary-20-partial', spaceId: space.id, mainKey, mainNumber: 20, status: 'partial', generatedAt: now,
    repos: [repoSummaries[0]],
    remaining: [biz.repoKey], mainClose: null, mainCloseAttempt: null, planFingerprint: planFingerprintOf(rootIntake),
    receipts: [],
  })
  const partialPlan = await planDeliveredCleanup({
    space, main: { key: mainKey, number: 20 }, intake: rootIntake,
    worktreeStore, iterationStore, executionStore, mainSettleStore, sessionRecovery,
  })
  const partialSummary = summarizeCleanupPlan(partialPlan)
  const partialRes = await reclaimDeliveredResources(partialPlan, {
    cleanupStore, stores: { worktreeStore, iterationStore, executionStore, mainSettleStore }, space, main: { key: mainKey, number: 20 }, intake: rootIntake, sessionRecovery,
  })
  check('CP10', '未整体交付（未交付仓保留）：真实清理模块计划 delivery.settled=false 且实际回收零删除、全部保留', 'delivery.settled=false, reclaimed=0, all worktrees exist', {
    deliverySettled: partialSummary.delivery.settled, reclaimable: partialSummary.reclaimable.length, reclaimed: partialRes.reclaimed.length,
  }, partialSummary.delivery.settled === false && partialSummary.reclaimable.length === 0 && partialRes.reclaimed.length === 0 && done.every(d => fs.existsSync(d.wtPath)))

  // Stage 2: trusted full settled delivery summary, with ignored-change and ownership-unverified preservation cases.
  mainSettleStore.saveSummary({
    id: 'main-summary-20', spaceId: space.id, mainKey, mainNumber: 20, status: 'settled', generatedAt: now,
    repos: repoSummaries,
    remaining: [], mainClose: { at: now, eventId: 'evt-main-close' },
    mainCloseAttempt: { number: 20, state: 'closed', closedAt: now, responseAt: now },
    planFingerprint: planFingerprintOf(rootIntake),
    receipts: [{ state: 'confirmed', eventId: 'evt-main-close', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: now }],
  })
  const cleanW = done[0]
  const ignoredW = done[1]
  const ownedW = done[2]
  fs.writeFileSync(path.join(ignoredW.wtPath, 'debug.log'), 'ignored cache content that must be preserved\n')
  worktreeStore.update(ownedW.prepared.record.id, next => { next.repoIdentity = home.checkout + '/.git' })

  const fullPlan = await planDeliveredCleanup({
    space, main: { key: mainKey, number: 20 }, intake: rootIntake,
    worktreeStore, iterationStore, executionStore, mainSettleStore, sessionRecovery,
  })
  const findRes = (p, d) => p.resources.find(item => item.kind === 'worktree' && item.id === d.prepared.record.id)
  const cleanInPlan = findRes(fullPlan, cleanW)
  const ignoredInPlan = findRes(fullPlan, ignoredW)
  const ownedInPlan = findRes(fullPlan, ownedW)
  check('CP11', '完整交付+会话恢复证据：干净已交付工作树可回收，忽略改动与所有权待核实工作树各自给出精确保留原因', 'clean reclaim; ignored OWNERSHIP/IGNORED preserved', {
    recoveryEvidence: 'synthetic fixture markers checked by injected sessionRecovery predicate',
    clean: { action: cleanInPlan?.action, reasons: cleanInPlan?.reasons.map(r => r.code) },
    ignored: { action: ignoredInPlan?.action, reasons: ignoredInPlan?.reasons.map(r => r.code) },
    owned: { action: ownedInPlan?.action, reasons: ownedInPlan?.reasons.map(r => r.code) },
  }, cleanInPlan?.action === 'reclaim'
    && ignoredInPlan?.action === 'preserve' && ignoredInPlan.reasons.some(r => r.code === 'IGNORED_FILES_PRESENT')
    && ownedInPlan?.action === 'preserve' && ownedInPlan.reasons.some(r => r.code.startsWith('OWNERSHIP_')))

  const res1 = await reclaimDeliveredResources(fullPlan, {
    cleanupStore, stores: { worktreeStore, iterationStore, executionStore, mainSettleStore }, space, main: { key: mainKey, number: 20 }, intake: rootIntake, sessionRecovery,
  })
  const ignoredFileKept = fs.existsSync(path.join(ignoredW.wtPath, 'debug.log'))
  check('CP12', '隔离夹具实际回收：仅确定属于本夹具的干净已交付工作树被回收；忽略改动与所有权待核实资源原样保留，主检出不变', 'clean removed, ignored & unowned kept, main checkouts unchanged', {
    status: res1.status, cleanExistsAfter: fs.existsSync(cleanW.wtPath), ignoredExistsAfter: fs.existsSync(ignoredW.wtPath), ownedExistsAfter: fs.existsSync(ownedW.wtPath), ignoredFileKept,
  }, !fs.existsSync(cleanW.wtPath) && fs.existsSync(ignoredW.wtPath) && fs.existsSync(ownedW.wtPath) && ignoredFileKept)

  const res2 = await reclaimDeliveredResources(fullPlan, {
    cleanupStore, stores: { worktreeStore, iterationStore, executionStore, mainSettleStore }, space, main: { key: mainKey, number: 20 }, intake: rootIntake, sessionRecovery,
  })
  const freshPlan2 = await planDeliveredCleanup({
    space, main: { key: mainKey, number: 20 }, intake: rootIntake,
    worktreeStore, iterationStore, executionStore, mainSettleStore, sessionRecovery,
  })
  const cleanAfterReplan = findRes(freshPlan2, cleanW)
  check('CP13', '重复执行幂等：同一计划重入零新增回收，已回收资源再规划为 absent 或不再要求回收，保留资源仍原样存在', 'idempotent re-run', {
    secondReclaimWorktrees: res2.reclaimed.filter(r => r.kind === 'worktree').length,
    cleanAfterReplan: cleanAfterReplan ? { action: cleanAfterReplan.action, reasons: cleanAfterReplan.reasons.map(r => r.code) } : null,
    freshUntouchedOrAbsent: freshPlan2.untouched.length + freshPlan2.resources.filter(r => r.action === 'absent').length,
  }, res2.reclaimed.filter(r => r.kind === 'worktree').length === 0 && !fs.existsSync(cleanW.wtPath) && (cleanAfterReplan ? cleanAfterReplan.action !== 'reclaim' : true) && fs.existsSync(ignoredW.wtPath) && fs.existsSync(ownedW.wtPath))

  const mainAfter = [await mainSnap(home), await mainSnap(biz)]
  check('CP14', '两个主检出 HEAD/分支/状态与清理前完全一致，且回收范围从未越出本新建隔离夹具目录', 'main checkouts byte-identical and paths contained', {
    mainEqual: JSON.stringify(mainBefore) === JSON.stringify(mainAfter),
    allContained: done.every(d => path.resolve(d.wtPath).startsWith(fs.realpathSync(isoRoot) + path.sep)),
  }, JSON.stringify(mainBefore) === JSON.stringify(mainAfter) && done.every(d => path.resolve(d.wtPath).startsWith(fs.realpathSync(isoRoot) + path.sep)))

  const summary = {
    automaticCleanupEnabled: false, calledRealModuleDirectly: true, rootDir: isoRoot,
    partialUndelivered: { plan: isoTrimPlan(partialPlan), result: isoTrimResult(partialRes) },
    fullPlan: isoTrimPlan(fullPlan), firstRun: isoTrimResult(res1), secondRun: isoTrimResult(res2),
  }
  record('cleanup-isolated-reclaim.json', summary)
  return summary
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-main-settle-host-check.mjs [--out <dir>] [--keep-temp] [--browser] [--cleanup-preview]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')
  let exitCode = 1
  let host = null
  let mock = null
  let browser = null
  let isolatedReclaim = null
  let nativePreviewSummary = null
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-main-settle-host-' + runId
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 })
  try {
    const userHome = path.join(temp, 'user-home')
    const dshHome = path.join(temp, 'dsh-home')
    const documents = path.join(temp, 'documents')
    const stateDir = path.join(temp, 'hive-state')
    const binDir = path.join(temp, 'bin')
    const ghLogPath = path.join(temp, 'gh-calls.jsonl')
    for (const dir of [userHome, dshHome, documents, stateDir, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFakeGh(binDir)
    writeFakeGit(binDir)

    async function seedRepository(name, files) {
      const remote = path.join(temp, name + '.git')
      const seed = path.join(temp, name + '-seed')
      const checkout = path.join(temp, name + '-checkout')
      await execFileAsync('git', ['init', '--bare', remote], { env: process.env })
      await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env: process.env })
      fs.mkdirSync(seed)
      await git(seed, ['init', '-b', 'main'], process.env)
      await git(seed, ['config', 'user.email', 'hive@example.test'], process.env)
      await git(seed, ['config', 'user.name', 'Hive Test'], process.env)
      fs.writeFileSync(path.join(seed, 'README.md'), '# ' + name + '\n')
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), content)
      await git(seed, ['add', '.'], process.env)
      await git(seed, ['commit', '-m', 'initial'], process.env)
      await git(seed, ['remote', 'add', 'origin', remote], process.env)
      await git(seed, ['push', 'origin', 'main'], process.env)
      await execFileAsync('git', ['clone', remote, checkout], { env: process.env })
      await git(checkout, ['config', 'user.email', 'hive@example.test'], process.env)
      await git(checkout, ['config', 'user.name', 'Hive Test'], process.env)
      return { remote, checkout: fs.realpathSync(checkout) }
    }
    const coord = await seedRepository(COORD, {})
    const service = await seedRepository('service', { 'module.js': 'export const service = true\n' })
    const other = await seedRepository('other', { 'other.js': 'export const other = true\n' })
    const deliver = path.join(temp, 'deliver');
    await execFileAsync('git', ['clone', service.remote, deliver], { env: process.env })
    await git(deliver, ['checkout', '-b', CANDIDATE_BRANCH], process.env)
    fs.writeFileSync(path.join(deliver, 'feature.js'), 'export const feature = true\n')
    await git(deliver, ['add', '.'], process.env)
    await git(deliver, ['commit', '-m', 'feat: final delivery candidate'], process.env)
    await git(deliver, ['push', 'origin', CANDIDATE_BRANCH], process.env)
    const candidateHead = await git(deliver, ['rev-parse', 'HEAD'], process.env)
    const targetTip = await git(service.remote, ['rev-parse', TARGET], process.env)
    const otherInitialTip = await git(other.remote, ['rev-parse', TARGET], process.env)
    await git(deliver, ['remote', 'set-url', 'origin', 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'], process.env)

    const ghStorePath = path.join(temp, 'gh-store.json')
    const ghIssueStorePath = path.join(temp, 'gh-issue-state.json')
    const gitLogPath = path.join(temp, 'git-calls.jsonl')
    const serviceRemoteUrl = 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'
    const otherRemoteUrl = 'https://github.com/' + OWNER + '/' + BUSINESS_REPO + '.git'
    fs.writeFileSync(ghStorePath, JSON.stringify({
      prs: [{
        repo: REPO_NAME, number: 1000,
        url: 'https://github.com/' + OWNER + '/' + REPO_NAME + '/pull/1000',
        title: '最终交付 PR ' + REPO_NAME,
        headOwner: OWNER, headRef: CANDIDATE_BRANCH, base: TARGET,
        body: 'fixture final PR', merged: false, mergeCommitSha: null,
      }],
      nextEventId: 1,
    }, null, 2) + '\n', { mode: 0o600 })
    fs.writeFileSync(ghIssueStorePath, JSON.stringify({
      issues: [[COORD, ISSUE_NUMBER], [REPO_NAME, 61], [BUSINESS_REPO, 71]].map(([repo, number]) => ({
        repo, number, state: 'open', title: '工单 github.com/' + OWNER + '/' + repo + '#' + number, closedAt: null, events: [],
      })),
      nextEventId: 1,
    }, null, 2) + '\n', { mode: 0o600 })

    const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
    const overlayPath = path.join(temp, 'host.overlay.yml')
    const controlPath = path.join(stateDir, 'control.json')
    const mockKey = 'main-settle-' + crypto.randomBytes(12).toString('hex')
    const hostEnv = {
      LANG: process.env.LANG ?? 'en_US.UTF-8', GIT_ALLOW_PROTOCOL: 'file',
      HOME: userHome,
      DSH_HOME: dshHome,
      DSH_PROFILE: PROFILE,
      DSH_PROFILE_DIR: profileDir,
      PATH: binDir + ':' + (process.env.PATH ?? ''),
      HIVE_FAKE_GH_LOG: ghLogPath,
      HIVE_FAKE_GH_STORE: ghStorePath,
      HIVE_FAKE_GH_ISSUE_STORE: ghIssueStorePath,
      HIVE_FAKE_GH_BARE_MAP: JSON.stringify({ [COORD]: coord.remote, [REPO_NAME]: service.remote, [BUSINESS_REPO]: other.remote }),
      HIVE_FAKE_GIT_REMOTE_MAP: JSON.stringify({ ['https://github.com/' + OWNER + '/' + COORD + '.git']: coord.remote, [serviceRemoteUrl]: service.remote, [otherRemoteUrl]: other.remote }),
      HIVE_FAKE_GIT_LOG: gitLogPath,
      HIVE_MAIN_SETTLE_MOCK_KEY: mockKey,
      DSH_TELEMETRY_MODE: 'DISABLED',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    const ghLog = () => (fs.existsSync(ghLogPath) ? fs.readFileSync(ghLogPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const gitLog = () => (fs.existsSync(gitLogPath) ? fs.readFileSync(gitLogPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const readIssueStore = () => JSON.parse(fs.readFileSync(ghIssueStorePath, 'utf8'))
    const readDeliveryProjection = () => buildDeliveryInbox({
      spaces: openHiveStore(path.join(stateDir, 'spaces.json')).listSpaces(),
      intakes: openIntakeStore(path.join(stateDir, 'intakes.json')).listTakeovers(),
      candidates: openFinalCandidateStore(path.join(stateDir, 'final-candidates.json')).list(),
      deliveries: openMainSettleStore(path.join(stateDir, 'main-settles.json')).list(),
    })

    mark('init isolated profile from the installed DSH web profile')
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: service.checkout, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = manifest.dependencies ?? {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-main-settle-probe'] = 'file:' + PROBE_DIR
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles ?? []
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-main-settle-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    for (const [name, dir] of [['dsh-ghost-hive', PLUGIN_DIR], ['hive-main-settle-probe', PROBE_DIR]]) {
      const link = path.join(profileDir, 'node_modules/@local', name)
      try { fs.rmSync(link, { force: true }) } catch { /* ignore */ }
      fs.symlinkSync(dir, link, 'dir')
    }

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-main-settle-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_MAIN_SETTLE_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock LLM ready on port ' + mockReady.port)

    const overlay = [
      '# Temporary overlay generated by scripts/run-main-settle-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-main-settle-mock"',
      '    model: "mock-main-settle"',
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
      '- id: hive-main-settle-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(coord.checkout),
      '    servicePath: ' + JSON.stringify(service.checkout),
      '    businessWorkspacePath: ' + JSON.stringify(other.checkout),
      '- insert:',
      '    - id: llm-pi-ai-hive-main-settle-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-main-settle-mock"',
      '        displayName: "Hive Main Settle Mock"',
      '        apiKeyEnv: "HIVE_MAIN_SETTLE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-main-settle"',
      '            name: "Mock Main Settle"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    // Bootstrapping native workspaces is a separate fixture. Its shutdown must not disable the fresh delivery space.
    const armOverlay = overlay.replace(JSON.stringify(stateDir), JSON.stringify(path.join(temp, 'bootstrap-hive-state')))
    fs.writeFileSync(overlayPath, armOverlay, { mode: 0o600 })

    mark('boot 1: real isolated DSH Host (production plugin + probe + loopback model) to create native workspaces/session')
    host = await startHost({ workspace: service.checkout, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, label: 'arm' })
    const armed = await api(host.control, 'POST', '/arm', {})
    record('armed.json', armed)
    check('H01', '真实隔离 DSH Host 启动，生产 dsh-ghost-hive 插件与 probe 加载', 'host up', { pid: host.child.pid, control: host.control.port }, host.getExit() === null && typeof armed.mainSessionId === 'string' && armed.mainSessionId !== '')
    const stopArm = await stopHost(host)
    record('host-stop-arm.json', stopArm)
    host = null
    if (stopArm.code !== 0) throw new Error('arm host did not exit cleanly: ' + JSON.stringify(stopArm))
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    mark('import production ledgers into the isolated state dir (spaces/intakes/final-candidates)')
    const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
    const spaceCreated = hiveStore.createSpace({ name: 'Host Main Settle Space', multiRepoMode: true })
    const facts = (repoName, root) => ({
      repoName, gitRoot: root,
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + repoName + '.git', host: 'github.com', owner: OWNER, repo: repoName },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
    })
    hiveStore.enableMultiRepo({ spaceId: spaceCreated.id, workspace: { id: armed.coordinationWorkspaceId, path: coord.checkout, title: 'coord checkout' }, repoFacts: facts(COORD, coord.checkout) })
    hiveStore.bindWorkspace({ spaceId: spaceCreated.id, workspace: { id: armed.serviceWorkspaceId, path: service.checkout, title: 'service checkout' }, repoFacts: facts(REPO_NAME, service.checkout) })
    hiveStore.bindWorkspace({ spaceId: spaceCreated.id, workspace: { id: armed.businessWorkspaceId, path: other.checkout, title: 'other checkout' }, repoFacts: facts(BUSINESS_REPO, other.checkout) })
    const space = hiveStore.getSpace(spaceCreated.id)
    const fixtureRef = (repoName, number) => ({ repoKey: 'github.com/' + OWNER + '/' + repoName, host: 'github.com', owner: OWNER, repo: repoName, number, key: 'github.com/' + OWNER + '/' + repoName + '#' + number, url: 'https://github.com/' + OWNER + '/' + repoName + '/issues/' + number })
    const factsOf = ref => ({ url: ref.url, title: '工单 ' + ref.key, state: 'OPEN', labels: [], bodyExcerpt: '实现各自独立的功能。', bodyTruncated: false, updatedAt: new Date().toISOString() })
    const itemOf = (ref, role) => ({ key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, relation: role, title: '工单 ' + ref.key, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true, readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null })
    const rootRef = fixtureRef(COORD, ISSUE_NUMBER)
    const childService = fixtureRef(REPO_NAME, 61)
    const childOther = fixtureRef(BUSINESS_REPO, 71)
    const rootItem = itemOf(rootRef, 'root')
    const serviceItem = itemOf(childService, 'child')
    const otherItem = itemOf(childOther, 'child')
    const plan = { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items: [rootItem, serviceItem, otherItem], ignored: [], ignoredTotal: 0 }
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    intakeStore.takeOverPlan({
      space, rootRef, rootIssue: factsOf(rootRef), plan,
      included: [{ item: serviceItem, ref: childService, issue: factsOf(childService) }, { item: otherItem, ref: childOther, issue: factsOf(childOther) }],
      sessionId: armed.mainSessionId, startRequested: true, claimMainSession: true,
    })
    const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
    const serviceIntakeForReview = intakeStore.listTakeovers().find(r => r.repoKey === childService.repoKey && r.number === childService.number)
    const reviewRec = reviewStore.start({
      space, intake: serviceIntakeForReview,
      executionId: 'exec-61', executorSessionId: 'session-exec-61',
      worktreePath: deliver, branch: CANDIDATE_BRANCH, baseCommit: targetTip,
      requirements: { source: childService.url, title: '工单 ' + childService.key, body: '隔离宿主验收候选 ' + candidateHead },
      reviewer: { sessionId: 'session-reviewer-61', agentId: 'reviewer', model: null },
      candidateCommit: candidateHead,
    })
    reviewStore.submitRound(reviewRec.id, {
      reviewerSessionId: 'session-reviewer-61',
      axes: Object.fromEntries(REVIEW_AXES.map(k => [k, { checked: true, evidence: k + ': 已核对 ' + candidateHead }])),
      findings: [], skills: [], changedFiles: ['feature.js'],
      tests: [{ command: 'true', exitCode: 0, summary: 'fixture evidence', native: { sessionId: 'session-exec-61', seq: 1, head: candidateHead, cwd: deliver } }],
    })
    const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
    const seededCandidate = candidateStore.register({
      spaceId: space.id, mainKey: rootRef.repoKey, mainNumber: ISSUE_NUMBER, repoKey: childService.repoKey,
      host: 'github.com', owner: OWNER, repo: REPO_NAME,
      iterationId: 'iteration-fixture', integrationBranch: 'dev-acme--org-service-60', headBranch: CANDIDATE_BRANCH, targetBranch: TARGET,
      headCommit: candidateHead, integrationHead: candidateHead, targetBaseCommit: targetTip, targetTip,
      scene: { kind: 'fixture' },
      sources: [{
        issueKey: childService.key, number: childService.number, executionId: 'exec-61', reviewId: reviewRec.id, executionPrId: 'execpr-61', integrationMergeId: 'merge-61',
        candidateCommit: candidateHead, mergeCommit: candidateHead, changedFiles: ['module.js'],
        checks: { rerun: [], reused: [{ command: 'true' }] },
        review: { round: 1, verdict: 'pass', tests: [{ command: 'true' }] }, settled: true,
      }],
      drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null },
      verification: { reused: [{ command: 'true' }], rerun: [] },
      joint: { expectations: [], complete: true },
      gaps: [], risks: [], complete: true, status: 'prepared',
      pr: { number: 1000, url: 'https://github.com/' + OWNER + '/' + REPO_NAME + '/pull/1000' },
      prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null,
      planFingerprint: 'fixture', lastError: null, attempts: 1, lastWritePhase: null,
    }).record

    // Synthetic preconditions only. Approval, merge and close run through registered tools.
    const work = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
    for (const [index, node] of ['execution', 'review'].entries()) {
      work.save({ workKey: 'wr-000000000000000' + (index + 1), spaceId: space.id, issueKey: childService.key, ref: childService,
        node, role: node === 'review' ? 'reviewer' : 'executor', kind: node, status: 'verified',
        title: 'Fixture ' + node, summary: candidateHead, markdown: 'ghost-hive-work-record v1 issue=' + childService.key + '\n' + node + ' ' + candidateHead })
    }
    openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })
      .declareNoJoint({ spaceId: space.id, mainKey: rootRef.repoKey, mainNumber: ISSUE_NUMBER, reason: 'Independent fixture repositories with no shared changes' })
    mark('boot 2: same isolated Host reads the imported ledgers; production tools drive the native turns')
    host = await startHost({ workspace: service.checkout, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, label: 'drive' })
    const prompt = text => api(host.control, 'POST', '/prompt', { sessionId: armed.mainSessionId, text })
    const status = () => api(host.control, 'GET', '/status')
    const mockRequests = () => (fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const successText = '批准交付 main=' + rootRef.key + ' repo=' + childService.repoKey + ' candidate=' + candidateHead

    if (args.browser) {
      mark('browser: inbox delivery authorization entry (own background tab)')
      browser = new Browser('hive-delivery-' + runId)
      await browser.open(host.getUrl())
      await browser.raw(['set', 'viewport', '1440', '900'])
      await browser.raw(['set', 'media', 'light'])
      await dismissPreview(browser)
      await clickByText(browser, '项目空间')
      await waitUntil('project panel', async () => (await browser.snapshot()).includes('收件箱'))
      const skip = (await browser.snapshot()).split('\n').find(line => line.includes('button "跳过，稍后再补"') && !line.includes('disabled'))
      if (skip) { await browser.click(refOf(skip)); await sleep(600) }
      await clickByText(browser, '收件箱', 'tab')
      let body = null
      await waitUntil('delivery authorization card', async () => {
        body = await browser.bodyText()
        return body.includes('交付授权') && body.includes(candidateHead) && body.includes(rootRef.key) && body.includes(TARGET)
      }, 30_000)
      const ghBeforeRead = ghLog().length
      const deliveriesAfterRead = (await status()).deliveries.length
      check('H09', '收件箱交付授权卡片：精确目标仓/正式分支/同号PR/完整受审SHA，service 与 other 分开展示；仅阅读零授权零写', 'exact facts; read-only',
        { gh: ghBeforeRead, deliveries: deliveriesAfterRead, hasService: body.includes(REPO_NAME), hasOther: body.includes(BUSINESS_REPO), hasPr: body.includes('#1000') },
        body.includes(rootRef.key) && body.includes(candidateHead) && body.includes(TARGET) && body.includes('#1000') && body.includes(BUSINESS_REPO) && deliveriesAfterRead === 0)
      // Put pre-existing user text in the manager draft, then prepare the exact approval from the inbox.
      await clickByText(browser, '打开总管会话')
      await sleep(1000)
      const composer = 'textarea:visible, [contenteditable="true"]:visible'
      await browser.raw(['fill', composer, '请保留这段旧文字'])
      await waitUntil('existing manager draft', async () => (await draftText(browser)).includes('请保留这段旧文字'), 4000)
      await clickByText(browser, '项目空间')
      await sleep(400)
      await clickByText(browser, '收件箱', 'tab')
      await waitUntil('delivery card again', async () => (await browser.bodyText()).includes('交付授权'))
      await clickByText(browser, '准备批准草稿')
      await sleep(1500)
      const appended = await draftText(browser)
      const ghAfterDraft = ghLog().length
      const deliveriesAfterDraft = (await status()).deliveries.length
      check('H10', '仅点“准备批准草稿”只把精确指令追加到原草稿并保留旧文字，不自动发送；零授权零合入', 'draft appended; ledger unchanged',
        { keepsOld: appended.includes('请保留这段旧文字'), hasCommand: appended.includes(successText), gh: ghAfterDraft, deliveries: deliveriesAfterDraft },
        appended.includes('请保留这段旧文字') && appended.includes(successText) && ghAfterDraft === ghBeforeRead && deliveriesAfterDraft === 0)
      await browser.screenshot(path.join(rawDir, 'inbox-delivery-card.png'))
      await browser.raw(['fill', composer, ''])
      await browser.close()
      browser = null
    }

    const success = await prompt(successText)
    record('prompt-success.json', success)
    const afterSuccess = await status()
    const approved = afterSuccess.deliveries.find(item => item.status === 'approved') ?? null
    check('H03', '真实原生用户回合经生产 hive_approve_main_delivery 完成分仓批准：来源绑定会话/序号/时间，精确候选，mergeAuthorized=false', 'registered from native turn',
      { approvedBy: approved?.approval?.approvedBy, candidate: approved?.approval?.candidateCommit, source: approved?.approval?.source, userEvent: success.userEvent, mergeAuthorized: approved?.mergeAuthorized, toolEvents: success.toolEvents.length },
      approved !== null && approved.approval.source.sessionId === armed.mainSessionId
      && approved.approval.source.seq === success.userEvent?.seq
      && approved.approval.source.at === new Date(success.userEvent.time).toISOString()
      && approved.approval.candidateCommit === candidateHead && approved.approval.approvedBy === 'alice' && approved.mergeAuthorized === false)

    const chat = await prompt('现在交付状态如何？')
    record('prompt-chat.json', chat)
    const afterChat = await status()
    check('H04', '普通讨论回合不是批准：APPROVAL_FORMAT_INVALID，零新登记', 'refused, ledger unchanged',
      { deliveries: afterChat.deliveries.length, toolText: JSON.stringify(chat.toolEvents).slice(0, 600) },
      afterChat.deliveries.length === 1 && JSON.stringify(chat.toolEvents).includes('问句不是授权'))

    const wrongSpace = await prompt('批准交付 main=' + rootRef.key + ' repo=github.com/acme-org/elsewhere candidate=' + candidateHead)
    record('prompt-wrong-space.json', wrongSpace)
    const afterWrong = await status()
    check('H05', '错误空间的仓库不构成授权：REPO_NOT_BOUND，零新登记', 'refused, ledger unchanged',
      { deliveries: afterWrong.deliveries.length, toolText: JSON.stringify(wrongSpace.toolEvents).slice(0, 600) },
      afterWrong.deliveries.length === 1 && JSON.stringify(wrongSpace.toolEvents).includes('未绑定指令所写仓库'))

    const unapprovedRepo = await prompt('批准交付 main=' + rootRef.key + ' repo=' + otherItem.repoKey + ' candidate=' + candidateHead)
    record('prompt-unapproved-repo.json', unapprovedRepo)
    const afterUnapproved = await status()
    check('H06', '未批准仓（已绑定但无候选）不构成授权：CANDIDATE_NOT_FOUND，零新登记、其他仓不受影响', 'refused, ledger unchanged',
      { deliveries: afterUnapproved.deliveries.map(item => ({ repo: item.repoKey, status: item.status })), toolText: JSON.stringify(unapprovedRepo.toolEvents).slice(0, 600) },
      afterUnapproved.deliveries.length === 1 && JSON.stringify(unapprovedRepo.toolEvents).includes('没有最终交付候选登记'))

    if (args.cleanupPreview) {
      const ledgerFiles = {
        mainSettle: path.join(stateDir, 'main-settles.json'),
        intake: path.join(stateDir, 'intakes.json'),
        worktrees: path.join(stateDir, 'worktrees.json'),
      }
      const readLedgers = () => Object.fromEntries(Object.entries(ledgerFiles).map(([name, file]) => [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]))
      const before = readLedgers()
      const worktreeRecords = before.worktrees ? JSON.parse(before.worktrees).worktrees : []
      const worktreeState = worktreeRecords.map(item => ({ id: item.id, path: item.path, exists: fs.existsSync(item.path) }))
      const deliveriesBefore = (await status()).deliveries.length
      const previewTurn = await prompt('预览清理 main=' + OWNER + '/' + COORD + '#' + ISSUE_NUMBER)
      record('prompt-cleanup-preview.json', previewTurn)
      const previewText = JSON.stringify(previewTurn)
      const after = await status()
      const afterLedgers = readLedgers()
      const worktreesIntact = worktreeState.every(item => fs.existsSync(item.path) === item.exists)
      check('H09', '生产只读预览：真实总管入口返回清理预览并保留未知项，零关单/零登记修改/零删除', 'preview returned, preserved, zero mutation',
        { previewExcerpt: previewText.slice(0, 1000), deliveries: after.deliveries.length, worktrees: worktreeState, ledgerBytesEqual: JSON.stringify(before) === JSON.stringify(afterLedgers) },
        previewText.includes('hive_preview_main_cleanup') && previewText.includes('清理预览')
        && previewText.includes('自动清理关闭')
        && (previewText.includes('交付未整体核实') || previewText.includes('SESSION_RECOVERY_UNVERIFIED'))
        && after.deliveries.length === deliveriesBefore
        && JSON.stringify(before) === JSON.stringify(afterLedgers)
        && worktreesIntact)
      nativePreviewSummary = { toolName: 'hive_preview_main_cleanup', mode: 'production-read-only-tool', ledgerBytesEqual: JSON.stringify(before) === JSON.stringify(afterLedgers), worktreesIntact, deliveriesBefore, deliveriesAfter: after.deliveries.length, automaticCleanupEnabled: false }
      mark('isolated cleanup module: partial retention, full settled preview with recovery evidence, ignored/ownership retention and actual idempotent reclaim')
      isolatedReclaim = await runIsolatedCleanupReclaim({ root: temp, check, record })
    }

    const exposedTools = [...new Set(mockRequests().flatMap(entry => entry.toolNames ?? []))]
    check('H02', '生产插件在当前 Host 注册了#47真实入口（模型工具清单含 hive_approve_main_delivery 及交付/关单入口）', 'production entries registered',
      { exposed: exposedTools.filter(name => String(name).startsWith('hive_')) },
      ['hive_approve_main_delivery', 'hive_deliver_main_delivery', 'hive_settle_main_issue'].every(name => exposedTools.includes(name))
      && (!args.cleanupPreview || (exposedTools.includes('hive_preview_main_cleanup') && !exposedTools.some(name => String(name).includes('reclaim') && String(name).includes('cleanup')))))

    const ghCalls = ghLog()
    check('H07', '全程零远端写：合成 gh 只被只读账号核对调用，无 merge/关单；台账唯一一条批准登记', 'read-only gh only',
      { ghApis: ghCalls.map(call => call.api), deliveries: (await status()).deliveries.length },
      ghCalls.length > 0 && ghCalls.every(call => call.api === 'user') && (await status()).deliveries.length === 1)

    if (!args.cleanupPreview) {
    mark('same-host delivery chain: refuse unapproved B, deliver approved A, verify bare remotes & main stays OPEN')
    const unapprovedDeliver = await prompt('hive_deliver_main_delivery main=' + OWNER + '/' + COORD + '#' + ISSUE_NUMBER + ' repo=' + otherItem.repoKey)
    record('prompt-deliver-unapproved-b.json', unapprovedDeliver)
    const otherAfterRefuse = await git(other.remote, ['rev-parse', TARGET], process.env)
    check('H11', '未批准 B 仓在同 Host 调交付工具被拒（APPROVAL_REQUIRED），B 裸仓与 gh merge 零写', 'refused, B unchanged',
      { otherTipBefore: otherInitialTip, otherTipAfter: otherAfterRefuse, merges: ghLog().filter(c => c.api === 'merge').length, toolText: JSON.stringify(unapprovedDeliver.toolEvents).slice(0, 600) },
      otherAfterRefuse === otherInitialTip && ghLog().filter(c => c.api === 'merge').length === 0
      && JSON.stringify(unapprovedDeliver.toolEvents).includes('没有用户明确批准'))

    const inboxBeforeDeliver = readDeliveryProjection()
    const serviceInboxBefore = inboxBeforeDeliver.items.find(item => item.repoKey === childService.repoKey)
    const deliverHint = serviceInboxBefore?.deliverHint ?? null
    const deliverMatch = deliverHint ? /^hive_deliver_main_delivery\s+main=(\S+)\s+repo=(\S+)$/.exec(deliverHint) : null
    const deliverRefParsed = deliverMatch ? parseIssueReference(deliverMatch[1]) : null
    record('inbox-delivery-before.json', inboxBeforeDeliver)
    if (!deliverHint || !deliverRefParsed) throw new Error('invalid deliverHint from inbox projection: ' + String(deliverHint))

    const deliverA = await prompt(deliverHint)
    record('prompt-deliver-a.json', deliverA)
    const deliveriesAfterA = openMainSettleStore(path.join(stateDir, 'main-settles.json')).list()
    const recordA = deliveriesAfterA.find(item => item.repoKey === childService.repoKey) ?? null
    const serviceMainAfter = await git(service.remote, ['rev-parse', TARGET], process.env)
    const serviceParents = (await execFileAsync('git', ['-C', service.remote, 'rev-parse', serviceMainAfter + '^1', serviceMainAfter + '^2'], { env: process.env, maxBuffer: 64 * 1024 })).stdout.trim().split('\n')
    const featureBlob = await execChecked('/usr/bin/git', ['-C', service.remote, 'cat-file', '-e', serviceMainAfter + ':feature.js'], { env: process.env })
    const otherAfterDeliverA = await git(other.remote, ['rev-parse', TARGET], process.env)
    const ghMerges = ghLog().filter(call => call.api === 'merge')
    const ghCloses = ghLog().filter(call => call.api === 'issue-close' || call.api === 'unexpected-issue-write')
    const gitRejected = gitLog().filter(entry => entry.event === 'reject-network')
    check('H12', '同 Host 按收件箱 deliverHint 交付已批准 A 仓：走生产保护/检查/PR/合并与 proveIntegrationState，裸仓双亲=[targetTip, candidateHead] 且含 feature.js，gh 仅 A 一次写，B 未动', 'A merged once with exact parents; B untouched; zero network leaks',
      {
        deliverHint, status: recordA?.status, headBefore: recordA?.delivery?.headBefore, headAfter: recordA?.delivery?.headAfter,
        serviceMainAfter, serviceParents, targetTip, candidateHead, featureExists: featureBlob.code === 0,
        otherUnchanged: otherAfterDeliverA === otherInitialTip, mergeAuthorized: recordA?.mergeAuthorized,
        merges: ghMerges, closes: ghCloses.length, gitRejected: gitRejected.length,
      },
      recordA?.status === 'delivered' && recordA.mergeAuthorized === false
      && recordA.delivery?.headBefore === targetTip && recordA.delivery?.headAfter === serviceMainAfter
      && serviceParents[0] === targetTip && serviceParents[1] === candidateHead && featureBlob.code === 0
      && otherAfterDeliverA === otherInitialTip
      && ghMerges.length === 1 && ghMerges[0].repo === REPO_NAME && ghMerges[0].number === 1000 && ghMerges[0].sha === candidateHead && ghMerges[0].base === TARGET
      && ghCloses.length === 0 && gitRejected.length === 0)

    const settlePartial = await prompt('hive_settle_main_issue main=' + OWNER + '/' + COORD + '#' + ISSUE_NUMBER)
    record('prompt-settle-partial.json', settlePartial)
    const summaryAfter = openMainSettleStore(path.join(stateDir, 'main-settles.json')).getSummary({ spaceId: space.id, mainKey: rootRef.repoKey, mainNumber: ISSUE_NUMBER })
    const issueDocAfter = readIssueStore()
    const mainIssueState = issueDocAfter.issues.find(item => item.number === ISSUE_NUMBER)?.state ?? null
    const closesAfterSettle = ghLog().filter(call => call.api === 'issue-close' || call.api === 'unexpected-issue-write')
    check('H13', '同 Host 核对整体关单：部分交付保留主单 OPEN，摘要 status=partial 且 remaining=[other]，零关单写', 'main OPEN, summary partial, zero closes',
      { summaryStatus: summaryAfter?.status, remaining: summaryAfter?.remaining, mainIssueState, closes: closesAfterSettle.length },
      summaryAfter?.status === 'partial' && Array.isArray(summaryAfter.remaining) && summaryAfter.remaining.length === 1 && summaryAfter.remaining[0] === otherItem.repoKey
      && mainIssueState === 'open' && closesAfterSettle.length === 0)

    const inboxAfterDeliver = readDeliveryProjection()
    record('inbox-delivery-after.json', inboxAfterDeliver)
    const serviceInboxAfter = inboxAfterDeliver.items.find(item => item.repoKey === childService.repoKey)
    const otherInboxAfter = inboxAfterDeliver.items.find(item => item.repoKey === otherItem.repoKey)
    check('H14', '交付后收件箱投影：A 显示受审=批准=candidateHead、实际合入=mergeCommit 且不再给批准/交付命令，B 仍 missing-candidate', 'read-only exact versions after delivery',
      { service: { status: serviceInboxAfter?.status, reviewed: serviceInboxAfter?.reviewedVersion, approved: serviceInboxAfter?.approvedVersion, delivered: serviceInboxAfter?.deliveredVersion, canApprove: serviceInboxAfter?.canApprove, canDeliver: serviceInboxAfter?.canDeliver }, other: { status: otherInboxAfter?.status, command: otherInboxAfter?.approvalCommand, hint: otherInboxAfter?.deliverHint } },
      serviceInboxAfter?.status === 'delivered' && serviceInboxAfter.reviewedVersion === candidateHead
      && serviceInboxAfter.approvedVersion === candidateHead && serviceInboxAfter.deliveredVersion === serviceMainAfter
      && serviceInboxAfter.canApprove === false && serviceInboxAfter.canDeliver === false
      && otherInboxAfter?.status === 'missing-candidate' && otherInboxAfter.approvalCommand === null && otherInboxAfter.deliverHint === null)

    record('final-summaries.json', summaryAfter ?? null)
    record('issue-states.json', issueDocAfter)
    record('git-calls.jsonl', fs.existsSync(gitLogPath) ? fs.readFileSync(gitLogPath, 'utf8') : '')
    record('remote-state.json', { targetTip, candidateHead, serviceMainAfter, serviceParents, otherInitialTip, otherAfterDeliverA })

    }

    mark('shutdown host')
    const stop = await stopHost(host)
    record('host-stop.json', stop)
    host = null
    check('H08', 'Host 优雅退出', 'exit 0', stop, stop.code === 0 && stop.forcedKill === false)

    record('final-deliveries.json', await (async () => openMainSettleStore(path.join(stateDir, 'main-settles.json')).list())())
    record('gh-calls.jsonl', fs.existsSync(ghLogPath) ? fs.readFileSync(ghLogPath, 'utf8') : '')
    record('candidate-seeded.json', seededCandidate)

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    const evidence = { nativeReadOnlyPreview: nativePreviewSummary, isolatedModuleReclaim: isolatedReclaim, productionAutomaticCleanupEnabled: false, runId, generatedAt: new Date().toISOString(), repo: 'Ghost-Hive', issue: args.cleanupPreview ? 'Ghost-Hive#48' : 'Ghost-Hive#47', task: args.cleanupPreview ? 'T39' : 'T38', round: args.cleanupPreview ? 'r1-production-cleanup-preview' : 'r1-production-host-entries', candidateHead, checks }
    record('evidence.json', evidence)
    exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (host) await stopHost(host).catch(() => {})
    if (mock && mock.exitCode === null) mock.kill('SIGKILL')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    process.stdout.write('exit ' + exitCode + '\n')
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
