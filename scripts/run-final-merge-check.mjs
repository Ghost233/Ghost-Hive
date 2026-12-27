#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T37 (#46): deliver the approved
// final candidate into the official target branch, verify the real result,
// then close the single issue. ROUND 2: explicit native-turn approval parsing,
// #41 shared protected-merge contract (authenticate/readPr/readProtection/
// readCheckConclusions/readMergeParents/merge), pre-write seals with read-only
// recovery, and merge-commit parentage proofs.
//
// Uses a throwaway /tmp run directory, a real Git repository with a real bare
// remote standing in for GitHub, the production execution-PR adapter for the
// #38 unique final PR (real pushes through a pushUrl fixture redirect, real
// gh REST shapes against a strict synthetic gh), and a script-side protected
// merge adapter realizing the #41 contract through the same synthetic gh
// (pulls/N/merge PUT performs a REAL --no-ff merge into the bare remote and
// returns the merge commit; protection/check-runs/rulesets are read-only).
// No DSH Host, no model, no real GitHub write, no real merge or issue close
// outside the fixture.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr } from '../plugin/dsh-ghost-hive/lib/release.js'
import { approveFinalMergeFromNative, mergeApprovedFinal, finalMergeGate } from '../plugin/dsh-ghost-hive/lib/final-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { createGhIntegrationSettleAdapter } from '../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRANCH = 'issue/38-release'
const TARGET = 'main'
const ORIGIN_URL = 'https://github.com/acme-org/service.git'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/final-merge'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }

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
    '  mergeable: store.mergeableNull ? null : true,',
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
    '  const issue = store.issues[number] ?? (store.issues[number] = { number, state: \'open\', title: \'T37 deliver approved final candidate\', url: \'https://github.com/acme-org/service/issues/38\', html_url: \'https://github.com/acme-org/service/issues/38\' })',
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

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 联合夹具按原工单核对。' }]))
}
async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-final-merge-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')

  let exitCode = 1
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-final-merge-' + runId
  try {
    mark('init isolated fixture (real git + bare remote + synthetic gh)')
    const userHome = path.join(temp, 'user-home')
    const dshHome = path.join(temp, 'dsh-home')
    const documents = path.join(temp, 'documents')
    const stateRoot = path.join(temp, 'state')
    const remote = path.join(temp, 'remote.git')
    const checkout = path.join(temp, 'workspace', 'checkout')
    const binDir = path.join(temp, 'bin')
    const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
    const fakeGhStore = path.join(temp, 'gh-store.json')
    for (const dir of [userHome, dshHome, documents, stateRoot, binDir, path.dirname(checkout)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const ghPath = writeFakeGh(binDir)
    writeFakeGit(binDir)
    const env = {
      ...process.env,
      HOME: userHome,
      DSH_HOME: dshHome,
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: binDir + ':' + (process.env.PATH ?? ''),
      HIVE_FAKE_GH_LOG: fakeGhLog,
      HIVE_FAKE_GH_STORE: fakeGhStore,
      HIVE_FAKE_GH_BARE: remote,
    }
    const sceneExec = localFetchExec(remote, env)
    const readGhLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    // merge 侧走联合树真实 #41 适配器（认证/PR/保护/检查/PUT）；合成 gh 只替代外部 HTTP。
    const mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env, ghPath, pushUrl: remote, ghTimeoutMs: 30_000 })
    const issueAdapter = () => createGhIntegrationSettleAdapter({ exec: execFileAsync, env, ghPath, pushUrl: remote, ghTimeoutMs: 30_000 })
    const approveText = candidate => '批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate
    const nativeEvents = (text, seq) => [
      { type: 'turn/start', seq: seq - 1, time: Date.now() - 50, data: {} },
      { type: 'user/message', seq, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'user/message', seq: seq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: "' + checkout + '".' }] } },
    ]
    const nativeAgent = (events, sessionId = 'session-main-1') => ({ session: { id: sessionId, header: { cwd: checkout }, readEvents: async () => events } })

    await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { env, maxBuffer: 8 * 1024 * 1024 })
    fs.mkdirSync(checkout)
    await git(checkout, ['init', '-b', TARGET], env)
    await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
    await git(checkout, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(checkout, 'README.md'), '# final-merge fixture\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'initial'], env)
    await git(checkout, ['remote', 'add', 'origin', remote], env)
    await git(checkout, ['push', 'origin', TARGET], env)
    await git(checkout, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'dev base'], env)
    await git(checkout, ['push', 'origin', 'dev'], env)
    const worktree = path.join(temp, 'workspace', 'worktree')
    await git(checkout, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'], env)
    const baseCommit = await git(worktree, ['rev-parse', 'HEAD'], env)
    await git(checkout, ['remote', 'set-url', 'origin', ORIGIN_URL], env)
    const mainBefore = { head: await git(checkout, ['rev-parse', 'HEAD'], env), branch: await git(checkout, ['symbolic-ref', '--short', 'HEAD'], env), status: await git(checkout, ['status', '--porcelain=v1'], env) }

    check('M01', '隔离：HOME/DSH_HOME/Documents/状态/测试仓/裸远端/合成 gh 全在 /tmp 一次性运行目录', 'all under /tmp run directory',
      { userHome, dshHome, documents, stateRoot, checkout, remote, binDir },
      [userHome, dshHome, documents, stateRoot, checkout, remote, binDir].every(item => item.startsWith(temp + path.sep)))

    const space = {
      id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-1', workspaceTitle: 'checkout', workspacePath: checkout,
        repoName: 'service', displayName: 'service',
        remote: { name: 'origin', url: ORIGIN_URL, host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
      },
    }
    const intake = {
      id: 'intake-1', spaceId: 'space-1', spaceName: 'Alpha 单仓空间', mainSessionId: 'session-main-1',
      repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', repoName: 'service', number: 38,
      url: 'https://github.com/acme-org/service/issues/38', title: 'T37 deliver approved final candidate', labels: ['hive', 'release'],
      takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
      startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
      activity: [], createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:01.000Z',
    }
    const intakeStore = openIntakeStore(path.join(stateRoot, 'intakes.json'))
    intakeStore.takeOver({
      space,
      ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number },
      issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-main-1',
      startRequested: true,
    })
    const executionStore = openExecutionStore(path.join(stateRoot, 'executions.json'))
    const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
    const executionId = acquired.record.id
    executionStore.update(executionId, next => {
      next.worktreeId = 'worktree-1'
      next.worktreePath = worktree
      next.branch = BRANCH
      next.baseCommit = baseCommit
      next.status = 'settled'
      next.sessionId = 'session-executor'
      next.originalSessionId = 'session-executor'
      next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
    })
    executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
    const reviewStore = openReviewStore(path.join(stateRoot, 'reviews.json'))
    const releaseStore = openReleaseStore(path.join(stateRoot, 'releases.json'))
    const finalMergeStore = openFinalMergeStore(path.join(stateRoot, 'final-merges.json'))
    const sessionController = { async list() { return { items: [
      { sessionId: 'session-executor', parentSessionId: undefined },
      { sessionId: 'session-reviewer', parentSessionId: undefined },
    ] } } }
    const requirements = {
      source: intake.url,
      title: intake.title,
      body: '用户明确批准后向指定正式分支交付精确候选，核对实际结果后关单；批准后候选移动拒绝夹带，目标新增冲突暂停并需重新批准。',
    }
    const approve = (overrides = {}) => approveFinalMergeFromNative({
      agent: overrides.agent, listSpaces: () => [space], workspaceRegistry: { get: id => id === 'ws-1' ? { path: checkout, sessionIds: ['session-main-1'] } : null },
      intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore, mergeAdapter: mergeAdapter(), exec: sceneExec, ...overrides,
    })
    const merge = () => mergeApprovedFinal({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore, mergeAdapter: mergeAdapter(), issueAdapter: issueAdapter(), targetBranch: TARGET, exec: sceneExec })

    mark('candidate A: real native test + independent review + #38 unique final PR (production adapter)')
    fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const ok = true\n')
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'tests', 'feature.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture', () => assert.equal(1, 1))\n")
    await git(worktree, ['add', '.'], env)
    await git(worktree, ['commit', '-m', 'feat: verified candidate A'], env)
    const candidateA = await git(worktree, ['rev-parse', 'HEAD'], env)
    const statusA = await git(worktree, ['status', '--porcelain=v1'], env)
    const runA = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    const nativeA = { sessionId: 'session-executor', seq: 501, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(worktree), head: candidateA, headBefore: candidateA, statusBefore: statusA, output: (runA.stdout + runA.stderr).trim() }
    record('native-test-run-a.json', nativeA)
    const startedA = await startIndependentReview({ space, intake, executionStore, reviewStore, sessionController, executionId, reviewer: { sessionId: 'session-reviewer' }, requirements })
    const reviewA = await submitReviewRound({ reviewStore, reviewId: startedA.record.id, reviewerSessionId: 'session-reviewer', axes: completedAxes(), findings: [], tests: [{ command: nativeA.command }], nativeTestRuns: [nativeA], skills: ['simplify-design'] })
    check('M02', '前置链路：原生测试真实运行（退出码 0）且独立审查首轮通过', 'exitCode 0, review passed', { exitCode: nativeA.exitCode, review: reviewA.record.status }, nativeA.exitCode === 0 && reviewA.record.status === 'passed')

    const baseAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env, ghPath, pushUrl: remote, pushTimeoutMs: 8_000, ghTimeoutMs: 30_000 })
    const prResult = await requestFinalPr({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, deliveryAdapter: baseAdapter(), targetBranch: TARGET, exec: sceneExec })
    record('final-pr-created.json', prResult.record)
    check('M03', '复用 #38 真实唯一最终 PR 登记：生产适配器推精确 SHA、读回唯一匹配后确认创建', 'created, one PR', { status: prResult.record.status, number: prResult.record.pullRequest.number, candidate: prResult.record.candidate.commit }, prResult.record.status === 'created' && prResult.record.pullRequest.number === 1000 && prResult.record.candidate.commit === candidateA)
    const prNumber = prResult.record.pullRequest.number
    const targetHeadAtApproval = await git(remote, ['rev-parse', TARGET], env)

    mark('approval source counter-cases over REAL native event shapes: zero registration, zero writes')
    const counter = async overrides => approve(overrides).catch(error => error)
    const c1 = await counter({ agent: nativeAgent([{ type: 'turn/start', seq: 1, time: Date.now(), data: {} }]) })
    const c2 = await counter({ agent: nativeAgent(nativeEvents('批准', 10)) })
    const c3 = await counter({ agent: nativeAgent(nativeEvents('先别批准合入 repo=github.com/acme-org/service target=main candidate=' + candidateA, 11)) })
    const c4 = await counter({ agent: nativeAgent([
      { type: 'turn/start', seq: 1, time: Date.now(), data: {} },
      { type: 'assistant/message', seq: 2, time: Date.now() + 1, data: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: approveText(candidateA) }] } },
    ]) })
    check('M04', '批准来源反例（无用户消息/只说批准/否定/模型自拟）：全部拒绝且零登记零写', 'APPROVAL_* refused, zero registrations',
      { c1: c1?.code, c2: c2?.code, c3: c3?.code, c4: c4?.code, registrations: finalMergeStore.list().length, mergeCalls: readGhLog().filter(item => item.api === 'merge').length },
      c1?.code === 'APPROVAL_SOURCE_REQUIRED' && c2?.code === 'APPROVAL_FORMAT_INVALID' && c3?.code === 'APPROVAL_NEGATED' && c4?.code === 'APPROVAL_SOURCE_REQUIRED' && finalMergeStore.list().length === 0 && readGhLog().filter(item => item.api === 'merge').length === 0)

    mark('gate: no approval refuses even with every check green')
    const noApproval = await merge().catch(error => error)
    check('M05', '所有检查通过但没有用户明确批准：拒绝合入，不授予发布权限', 'APPROVAL_REQUIRED, zero merge writes', { code: noApproval?.code ?? null, mergeCalls: readGhLog().filter(item => item.api === 'merge').length }, noApproval?.code === 'APPROVAL_REQUIRED' && readGhLog().filter(item => item.api === 'merge').length === 0)

    mark('explicit native-turn approval binds repo + target + exact candidate A + verified account')
    const approved = await approve({ agent: nativeAgent(nativeEvents(approveText(candidateA), 900)) })
    record('approval-a.json', approved.record)
    check('M06', '批准登记绑定仓库/正式目标/精确候选/已核实账号/原生用户回合，mergeAuthorized 恒 false', 'approved, bound facts',
      { candidate: approved.record.approval.candidateCommit, target: approved.record.approval.targetBranch, by: approved.record.approval.approvedBy, source: approved.record.approval.source, mergeAuthorized: approved.record.mergeAuthorized, targetHead: approved.record.target.head },
      approved.record.status === 'approved' && approved.record.approval.candidateCommit === candidateA && approved.record.approval.targetBranch === TARGET && approved.record.approval.approvedBy === 'alice' && approved.record.approval.source.sessionId === 'session-main-1' && approved.record.approval.source.seq === 900 && approved.record.mergeAuthorized === false && approved.record.target.head === targetHeadAtApproval)

    mark('mergeable unknown (null) refuses the write even with approval')
    const ghStore = () => JSON.parse(fs.readFileSync(fakeGhStore, 'utf8'))
    const writeGhStore = value => fs.writeFileSync(fakeGhStore, JSON.stringify(value, null, 2))
    {
      const storeNow = ghStore(); storeNow.mergeableNull = true; writeGhStore(storeNow)
      const unknownMergeable = await merge()
      record('mergeable-null-held.json', unknownMergeable.record)
      check('M06b', 'PR mergeable 未知（null）：必须明确 true 才写，未知零写', 'PR_STATE_UNKNOWN, zero merge', { reason: unknownMergeable.reason, mergeCalls: readGhLog().filter(item => item.api === 'merge').length }, unknownMergeable.held === true && unknownMergeable.reason === 'PR_STATE_UNKNOWN' && readGhLog().filter(item => item.api === 'merge').length === 0)
      const cleared = ghStore(); cleared.mergeableNull = false; writeGhStore(cleared)
    }

    mark('after approval A the source moves to B: refused, no smuggling')
    fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const ok = 2\n')
    await git(worktree, ['add', '.'], env)
    await git(worktree, ['commit', '-m', 'feat: sneaky candidate B'], env)
    const candidateB = await git(worktree, ['rev-parse', 'HEAD'], env)
    const staleApprove = await approve({ agent: nativeAgent(nativeEvents(approveText(candidateA), 901)) }).catch(error => error)
    check('M07', '批准 A 时现场已是 B：指令 SHA 与实际不符，零登记零写', 'APPROVAL_CANDIDATE_MISMATCH', { code: staleApprove?.code ?? null, registrations: finalMergeStore.list().length }, staleApprove?.code === 'APPROVAL_CANDIDATE_MISMATCH' && finalMergeStore.list().length === 1)
    const moved = await merge().catch(error => error)
    check('M08', '批准 A 后源头变 B：拒绝合入（CANDIDATE_MOVED_SINCE_APPROVAL），远端未被改写', 'refused, remote unchanged',
      { code: moved?.code ?? null, remoteHead: await git(remote, ['rev-parse', TARGET], env), expected: targetHeadAtApproval, mergeCalls: readGhLog().filter(item => item.api === 'merge').length },
      moved?.code === 'CANDIDATE_MOVED_SINCE_APPROVAL' && await git(remote, ['rev-parse', TARGET], env) === targetHeadAtApproval && readGhLog().filter(item => item.api === 'merge').length === 0)
    await git(worktree, ['reset', '--hard', candidateA], env)
    assert.equal(await git(worktree, ['rev-parse', 'HEAD'], env), candidateA)

    mark('target advances onto a conflicting change: merge pauses (A unchanged)')
    const other = path.join(temp, 'workspace', 'other')
    await execFileAsync('git', ['clone', remote, other], { env, maxBuffer: 8 * 1024 * 1024 })
    await git(other, ['config', 'user.email', 'hive@example.test'], env)
    await git(other, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(other, 'feature.js'), 'export const ok = "other"\n')
    await git(other, ['add', '.'], env)
    await git(other, ['commit', '-m', 'feat: conflicting advance'], env)
    await git(other, ['push', 'origin', TARGET], env)
    const conflictingHead = await git(other, ['rev-parse', 'HEAD'], env)
    const conflicted = await merge()
    record('merge-held-conflict.json', conflicted.record)
    check('M09', '受审提交 A 不变但正式目标新增冲突：暂停合入（TARGET_CONFLICT），登记保持 approved', 'held, no merge write',
      { held: conflicted.held, reason: conflicted.reason, status: conflicted.record.status, holdCode: conflicted.record.holdReason?.code, targetHead: conflicted.record.target.head, remoteHead: await git(remote, ['rev-parse', TARGET], env), mergeCalls: readGhLog().filter(item => item.api === 'merge').length },
      conflicted.held === true && conflicted.reason === 'TARGET_CONFLICT' && conflicted.record.status === 'approved' && conflicted.record.holdReason?.code === 'TARGET_CONFLICT' && conflicted.record.target.head === conflictingHead && await git(remote, ['rev-parse', TARGET], env) === conflictingHead && readGhLog().filter(item => item.api === 'merge').length === 0)
    fs.rmSync(other, { recursive: true, force: true })

    mark('executor resolves the conflict: candidate B, fresh evidence, re-approval, then merge + close')
    await git(worktree, ['fetch', remote, 'refs/heads/main:refs/remotes/origin/main'], env)
    try { await execFileAsync('git', ['-C', worktree, 'merge', 'origin/main'], { env, maxBuffer: 8 * 1024 * 1024 }) } catch { /* 冲突退出码 1 属预期 */ }
    fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const ok = "resolved"\n')
    await git(worktree, ['add', '.'], env)
    await git(worktree, ['commit', '-m', 'fix: resolve target conflict'], env)
    const candidateResolved = await git(worktree, ['rev-parse', 'HEAD'], env)
    assert.notEqual(candidateResolved, candidateA)
    assert.notEqual(candidateResolved, candidateB)
    const statusB = await git(worktree, ['status', '--porcelain=v1'], env)
    const runB = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    const nativeB = { sessionId: 'session-executor', seq: 502, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(worktree), head: candidateResolved, headBefore: candidateResolved, statusBefore: statusB, output: (runB.stdout + runB.stderr).trim() }
    record('native-test-run-b.json', nativeB)
    const startedB = await startIndependentReview({ space, intake, executionStore, reviewStore, sessionController, executionId, reviewer: { sessionId: 'session-reviewer' }, requirements })
    const reviewB = await submitReviewRound({ reviewStore, reviewId: startedB.record.id, reviewerSessionId: 'session-reviewer', axes: completedAxes(), findings: [], tests: [{ command: nativeB.command }], nativeTestRuns: [nativeB], skills: ['simplify-design'] })
    check('M10', '冲突解决产生候选 B：更新证据（原生测试 + 独立复审通过）', 'review passed at B', { candidate: candidateResolved.slice(0, 7), review: reviewB.record.status }, reviewB.record.status === 'passed')
    const samePr = await requestFinalPr({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, deliveryAdapter: baseAdapter(), targetBranch: TARGET, exec: sceneExec })
    record('final-pr-same-pr-update.json', samePr.record)
    check('M11', '新候选按同一张最终 PR 更新（复用 #38 登记，不开第二张）', 'same PR number, candidate B',
      { updated: samePr.updated, number: samePr.record.pullRequest.number, expected: prNumber, candidate: samePr.record.candidate.commit },
      samePr.updated === true && samePr.record.pullRequest.number === prNumber && samePr.record.candidate.commit === candidateResolved)

    const reApproved = await approve({ agent: nativeAgent(nativeEvents(approveText(candidateResolved), 902)) })
    record('approval-b.json', reApproved.record)
    check('M12', '冲突解决后重新取得用户明确批准：原子取代旧批准（旧批准留痕），仍不授予发布权限', 'superseded A, approved B',
      { superseded: reApproved.superseded, candidate: reApproved.record.approval.candidateCommit, mergeAuthorized: reApproved.record.mergeAuthorized },
      reApproved.superseded === true && reApproved.record.approval.candidateCommit === candidateResolved && reApproved.record.mergeAuthorized === false)

    const merged = await merge()
    record('final-merge-result.json', merged.record)
    record('gh-calls.json', readGhLog())
    record('fixture-inputs.json', { space, intake, requirements, executionId, branch: BRANCH, target: TARGET, baseCommit, candidateA, candidateB, candidateResolved, conflictingHead, prNumber })
    record('git-log-worktree.txt', await git(worktree, ['log', '--oneline', '--graph', '--all'], env))
    record('releases-final.json', releaseStore.list())
    record('final-merges-final.json', finalMergeStore.list())

    const ghLog = readGhLog()
    const mergeCalls = ghLog.filter(item => item.api === 'merge')
    const closeCalls = ghLog.filter(item => item.api === 'issue-close')
    const protectionCalls = ghLog.filter(item => item.api === 'protection')
    const rulesetCalls = ghLog.filter(item => item.api === 'rulesets')
    const checkRunCalls = ghLog.filter(item => item.api === 'check-runs')
    const issueReads = ghLog.filter(item => item.api === 'issue-read')
    const remoteHeadFinal = await git(remote, ['rev-parse', TARGET], env)
    const issueState = JSON.parse(fs.readFileSync(fakeGhStore, 'utf8')).issues[38]?.state ?? 'open'
    const mergeCommit = merged.record.merge?.headAfter ?? null
    await git(checkout, ['fetch', remote, 'refs/heads/main:refs/remotes/origin/main'], env)
    const mergeParents = mergeCommit ? (await execFileAsync('git', ['-C', checkout, 'rev-parse', mergeCommit + '^1', mergeCommit + '^2'], { env, maxBuffer: 64 * 1024 })).stdout.trim().split('\n') : []
    check('M13', '按批准的精确候选合入正式分支：远端目标头为合并提交，父节点 = [登记基准, 精确候选]', 'merge commit proven',
      { merged: merged.merged, status: merged.record.status, headBefore: merged.record.merge?.headBefore, headAfter: mergeCommit, remoteHead: remoteHeadFinal, mergeCallSha: mergeCalls.at(-1)?.sha, mergeCommit: mergeCalls.at(-1)?.merge_commit },
      { merged: merged.merged, status: merged.record.status, headBefore: merged.record.merge?.headBefore, headAfter: mergeCommit, remoteHead: remoteHeadFinal, mergeCallSha: mergeCalls.at(-1)?.sha, mergeCommit: mergeCalls.at(-1)?.merge_commit, parents: mergeParents },
      merged.merged === true && merged.record.status === 'closed' && merged.record.merge.headBefore === conflictingHead && mergeCommit === remoteHeadFinal && mergeCalls.length === 1 && mergeCalls[0].sha === candidateResolved && mergeCalls[0].merge_commit === mergeCommit && mergeCommit !== candidateResolved && mergeParents[0] === conflictingHead && mergeParents[1] === candidateResolved)
    check('M15', '保护核对链完整：账号 authenticate + 经典保护 + 生效规则集（空）+ 必需检查（ci=success）全部先于合入写', 'protection chain before merge',
      { protectionCalls: protectionCalls.length, rulesetCalls: rulesetCalls.length, checkRunCalls: checkRunCalls.length, mergeCalls: mergeCalls.length, order: ghLog.map(item => item.api).join('>') },
      protectionCalls.length >= 1 && rulesetCalls.length >= 1 && checkRunCalls.length >= 1 && mergeCalls.length === 1 && ghLog.findIndex(item => item.api === 'protection') < ghLog.findIndex(item => item.api === 'merge') && ghLog.findIndex(item => item.api === 'check-runs') < ghLog.findIndex(item => item.api === 'merge'))
    check('M16', '回执链可复查：merge/close 各一条 confirmed 回执，无残留写封条，mergeAuthorized 恒 false', 'receipt chain clean',
      { receipts: merged.record.receipts.map(item => item.state + ':' + item.phase), seal: merged.record.pendingWrite, mergeAuthorized: merged.record.mergeAuthorized },
      merged.record.receipts.filter(item => item.state === 'confirmed' && item.phase === 'merge').length === 1 && merged.record.receipts.filter(item => item.state === 'confirmed' && item.phase === 'close').length === 1 && merged.record.pendingWrite === null && merged.record.mergeAuthorized === false && issueReads.length >= 1)
    check('M17', '全链路只有一张最终 PR、一个活跃合入登记（现为 closed），被取代批准留痕', 'unique PR, unique merge ledger',
      { prs: JSON.parse(fs.readFileSync(fakeGhStore, 'utf8')).prs.length, merges: finalMergeStore.list().map(item => item.status) },
      JSON.parse(fs.readFileSync(fakeGhStore, 'utf8')).prs.length === 1 && finalMergeStore.list().filter(item => item.status === 'closed').length === 1 && finalMergeStore.list().filter(item => item.status === 'superseded').length === 1)
    check('M18', '交付核实完成也不授予发布权限：finalMergeGate 对 closed 记录仍拒绝', 'gate refuses after close', { gate: finalMergeGate(merged.record) }, finalMergeGate(merged.record).allowed === false && finalMergeGate(merged.record).mergeAuthorized === false)

    mark('verify main checkout untouched + remote residue check')
    const mainAfter = { head: await git(checkout, ['rev-parse', 'HEAD'], env), branch: await git(checkout, ['symbolic-ref', '--short', 'HEAD'], env), status: await git(checkout, ['status', '--porcelain=v1'], env) }
    check('M19', '主检出 HEAD/分支/工作区状态全程不变（合入只经远端 REST 形状，不触碰本地主检出）', 'identical before/after', { before: mainBefore, after: mainAfter }, mainBefore.head === mainAfter.head && mainBefore.branch === mainAfter.branch && mainBefore.status === mainAfter.status)
    const remoteRefs = (await git(remote, ['for-each-ref', '--format=%(refname)'], env)).split('\n')
    check('M20', '远端零越权写入：远端引用仅有产品分支/开发分支/候选分支', 'remote refs limited', { refs: remoteRefs }, remoteRefs.every(ref => ['refs/heads/main', 'refs/heads/dev', 'refs/heads/' + BRANCH].includes(ref)))
    check('M21', '合成 gh 只被本夹具调用：写入仅 create/merge/issue-close 各一次', 'fixture write calls exact',
      { creates: ghLog.filter(item => item.api === 'create').length, merges: mergeCalls.length, closes: closeCalls.length },
      ghLog.filter(item => item.api === 'create').length === 1 && mergeCalls.length === 1 && closeCalls.length === 1)

    const evidence = {
      runId, generatedAt: new Date().toISOString(),
      repo: 'Ghost-Hive', issue: 'Ghost-Hive#46', task: 'T37', round: 'r4-real-settle-adapter-mergeable-drift-gates',
      candidate: { approvedThenMoved: candidateB, initial: candidateA, resolved: candidateResolved, branch: BRANCH, baseCommit },
      target: { branch: TARGET, headAtApproval: targetHeadAtApproval, conflictingHead, finalHead: remoteHeadFinal, mergeCommit, mergeParents },
      pullRequest: { number: prNumber },
      spaces: [space], intake, executionId, reviewIds: [startedA.record.id, startedB.record.id],
      releases: releaseStore.list(), finalMerges: finalMergeStore.list(),
      ghCalls: ghLog, nativeRuns: [nativeA, nativeB], checks,
    }
    record('evidence.json', evidence)
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify({ ...evidence, sha256: sha256(JSON.stringify(evidence)) }, null, 2) + '\n')

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
