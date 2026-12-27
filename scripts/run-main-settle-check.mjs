#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T38 (#47): 分仓批准与整体关单.
// Q60-Q61, Q111: approve final delivery candidates PER REPOSITORY from the real
// native main-session user turn (exact pinned SHA, verified account, seq/time),
// deliver only the approved repositories through the REAL #41 protected-merge
// contract with read-back proofs (exact merge parents [base, candidate] + the
// single #42 integration-state proof), track the remaining scope, and keep the
// MAIN issue OPEN until every repository's real delivery is re-verified — then
// close it with the real #42 attributed-close boundary. A candidate that moved
// since approval refuses delivery (no smuggling); approvals never extend to
// another repository. The delivery summary (per repo PR, actual versions,
// important changes, remaining risks) is persisted for the inbox (#34).
//
// Two throwaway bare remotes stand in for GitHub (acme-org/service = coordination
// repo hosting the main issue, acme-org/other = business repo); the gh CLI on PATH
// is a strict synthetic loopback (official REST shapes only, real merges land in
// the bare remotes); no DSH Host, no model, no real GitHub write.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { acknowledgeManualChanges } from '../plugin/dsh-ghost-hive/lib/review.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { buildDeliveryInbox } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { settleIntegrationMerge } from '../plugin/dsh-ghost-hive/lib/integration-settle.js'
import { createGhIntegrationSettleAdapter } from '../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { assembleFinalCandidate, finalCandidateGate } from '../plugin/dsh-ghost-hive/lib/final-candidate.js'
import { openJointSource } from '../plugin/dsh-ghost-hive/lib/joint-source.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import {
  approveRepoDeliveryFromNative, deliverApprovedRepo, settleMainIssue,
  buildDeliverySummary, mainSettleGate, REPO_DELIVERY_FORMAT_TEXT, planFingerprintOf,
} from '../plugin/dsh-ghost-hive/lib/main-settle.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/main-settle'), keepTemp: false }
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

/** Route one repository's Git commands to its throwaway bare remote while preserving FETCH_HEAD and tracking refs. */
function localRemoteExec(localRemote, fakeUrl, env) {
  return async (file, args, options) => {
    const rewritten = file === 'git' ? args.map(arg => (arg === fakeUrl ? localRemote : arg)) : args
    if (file === 'git' && rewritten.includes('ls-remote')) {
      const remoteIndex = rewritten.indexOf('ls-remote') + 1
      if (rewritten[remoteIndex] === 'origin') rewritten[remoteIndex] = localRemote
      if (rewritten[remoteIndex] !== localRemote) throw new Error('Fixture refuses a nonlocal ls-remote')
    }
    if (file !== 'git' || !rewritten.includes('fetch')) return execFileAsync(file, rewritten, { ...options, env: options?.env ?? env })
    const fetchIndex = rewritten.indexOf('fetch')
    const remote = rewritten[fetchIndex + 2]
    const branch = rewritten[fetchIndex + 3]
    const cwd = rewritten[rewritten.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...rewritten.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const shortBranch = branch.startsWith('refs/heads/') ? branch.slice('refs/heads/'.length).split(':')[0] : branch.split(':')[0]
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + shortBranch, head], { env })
    return result
  }
}

function writeFakeGit(binDir) {
  const wrapper = path.join(binDir, 'git')
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec /usr/bin/git "$@"\n', { mode: 0o700 })
  return wrapper
}

/**
 * Strict synthetic gh for TWO fixture repositories: official REST shapes only,
 * explicit --method, bound hostname, repo-scoped PR/issue worlds. pulls/{n}/merge
 * performs a REAL --no-ff merge into that repo's bare remote (via the per-call
 * HIVE_FAKE_GH_BARE env the adapters set) and keeps merged/merge_commit_sha on
 * the PR. Issue PATCH close appends exactly one stable 'closed' event.
 */
