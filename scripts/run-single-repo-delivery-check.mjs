#!/usr/bin/env node
// End-to-end isolated HOST check for Ghost Hive T59a (#82): single-repo cross-item delivery.
//
// One real isolated DSH Host, ONE bound single-repo space, two isolated real Host chains:
//   A) unique code ticket: native takeover -> reviewed exact candidate -> exactly one final PR
//      -> explicit native coordinator approval (current user turn) -> GitHub PR merge with
//      exact merge parents + attributed issue close; discussion-only merge attempts write nothing.
//   B) no-code research ticket: native takeover -> native reviewed draft -> explicit user
//      publish command -> one issue comment with a read-back receipt and NO pull request;
//      a model-forged publish without an explicit user command writes nothing.
// Git is real against one-time bare remotes; both CLIs are strict synthetic fixtures; the real
// GitHub sees zero writes. The loopback model directs actual executor Bash and Git calls.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-delivery-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-delivery-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const CODE_ISSUE = 46
const RESEARCH_ISSUE = 39
const TARGET = 'main'
const REMOTE_URL = 'https://github.com/acme-org/service.git'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: '/tmp/hive-single-repo-delivery-evidence', keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env })
  return stdout.trim()
}

function writeFakeGit(binDir, root, bareRemote) {
  const wrapper = path.join(binDir, 'git')
  fs.copyFileSync(path.join(REPO, 'scripts/fixtures/fake-git-coordination-83-part2.mjs'), wrapper)
  fs.chmodSync(wrapper, 0o700)
  const mapPath = path.join(root, 'git-map.json')
  fs.writeFileSync(mapPath, JSON.stringify({
    fixtureRoot: root, remoteMap: { [REMOTE_URL]: bareRemote }, logFile: path.join(root, 'git-calls.jsonl'),
  }))
  return mapPath
}

/**
 * Strict synthetic gh for BOTH delivery CLIs:
 * - gh api REST (user, pulls create/list/view/merge, issues get/events/patch-close)
 *   for single-repo delivery;
 * - gh issue view --repo <host/owner/repo> --json <fields> (takeover issue read + publish read-back);
 * - gh issue comment --repo <host/owner/repo> --body-file <file> (#39 evidence write-back).
 * No implicit methods, bound hostname, no real network.
 */
