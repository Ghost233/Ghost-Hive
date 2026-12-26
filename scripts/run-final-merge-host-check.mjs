#!/usr/bin/env node
// End-to-end isolated HOST check for Ghost Hive T37 (#46) native approval.
//
// Boots the real installed DSH Host against a throwaway profile/workspace with the
// Hive plugin + a tiny approval probe and a loopback mock model. The probe tool calls
// approveFinalMergeFromNative with the REAL coordinator agent: the approval text, seq
// and time come from the native session event stream of the current user turn - never
// from tool arguments. Positive native approval plus non-authorized counter-cases
// (plain chat, quoted/relayed text) are verified against the real event log.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr } from '../plugin/dsh-ghost-hive/lib/release.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-approval-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-approval-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 38
const ISSUE_TITLE = 'T37 deliver approved final candidate'
const BRANCH = 'issue/38-release'
const TARGET = 'main'
const REMOTE_URL = 'https://github.com/acme-org/service.git'
const SPACE_ID = 'space-approval-probe'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/final-merge-host'), keepTemp: false }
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

/** Route Git fetch to the fixture's local bare remote while preserving FETCH_HEAD and the tracking ref. */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const refspec = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, refspec], { ...options, env })
    const branch = refspec.startsWith('refs/heads/') ? refspec.slice('refs/heads/'.length).split(':')[0] : refspec
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

function writeFakeGit(binDir) {
  const wrapper = path.join(binDir, 'git')
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec /usr/bin/git "$@"\n', { mode: 0o700 })
  return wrapper
}


/**
 * Strict synthetic gh: only official REST shapes, explicit --method, bound
 * hostname, no implicit writes. pulls create/list/view from the #40 joint
 * fixture; T37 round 2 adds user (authenticate), branches/{b}/protection
 * (raw classic rules), rules/branches/{b} (active rulesets, must be empty),
 * commits/{sha}/check-runs, and pulls/{n}/merge (PUT pins the exact head SHA,
 * 409 on mismatch, REAL --no-ff merge into the bare remote, returns the merge
 * commit and keeps merged/merge_commit_sha on the PR).
 */