function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  const src = [
    '#!/usr/bin/env node',
    'import fs from \'node:fs\'',
    'import os from \'node:os\'',
    'import { execFileSync } from \'node:child_process\'',
    'const argv = process.argv.slice(2)',
    'const logPath = process.env.HIVE_FAKE_GH_LOG',
    'const storePath = process.env.HIVE_FAKE_GH_STORE',
    'const bare = process.env.HIVE_FAKE_GH_BARE',
    'const issueStorePath = process.env.HIVE_FAKE_GH_ISSUE_STORE',
    'const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, \'utf8\')) : { prs: [], nextEventId: 1 }',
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
    'const owner = match[1], baseRepo = match[2], kind = match[3], sub = match[4] ?? null',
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
    '  body: pr.body ?? null,',
    '  base: { ref: pr.base, repo: { full_name: owner + \'/\' + baseRepo } },',
    '  head: { ref: pr.headRef, sha: headShaOf(pr.headRef), repo: { full_name: pr.headOwner + \'/\' + baseRepo } },',
    '})',
    'if (kind === \'branches\') {',
    '  const branchMatch = /^([^/]+)\\/protection$/.exec(sub ?? \'\')',
    '  if (!branchMatch) fail(\'fake gh: unsupported branches path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: protection read is a plain read-only GET\')',
    '  log({ api: \'protection\', repo: baseRepo, method, branch: branchMatch[1] })',
    '  process.stdout.write(JSON.stringify({ required_status_checks: { strict: false, contexts: [\'ci\'] } }))',
    '} else if (kind === \'rules/branches\') {',
    '  if (method !== \'GET\' || !paginate || !slurp) fail(\'fake gh: rulesets listing requires an explicit GET --paginate --slurp\')',
    '  log({ api: \'rulesets\', repo: baseRepo, method, branch: sub })',
    '  process.stdout.write(JSON.stringify([[]]))',
    '} else if (kind === \'commits\') {',
    '  const shaMatch = /^([0-9a-f]{40})\\/check-runs$/.exec(sub ?? \'\')',
    '  if (!shaMatch) fail(\'fake gh: unsupported commits path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: check-runs read is a plain read-only GET\')',
    '  log({ api: \'check-runs\', repo: baseRepo, method, sha: shaMatch[1].slice(0, 7) })',
    '  process.stdout.write(JSON.stringify({ check_runs: [{ name: \'ci\', conclusion: \'success\' }] }))',
    '} else if (kind === \'issues\') {',
    '  const number = Number(String(sub).split(\'/\')[0])',
    '  if (!Number.isSafeInteger(number)) fail(\'fake gh: unsupported issues path: \' + sub)',
    '  const loadIssues = () => { const doc = JSON.parse(fs.readFileSync(issueStorePath, \'utf8\')); if (!doc.nextEventId) doc.nextEventId = 1; for (const issue of doc.issues) if (!Array.isArray(issue.events)) issue.events = []; return doc }',
    '  const saveIssues = (doc) => fs.writeFileSync(issueStorePath, JSON.stringify(doc, null, 2))',
    '  const findIssue = (doc) => doc.issues.find((item) => item.number === number && item.repo === baseRepo)',
    '  const restIssue = (issue) => ({ number: issue.number, html_url: \'https://github.com/\' + owner + \'/\' + baseRepo + \'/issues/\' + issue.number, state: issue.state, closed_at: issue.closedAt || null, title: issue.title })',
    '  if (sub !== null && sub.endsWith(\'/events\')) {',
    '    if (method !== \'GET\' || inputFile || !paginate || !slurp) fail(\'fake gh: issue events require an explicit GET --paginate --slurp\')',
    '    const doc = loadIssues()',
    '    const issue = findIssue(doc)',
    '    if (!issue) { process.stderr.write(\'gh: Not Found (HTTP 404)\\n\'); process.exit(1) }',
    '    log({ api: \'issue-events\', repo: baseRepo, method, number })',
    '    process.stdout.write(JSON.stringify([issue.events.map((event) => ({ id: event.id, event: event.event, actor: { login: event.actor }, created_at: event.at }))]))',
    '  } else if (method === \'GET\' && !inputFile && Object.keys(fields).length === 0) {',
    '    const issue = findIssue(loadIssues())',
    '    if (!issue) { process.stderr.write(\'gh: Not Found (HTTP 404)\\n\'); process.exit(1) }',
    '    log({ api: \'issue-view\', repo: baseRepo, method, number })',
    '    process.stdout.write(JSON.stringify(restIssue(issue)))',
    '  } else if (method === \'PATCH\' && inputFile) {',
    '    let payload',
    '    try { payload = JSON.parse(fs.readFileSync(inputFile, \'utf8\')) } catch { fail(\'fake gh: unreadable --input payload\') }',
    '    if (Object.keys(payload).sort().join(\',\') !== \'state\') fail(\'fake gh: unexpected issue patch keys: \' + Object.keys(payload).join(\',\'))',
    '    if (payload.state !== \'closed\') fail(\'fake gh: only state=closed is modeled\')',
    '    const doc = loadIssues()',
    '    const issue = findIssue(doc)',
    '    if (!issue) { process.stderr.write(\'gh: Not Found (HTTP 404)\\n\'); process.exit(1) }',
    '    issue.state = \'closed\'',
    '    issue.closedAt = issue.closedAt ?? new Date().toISOString()',
    '    issue.events.push({ id: doc.nextEventId++, event: \'closed\', actor: \'alice\', at: issue.closedAt })',
    '    saveIssues(doc)',
    '    log({ api: \'issue-close\', repo: baseRepo, method, number })',
    '    process.stdout.write(JSON.stringify(restIssue(issue)))',
    '  } else fail(\'fake gh: unsupported issues method/body combination\')',
    '} else if (sub !== null && sub.includes(\'/merge\')) {',
    '  const number = Number(sub.split(\'/\')[0])',
    '  const pr = store.prs.find((item) => item.repo === baseRepo && item.number === number)',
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
    '    execFileSync(\'git\', [\'-C\', dir, \'checkout\', \'--quiet\', pr.base], { stdio: \'pipe\' })',
    '    execFileSync(\'git\', [\'-C\', dir, \'merge\', \'--no-ff\', \'--no-edit\', payload.sha], { stdio: \'pipe\' })',
    '  } catch {',
    '    fs.rmSync(dir, { recursive: true, force: true })',
    '    fail(\'fake gh: 409 Conflict: Pull Request is not mergeable (conflict against the current target head)\', 1)',
    '  }',
    '  execFileSync(\'git\', [\'-C\', dir, \'push\', \'origin\', \'HEAD:\' + pr.base], { stdio: \'pipe\' })',
    '  pr.merged = true',
    '  pr.mergeCommitSha = execFileSync(\'git\', [\'-C\', dir, \'rev-parse\', \'HEAD\']).toString().trim()',
    '  fs.rmSync(dir, { recursive: true, force: true })',
    '  save()',
    '  log({ api: \'merge\', repo: baseRepo, method, number, sha: payload.sha, merge_commit: pr.mergeCommitSha, base: pr.base })',
    '  process.stdout.write(JSON.stringify({ merged: true, sha: pr.mergeCommitSha }))',
    '} else if (sub !== null && method === \'PATCH\') {',
    '  const number = Number(sub)',
    '  const pr = store.prs.find((item) => item.repo === baseRepo && item.number === number)',
    '  if (!pr) { process.stderr.write(\'not found\\n\'); process.exit(1) }',
    '  if (!inputFile) fail(\'fake gh: pull update requires --input\')',
    '  let payload',
    '  try { payload = JSON.parse(fs.readFileSync(inputFile, \'utf8\')) } catch { fail(\'fake gh: unreadable --input payload\') }',
    '  if (typeof payload.body !== \'string\') fail(\'fake gh: pull update only models body PATCH\')',
    '  pr.body = payload.body',
    '  save()',
    '  log({ api: \'update\', repo: baseRepo, method, number })',
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else if (sub !== null) {',
    '  const number = Number(sub)',
    '  if (!Number.isSafeInteger(number)) fail(\'fake gh: unsupported pulls path: \' + sub)',
    '  if (method !== \'GET\' || inputFile || Object.keys(fields).length > 0) fail(\'fake gh: pull view requires an explicit GET without body or fields\')',
    '  const pr = store.prs.find((item) => item.repo === baseRepo && item.number === number)',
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
    '  const pr = { repo: baseRepo, number, url: \'https://github.com/\' + owner + \'/\' + baseRepo + \'/pull/\' + number, title: payload.title, headOwner: headMatch[1], headRef: headMatch[2], base: payload.base, body: payload.body, merged: false, mergeCommitSha: null }',
    '  store.prs.push(pr)',
    '  save()',
    '  log({ api: \'create\', repo: baseRepo, method, title: pr.title, head: payload.head, base: payload.base })',
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else {',
    '  if (method !== \'GET\') fail(\'fake gh: filtered pulls listing must be an explicit GET; an implicit POST here would write, not read\')',
    '  if (!paginate || !slurp) fail(\'fake gh: pulls listing requires --paginate --slurp so pages can be verified\')',
    '  const headFilter = fields.head || null',
    '  const baseFilter = fields.base || null',
    '  const matched = store.prs.filter((item) => item.repo === baseRepo && (!headFilter || item.headOwner + \':\' + item.headRef === headFilter) && (!baseFilter || item.base === baseFilter))',
    '  const shaped = matched.map(restShape)',
    '  const pages = []',
    '  for (let i = 0; i < shaped.length; i += 1) pages.push(shaped.slice(i, i + 1))',
    '  if (pages.length === 0) pages.push([])',
    '  log({ api: \'list\', repo: baseRepo, method, head: headFilter, base: baseFilter })',
    '  process.stdout.write(JSON.stringify(pages))',
    '}',
  ].join('\n')
  fs.writeFileSync(cli, src, { mode: 0o700 })
  return cli
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
}

async function seedRepository({ temp, env, name, owner, repo, files }) {
  const remote = path.join(temp, name + '.git')
  const seed = path.join(temp, name + '-seed')
  const checkout = path.join(temp, name + '-checkout')
  await execFileAsync('git', ['init', '--bare', remote], { env })
  await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env })
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'], env)
  await git(seed, ['config', 'user.email', 'hive@example.test'], env)
  await git(seed, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# ' + name + '\n')
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'initial'], env)
  await git(seed, ['remote', 'add', 'origin', remote], env)
  await git(seed, ['push', 'origin', 'main'], env)
  await git(seed, ['checkout', '-b', 'dev'], env)
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), content)
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'dev base'], env)
  await git(seed, ['push', 'origin', 'dev'], env)
  await execFileAsync('git', ['clone', remote, checkout], { env })
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + owner + '/' + repo + '.git'], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  return { remote, seed, checkout: fs.realpathSync(checkout) }
}

function makeBinding({ checkout, owner, repo, workspaceId }) {
  return {
    workspaceId,
    workspaceTitle: repo + '-checkout',
    workspacePath: checkout,
    repoName: repo,
    displayName: repo,
    remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-' + workspaceId, role: 'repo-owner', displayName: repo + ' 仓库负责人', sessionId: null },
  }
}

function refFor(repoKey, owner, repo, number) {
  return { repoKey, host: 'github.com', owner, repo, number, key: repoKey + '#' + number, url: 'https://github.com/' + owner + '/' + repo + '/issues/' + number }
}

function issueFacts(ref, title) {
  return { url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() }
}