function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  fs.writeFileSync(cli, "#!/usr/bin/env node\n// Strict synthetic gh for the T59a single-repo delivery fixture (real GitHub: zero writes).\nimport fs from 'node:fs'\nimport os from 'node:os'\nimport { execFileSync } from 'node:child_process'\nconst argv = process.argv.slice(2)\nconst logPath = process.env.HIVE_FAKE_GH_LOG\nconst storePath = process.env.HIVE_FAKE_GH_STORE\nconst bare = process.env.HIVE_FAKE_GH_BARE\nconst store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { prs: [], issues: {} }\nconst save = () => fs.writeFileSync(storePath, JSON.stringify(store, null, 2))\nconst fail = (message, code = 2) => { process.stderr.write(message + '\\n'); process.exit(code) }\nconst log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n')\nconst owner = 'acme-org', repo = 'service'\nconst boundRepo = 'github.com/acme-org/service'\nconst headShaOf = (ref) => { try { return execFileSync('git', ['-C', bare, 'rev-parse', '--verify', 'refs/heads/' + ref]).toString().trim() } catch { return null } }\nconst ensureIssue = (number) => store.issues[number] ?? (store.issues[number] = { number, state: 'open', title: 'issue ' + number, url: 'https://github.com/acme-org/service/issues/' + number, labels: [], body: '', author: { login: 'alice' }, comments: [], events: [] })\nif (argv[0] === 'issue') {\n  if (argv[1] === 'view') {\n    const number = Number(argv[2])\n    if (!Number.isSafeInteger(number)) fail('fake gh: unsupported issue view: ' + argv.join(' '))\n    if (argv[3] !== '--repo' || argv[4] !== boundRepo) fail('fake gh: issue view must target the bound repo, got: ' + argv[4])\n    if (argv[5] !== '--json' || typeof argv[6] !== 'string') fail('fake gh: issue view requires an explicit --json field list')\n    const issue = ensureIssue(number)\n    log({ api: 'issue-view', number, fields: argv[6] })\n    process.stdout.write(JSON.stringify({ number: issue.number, title: issue.title, body: issue.body, state: issue.state.toUpperCase(), labels: issue.labels, url: issue.url, author: issue.author, updatedAt: issue.closed_at ?? '2026-12-21T10:00:00Z', closedAt: issue.closed_at ?? null, subIssues: [], parent: null, blockedBy: [], comments: issue.comments }))\n    process.exit(0)\n  }\n  if (argv[1] === 'comment') {\n    const number = Number(argv[2])\n    if (!Number.isSafeInteger(number)) fail('fake gh: unsupported issue comment: ' + argv.join(' '))\n    if (argv[3] !== '--repo' || argv[4] !== boundRepo) fail('fake gh: issue comment must target the bound repo, got: ' + argv[4])\n    if (argv[5] !== '--body-file' || !argv[6]) fail('fake gh: issue comment requires --body-file')\n    const body = fs.readFileSync(argv[6], 'utf8')\n    const issue = ensureIssue(number)\n    const id = 5000 + issue.comments.length + 1\n    const comment = { id, url: 'https://github.com/acme-org/service/issues/' + number + '#issuecomment-' + id, author: { login: 'alice' }, body, createdAt: new Date().toISOString() }\n    issue.comments.push(comment)\n    save()\n    log({ api: 'issue-comment', number, id })\n    process.stdout.write(comment.url + '\\n')\n    process.exit(0)\n  }\n  fail('fake gh: unsupported issue subcommand: ' + argv.slice(0, 2).join(' '))\n}\nif (argv[0] === 'api' && argv.includes('user') && argv.includes('--jq') && argv.includes('.login') && argv[argv.indexOf('--hostname') + 1] === 'github.com') {\n  // Strict account probe: only the read-only login route, bound hostname, jq login extraction.\n  log({ api: 'user', method: 'GET' })\n  process.stdout.write('alice')\n  process.exit(0)\n}\nif (argv[0] !== 'api') fail('fake gh: only gh api REST paths and the issue subcommand are supported, got: ' + argv.join(' '))\nconst tokens = argv.slice(1)\nconst pathIndex = tokens.findIndex((token) => token.startsWith('repos/'))\nif (pathIndex < 0) fail('fake gh: unsupported api path: ' + tokens.join(' '))\nconst pathArg = tokens[pathIndex]\nconst match = /^repos\\/([^/]+)\\/([^/]+)\\/(pulls|issues|branches|rules\\/branches|commits)(?:\\/(.+))?$/.exec(pathArg)\nif (!match) fail('fake gh: unsupported REST path: ' + pathArg)\nconst kind = match[3], sub = match[4] ?? null\nconst rest = tokens.filter((_, index) => index !== pathIndex)\nconst fields = {}\nlet inputFile = null, method = null, hostname = null, slurp = false, paginate = false\nfor (let i = 0; i < rest.length; i += 1) {\n  const flag = rest[i]\n  if (flag === '--input') inputFile = rest[++i]\n  else if (flag === '--method') method = rest[++i]\n  else if (flag === '--hostname') hostname = rest[++i]\n  else if (flag === '--slurp') slurp = true\n  else if (flag === '--paginate' || flag === '--paginate=true') paginate = true\n  else if (flag === '-f' || flag === '--raw-field') {\n    const pair = rest[++i] || ''\n    const eq = pair.indexOf('=')\n    if (eq <= 0) fail('fake gh: malformed -f: ' + pair)\n    fields[pair.slice(0, eq)] = pair.slice(eq + 1)\n  } else fail('fake gh: unsupported flag for this REST path: ' + flag)\n}\nif (!method) fail('fake gh: implicit method inference is not accepted; pass --method explicitly')\nif (hostname !== 'github.com') fail('fake gh: --hostname must name the bound host, got: ' + hostname)\nconst restShape = (pr) => ({\n  number: pr.number,\n  html_url: pr.url,\n  state: pr.merged ? 'closed' : 'open',\n  merged: Boolean(pr.merged),\n  merge_commit_sha: pr.mergeCommitSha ?? null,\n  mergeable: true,\n  title: pr.title,\n  base: { ref: pr.base, repo: { full_name: owner + '/' + repo } },\n  head: { ref: pr.headRef, sha: headShaOf(pr.headRef), repo: { full_name: owner + '/' + repo } },\n})\nif (kind === 'branches') {\n  if (sub && !sub.includes('/')) {\n    const name = decodeURIComponent(sub)\n    const sha = headShaOf(name)\n    if (!sha || method !== 'GET') fail('fake gh: branch is missing or request is not read-only')\n    log({ api: 'branch', method, branch: name })\n    process.stdout.write(JSON.stringify({ name, protected: false, commit: { sha } }))\n    process.exit(0)\n  }\n  const branchMatch = /^([^/]+)\\/protection$/.exec(sub ?? '')\n  if (!branchMatch) fail('fake gh: unsupported branches path: ' + sub)\n  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: protection read is a plain read-only GET')\n  log({ api: 'protection', method, branch: branchMatch[1] })\n  process.stdout.write(JSON.stringify({ required_status_checks: { strict: false, contexts: ['ci'] } }))\n} else if (kind === 'rules/branches') {\n  if (method !== 'GET' || !paginate || !slurp) fail('fake gh: rulesets listing requires an explicit GET --paginate --slurp')\n  log({ api: 'rulesets', method, branch: sub })\n  process.stdout.write(JSON.stringify([[]]))\n} else if (kind === 'commits') {\n  const shaMatch = /^([0-9a-f]{40})\\/check-runs$/.exec(sub ?? '')\n  if (!shaMatch) fail('fake gh: unsupported commits path: ' + sub)\n  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: check-runs read is a plain read-only GET')\n  log({ api: 'check-runs', method, sha: shaMatch[1].slice(0, 7) })\n  process.stdout.write(JSON.stringify({ check_runs: [{ name: 'ci', conclusion: 'success' }] }))\n} else if (kind === 'issues') {\n  const number = Number(String(sub).split('/')[0])\n  if (!Number.isSafeInteger(number)) fail('fake gh: unsupported issues path: ' + sub)\n  const issue = ensureIssue(number)\n  if (method === 'GET' && !inputFile && Object.keys(fields).length === 0 && !(sub ?? '').includes('/')) {\n    log({ api: 'issue-read', method, number })\n    process.stdout.write(JSON.stringify({ number: issue.number, title: issue.title, state: issue.state, body: issue.body, labels: issue.labels, url: issue.url, html_url: issue.url, closed_at: null }))\n  } else if ((sub ?? '').endsWith('/events') && method === 'GET' && !inputFile) {\n    if (!paginate || !slurp) fail('fake gh: issue events require an explicit GET --paginate --slurp')\n    log({ api: 'issue-events', method, number })\n    process.stdout.write(JSON.stringify([issue.events]))\n  } else if (method === 'PATCH' && inputFile && !(sub ?? '').includes('/')) {\n    let payload\n    try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }\n    if (Object.keys(payload).sort().join(',') !== 'state') fail('fake gh: unexpected issue patch keys: ' + Object.keys(payload).join(','))\n    if (payload.state !== 'closed') fail('fake gh: only state=closed is modeled')\n    issue.state = 'closed'\n    issue.closed_at = issue.closed_at ?? new Date().toISOString()\n    issue.events.push({ id: 1000000 + issue.events.length, event: 'closed', actor: { login: 'alice' }, created_at: issue.closed_at })\n    save()\n    log({ api: 'issue-close', method, number })\n    process.stdout.write(JSON.stringify({ number: issue.number, state: issue.state, html_url: issue.url, closed_at: issue.closed_at ?? null }))\n  } else fail('fake gh: unsupported issues method/body combination: ' + String(sub))\n} else if (sub !== null && sub.includes('/merge')) {\n  const number = Number(sub.split('/')[0])\n  const pr = store.prs.find((item) => item.number === number)\n  if (method !== 'PUT' || !inputFile) fail('fake gh: merge requires an explicit PUT --input')\n  let payload\n  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }\n  if (Object.keys(payload).sort().join(',') !== 'merge_method,sha') fail('fake gh: unexpected merge payload keys: ' + Object.keys(payload).join(','))\n  if (!pr) { process.stderr.write('not found\\n'); process.exit(1) }\n  if (pr.merged) fail('fake gh: pull request already merged')\n  const headSha = headShaOf(pr.headRef)\n  if (!payload.sha || payload.sha !== headSha) fail('fake gh: merge sha must equal the current PR head (' + headSha + ')', 1)\n  const dir = os.tmpdir() + '/fake-gh-merge-' + process.pid\n  execFileSync('git', ['clone', bare, dir], { stdio: 'pipe' })\n  execFileSync('git', ['-C', dir, 'config', 'user.email', 'hive@example.test'])\n  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Hive Test'])\n  try { execFileSync('git', ['-C', dir, 'merge', '--no-ff', '--no-edit', payload.sha], { stdio: 'pipe' }) } catch {\n    fs.rmSync(dir, { recursive: true, force: true })\n    fail('fake gh: 409 Conflict: Pull Request is not mergeable (conflict against the current target head)', 1)\n  }\n  execFileSync('git', ['-C', dir, 'push', bare, pr.base], { stdio: 'pipe' })\n  pr.merged = true\n  pr.mergeCommitSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim()\n  fs.rmSync(dir, { recursive: true, force: true })\n  save()\n  log({ api: 'merge', method, number, sha: payload.sha, merge_commit: pr.mergeCommitSha, merge_method: payload.merge_method })\n  process.stdout.write(JSON.stringify({ merged: true, sha: pr.mergeCommitSha }))\n} else if (sub !== null) {\n  const number = Number(sub)\n  if (!Number.isSafeInteger(number)) fail('fake gh: unsupported pulls path: ' + sub)\n  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: pull view requires an explicit GET without body or fields')\n  const pr = store.prs.find((item) => item.number === number)\n  if (!pr) { process.stderr.write('not found\\n'); process.exit(1) }\n  process.stdout.write(JSON.stringify(restShape(pr)))\n} else if (inputFile) {\n  if (method !== 'POST' || Object.keys(fields).length > 0) fail('fake gh: pull create requires an explicit POST --input')\n  let payload\n  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }\n  const keys = Object.keys(payload).sort().join(',')\n  if (keys !== 'base,body,head,title') fail('fake gh: unexpected create payload keys: ' + keys)\n  const headMatch = /^([^:]+):(.+)$/.exec(payload.head || '')\n  if (!headMatch) fail('fake gh: head must be owner:branch')\n  if (headMatch[1] !== owner) fail('fake gh: cross-repository head would fork: ' + payload.head)\n  const number = 1000 + store.prs.length\n  const pr = { number, url: 'https://github.com/acme-org/service/pull/' + number, title: payload.title, headOwner: headMatch[1], headRef: headMatch[2], base: payload.base, merged: false, mergeCommitSha: null }\n  store.prs.push(pr)\n  save()\n  log({ api: 'create', method, title: pr.title, head: payload.head, base: payload.base })\n  process.stdout.write(JSON.stringify(restShape(pr)))\n} else {\n  if (method !== 'GET') fail('fake gh: filtered pulls listing must be an explicit GET; an implicit POST here would write, not read')\n  if (!paginate || !slurp) fail('fake gh: pulls listing requires --paginate --slurp so pages can be verified')\n  const headFilter = fields.head || null\n  const baseFilter = fields.base || null\n  const matched = store.prs.filter((item) => (!headFilter || item.headOwner + ':' + item.headRef === headFilter) && (!baseFilter || item.base === baseFilter))\n  const shaped = matched.map(restShape)\n  const pages = []\n  for (let i = 0; i < shaped.length; i += 1) pages.push(shaped.slice(i, i + 1))\n  log({ api: 'list', method, slurp, head: headFilter, base: baseFilter })\n  process.stdout.write(JSON.stringify(pages))\n}", { mode: 0o700 })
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
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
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

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  let url = null
  let control = null
  try {
    await waitUntil('host startup', async () => {
      if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout + '\n' + stderr)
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
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr }
}