function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    'import fs from \'node:fs\'',
    'import os from \'node:os\'',
    'import { execFileSync } from \'node:child_process\'',
    'const argv = process.argv.slice(2)',
    'const logPath = process.env.HIVE_FAKE_GH_LOG',
    'const storePath = process.env.HIVE_FAKE_GH_STORE',
    'const bare = process.env.HIVE_FAKE_GH_BARE',
    'const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, \'utf8\')) : { prs: [], issues: {} }',
    'const save = () => fs.writeFileSync(storePath, JSON.stringify(store, null, 2))',
    'const fail = (message, code = 2) => { process.stderr.write(message + \'\\n\'); process.exit(code) }',
    'if (argv[0] !== \'api\') fail(\'fake gh: only gh api REST paths are supported, got: \' + argv.join(\' \'))',
    'const tokens = argv.slice(1)',
    'const pathIndex = tokens.findIndex((token) => token.startsWith(\'repos/\') || token === \'user\')',
    'const pathArg = pathIndex >= 0 ? tokens[pathIndex] : \'\'',
    'if (pathArg === \'user\') {',
    '  if (tokens.includes(\'--jq\')) { process.stdout.write(\'alice\') }',
    '  else process.stdout.write(JSON.stringify({ login: \'alice\' }))',
    '  process.exit(0)',
    '}',
    'const match = /^repos\\/([^/]+)\\/([^/]+)\\/(pulls|issues|branches|rules\\/branches|commits)(?:\\/(.+))?$/.exec(pathArg)',
    'if (!match) fail(\'fake gh: unsupported REST path: \' + pathArg)',
    'const owner = match[1], repo = match[2], kind = match[3], sub = match[4] ?? null',
    'const rest = tokens.filter((_, index) => index !== pathIndex)',
    'const fields = {}',
    'let inputFile = null, method = null, hostname = null, slurp = false, paginate = false',
    'for (let i = 0; i < rest.length; i += 1) {',
    '  const flag = rest[i]',
    '  if (flag === \'--input\') inputFile = rest[++i]',
    '  else if (flag === \'--method\') method = rest[++i]',
    '  else if (flag === \'--hostname\') hostname = rest[++i]',
    '  else if (flag === \'--slurp\') slurp = true',
    '  else if (flag === \'--paginate\' || flag === \'--paginate=true\') paginate = true',
    '  else if (flag === \'-f\' || flag === \'--raw-field\') {',
    '    const pair = rest[++i] || \'\'',
    '    const eq = pair.indexOf(\'=\')',
    '    if (eq <= 0) fail(\'fake gh: malformed -f: \' + pair)',
    '    fields[pair.slice(0, eq)] = pair.slice(eq + 1)',
    '  } else fail(\'fake gh: unsupported flag for this REST path: \' + flag)',
    '}',
    'if (!method) fail(\'fake gh: implicit method inference is not accepted; pass --method explicitly\')',
    'if (hostname !== \'github.com\') fail(\'fake gh: --hostname must name the bound host, got: \' + hostname)',
    'const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + \'\\n\')',
    'const headShaOf = (ref) => { try { return execFileSync(\'git\', [\'-C\', bare, \'rev-parse\', \'--verify\', \'refs/heads/\' + ref]).toString().trim() } catch { return null } }',
    'const restShape = (pr) => ({',
    '  number: pr.number,',
    '  html_url: pr.url,',
    '  state: pr.merged ? \'closed\' : \'open\',',
    '  merged: Boolean(pr.merged),',
    '  merge_commit_sha: pr.mergeCommitSha ?? null,',
    '  mergeable: pr.merged ? true : true,',
    '  title: pr.title,',
    '  base: { ref: pr.base, repo: { full_name: owner + \'/\' + repo } },',
    '  head: { ref: pr.headRef, sha: headShaOf(pr.headRef), repo: { full_name: pr.headOwner + \'/\' + repo } },',
    '})',
    'if (kind === \'branches\') {',
    '  const branchMatch = /^([^/]+)\\/protection$/.exec(sub ?? \'\')',
    '  if (!branchMatch) fail(\'fake gh: unsupported branches path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: protection read is a plain read-only GET\')',
    '  log({ api: \'protection\', method, branch: branchMatch[1] })',
    '  process.stdout.write(JSON.stringify({ required_status_checks: { strict: false, contexts: [\'ci\'] } }))',
    '} else if (kind === \'rules/branches\') {',
    '  if (method !== \'GET\' || !paginate || !slurp) fail(\'fake gh: rulesets listing requires an explicit GET --paginate --slurp\')',
    '  log({ api: \'rulesets\', method, branch: sub })',
    '  process.stdout.write(JSON.stringify([[]]))',
    '} else if (kind === \'commits\') {',
    '  const shaMatch = /^([0-9a-f]{40})\\/check-runs$/.exec(sub ?? \'\')',
    '  if (!shaMatch) fail(\'fake gh: unsupported commits path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: check-runs read is a plain read-only GET\')',
    '  log({ api: \'check-runs\', method, sha: shaMatch[1].slice(0, 7) })',
    '  process.stdout.write(JSON.stringify({ check_runs: [{ name: \'ci\', conclusion: \'success\' }] }))',
    '} else if (kind === \'issues\') {',
    '// issues-continued',
    '  const number = Number(String(sub).split(\'/\')[0])',
    '  if (!Number.isSafeInteger(number)) fail(\'fake gh: unsupported issues path: \' + sub)',
    '  const issue = store.issues[number] ?? (store.issues[number] = { number, state: \'open\', title: \'T37 deliver approved final candidate\', url: \'https://github.com/acme-org/service/issues/38\' })',
    '  if (method === \'GET\' && !inputFile && Object.keys(fields).length === 0) {',
    '    log({ api: \'issue-read\', method, number })',
    '    process.stdout.write(JSON.stringify(issue))',
    '  } else if (sub.endsWith(\'/events\') && method === \'GET\' && !inputFile) {',
    '    if (!paginate || !slurp) fail(\'fake gh: issue events require an explicit GET --paginate --slurp\')',
    '    log({ api: \'issue-events\', method, number })',
    '    process.stdout.write(JSON.stringify([issue.events ?? []]))',
    '  } else if (method === \'PATCH\' && inputFile) {',
    '    let payload',
    '    try { payload = JSON.parse(fs.readFileSync(inputFile, \'utf8\')) } catch { fail(\'fake gh: unreadable --input payload\') }',
    '    if (Object.keys(payload).sort().join(\',\') !== \'state\') fail(\'fake gh: unexpected issue patch keys: \' + Object.keys(payload).join(\',\'))',
    '    if (payload.state !== \'closed\') fail(\'fake gh: only state=closed is modeled\')',
    '    issue.state = \'closed\'',
    '    issue.closed_at = issue.closed_at ?? new Date().toISOString()',
    '    issue.closed_by = issue.closed_by ?? { login: \'alice\' }',
    '    issue.events = issue.events ?? []',
    '    issue.events.push({ id: 1000000 + issue.events.length, event: \'closed\', actor: { login: \'alice\' }, created_at: issue.closed_at })',
    '    save()',
    '    log({ api: \'issue-close\', method, number })',
    '    process.stdout.write(JSON.stringify(issue))',
    '  } else fail(\'fake gh: unsupported issues method/body combination\')',
    '} else if (sub !== null && sub.includes(\'/merge\')) {',
    '  const number = Number(sub.split(\'/\')[0])',
    '  const pr = store.prs.find((item) => item.number === number)',
    '  if (method !== \'PUT\' || !inputFile) fail(\'fake gh: merge requires an explicit PUT --input\')',
    '  let payload',
    '  try { payload = JSON.parse(fs.readFileSync(inputFile, \'utf8\')) } catch { fail(\'fake gh: unreadable --input payload\') }',
    '  if (Object.keys(payload).sort().join(\',\') !== \'merge_method,sha\') fail(\'fake gh: unexpected merge payload keys: \' + Object.keys(payload).join(\',\'))',
    '  if (!pr) { process.stderr.write(\'not found\\n\'); process.exit(1) }',
    '  if (pr.merged) fail(\'fake gh: pull request already merged\')',
    '  const headSha = headShaOf(pr.headRef)',
    '  if (!payload.sha || payload.sha !== headSha) fail(\'fake gh: merge sha must equal the current PR head (\' + headSha + \')\', 1)',
    '  const dir = os.tmpdir() + \'/fake-gh-merge-\' + process.pid',
    '  execFileSync(\'git\', [\'clone\', bare, dir], { stdio: \'pipe\' })',
    '  execFileSync(\'git\', [\'-C\', dir, \'config\', \'user.email\', \'hive@example.test\'])',
    '  execFileSync(\'git\', [\'-C\', dir, \'config\', \'user.name\', \'Hive Test\'])',
    '  try {',
    '    execFileSync(\'git\', [\'-C\', dir, \'merge\', \'--no-ff\', \'--no-edit\', payload.sha], { stdio: \'pipe\' })',
    '  } catch {',
    '    fs.rmSync(dir, { recursive: true, force: true })',
    '    fail(\'fake gh: 409 Conflict: Pull Request is not mergeable (conflict against the current target head)\', 1)',
    '  }',
    '  execFileSync(\'git\', [\'-C\', dir, \'push\', \'origin\', pr.base], { stdio: \'pipe\' })',
    '  pr.merged = true',
    '  pr.mergeCommitSha = execFileSync(\'git\', [\'-C\', dir, \'rev-parse\', \'HEAD\']).toString().trim()',
    '  fs.rmSync(dir, { recursive: true, force: true })',
    '  save()',
    '  log({ api: \'merge\', method, number, sha: payload.sha, merge_commit: pr.mergeCommitSha, merge_method: payload.merge_method })',
    '  process.stdout.write(JSON.stringify({ merged: true, sha: pr.mergeCommitSha }))',
    '} else if (sub !== null) {',
    '  const number = Number(sub)',
    '  if (!Number.isSafeInteger(number)) fail(\'fake gh: unsupported pulls path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: pull view requires an explicit GET without body or fields\')',
    '  const pr = store.prs.find((item) => item.number === number)',
    '  if (!pr) { process.stderr.write(\'not found\\n\'); process.exit(1) }',
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else if (inputFile) {',
    '  if (method !== \'POST\' || Object.keys(fields).length > 0) fail(\'fake gh: pull create requires an explicit POST --input\')',
    '  let payload',
    '  try { payload = JSON.parse(fs.readFileSync(inputFile, \'utf8\')) } catch { fail(\'fake gh: unreadable --input payload\') }',
    '  const keys = Object.keys(payload).sort().join(\',\')',
    '  if (keys !== \'base,body,head,title\') fail(\'fake gh: unexpected create payload keys: \' + keys)',
    '  const headMatch = /^([^:]+):(.+)$/.exec(payload.head || \'\')',
    '  if (!headMatch) fail(\'fake gh: head must be owner:branch\')',
    '  if (headMatch[1] !== owner) fail(\'fake gh: cross-repository head would fork: \' + payload.head)',
    '  const number = 1000 + store.prs.length',
    '  const pr = { number, url: \'https://github.com/\' + owner + \'/\' + repo + \'/pull/\' + number, title: payload.title, headOwner: headMatch[1], headRef: headMatch[2], base: payload.base, merged: false, mergeCommitSha: null }',
    '  store.prs.push(pr)',
    '  save()',
    '  log({ api: \'create\', method, title: pr.title, head: payload.head, base: payload.base })',
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else {',
    '  if (method !== \'GET\') fail(\'fake gh: filtered pulls listing must be an explicit GET; an implicit POST here would write, not read\')',
    '  if (!paginate || !slurp) fail(\'fake gh: pulls listing requires --paginate --slurp so pages can be verified\')',
    '  const headFilter = fields.head || null',
    '  const baseFilter = fields.base || null',
    '  const matched = store.prs.filter((item) => (!headFilter || item.headOwner + \':\' + item.headRef === headFilter) && (!baseFilter || item.base === baseFilter))',
    '  const shaped = matched.map(restShape)',
    '  const pages = []',
    '  for (let i = 0; i < shaped.length; i += 1) pages.push(shaped.slice(i, i + 1))',
    '  log({ api: \'list\', method, slurp, head: headFilter, base: baseFilter })',
    '  process.stdout.write(JSON.stringify(pages))',
    '}',
  ].join('\n'), { mode: 0o700 })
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

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': host 夹具按原工单核对。' }]))
}