function planItem(ref, role, title) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    relation: role, title, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true,
    readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-main-settle-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')

  let exitCode = 1
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-main-settle-' + runId
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 })
  try {
    mark('init isolated fixture (two real bare remotes + strict synthetic gh + persisted stores)')
    const userHome = path.join(temp, 'user-home')
    const binDir = path.join(temp, 'bin')
    const stateDir = path.join(temp, 'state')
    const fakeGhStore = path.join(temp, 'gh-store.json')
    const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
    const issueStore = path.join(temp, 'issues.json')
    fs.writeFileSync(issueStore, JSON.stringify({
      nextEventId: 1,
      issues: [
        ...[60, 61, 62, 90].map(number => ({ repo: 'service', number, title: number === 60 ? '主单：跨仓迭代最终交付与整体关单' : number === 90 ? '主单 90：缺候选范围' : '执行子单 ' + number, state: 'open', closedAt: null, events: [] })),
        ...[71, 72].map(number => ({ repo: 'other', number, title: '跨仓执行子单 ' + number, state: 'open', closedAt: null, events: [] })),
      ],
    }, null, 2))
    for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFakeGh(binDir)
    writeFakeGit(binDir)
    const env = {
      ...process.env,
      HOME: userHome,
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: binDir + ':' + process.env.PATH,
      HIVE_FAKE_GH_LOG: fakeGhLog,
      HIVE_FAKE_GH_STORE: fakeGhStore,
      HIVE_FAKE_GH_ISSUE_STORE: issueStore,
    }
    const ghLog = () => (fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const mergeCalls = () => ghLog().filter(call => call.api === 'merge')
    const closeCalls = () => ghLog().filter(call => call.api === 'issue-close')
    const issueDoc = () => JSON.parse(fs.readFileSync(issueStore, 'utf8'))
    const findIssue = (repo, number) => issueDoc().issues.find(item => item.repo === repo && item.number === number)
    const issueState = (number, repo = 'service') => (findIssue(repo, number)?.state ?? 'missing')

    async function makeRepoContext({ name, owner, repo, seedFiles }) {
      const seeded = await seedRepository({ temp, env, name, owner, repo, files: seedFiles })
      const fakeUrl = 'https://github.com/' + owner + '/' + repo + '.git'
      const sceneExec = localRemoteExec(seeded.remote, fakeUrl, env)
      const ctx = {
        name, owner, repo, repoKey: 'github.com/' + owner + '/' + repo, fakeUrl,
        remote: seeded.remote, checkout: seeded.checkout, exec: sceneExec, env,
        binding: makeBinding({ checkout: seeded.checkout, owner, repo, workspaceId: 'ws-' + name }),
        iterationStore: openIterationStore(path.join(stateDir, name + '-iterations.json')),
        worktreeStore: openWorktreeStore(path.join(stateDir, name + '-worktrees.json')),
        executionStore: openExecutionStore(path.join(stateDir, name + '-executions.json')),
        reviewStore: openReviewStore(path.join(stateDir, name + '-reviews.json')),
        prStore: openExecutionPrStore(path.join(stateDir, name + '-execution-prs.json')),
        intakeStore: openIntakeStore(path.join(stateDir, name + '-intakes.json')),
        mergeStore: openIntegrationMergeStore(path.join(stateDir, name + '-merges.json')),
        settleStore: openIntegrationSettleStore(path.join(stateDir, name + '-settles.json')),
        candidateStore: openFinalCandidateStore(path.join(stateDir, name + '-final-candidates.json')),
        iteration: null,
      }
      ctx.adapterEnv = () => ({ ...env, HIVE_FAKE_GH_BARE: ctx.remote })
      ctx.prAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote, pushTimeoutMs: 30_000 })
      ctx.mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      ctx.settleAdapter = () => createGhIntegrationSettleAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      return ctx
    }

    const service = await makeRepoContext({
      name: 'service', owner: 'acme-org', repo: 'service',
      seedFiles: { 'module.js': 'export const serviceLineOne = true\nexport const serviceLineTwo = 2\n' },
    })
    const other = await makeRepoContext({
      name: 'other', owner: 'acme-org', repo: 'other',
      seedFiles: { 'other.js': 'export const otherLineOne = true\nexport const otherLineTwo = 2\n' },
    })
    const space = {
      id: 'space-main',
      name: 'Alpha 多仓协作空间',
      multiRepoMode: true,
      coordinationRepo: service.binding,
      businessRepos: [other.binding],
    }
    const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
    const mainRefService = refFor(service.repoKey, service.owner, service.repo, 60)
    const workspaceRegistry = {
      get: id => ({
        'ws-service': { path: service.checkout, sessionIds: ['session-main-1'] },
        'ws-other': { path: other.checkout, sessionIds: ['session-main-1'] },
      })[id] ?? null,
    }
    const nativeEvents = (text, seq) => [
      { type: 'turn/start', seq: seq - 1, time: Date.now() - 50, data: {} },
      { type: 'user/message', seq, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'user/message', seq: seq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: "' + service.checkout + '".' }] } },
    ]
    const nativeAgent = (events, sessionId = 'session-main-1') => ({ session: { id: sessionId, header: { cwd: service.checkout }, readEvents: async () => events } })
    const approveText = (mainRef, repoKey, sha) => '批准交付 main=' + mainRef + ' repo=' + repoKey + ' candidate=' + sha

    check('MS01', '隔离运行目录：user-home/state/bin(合成 gh)/issue store 与两个裸远端都在 /tmp 一次性目录', 'all under /tmp run directory',
      { temp, userHome: fs.existsSync(userHome), state: fs.existsSync(stateDir), gh: fs.existsSync(path.join(binDir, 'gh')), issues: fs.existsSync(issueStore), serviceBare: fs.existsSync(service.remote), otherBare: fs.existsSync(other.remote) },
      fs.existsSync(userHome) && fs.existsSync(stateDir) && fs.existsSync(path.join(binDir, 'gh')) && fs.existsSync(issueStore) && fs.existsSync(service.remote) && fs.existsSync(other.remote))

    const checkoutBefore = {
      service: { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) },
      other: { head: await git(other.checkout, ['rev-parse', 'HEAD'], env), status: await git(other.checkout, ['status', '--porcelain=v1'], env) },
    }

    const childPlanItems = new Map()
    function trustChild(ctx, number, title, parentRef) {
      const childRef = refFor(ctx.repoKey, ctx.owner, ctx.repo, number)
      const rootItem = planItem(parentRef, 'root', '主单：跨仓迭代最终交付与整体关单')
      const childItem = planItem(childRef, 'child', title)
      childPlanItems.set(childItem.key, childItem)
      const plan = {
        version: 1, generatedAt: new Date().toISOString(),
        scope: { mode: 'all', selected: [], excluded: [] },
        items: [rootItem, ...childPlanItems.values()],
        ignored: [], ignoredTotal: 0,
      }
      // 根计划归协调仓（service）的台账；各业务仓台账同样复制完整计划，保证可信执行范围可查。
      for (const ledger of new Set([ctx.intakeStore, service.intakeStore])) {
        ledger.takeOverPlan({
          space, rootRef: parentRef, rootIssue: issueFacts(parentRef, '主单：跨仓迭代最终交付与整体关单'),
          plan, included: [{ item: childItem, ref: childRef, issue: issueFacts(childRef, title) }],
          sessionId: 'session-main-1', startRequested: true, claimMainSession: true,
        })
      }
      return childRef
    }

    async function prepareIssue(ctx, { number, title, changes, parentRef, testCommand = 'true' }) {
      const intake = {
        id: 'intake-' + ctx.repoKey + '-' + number, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-1',
        repoKey: ctx.repoKey, host: 'github.com', owner: ctx.owner, repo: ctx.repo, number,
        url: 'https://github.com/' + ctx.owner + '/' + ctx.repo + '/issues/' + number, title, issueState: 'OPEN',
        parentKey: parentRef.key,
        takeover: { state: 'taken-over', takenOverAt: '2026-12-22T04:00:00.000Z', sessionId: 'session-main-1', model: null },
        startIntent: { requested: true, requestedAt: '2026-12-22T04:00:01.000Z', sessionId: 'session-main-1', model: null },
        activity: [], createdAt: '2026-12-22T04:00:00.000Z', updatedAt: '2026-12-22T04:00:01.000Z',
      }
      trustChild(ctx, number, title, parentRef)
      const slot = { slotId: 'slot-' + ctx.name + '-' + number, status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number }
      if (!ctx.iteration) {
        const ensured = await ensureIterationBranch({ space, intake, store: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
        ctx.iteration = ensured.record
        await ctx.exec('git', ['-C', ctx.checkout, 'push', ctx.remote, 'refs/heads/' + ensured.record.branch + ':refs/heads/' + ensured.record.branch], {})
      }
      const prepared = await prepareIssueWorktree({ space, intake, slot, store: ctx.worktreeStore, iterationStore: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
      const worktreePath = prepared.record.path
      for (const [file, content] of Object.entries(changes)) {
        const full = path.join(worktreePath, file)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content)
      }
      await ctx.exec('git', ['-C', worktreePath, 'add', '.'], {})
      await ctx.exec('git', ['-C', worktreePath, 'commit', '-m', 'feat: ' + title], {})
      const candidateCommit = (await ctx.exec('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {})).stdout.trim()
      const acquired = ctx.executionStore.acquireSeat({ space, intake, slot })
      ctx.executionStore.update(acquired.record.id, next => {
        next.worktreePath = worktreePath
        next.branch = prepared.record.branch
        next.baseCommit = prepared.record.baseCommit
        next.status = 'settled'
      })
      const review = ctx.reviewStore.start({
        space, intake, executionId: acquired.record.id, executorSessionId: 'session-executor-' + ctx.name + '-' + number,
        worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
        requirements: { source: intake.url, title: intake.title, body: '工单正文：' + title + '。' },
        reviewer: { sessionId: 'session-reviewer-' + ctx.name + '-' + number, agentId: 'reviewer', model: null },
        candidateCommit,
      })
      ctx.reviewStore.submitRound(review.id, {
        reviewerSessionId: 'session-reviewer-' + ctx.name + '-' + number, axes: completedAxes(), findings: [], skills: [],
        changedFiles: Object.keys(changes),
        tests: [{ command: testCommand, exitCode: 0, summary: 'fixture evidence', native: { sessionId: 'session-executor-' + ctx.name + '-' + number, seq: number, head: candidateCommit, cwd: worktreePath } }],
      })
      const execution = ctx.executionStore.getByIssue(intake.repoKey, intake.number)
      return { intake, prepared, worktreePath, candidateCommit, execution, review: ctx.reviewStore.getByExecution(execution.id), title }
    }

    const deliverPr = (ctx, issue) => createExecutionPr({
      space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
    })
    const mergeIssue = (ctx, issue) => mergeExecutionPr({
      space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
      mergeAdapter: ctx.mergeAdapter(), exec: ctx.exec, env: ctx.env,
    })
    const settleIssue = (ctx, issue, mergeRecordId) => settleIntegrationMerge({
      space, intake: issue.intake, intakeStore: ctx.intakeStore,
      iterationStore: ctx.iterationStore, mergeStore: ctx.mergeStore, settleStore: ctx.settleStore,
      settleAdapter: ctx.settleAdapter(), mergeRecordId, exec: ctx.exec, env: ctx.env,
    })

    mark('round 1: 前置链 — 三个执行子单（service 单仓两张 + other 一张）真实执行 PR、#41 受保护合入、#42 归因关单')
    const i61 = await prepareIssue(service, {
      number: 61, title: '服务子单 61', parentRef: mainRefService,
      changes: { 'module.js': 'export const serviceLineOne = true\nexport const serviceLineTwo = 2\nexport const feature61 = 61\n' },
    })
    const i62 = await prepareIssue(service, {
      number: 62, title: '服务子单 62', parentRef: mainRefService,
      changes: { 'feature62.js': 'export const feature62 = 62\n' },
    })
    const i71 = await prepareIssue(other, {
      number: 71, title: '跨仓子单 71', parentRef: mainRefService,
      changes: { 'other.js': 'export const otherLineOne = true\nexport const otherLineTwo = 2\nexport const feature71 = 71\n' },
    })
    i61.prRecord = (await deliverPr(service, i61)).record
    i62.prRecord = (await deliverPr(service, i62)).record
    i71.prRecord = (await deliverPr(other, i71)).record
    const m61 = await mergeIssue(service, i61)
    const s61 = await settleIssue(service, i61, m61.record.id)
    const m62 = await mergeIssue(service, i62)
    const s62 = await settleIssue(service, i62, m62.record.id)
    const m71 = await mergeIssue(other, i71)
    const s71 = await settleIssue(other, i71, m71.record.id)
    check('MS02', '前置链：三张执行 PR 合入各自集成分支，子单按 #42 回执关闭；主单保持开放', 'children closed by receipts; main open',
      { s61: s61.settled, s62: s62.settled, s71: s71.settled, states: { 61: issueState(61), 62: issueState(62), 71: issueState(71, 'other'), 60: issueState(60) } },
      s61.settled && s62.settled && s71.settled && issueState(61) === 'closed' && issueState(62) === 'closed' && issueState(71, 'other') === 'closed' && issueState(60) === 'open')

    mark('round 2: 各仓最终交付候选（#45/T36）— service 单仓多单一张最终 PR；other 单独一张')
    const jointSource = openJointSource({
      agreementsFile: path.join(stateDir, 'joint-agreements.json'),
      evidenceFile: path.join(stateDir, 'joint-evidence.json'),
    })
    const mainIntake = service.intakeStore.getTakeover({ repoKey: service.repoKey, number: 60 })
    const assembleArgs = (ctx, overrides = {}) => ({
      space, intake: mainIntake, repoKey: ctx.repoKey,
      intakeStore: ctx.intakeStore, iterationStore: ctx.iterationStore, mergeStore: ctx.mergeStore,
      reviewStore: ctx.reviewStore, executionStore: ctx.executionStore,
      prStore: ctx.prStore, settleStore: ctx.settleStore,
      candidateStore: ctx.candidateStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
      jointSource,
      ...overrides,
    })
    // The main plan spans two repositories; this fixture has no cross-repo joint scenario,
    // so declare that explicitly instead of leaving the joint registry silently empty.
    jointSource.declareNoJoint({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 60, reason: 'Main-settle 夹具不含跨仓联调场景' })
    const serviceCandidateResult = await assembleFinalCandidate(assembleArgs(service))
    const serviceCandidate = serviceCandidateResult.record
    const otherCandidateResult = await assembleFinalCandidate(assembleArgs(other))
    const otherCandidateO1 = otherCandidateResult.record
    const liveHead = ctx => ctx.iterationStore.getById(ctx.iteration.id).integrationCommit
    check('MS03', '单仓多单：service 两张执行 PR 只生成一张最终 PR（2 个来源）；other 仓独立候选；候选齐全 complete=true、边界门不授予合入', 'one final PR per repo; usable but never authorized',
      {
        service: { status: serviceCandidate.status, sources: serviceCandidate.sources.map(s => s.issueKey), pr: serviceCandidate.pr.number, complete: serviceCandidate.complete, gateUsable: finalCandidateGate(serviceCandidate).usable, gateAllowed: finalCandidateGate(serviceCandidate).allowed },
        other: { status: otherCandidateO1.status, pr: otherCandidateO1.pr.number, complete: otherCandidateO1.complete },
      },
      serviceCandidate.status === 'prepared' && serviceCandidate.sources.length === 2 && serviceCandidate.complete === true
      && finalCandidateGate(serviceCandidate).usable === true && finalCandidateGate(serviceCandidate).allowed === false && finalCandidateGate(serviceCandidate).formalMergeAuthorized === false
      && otherCandidateO1.status === 'prepared' && otherCandidateO1.complete === true)

    mark('round 3: 未批准整体关单与批准来源反例 — 全部零登记零写')
    const allCandidates = { list: () => [...service.candidateStore.list(), ...other.candidateStore.list()] }
    const repoCtx = { [service.repoKey]: service, [other.repoKey]: other }
    const settleArgs = {
      space, intake: mainIntake, intakeStore: service.intakeStore, mainSettleStore,
      mergeAdapter: service.mergeAdapter(), issueAdapter: service.settleAdapter(),
      issueAdapterFor: repoKey => repoCtx[repoKey].settleAdapter(),
    }
    const noApproval = await settleMainIssue({ ...settleArgs, candidateStore: allCandidates })
    check('MS04', '任何仓都未获批时整体关单：主单保持开放、剩余范围=两仓、零 merge/close 写', 'main open, remaining both, zero writes',
      { settled: noApproval.settled, remaining: noApproval.remaining, mainState: issueState(60), merges: mergeCalls().length, closes: closeCalls().length },
      noApproval.settled === false && noApproval.remaining.length === 2 && issueState(60) === 'open' && mergeCalls().length === 3 && closeCalls().length === 3)

    const approveArgs = overrides => ({
      agent: undefined, listSpaces: () => [space], workspaceRegistry,
      intakeStore: service.intakeStore, candidateStore: allCandidates,
      mainSettleStore, mergeAdapter: service.mergeAdapter(), exec: service.exec, ...overrides,
    })
    const counter = async overrides => approveRepoDeliveryFromNative(approveArgs(overrides)).catch(error => error)
    const c1 = await counter({ agent: nativeAgent(nativeEvents('批准', 10)) })
    const c2 = await counter({ agent: nativeAgent(nativeEvents('批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/service candidate=' + '0'.repeat(40) + ' 好的', 11)) })
    const c3 = await counter({ agent: nativeAgent(nativeEvents('暂不批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/service candidate=' + serviceCandidate.headCommit, 12)) })
    const c4 = await counter({ agent: nativeAgent([
      { type: 'turn/start', seq: 1, time: Date.now(), data: {} },
      { type: 'assistant/message', seq: 2, time: Date.now() + 1, data: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: approveText('github.com/acme-org/service#60', service.repoKey, serviceCandidate.headCommit) }] } },
    ]) })
    const c5 = await counter({ agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#60', other.repoKey, serviceCandidate.headCommit), 13)) })
    const c6 = await counter({ agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#61', service.repoKey, serviceCandidate.headCommit), 14)) })
    check('MS05', '批准来源反例（只说批准/尾随其他文字/否定/模型自拟/其他仓+本仓 SHA/点名子单）：全部拒绝且零登记零写', 'all refused, zero registrations, zero writes',
      { c1: c1?.code, c2: c2?.code, c3: c3?.code, c4: c4?.code, c5: c5?.code, c6: c6?.code, registrations: mainSettleStore.list().length, merges: mergeCalls().length },
      c1?.code === 'APPROVAL_FORMAT_INVALID' && c2?.code === 'APPROVAL_FORMAT_INVALID' && c3?.code === 'APPROVAL_NEGATED' && c4?.code === 'APPROVAL_SOURCE_REQUIRED'
      && c5?.code === 'APPROVAL_CANDIDATE_MISMATCH' && c6?.code === 'MAIN_IDENTITY_MISMATCH'
      && mainSettleStore.list().length === 0 && mergeCalls().length === 3)

    mark('round 4: 分仓批准 service 并只交付 service — other 不受益')
    const approvedService = await approveRepoDeliveryFromNative(approveArgs({
      agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#60', service.repoKey, serviceCandidate.headCommit), 900)),
      mergeAdapter: service.mergeAdapter(),
    }))
    record('approval-service.json', approvedService.record)
    check('MS06', '分仓批准登记绑定主单/仓库/精确候选/已核实账号/原生回合（seq/time），mergeAuthorized 恒 false；只登记不合入', 'approved binding, no merge yet',
      { status: approvedService.record.status, repoKey: approvedService.record.repoKey, candidate: approvedService.record.approval.candidateCommit, by: approvedService.record.approval.approvedBy, source: approvedService.record.approval.source, mergeAuthorized: approvedService.record.mergeAuthorized, merges: mergeCalls().length },
      approvedService.record.status === 'approved' && approvedService.record.repoKey === service.repoKey
      && approvedService.record.approval.candidateCommit === serviceCandidate.headCommit && approvedService.record.approval.approvedBy === 'alice'
      && approvedService.record.approval.source.sessionId === 'session-main-1' && approvedService.record.approval.source.seq === 900
      && approvedService.record.mergeAuthorized === false && mergeCalls().length === 3)

    const deliverArgs = (ctx, repoKey) => ({
      space, intake: mainIntake, intakeStore: service.intakeStore, repoKey,
      candidateStore: allCandidates, reviewStore: ctx.reviewStore,
      mainSettleStore, mergeAdapter: ctx.mergeAdapter(), issueAdapter: ctx.settleAdapter(), exec: ctx.exec,
    })
    const noAuthOther = await deliverApprovedRepo(deliverArgs(other, other.repoKey)).catch(error => error)
    check('MS07', '部分授权不得扩大：未获批的 other 仓交付拒绝（APPROVAL_REQUIRED），零合入写', 'other refused, zero merge writes',
      { code: noAuthOther?.code, otherDevMerges: mergeCalls().filter(call => call.repo === 'other' && call.base === 'dev').length },
      noAuthOther?.code === 'APPROVAL_REQUIRED' && mergeCalls().filter(call => call.repo === 'other' && call.base === 'dev').length === 0)

    const lateReview = service.reviewStore.getByExecution(serviceCandidate.sources[0].executionId)
    const lateFile = path.join(lateReview.worktreePath, 'late-manual-edit.txt')
    const lateArgs = deliverArgs(service, service.repoKey)
    const readProtection = lateArgs.mergeAdapter.readProtection.bind(lateArgs.mergeAdapter)
    lateArgs.mergeAdapter.readProtection = async request => {
      const result = await readProtection(request)
      fs.writeFileSync(lateFile, 'manual edit during protection check\n')
      await acknowledgeManualChanges({ reviewStore: service.reviewStore, reviewId: lateReview.id, exec: service.exec })
      return result
    }
    const lateBefore = mergeCalls().length
    const lateBlocked = await deliverApprovedRepo(lateArgs).catch(error => error)
    const lateRecord = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: mainIntake.repoKey, mainNumber: mainIntake.number, repoKey: service.repoKey })
    check('MS07a', '审查在保护核对期间失效：写封条前复验拒绝，保留人工文件、零合入写', 'no seal and no merge',
      { code: lateBlocked.code, pendingWrite: lateRecord?.pendingWrite, mergeCalls: mergeCalls().length - lateBefore },
      lateBlocked.code === 'EVIDENCE_NOT_USABLE' && lateRecord?.pendingWrite === null && mergeCalls().length === lateBefore && fs.existsSync(lateFile))
    fs.unlinkSync(lateFile)
    await acknowledgeManualChanges({ reviewStore: service.reviewStore, reviewId: lateReview.id, exec: service.exec })

    const deliveredService = await deliverApprovedRepo(deliverArgs(service, service.repoKey))
    record('delivery-service.json', deliveredService.record)
    const serviceMerge = deliveredService.record.delivery
    const serviceParents = (await execFileAsync('git', ['-C', service.remote, 'rev-parse', serviceMerge.headAfter + '^1', serviceMerge.headAfter + '^2'], { env, maxBuffer: 64 * 1024 })).stdout.trim().split('\n')
    check('MS08', '按批准的精确候选合入 service 正式分支：远端 dev=合并提交，父节点=[登记基准, 精确候选]，回执 confirmed，mergeAuthorized 恒 false', 'merge proven by parents',
      {
        delivered: deliveredService.delivered, status: deliveredService.record.status,
        headBefore: serviceMerge.headBefore, headAfter: serviceMerge.headAfter, remoteDev: await git(service.remote, ['rev-parse', 'dev'], env),
        parents: serviceParents, candidate: serviceCandidate.headCommit, mergeAuthorized: deliveredService.record.mergeAuthorized,
        receipts: deliveredService.record.receipts.map(item => item.state + ':' + item.phase),
      },
      deliveredService.delivered === true && deliveredService.record.status === 'delivered'
      && serviceMerge.headBefore !== serviceMerge.headAfter && await git(service.remote, ['rev-parse', 'dev'], env) === serviceMerge.headAfter
      && serviceParents[0] === serviceMerge.headBefore && serviceParents[1] === serviceCandidate.headCommit
      && deliveredService.record.receipts.filter(item => item.state === 'confirmed' && item.phase === 'merge').length === 1
      && deliveredService.record.pendingWrite === null && deliveredService.record.mergeAuthorized === false)

    mark('round 5: 部分合入不关主单 — 摘要记录已交付与剩余范围')
    const partial = await settleMainIssue({ ...settleArgs, candidateStore: allCandidates })
    record('summary-partial.json', partial.summary)
    const summaryService = partial.summary.repos.find(item => item.repoKey === service.repoKey)
    const summaryOther = partial.summary.repos.find(item => item.repoKey === other.repoKey)
    check('MS09', '部分合入不关主单：settled=false、剩余=[other]、主单仍 open、零 close 写；摘要可追 PR/实际版本/重要变化/剩余风险', 'main open; summary traces facts',
      {
        settled: partial.settled, remaining: partial.remaining, mainState: issueState(60), closes: closeCalls().length, summaryStatus: partial.summary.status,
        service: { status: summaryService.status, pr: summaryService.pr, approvedVersion: summaryService.approvedVersion, deliveredVersion: summaryService.deliveredVersion, changes: summaryService.changes, risks: summaryService.risks },
        other: { status: summaryOther.status, deliveredVersion: summaryOther.deliveredVersion },
      },
      partial.settled === false && partial.remaining.length === 1 && partial.remaining[0] === other.repoKey && issueState(60) === 'open' && closeCalls().length === 3
      && partial.summary.status === 'partial'
      && summaryService.status === 'delivered' && summaryService.pr.number === serviceCandidate.pr.number
      && summaryService.approvedVersion === serviceCandidate.headCommit && summaryService.deliveredVersion === serviceMerge.headAfter
      && summaryService.changes.includes('module.js') && summaryService.changes.includes('feature62.js') && summaryService.risks.length > 0
      && summaryOther.status === 'awaiting-approval' && summaryOther.deliveredVersion === null)

    mark('round 5b: 收件箱交付授权只读投影 — 精确分仓版本，其他仓不串')
    const deliveryBefore = JSON.stringify({ deliveries: mainSettleStore.list(), candidates: allCandidates.list() })
    const inboxDelivery = buildDeliveryInbox({ spaces: [space], intakes: [mainIntake], candidates: allCandidates.list(), deliveries: mainSettleStore.list() })
    const inboxService = inboxDelivery.items.find(item => item.repoKey === service.repoKey)
    const inboxOther = inboxDelivery.items.find(item => item.repoKey === other.repoKey)
    const otherNow = other.candidateStore.list().at(-1)
    const deliveryAfter = JSON.stringify({ deliveries: mainSettleStore.list(), candidates: allCandidates.list() })
    record('inbox-delivery.json', inboxDelivery)
    check('MS09b', '收件箱交付授权：service 显示受审/批准/实际合入版本，other 显示自己的精确候选且不串 service；读取零写', 'exact per-repo versions; read-only',
      {
        service: { status: inboxService?.status, reviewed: inboxService?.reviewedVersion, approved: inboxService?.approvedVersion, delivered: inboxService?.deliveredVersion, canDeliver: inboxService?.canDeliver },
        other: { status: inboxOther?.status, reviewed: inboxOther?.reviewedVersion, approved: inboxOther?.approvedVersion, delivered: inboxOther?.deliveredVersion, canApprove: inboxOther?.canApprove, command: inboxOther?.approvalCommand },
        unchanged: deliveryBefore === deliveryAfter,
        merges: mergeCalls().length,
      },
      inboxService?.status === 'delivered' && inboxService.reviewedVersion === serviceCandidate.headCommit
      && inboxService.approvedVersion === serviceCandidate.headCommit && inboxService.deliveredVersion === serviceMerge.headAfter
      && inboxService.canDeliver === false
      && inboxOther?.status === 'awaiting-approval' && inboxOther.approvedVersion === null && inboxOther.deliveredVersion === null
      && inboxOther.reviewedVersion === otherNow.headCommit && inboxOther.canApprove === true
      && inboxOther.approvalCommand.endsWith(otherNow.headCommit) && !inboxOther.approvalCommand.includes(serviceCandidate.headCommit)
      && deliveryBefore === deliveryAfter && mergeCalls().length === 4)

    // Q63 显式同步：#71 的远端合入推进了远端迭代分支，把绑定工作区的本地迭代分支同步到登记头后再纳入新子单。
    async function syncIterationBranch(ctx) {
      const branch = ctx.iteration.branch
      await ctx.exec('git', ['-C', ctx.checkout, 'fetch', '--no-tags', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch], {})
      const tip = (await ctx.exec('git', ['-C', ctx.checkout, 'rev-parse', 'refs/remotes/origin/' + branch], {})).stdout.trim()
      await ctx.exec('git', ['-C', ctx.checkout, 'update-ref', 'refs/heads/' + branch, tip], {})
      return tip
    }
    await syncIterationBranch(other)

    mark('round 6: Q111 — other 仓候选变更：受影响审批必须重新核实')
    const approvedOtherO1 = await approveRepoDeliveryFromNative(approveArgs({
      agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#60', other.repoKey, otherCandidateO1.headCommit), 901)),
      mergeAdapter: other.mergeAdapter(), exec: other.exec,
    }))
    check('MS10', 'other 仓在 O1 获批：登记只覆盖 other（两仓各一张活跃登记）', 'other approved at O1',
      { status: approvedOtherO1.record.status, repoKey: approvedOtherO1.record.repoKey, candidate: approvedOtherO1.record.approval.candidateCommit, active: mainSettleStore.list().filter(item => item.status !== 'superseded').map(item => item.repoKey) },
      approvedOtherO1.record.status === 'approved' && approvedOtherO1.record.repoKey === other.repoKey
      && approvedOtherO1.record.approval.candidateCommit === otherCandidateO1.headCommit
      && mainSettleStore.list().filter(item => item.status !== 'superseded').length === 2)

    const i72 = await prepareIssue(other, {
      number: 72, title: '跨仓子单 72（候选生成后合入）', parentRef: mainRefService,
      changes: { 'feature72.js': 'export const feature72 = 72\n' },
    })
    i72.prRecord = (await deliverPr(other, i72)).record
    const m72 = await mergeIssue(other, i72)
    const s72 = await settleIssue(other, i72, m72.record.id)
    const otherRecheck = await assembleFinalCandidate(assembleArgs(other))
    const otherCandidateO2 = otherRecheck.record
    check('MS11', 'other 集成头推进后重入候选：同一 PR 号按实际影响更新固定候选（O1→O2），不创建第二张 PR', 'same PR, rechecked to O2',
      { s72: s72.settled, rechecked: otherRecheck.rechecked, samePr: otherCandidateO2.pr.number === otherCandidateO1.pr.number, o1: otherCandidateO1.headCommit.slice(0, 7), o2: otherCandidateO2.headCommit.slice(0, 7), live: liveHead(other).slice(0, 7), sources: otherCandidateO2.sources.map(s => s.issueKey) },
      s72.settled === true && otherRecheck.rechecked === true && otherCandidateO2.pr.number === otherCandidateO1.pr.number
      && otherCandidateO2.headCommit !== otherCandidateO1.headCommit && otherCandidateO2.headCommit === liveHead(other)
      && otherCandidateO2.sources.length === 2)

    const moved = await deliverApprovedRepo(deliverArgs(other, other.repoKey)).catch(error => error)
    const staleApprove = await counter({ agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#60', other.repoKey, otherCandidateO1.headCommit), 902)), mergeAdapter: other.mergeAdapter(), exec: other.exec })
    check('MS12', '候选变更重验受影响审批：O1 批准交付被拒（CANDIDATE_MOVED_SINCE_APPROVAL）零写；对旧版本 O1 的（新）批准也被拒（APPROVAL_CANDIDATE_MISMATCH）零登记', 'moved candidate refused, no smuggling',
      { moved: moved?.code, staleApprove: staleApprove?.code, otherDevMerges: mergeCalls().filter(call => call.repo === 'other' && call.base === 'dev').length, otherRecords: mainSettleStore.list().filter(item => item.repoKey === other.repoKey).length },
      moved?.code === 'CANDIDATE_MOVED_SINCE_APPROVAL' && staleApprove?.code === 'APPROVAL_CANDIDATE_MISMATCH'
      && mergeCalls().filter(call => call.repo === 'other' && call.base === 'dev').length === 0
      && mainSettleStore.list().filter(item => item.repoKey === other.repoKey).length === 1)

    const reApprovedOther = await approveRepoDeliveryFromNative(approveArgs({
      agent: nativeAgent(nativeEvents(approveText('github.com/acme-org/service#60', other.repoKey, otherCandidateO2.headCommit), 903)),
      mergeAdapter: other.mergeAdapter(), exec: other.exec,
    }))
    check('MS13', '对新版本 O2 重新取得明确批准：原子取代 O1 批准（旧批准留痕 superseded），仍不授予合入权限', 'superseded O1, approved O2',
      { superseded: reApprovedOther.superseded, candidate: reApprovedOther.record.approval.candidateCommit, o2: otherCandidateO2.headCommit, mergeAuthorized: reApprovedOther.record.mergeAuthorized, otherRecords: mainSettleStore.list().filter(item => item.repoKey === other.repoKey).map(item => item.status) },
      reApprovedOther.superseded === true && reApprovedOther.record.approval.candidateCommit === otherCandidateO2.headCommit
      && reApprovedOther.record.mergeAuthorized === false
      && mainSettleStore.list().filter(item => item.repoKey === other.repoKey).map(item => item.status).sort().join(',') === 'approved,superseded')

    const deliveredOther = await deliverApprovedRepo(deliverArgs(other, other.repoKey))
    record('delivery-other.json', deliveredOther.record)
    const otherMerge = deliveredOther.record.delivery
    const otherParents = (await execFileAsync('git', ['-C', other.remote, 'rev-parse', otherMerge.headAfter + '^1', otherMerge.headAfter + '^2'], { env, maxBuffer: 64 * 1024 })).stdout.trim().split('\n')
    check('MS14', 'other 按 O2 精确合入正式分支：父节点=[登记基准, O2]，回执 confirmed', 'other delivered at O2',
      { delivered: deliveredOther.delivered, remoteDev: await git(other.remote, ['rev-parse', 'dev'], env), headAfter: otherMerge.headAfter, parents: otherParents, candidate: otherCandidateO2.headCommit },
      deliveredOther.delivered === true && await git(other.remote, ['rev-parse', 'dev'], env) === otherMerge.headAfter
      && otherParents[0] === otherMerge.headBefore && otherParents[1] === otherCandidateO2.headCommit)

    mark('round 6b: 关单写结果未知（封条在、回执丢失）时远端暂见 OPEN 也不再写')
    const preSealSummary = mainSettleStore.getSummary({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 60 })
    const closesBeforeSeal = closeCalls().length
    const sealAt = new Date().toISOString()
    const mainTrustedNow = service.intakeStore.getTakeover({ repoKey: service.repoKey, number: 60 })
    mainSettleStore.saveSummary({ ...preSealSummary, closeSealAt: sealAt, mainCloseAttempt: null, closeWatermark: null, planFingerprint: planFingerprintOf(mainTrustedNow) })
    const sealedAttempt = await settleMainIssue({ ...settleArgs, candidateStore: allCandidates }).catch(error => error)
    const sealedSummary = mainSettleStore.getSummary({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 60 })
    check('MS14b', '未知关单封条：只读读到主单 OPEN 也不能证明未写入，拒绝重发（CLOSE_UNCONFIRMED）、零 close 写、封条与水位保留', 'zero resend, seal preserved',
      { code: sealedAttempt?.code ?? null, closes: closeCalls().length - closesBeforeSeal, mainState: issueState(60), sealPreserved: sealedSummary.closeSealAt === sealAt, attempt: sealedSummary.mainCloseAttempt, receipts: sealedSummary.receipts.length },
      sealedAttempt?.code === 'CLOSE_UNCONFIRMED' && closeCalls().length - closesBeforeSeal === 0 && issueState(60) === 'open'
        && sealedSummary.closeSealAt === sealAt && sealedSummary.mainCloseAttempt === null && sealedSummary.receipts.length > (preSealSummary.receipts ?? []).length)
    // 夹具复位：上一步没有发生任何真实写入，恢复封条前的摘要以继续成功路径。
    mainSettleStore.saveSummary(preSealSummary)

    mark('round 6c: 可信计划内的仓缺候选 → 主单保持开放并进入摘要（不是按候选行取范围）')
    const main90Ref = refFor(service.repoKey, service.owner, service.repo, 90)
    const child91 = refFor(other.repoKey, other.owner, other.repo, 91)
    const child92 = refFor(other.repoKey, other.owner, other.repo, 92)
    const root90 = planItem(main90Ref, 'root', '主单 90')
    const item91 = planItem(child91, 'child', '缺候选子单')
    const item92 = { ...planItem(child92, 'child', '已撤销子单'), cancelled: true }
    const plan90 = { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items: [root90, item91, item92], ignored: [], ignoredTotal: 0 }
    service.intakeStore.takeOverPlan({
      space, rootRef: main90Ref, rootIssue: issueFacts(main90Ref, '主单 90'), plan: plan90,
      included: [{ item: item91, ref: child91, issue: issueFacts(child91, '缺候选子单') }, { item: item92, ref: child92, issue: issueFacts(child92, '已撤销子单') }],
      sessionId: 'session-main-1', startRequested: true, claimMainSession: true,
    })
    const intake90 = service.intakeStore.getTakeover({ repoKey: service.repoKey, number: 90 })
    const closesBefore90 = closeCalls().length
    const missingResult = await settleMainIssue({ ...settleArgs, intake: intake90, candidateStore: allCandidates }).catch(error => error)
    const summary90 = mainSettleStore.getSummary({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 90 })
    check('MS14c', '计划仓无候选：主单不关、摘要列出缺候选仓（已撤销项不在范围）、零 close 写', 'missing candidate keeps main open',
      { settled: missingResult?.settled, remaining: missingResult?.remaining, reasons: missingResult?.remainingReasons, repos: summary90?.repos?.map(item => ({ repo: item.repoKey, status: item.status })), mainState: issueState(90), closes: closeCalls().length - closesBefore90 },
      missingResult?.settled === false && Array.isArray(missingResult?.remaining) && missingResult.remaining.length === 1 && missingResult.remaining[0] === other.repoKey
        && missingResult.remainingReasons?.[other.repoKey] === 'missing-candidate'
        && summary90?.repos?.length === 1 && summary90.repos[0].status === 'missing-candidate' && summary90.repos[0].pr === null
        && issueState(90) === 'open' && closeCalls().length - closesBefore90 === 0)

    mark('round 7: 全部核实可用 — 整体关主单（#42 归因边界）')
    const settled = await settleMainIssue({ ...settleArgs, candidateStore: allCandidates })
    record('summary-settled.json', settled.summary)
    const mainIssue = findIssue('service', 60)
    const closeEvent = mainIssue.events.filter(event => event.event === 'closed').at(-1)
    check('MS15', '两仓实际交付按真实目标全部复核通过后关主单：closed + 归因事件（演员=已核实账号，时间=本次回执）+ 摘要 settled + close 回执 confirmed', 'main closed with attribution',
      {
        settled: settled.settled, closed: settled.closed, remaining: settled.remaining, summaryStatus: settled.summary.status,
        mainClose: settled.summary.mainClose, attemptNumber: settled.summary.mainCloseAttempt?.number,
        mainState: issueState(60), closeEvent: closeEvent ? { id: closeEvent.id, actor: closeEvent.actor, at: closeEvent.at } : null,
        closesFor60: closeCalls().filter(call => call.repo === 'service' && call.number === 60).length,
        closeReceipts: settled.summary.receipts.filter(item => item.phase === 'close').map(item => item.state),
      },
      settled.settled === true && settled.closed === true && settled.remaining.length === 0 && settled.summary.status === 'settled'
      && issueState(60) === 'closed' && Boolean(closeEvent) && closeEvent.actor === 'alice'
      && settled.summary.mainCloseAttempt && settled.summary.mainCloseAttempt.number === 60
      && settled.summary.mainClose && settled.summary.mainClose.eventId === String(closeEvent.id)
      && closeCalls().filter(call => call.repo === 'service' && call.number === 60).length === 1
      && settled.summary.receipts.filter(item => item.phase === 'close' && item.state === 'confirmed').length === 1)

    const reSettle = await settleMainIssue({ ...settleArgs, candidateStore: allCandidates })
    check('MS16', '幂等重入：主单已 settled 时复用结果，零重发（close 仍只有一次）', 'idempotent re-settle',
      { reused: reSettle.reused, settled: reSettle.settled, closes: closeCalls().filter(call => call.repo === 'service' && call.number === 60).length },
      reSettle.reused === true && reSettle.settled === true && closeCalls().filter(call => call.repo === 'service' && call.number === 60).length === 1)

    mark('round 8: 受影响既有功能核对 + 边界')
    check('MS17', '交付核实完成也不授予发布权限：mainSettleGate 对 delivered 记录与空记录仍拒绝', 'gate refuses always',
      { deliveredGate: mainSettleGate(deliveredService.record), nullGate: mainSettleGate(null) },
      mainSettleGate(deliveredService.record).allowed === false && mainSettleGate(deliveredService.record).mergeAuthorized === false && mainSettleGate(null).mergeAuthorized === false)
    const checkoutAfter = {
      service: { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) },
      other: { head: await git(other.checkout, ['rev-parse', 'HEAD'], env), status: await git(other.checkout, ['status', '--porcelain=v1'], env) },
    }
    check('MS18', '既有行为不受影响：两个绑定主检出 HEAD/工作区状态逐字节不变；#41/#42 登记链完好；子单保持关闭', 'checkouts untouched; integration chain intact',
      {
        serviceUntouched: checkoutAfter.service.head === checkoutBefore.service.head && checkoutAfter.service.status === checkoutBefore.service.status,
        otherUntouched: checkoutAfter.other.head === checkoutBefore.other.head && checkoutAfter.other.status === checkoutBefore.other.status,
        mergesIntact: [service, other].every(ctx => ctx.mergeStore.list().length > 0 && ctx.mergeStore.list().every(item => item.status === 'merged')),
        settlesIntact: [service, other].every(ctx => ctx.settleStore.list().every(item => item.status === 'closed')),
        childStates: { 61: issueState(61), 62: issueState(62), 71: issueState(71, 'other'), 72: issueState(72, 'other') },
      },
      checkoutAfter.service.head === checkoutBefore.service.head && checkoutAfter.service.status === checkoutBefore.service.status
      && checkoutAfter.other.head === checkoutBefore.other.head && checkoutAfter.other.status === checkoutBefore.other.status
      && [service, other].every(ctx => ctx.mergeStore.list().length > 0 && ctx.mergeStore.list().every(item => item.status === 'merged'))
      && [service, other].every(ctx => ctx.settleStore.list().every(item => item.status === 'closed'))
      && issueState(61) === 'closed' && issueState(62) === 'closed' && issueState(71, 'other') === 'closed' && issueState(72, 'other') === 'closed')
    const remoteRefsService = (await git(service.remote, ['for-each-ref', '--format=%(refname)'], env)).split('\n')
    const remoteRefsOther = (await git(other.remote, ['for-each-ref', '--format=%(refname)'], env)).split('\n')
    check('MS19', '远端零越权写入：远端引用只有产品/开发/迭代/递交/执行分支；merge=6（4 执行+2 最终）、create=6、issue-close=5（4 子单+1 主单）恰好', 'remote refs limited; write calls exact',
      {
        serviceRefs: remoteRefsService, otherRefs: remoteRefsOther,
        merges: mergeCalls().map(call => call.repo + ':' + call.number + '->' + call.base),
        creates: ghLog().filter(call => call.api === 'create').length,
        closes: closeCalls().map(call => call.repo + '#' + call.number),
      },
      remoteRefsService.every(ref => ['refs/heads/main', 'refs/heads/dev', 'refs/heads/' + service.iteration.branch, 'refs/heads/' + service.iteration.branch + '-final', 'refs/heads/issue/61-61', 'refs/heads/issue/62-62'].includes(ref))
      && remoteRefsOther.every(ref => ['refs/heads/main', 'refs/heads/dev', 'refs/heads/' + other.iteration.branch, 'refs/heads/' + other.iteration.branch + '-final', 'refs/heads/issue/71-71', 'refs/heads/issue/72-72'].includes(ref))
      && mergeCalls().length === 6 && ghLog().filter(call => call.api === 'create').length === 6 && closeCalls().length === 5)

    record('fixture-inputs.json', { space, mainRef: 'github.com/acme-org/service#60', candidates: { service: serviceCandidate, otherO1: otherCandidateO1, otherO2: otherCandidateO2 }, approvals: mainSettleStore.list(), format: REPO_DELIVERY_FORMAT_TEXT })
    record('gh-calls.json', ghLog())
    record('issue-states.json', issueDoc())
    record('final-settle-store.json', { deliveries: mainSettleStore.list(), summary: mainSettleStore.getSummary({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 60 }) })

    const evidence = {
      runId, generatedAt: new Date().toISOString(),
      repo: 'Ghost-Hive', issue: 'Ghost-Hive#47', task: 'T38', round: 'r1-per-repo-approval-and-main-settle',
      space: { id: space.id, coordinationRepo: service.repoKey, businessRepos: [other.repoKey] },
      main: { ref: 'github.com/acme-org/service#60', state: issueState(60) },
      candidates: {
        service: { pr: serviceCandidate.pr, headCommit: serviceCandidate.headCommit, mergeCommit: serviceMerge.headAfter },
        other: { pr: otherCandidateO2.pr, o1: otherCandidateO1.headCommit, o2: otherCandidateO2.headCommit, mergeCommit: otherMerge.headAfter },
      },
      deliveries: mainSettleStore.list(),
      summary: mainSettleStore.getSummary({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 60 }),
      ghCalls: ghLog(), checks,
    }
    record('evidence.json', evidence)

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const kept = fs.existsSync(temp)
    check('MS20', '临时工作区与环境回收', 'temp directory removed', { temp, kept, cleaned: !kept }, !kept)
    const failed = checks.filter(item => !item.pass)
    const summary = { runId, at: new Date().toISOString(), node: process.version, command: 'node scripts/run-main-settle-check.mjs', exitCode, checks, summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length } }
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(summary, null, 2) + '\n')
    process.stdout.write('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed, exit ' + exitCode + '\n')
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