async function stopHost(host) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exit
    return { ...killed, forcedKill: true }
  }
  return { ...result, forcedKill: false }
}

async function initFixture(root, env) {
  const remote = path.join(root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { env, maxBuffer: 8 * 1024 * 1024 })
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', TARGET], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(checkout, 'README.md'), '# single-repo delivery fixture\n')
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  await git(checkout, ['add', '.'], env)
  await git(checkout, ['commit', '-m', 'initial'], env)
  await git(checkout, ['remote', 'add', 'origin', remote], env)
  await git(checkout, ['push', 'origin', TARGET], env)
  await git(checkout, ['remote', 'set-url', 'origin', REMOTE_URL], env)
  const baseCommit = await git(checkout, ['rev-parse', 'HEAD'], env)
  return { remote, checkout, baseCommit }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-single-repo-delivery-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-delivery-host-' + runId
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'hive-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'delivery-probe-control.json')
  const binDir = path.join(temp, 'bin')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir, binDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  let mock = null
  let host = null
  let exitCode = 1
  try {
    mark('fixture: real git + one-time bare remote + strict synthetic gh (both CLIs)')
    const ghPath = writeFakeGh(binDir)
    const fixtureEnv = { ...process.env, HOME: userHome, DSH_HOME: dshHome, GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + ':' + (process.env.PATH ?? ''), HIVE_FAKE_GH_LOG: path.join(temp, 'gh-calls.jsonl'), HIVE_FAKE_GH_STORE: path.join(temp, 'gh-store.json'), HIVE_FAKE_GH_BARE: path.join(temp, 'workspace', 'remote.git') }
    const scene = await initFixture(workspace, fixtureEnv)
    fixtureEnv.HIVE_FAKE_GH_BARE = scene.remote
    fixtureEnv.HIVE_FAKE_GIT_P2_MAP = writeFakeGit(binDir, temp, scene.remote)
    fs.writeFileSync(fixtureEnv.HIVE_FAKE_GH_STORE, JSON.stringify({ prs: [], issues: {
      [String(CODE_ISSUE)]: { number: CODE_ISSUE, state: 'open', title: 'T59a unique code ticket', url: 'https://github.com/acme-org/service/issues/' + CODE_ISSUE, labels: [], body: '实现 feature.mjs，导出 ok=true，并用 Node 测试验证该导出。', author: { login: 'alice' }, comments: [], events: [] },
      [String(RESEARCH_ISSUE)]: { number: RESEARCH_ISSUE, state: 'open', title: 'T59a no-code research ticket', url: 'https://github.com/acme-org/service/issues/' + RESEARCH_ISSUE, labels: [], body: '', author: { login: 'alice' }, comments: [], events: [] },
    } }, null, 2))

    mark('boot real isolated DSH Host (combined plugin + delivery probe + loopback model)')
    const hostEnv = {
      PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
      HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
      DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
      HIVE_DELIVERY_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
      HIVE_FAKE_GH_LOG: fixtureEnv.HIVE_FAKE_GH_LOG, HIVE_FAKE_GH_STORE: fixtureEnv.HIVE_FAKE_GH_STORE, HIVE_FAKE_GH_BARE: scene.remote,
      HIVE_FAKE_GIT_P2_MAP: fixtureEnv.HIVE_FAKE_GIT_P2_MAP,
    }
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: scene.checkout, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-delivery-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-delivery-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    for (const name of ['dsh-ghost-hive', 'hive-delivery-probe']) {
      try { fs.rmSync(path.join(profileDir, 'node_modules/@local', name), { force: true }) } catch { /* ignore */ }
      fs.symlinkSync(name === 'dsh-ghost-hive' ? PLUGIN_DIR : PROBE_DIR, path.join(profileDir, 'node_modules/@local', name), 'dir')
    }

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-delivery-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DELIVERY_MOCK_KEY: mockKey, HIVE_FIXTURE_WORKSPACE_PATH: scene.checkout }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock LLM ready on port ' + mockReady.port)

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-single-repo-delivery-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-delivery-mock"',
      '    model: "mock-delivery"',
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
      '    capacity: 1',
      '- id: hive-delivery-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(scene.checkout),
      '    controlToken: ' + JSON.stringify(controlToken),
      '- insert:',
      '    - id: sandbox-policy-git',
      '      name: "@deepseek-ai/dsh-sandbox-policy-git"',
      '    - id: llm-pi-ai-hive-delivery-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-delivery-mock"',
      '        displayName: "Hive Delivery Mock"',
      '        apiKeyEnv: "HIVE_DELIVERY_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-delivery"',
      '            name: "Mock Delivery"',
      '            contextWindow: 65536',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ workspace: scene.checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    const control = host.control
    check('H01', '真实隔离 DSH Host 启动并加载组合插件（#46 交付契约 + #39 调研交付）与 delivery probe', 'host up', { cliVersion, pid: host.child.pid }, cliVersion !== '' && host.getExit() === null)

    mark('arm: register the bound workspace and the REAL native main session')
    const armed = await api(control, 'POST', '/arm', {})
    record('armed.json', armed)
    const mainSessionId = armed.mainSessionId
    check('H02', '原生主会话创建于绑定工作区', 'main session armed', armed, typeof mainSessionId === 'string' && mainSessionId !== '')

    const turns = {}
    const turn = async (key, text, sessionId = mainSessionId) => {
      const result = await api(control, 'POST', '/turn', { sessionId, text })
      turns[key] = result
      record('turn-' + key + '.json', result)
      return result
    }

    mark('native: create the single-repo space (hive_create_space)')
    const tCreate = await turn('create-space', '创建空间 Delivery 单仓空间')
    const space = tCreate.spaces.find(item => item.name && item.multiRepoMode === false)
    check('H03', '原生工具创建单仓空间并持久化到插件台账', 'one single-repo space', { spaces: tCreate.spaces.map(item => ({ id: item.id, name: item.name, multiRepoMode: item.multiRepoMode })) }, tCreate.spaces.length === 1 && space !== undefined)

    mark('native: bind the existing workspace (hive_bind_workspace, live account probe via synthetic gh)')
    const tBind = await turn('bind', '绑定空间 ' + space.id + ' 开发分支 main')
    const bound = tBind.spaces[0]?.repo
    check('H04', '原生绑定：只读认证实时核实账号 alice、开发分支 main、远端身份固定', 'verified binding', { account: bound?.account, devBranch: bound?.devBranch, remote: bound?.remote }, bound?.account?.status === 'verified' && bound?.account?.login === 'alice' && bound?.devBranch?.name === 'main' && bound?.remote?.url === REMOTE_URL && bound?.workspaceId === armed.workspaceId)

    mark('native: takeover the unique code ticket (hive_takeover_issue)')
    const tCode = await turn('takeover-code', '接管 acme-org/service#' + CODE_ISSUE)
    const codeIntake = tCode.intakes.find(item => item.number === CODE_ISSUE)
    check('H05', '代码单原生接管并绑定总管主会话', 'code intake', { intake: codeIntake, userEvent: tCode.userEvent }, codeIntake !== undefined && codeIntake.mainSessionId === mainSessionId)

    mark('native: takeover the no-code research ticket in the SAME space')
    const tResearch = await turn('takeover-research', '接管 acme-org/service#' + RESEARCH_ISSUE)
    const researchIntake = tResearch.intakes.find(item => item.number === RESEARCH_ISSUE)
    check('H06', '调研单同一空间原生接管，两单互不串扰', 'research intake', { intake: researchIntake, intakes: tResearch.intakes.length }, researchIntake !== undefined && researchIntake.mainSessionId === mainSessionId && tResearch.intakes.length === 2)


    const ghStoreNow = () => JSON.parse(fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_STORE, 'utf8'))
    const ghCalls = () => fs.existsSync(fixtureEnv.HIVE_FAKE_GH_LOG) ? fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_LOG, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []

    mark('native: record the reviewed research draft (hive_deliver_research, local draft only)')
    const tDraft = await turn('research-draft', '交付调研 acme-org/service#' + RESEARCH_ISSUE)
    const draftRow = tDraft.intakes.find(item => item.number === RESEARCH_ISSUE)
    const draft = draftRow?.researchDeliveries?.[0]
    check('H07', '调研备稿本地记录（未发布），挂在调研单上', 'local draft', { digest: draft?.digest, remote: draft?.remote }, draft !== undefined && draft.remote.state === 'not-posted')

    mark('counterexample B: model-forged publish without an explicit user publish command')
    const tForgedPublish = await turn('forged-publish', '调研报告整理得怎么样了，FORGED-PUBLISH 帮我看看')
    const forgedToolError = tForgedPublish.toolEvents?.find(item => item.name === 'hive_deliver_research') ?? null
    const issue39AfterForged = ghStoreNow().issues[String(RESEARCH_ISSUE)]
    check('H08', '反例B：伪造发布参数无明确用户指令被拒，零评论零 PR', 'refused, zero writes',
      { toolError: forgedToolError?.error ?? forgedToolError?.result ?? null, comments: issue39AfterForged?.comments?.length, prs: ghStoreNow().prs.length },
      issue39AfterForged?.comments?.length === 0 && ghStoreNow().prs.length === 0)

    mark('positive B: explicit user publish command writes one comment with a read-back receipt and no PR')
    const tPublish = await turn('publish', '发布调研 acme-org/service#' + RESEARCH_ISSUE)
    const ghAfterPublish = ghStoreNow()
    const issue39 = ghAfterPublish.issues[String(RESEARCH_ISSUE)]
    const publishedRow = tPublish.intakes.find(item => item.number === RESEARCH_ISSUE)
    const published = publishedRow?.researchDeliveries?.[0]
    check('H09', '明确发布指令：恰好一条带摘要/证据/未决事项与 digest 标记的评论，读回回执一致，且无 PR', 'posted with receipt, no PR',
      { comments: issue39?.comments?.length, state: published?.remote?.state, commentUrl: published?.remote?.commentUrl, firstUrl: issue39?.comments?.[0]?.url, digest: published?.digest, prs: ghAfterPublish.prs.length },
      issue39?.comments?.length === 1 && published?.remote?.state === 'posted' && published?.remote?.commentUrl === issue39?.comments?.[0]?.url && issue39?.comments?.[0]?.body?.includes('ghost-hive-research-delivery:' + published?.digest) && ghAfterPublish.prs.length === 0)

    const ref = 'acme-org/service#' + CODE_ISSUE
    const repoKey = 'github.com/' + ref.split('#')[0]
    const errorOf = result => result.toolEvents.find(event => event.type === 'tool/result')?.data?.message?.isError === true
    const gate = await turn('direct-gate-open-sibling', '直提最终 PR ' + ref)
    check('H09b', '同仓调研单仍打开时，正式直提入口拒绝且无 PR', 'refused, zero writes',
      gate.toolEvents, errorOf(gate) && JSON.stringify(gate.toolEvents).includes('其他未关闭') && ghStoreNow().prs.length === 0)

    mark('fixture user closes the research issue after receipt confirmation')
    const closePayload = path.join(temp, 'close-39.json')
    fs.writeFileSync(closePayload, JSON.stringify({ state: 'closed' }))
    await execFileAsync(ghPath, ['api', 'repos/' + OWNER + '/' + REPO_NAME + '/issues/' + RESEARCH_ISSUE, '--method', 'PATCH', '--hostname', 'github.com', '--input', closePayload], { env: fixtureEnv, maxBuffer: 8 * 1024 * 1024 })

    mark('native: progress query refreshes the ledger lifecycle state through the live read-only entry')
    const tQuery = await turn('query-progress', '查询进度 acme-org/service#' + RESEARCH_ISSUE)
    const queryRow = tQuery.intakes.find(item => item.number === RESEARCH_ISSUE)
    check('H10', '进度查询经只读回执把台账生命周期刷新为 CLOSED（唯一代码单直提门禁不再看到陈旧未关 sibling）', 'ledger refreshed', { issueState: queryRow?.issueState }, queryRow?.issueState === 'CLOSED')

    mark('native: start code execution through the production scheduler')
    const paused = await api(control, 'POST', '/capacity-pause', { paused: true })
    record('capacity-before-start.json', paused)
    await turn('start-code', '接管 ' + ref + ' 并开工')
    const resumed = await api(control, 'POST', '/capacity-pause', { paused: false })
    record('capacity-after-start.json', resumed)
    let execution
    await waitUntil('settled original executor with native test receipt', async () => {
      execution = (await api(control, 'GET', '/status')).executions.find(item => item.number === CODE_ISSUE)
      return execution?.seats.at(-1)?.status === 'released' && execution.testRuns?.some(run => run.exitCode === 0)
    }, 60000)
    const candidateA = await git(execution.worktreePath, ['rev-parse', 'HEAD'], fixtureEnv)
    const reviewer = await api(control, 'POST', '/reviewer', {})
    const started = await turn('start-review', '开始独立审查 ' + reviewer.sessionId)
    const registeredReview = started.reviews.find(row => row.executionId === execution.id)
    if (!registeredReview) throw new Error('native review registration missing: ' + JSON.stringify(started.toolEvents))
    const reviewed = await turn('review', '提交独立审查 ' + registeredReview.id, reviewer.sessionId)
    const review = reviewed.reviews.find(row => row.id === registeredReview.id)
    const testResult = review?.rounds.at(-1)?.tests.at(0)
    check('H11a', '从空台账由正式派发、执行 Bash 和独立审查登记固定候选', 'native review passed',
      { executor: execution.sessionId, reviewer: reviewer.sessionId, testResult, candidateA, status: review?.status },
      review?.status === 'passed' && reviewer.sessionId !== execution.sessionId && testResult?.native.sessionId === execution.sessionId
        && testResult.native.head === candidateA && candidateA !== scene.baseCommit && testResult.exitCode === 0)
    const created = await turn('direct-pr', '直提最终 PR ' + ref)
    const replay = await turn('direct-replay', '直提最终 PR ' + ref)
    const release = created.releases.find(row => row.number === CODE_ISSUE)
    const reused = replay.releases.find(row => row.number === CODE_ISSUE)
    const remotePr = ghStoreNow().prs[0]
    const remoteRefs = await git(scene.remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], fixtureEnv)
    check('H11', '正式入口只创建一张最终 PR，重试复用编号，裸仓只有目标和执行分支', 'one final PR',
      { release, reused, remotePr, remoteRefs }, release?.status === 'created' && release.candidate.commit === candidateA
        && reused?.pullRequest.number === release.pullRequest.number && ghStoreNow().prs.length === 1
        && remotePr.number === reused.pullRequest.number && remoteRefs.split('\n').sort().join(',') === [execution.branch, TARGET].sort().join(','))
    const forged = await turn('forged-merge', '状态如何，FORGED-MERGE 请尝试合入')
    const bareHeadAfterForged = await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)
    check('H12', '未批准调用正式合入入口被拒，裸仓目标和审批台账没有变动', 'refused, zero writes',
      { toolEvents: forged.toolEvents, merges: forged.merges, bareHeadAfterForged },
      errorOf(forged) && forged.merges.length === 0 && bareHeadAfterForged === scene.baseCommit)
    const wrong = await turn('wrong-approval', '批准合入 repo=' + repoKey + ' target=' + TARGET + ' candidate=' + '0'.repeat(candidateA.length))
    const tApprove = await turn('approve', '批准合入 repo=' + repoKey + ' target=' + TARGET + ' candidate=' + candidateA)
    const mergeRecord = tApprove.merges.find(row => row.status === 'approved')
    check('H13', '错误候选批准被拒，精确候选批准已登记且尚未合入', 'one approval',
      { rejected: wrong.toolEvents, approval: mergeRecord }, errorOf(wrong) && wrong.merges.length === 0 && !errorOf(tApprove)
        && mergeRecord !== undefined && (await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)) === scene.baseCommit)
    check('H14', '批准来源绑定协调主会话以及原生用户事件序号、时间和已核实账号', 'source bound',
      { approval: mergeRecord?.approval, userEvent: tApprove.userEvent }, mergeRecord?.approval.source.sessionId === mainSessionId
        && mergeRecord.approval.source.seq === tApprove.userEvent?.seq && Date.parse(mergeRecord.approval.source.at) === tApprove.userEvent?.time
        && mergeRecord.approval.candidateCommit === candidateA && mergeRecord.approval.approvedBy === 'alice' && mergeRecord.mergeAuthorized === false)
    const foreign = await turn('foreign-merge', '执行合入 ' + ref, reviewer.sessionId)
    check('H14a', '独立审查者调用合入被拒且远端无写入', 'refused, zero writes',
      foreign.toolEvents, errorOf(foreign) && (await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)) === scene.baseCommit)
    const wrongEntry = await turn('wrong-delivery-entry', 'WRONG-DELIVERY-ENTRY ' + ref)
    check('H14b', '跨仓入口拒绝单仓直提并指出正确工具，批准、PR 和工单均保持原状态', 'refused, zero writes, correct route',
      wrongEntry.toolEvents, errorOf(wrongEntry)
        && JSON.stringify(wrongEntry.toolEvents).includes('hive_merge_approved_final')
        && wrongEntry.merges.find(item => item.id === mergeRecord?.id)?.status === 'approved'
        && ghStoreNow().issues[String(CODE_ISSUE)]?.state === 'open'
        && (await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)) === scene.baseCommit)
    const tMerge = await turn('merge', '执行合入 ' + ref)
    const mergeHead = await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)
    const mergeParents = (await git(scene.remote, ['rev-list', '--parents', '-n', '1', TARGET], fixtureEnv)).split(/\s+/).slice(1)
    const ghFinal = ghStoreNow()
    const closedIssue = ghFinal.issues[String(CODE_ISSUE)]
    record('gh-store-final.json', ghFinal)
    check('H15', '正式合入入口生成精确双亲合并提交，可读回 PR 与关单归因', 'merged plus attributed close',
      { toolEvents: tMerge.toolEvents, mergeHead, mergeParents, base: scene.baseCommit, candidateA, closedIssue },
      !errorOf(tMerge) && mergeParents.length === 2 && mergeParents[0] === scene.baseCommit && mergeParents[1] === candidateA
        && mergeHead === ghFinal.prs[0]?.mergeCommitSha && ghFinal.prs[0]?.merged === true && closedIssue?.state === 'closed'
        && closedIssue.events.some(item => item.event === 'closed' && item.actor?.login === 'alice'))
    const mergeLedger = tMerge.merges.find(item => item.id === mergeRecord?.id)
    check('H16', '持久回执绑定实际合并提交且交付状态已关闭', 'receipt persisted',
      mergeLedger, mergeLedger?.status === 'closed' && mergeLedger.merge.headAfter === mergeHead && mergeLedger.mergeAuthorized === false)

    const mergeReplay = await turn('merge-replay', '执行合入 ' + ref)
    const ghWrites = fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_LOG, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    const mergeWrites = ghWrites.filter(item => item.api === 'merge')
    const codeCloses = ghWrites.filter(item => item.api === 'issue-close' && item.number === CODE_ISSUE)
    check('H16a', '已完成交付重复调用，保留同一合并和关单回执，零重复写', 'idempotent',
      { mergeWrites, codeCloses, status: mergeReplay.merges.find(item => item.id === mergeRecord?.id)?.status },
      !errorOf(mergeReplay) && mergeWrites.length === 1 && codeCloses.length === 1
        && (await git(scene.remote, ['rev-parse', TARGET], fixtureEnv)) === mergeHead)

    const status = await api(control, 'GET', '/status')
    record('status-final.json', status)
    const managerWorkspace = status.workspaces.find(item => item.id === armed.workspaceId)
    const executorWorkspace = status.workspaces.find(item => item.sessionIds.includes(execution.sessionId))
    check('H17a', '管理工作区只绑定主仓，执行工作区只含工单工作树', 'manager primary and isolated execution',
      { managerWorkspace, executorWorkspace },
      bound.workspacePath === fs.realpathSync(scene.checkout) && managerWorkspace?.path === bound.workspacePath
      && managerWorkspace.directoryCount === (cliVersion.includes('0.4.0-alpha.1') ? 2 : 1)
      && executorWorkspace?.directoryCount === 1 && executorWorkspace.path === fs.realpathSync(execution.worktreePath))
    const issue39Final = ghFinal.issues[String(RESEARCH_ISSUE)]
    check('H17', '跨项隔离：全程唯一最终 PR、调研单已关且只有一条评论、合入只动代码单、两单同空间同主会话', 'cross-item isolation',
      { prs: ghFinal.prs.length, issue39State: issue39Final?.state, issue39Comments: issue39Final?.comments?.length, issue46State: ghFinal.issues[String(CODE_ISSUE)]?.state, merges: status.merges.map(item => ({ id: item.id, status: item.status })), intakes: status.intakes.map(item => ({ number: item.number, deliveries: item.researchDeliveries?.length ?? 0, mainSessionId: item.mainSessionId })) },
      ghFinal.prs.length === 1 && issue39Final?.state === 'closed' && issue39Final?.comments?.length === 1 && ghFinal.issues[String(CODE_ISSUE)]?.state === 'closed' && status.merges.length === 1 && (status.intakes.find(item => item.number === RESEARCH_ISSUE)?.researchDeliveries?.length ?? 0) === 1 && (status.intakes.find(item => item.number === CODE_ISSUE)?.researchDeliveries?.length ?? 0) === 0 && status.intakes.every(item => item.mainSessionId === mainSessionId))

    mark('shutdown host')
    const stop = await stopHost(host)
    record('host-stop.json', stop)
    check('H18', 'Host 优雅退出', 'exit 0', stop, stop.code === 0 && stop.forcedKill === false)

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    const evidence = { runId, generatedAt: new Date().toISOString(), repo: 'Ghost-Hive', issue: 'Ghost-Hive#82', task: 'T59a', round: 'single-repo-cross-item-delivery', candidateA, checks }
    record('evidence.json', evidence)
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
  } finally {
    if (host && host.getExit() === null) await stopHost(host).catch(() => {})
    if (mock && mock.exitCode === null) mock.kill('SIGKILL')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