async function initFixture(root, env) {
  const remote = path.join(root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { env, maxBuffer: 8 * 1024 * 1024 })
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', TARGET], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(checkout, 'README.md'), '# approval host fixture\n')
  await git(checkout, ['add', '.'], env)
  await git(checkout, ['commit', '-m', 'initial'], env)
  await git(checkout, ['remote', 'add', 'origin', remote], env)
  await git(checkout, ['push', 'origin', TARGET], env)
  await git(checkout, ['checkout', '-b', 'dev'], env)
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'], env)
  await git(checkout, ['commit', '-m', 'dev base'], env)
  await git(checkout, ['push', 'origin', 'dev'], env)
  const worktree = path.join(root, 'worktree')
  await git(checkout, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'], env)
  await git(checkout, ['remote', 'set-url', 'origin', REMOTE_URL], env)
  return { remote, checkout, worktree, baseCommit: await git(worktree, ['rev-parse', 'HEAD'], env) }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-final-merge-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-approval-host-' + runId
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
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
    mark('fixture: real git + bare remote + synthetic gh')
    const ghPath = writeFakeGh(binDir)
    writeFakeGit(binDir)
    const fixtureEnv = { ...process.env, HOME: userHome, DSH_HOME: dshHome, GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + ':' + (process.env.PATH ?? ''), HIVE_FAKE_GH_LOG: path.join(temp, 'gh-calls.jsonl'), HIVE_FAKE_GH_STORE: path.join(temp, 'gh-store.json'), HIVE_FAKE_GH_BARE: path.join(temp, 'workspace', 'remote.git') }
    const scene = await initFixture(workspace, fixtureEnv)
    fixtureEnv.HIVE_FAKE_GH_BARE = scene.remote

    mark('scene: candidate A + native test + review + #38 unique final PR')
    const space = {
      id: SPACE_ID, name: 'Hive Approval Probe Space', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-pending', workspaceTitle: 'checkout', workspacePath: scene.checkout,
        repoName: REPO_NAME, displayName: REPO_NAME,
        remote: { name: 'origin', url: REMOTE_URL, host: 'github.com', owner: OWNER, repo: REPO_NAME },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
        owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null },
      },
    }
    const intake = {
      id: 'intake-probe', spaceId: SPACE_ID, spaceName: space.name, mainSessionId: null,
      repoKey: 'github.com/' + OWNER + '/' + REPO_NAME, host: 'github.com', owner: OWNER, repo: REPO_NAME, repoName: REPO_NAME, number: ISSUE_NUMBER,
      url: 'https://github.com/' + OWNER + '/' + REPO_NAME + '/issues/' + ISSUE_NUMBER, title: ISSUE_TITLE, labels: [],
      takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: null, model: null },
      startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: null, model: null },
      activity: [],
    }
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    intakeStore.takeOver({
      space,
      ref: { repoKey: intake.repoKey, host: 'github.com', owner: OWNER, repo: REPO_NAME, number: ISSUE_NUMBER },
      issue: { url: intake.url, title: ISSUE_TITLE, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-fixture',
      startRequested: true,
      claimMainSession: false,
    })
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
    const executionId = acquired.record.id
    executionStore.update(executionId, next => {
      next.worktreeId = 'worktree-1'
      next.worktreePath = scene.worktree
      next.branch = BRANCH
      next.baseCommit = scene.baseCommit
      next.status = 'settled'
      next.sessionId = 'session-executor'
      next.originalSessionId = 'session-executor'
      next.sessions = [{ sessionId: 'session-executor', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-1' }]
    })
    executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
    fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const ok = true\n')
    fs.mkdirSync(path.join(scene.worktree, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(scene.worktree, 'tests', 'feature.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture', () => assert.equal(1, 1))\n")
    await git(scene.worktree, ['add', '.'], fixtureEnv)
    await git(scene.worktree, ['commit', '-m', 'feat: verified candidate A'], fixtureEnv)
    const candidateA = await git(scene.worktree, ['rev-parse', 'HEAD'], fixtureEnv)
    const runA = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: scene.worktree, env: fixtureEnv, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    const nativeA = { sessionId: 'session-executor', seq: 501, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(scene.worktree), head: candidateA, headBefore: candidateA, statusBefore: '', output: (runA.stdout + runA.stderr).trim() }
    const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
    const releaseStore = openReleaseStore(path.join(stateDir, 'releases.json'))
    const sessionController = { async list() { return { items: [{ sessionId: 'session-executor' }, { sessionId: 'session-reviewer' }] } } }
    const started = await startIndependentReview({ space, intake, executionStore, reviewStore, sessionController, executionId, reviewer: { sessionId: 'session-reviewer' }, requirements: { source: intake.url, title: ISSUE_TITLE, body: 'T37 批准交付验收。' } })
    const review = await submitReviewRound({ reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer', axes: completedAxes(), findings: [], tests: [{ command: nativeA.command }], nativeTestRuns: [nativeA], skills: ['simplify-design'] })
    check('H00', '前置链路在夹具内真实完成（候选/测试/审查）', 'review passed', { review: review.record.status }, review.record.status === 'passed')
    const prResult = await requestFinalPr({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, deliveryAdapter: createGhExecutionPrAdapter({ exec: execFileAsync, env: fixtureEnv, ghPath, pushUrl: scene.remote, pushTimeoutMs: 8_000, ghTimeoutMs: 30_000 }), targetBranch: TARGET, exec: async (file, args, options) => {
      if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env: fixtureEnv })
      const fetchIndex = args.indexOf('fetch')
      const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', scene.remote, args[fetchIndex + 3]], { ...options, env: fixtureEnv })
      const cwd = args[args.indexOf('-C') + 1]
      const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env: fixtureEnv })).stdout.trim()
      await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + args[fetchIndex + 2] + '/main', head], { env: fixtureEnv })
      return result
    } })
    if (prResult.record.status !== 'created') throw new Error('fixture final PR not created: ' + JSON.stringify(prResult.record).slice(0, 400))
    record('fixture.json', { candidateA, prNumber: prResult.record.pullRequest.number, baseCommit: scene.baseCommit })

    mark('boot real isolated DSH Host (profile + bundles + loopback model)')
    const hostEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
      DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
      HIVE_APPROVAL_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
      HIVE_FAKE_GH_LOG: fixtureEnv.HIVE_FAKE_GH_LOG, HIVE_FAKE_GH_STORE: fixtureEnv.HIVE_FAKE_GH_STORE, HIVE_FAKE_GH_BARE: scene.remote,
    }
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: scene.checkout, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-approval-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-approval-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.rmSync(path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), { force: true }) } catch { /* ignore */ }
    try { fs.rmSync(path.join(profileDir, 'node_modules/@local/hive-approval-probe'), { force: true }) } catch { /* ignore */ }
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-approval-probe'), 'dir')

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-approval-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_APPROVAL_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready file')
    mark('mock LLM ready on port ' + mockReady.port)

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-final-merge-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-approval-mock"',
      '    model: "mock-approval"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-approval-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(scene.checkout),
      '    spaceId: ' + JSON.stringify(SPACE_ID),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '    issueNumber: ' + ISSUE_NUMBER,
      '    issueTitle: ' + JSON.stringify(ISSUE_TITLE),
      '    remoteUrl: ' + JSON.stringify(REMOTE_URL),
      '    ghPath: ' + JSON.stringify(ghPath),
      '    bareRemote: ' + JSON.stringify(scene.remote),
      '    controlToken: ' + JSON.stringify(controlToken),
      '- insert:',
      '    - id: llm-pi-ai-hive-approval-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-approval-mock"',
      '        displayName: "Hive Approval Mock"',
      '        apiKeyEnv: "HIVE_APPROVAL_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-approval"',
      '            name: "Mock Approval"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ workspace: scene.checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    const control = host.control
    check('H01', '真实隔离 DSH Host 启动并加载 Hive 插件与 approval probe', 'host up', { cliVersion, pid: host.child.pid }, cliVersion !== '' && host.getExit() === null)

    mark('arm: record takeover with the REAL main session of the bound workspace')
    const armed = await api(control, 'POST', '/arm', {})
    record('armed.json', armed)
    const mainSessionId = armed.mainSessionId
    check('H02', '协调主会话是绑定工作区的真实原生主会话', 'main session armed', armed, typeof mainSessionId === 'string' && mainSessionId !== '')

    const approveText = candidate => '批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate
    mark('positive: real native user message approves the exact candidate')
    const positive = await api(control, 'POST', '/approve', { sessionId: mainSessionId, text: approveText(candidateA) })
    record('approval-positive.json', positive)
    const merged = positive.merges.find(item => item.status === 'approved') ?? null
    const attempt = positive.notes.filter(item => item.kind === 'approve-attempt').at(-1) ?? null
    check('H03', '真实 Host 原生用户消息完成批准登记（probe 工具只触发，文本/序号/时间来自原生事件流）', 'registered from native turn',
      { registered: attempt?.outcome?.registered, recordId: attempt?.outcome?.recordId, userEvent: positive.userEvent, source: merged?.approval?.source, approvedBy: merged?.approval?.approvedBy, candidate: merged?.approval?.candidateCommit },
      attempt?.outcome?.registered === true && merged !== null)
    check('H04', '批准登记的来源绑定真实原生事件：会话、事件序号、时间戳与用户消息一致', 'source bound to native event',
      { sessionId: merged?.approval?.source?.sessionId, seq: merged?.approval?.source?.seq, at: merged?.approval?.source?.at, expectedSeq: positive.userEvent?.seq, expectedAt: positive.userEvent?.time ? new Date(positive.userEvent.time).toISOString() : null },
      merged?.approval?.source?.sessionId === mainSessionId && merged?.approval?.source?.seq === positive.userEvent?.seq && merged?.approval?.source?.at === new Date(positive.userEvent.time).toISOString() && merged?.approval?.candidateCommit === candidateA && merged?.approval?.approvedBy === 'alice' && merged?.mergeAuthorized === false)

    mark('negative: plain chat turn is not an approval (zero new registration)')
    const beforeId = merged.id
    const chat = await api(control, 'POST', '/approve', { sessionId: mainSessionId, text: '现在交付状态如何？' })
    record('approval-chat.json', chat)
    const chatAttempt = chat.notes.filter(item => item.kind === 'approve-attempt').at(-1) ?? null
    check('H05', '非授权反例：普通对话回合 → APPROVAL_FORMAT_INVALID，零新登记、原登记不被取代', 'refused, ledger unchanged',
      { code: chatAttempt?.outcome?.code, registrations: chat.merges.length, sameRecord: chat.merges.some(item => item.id === beforeId && item.status === 'approved') },
      chatAttempt?.outcome?.registered === false && chatAttempt?.outcome?.code === 'APPROVAL_FORMAT_INVALID' && chat.merges.length === 1 && chat.merges.some(item => item.id === beforeId && item.status === 'approved'))

    mark('negative: quoted/relayed approval text is not an approval')
    const quoted = await api(control, 'POST', '/approve', { sessionId: mainSessionId, text: '用户说「' + approveText(candidateA) + '」' })
    record('approval-quoted.json', quoted)
    const quotedAttempt = quoted.notes.filter(item => item.kind === 'approve-attempt').at(-1) ?? null
    check('H06', '非授权反例：转述/引用包裹的批准文本 → APPROVAL_FORMAT_INVALID，零登记零写', 'refused, zero writes',
      { code: quotedAttempt?.outcome?.code, registrations: quoted.merges.length },
      quotedAttempt?.outcome?.registered === false && quotedAttempt?.outcome?.code === 'APPROVAL_FORMAT_INVALID' && quoted.merges.length === 1)

    const status = await api(control, 'GET', '/status')
    record('status-final.json', status)
    check('H07', '全程唯一批准登记、mergeAuthorized 恒 false、无远端合入/关单写', 'single ledger, no remote writes',
      { merges: status.merges.map(item => ({ id: item.id, status: item.status, mergeAuthorized: item.mergeAuthorized })), ghCalls: (fs.existsSync(fixtureEnv.HIVE_FAKE_GH_LOG) ? fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_LOG, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []).map(item => item.api) },
      status.merges.length === 1 && status.merges[0].mergeAuthorized === false && !(fs.existsSync(fixtureEnv.HIVE_FAKE_GH_LOG) && fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_LOG, 'utf8').includes('"api": "merge"') && fs.readFileSync(fixtureEnv.HIVE_FAKE_GH_LOG, 'utf8').includes('"api": "issue-close"')))

    mark('shutdown host')
    const stop = await stopHost(host)
    record('host-stop.json', stop)
    check('H08', 'Host 优雅退出', 'exit 0', stop, stop.code === 0 && stop.forcedKill === false)

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    const evidence = { runId, generatedAt: new Date().toISOString(), repo: 'Ghost-Hive', issue: 'Ghost-Hive#46', task: 'T37', round: 'r3-native-host-approval', candidateA, checks }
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
