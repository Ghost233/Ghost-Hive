import { resumeManagement } from '../resume-management.mjs'
import { openMainSettleStore } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { seedDeliveryRecords } from '../fixtures/seed-delivery-records.mjs'
import { execFile, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openIntegrationMergeStore } from '../../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntegrationSettleStore } from '../../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { openFinalCandidateStore } from '../../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { createExecutionPr } from '../../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { settleIntegrationMerge } from '../../plugin/dsh-ghost-hive/lib/integration-settle.js'
import { createGhIntegrationSettleAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { assembleFinalCandidate } from '../../plugin/dsh-ghost-hive/lib/final-candidate.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES || '/Applications/Ghost DSH Station.app/Contents/Resources'
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

export const MANAGER_SESSION = 'manager-session-1'
export const OWNER_ALPHA = 'owner-alpha-1'
export const OWNER_BETA = 'owner-beta-1'
export const OWNER_GAMMA = 'owner-gamma-1'
export const OWNER_NAMES = { alpha: OWNER_ALPHA, beta: OWNER_BETA, gamma: OWNER_GAMMA }

let symlinkRefCount = 0
let processExitHookInstalled = false
function ensurePluginSymlink() {
  // #215 independent fixture: host peers are resolved by --import host-resolver-hook.mjs; never create node_modules symlinks.
  return () => {}
}

async function git(cwd, args, env) {
  return (await execFileAsync('git', ['-C', cwd, ...args], { env, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
}

function localRemoteExec(localRemote, fakeUrl, env) {
  return async (file, args, options) => {
    const rewritten = file === 'git' ? args.map(arg => (arg === fakeUrl ? localRemote : arg)) : args
    if (file === 'git' && rewritten.includes('ls-remote')) {
      const remoteIndex = rewritten.indexOf('ls-remote') + 1
      if (rewritten[remoteIndex] === 'origin') rewritten[remoteIndex] = localRemote
      if (rewritten[remoteIndex] !== localRemote) throw new Error('Fixture refuses nonlocal ls-remote: ' + rewritten.join(' '))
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

function writeIsolatedBinaries(binDir, bareMap, checkoutMap, prFaultFile = null) {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const urlMap = {}
  const roots = []
  for (const [fullName, bare] of Object.entries(bareMap)) {
    urlMap['https://github.com/' + fullName + '.git'] = bare
    urlMap['https://github.com/' + fullName] = bare
    const short = fullName.split('/')[1]
    if (checkoutMap[short]) roots.push({ root: checkoutMap[short], bare })
  }
  const gitSource = [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process')",
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    'const urlMap = ' + JSON.stringify(urlMap) + ';',
    'const roots = ' + JSON.stringify(roots) + ';',
    'const args = process.argv.slice(2)',
    'const cwdIdx = args.indexOf("-C")',
    'const cwd = cwdIdx >= 0 ? path.resolve(args[cwdIdx + 1]) : process.cwd()',
    'const isRemote = args.includes("remote")',
    'const fetchIdx = args.includes("fetch") ? args.indexOf("fetch") : (args.includes("push") ? args.indexOf("push") : args.indexOf("ls-remote"))',
    'const hit = roots.find(r => cwd === r.root || cwd.startsWith(r.root + path.sep))',
    'const mapped = args.map((arg, index) => {',
    '  if (urlMap[arg] && !isRemote) return urlMap[arg]',
    '  if (arg === "origin" && !isRemote && fetchIdx >= 0 && hit) return hit.bare',
    '  return arg',
    '})',
    'if (!isRemote && mapped.some(a => a.startsWith("https://") || a.startsWith("http://") || a.startsWith("ssh://") || a.startsWith("git@"))) {',
    '  fs.appendFileSync(' + JSON.stringify(path.join(binDir, 'network-refusals.jsonl')) + ', JSON.stringify({ cwd, args: mapped }) + "\\n")',
    "  process.stderr.write('fixture offline guard: refusing nonlocal network URL\\n')",
    '  process.exit(99)',
    '}',
    'const r = spawnSync(' + JSON.stringify(realGit) + ', mapped, { stdio: "inherit", env: process.env })',
    'process.exit(r.status === null ? 1 : r.status)',
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(binDir, 'git'), gitSource, { mode: 0o700 })
  const loopbackSrc = fs.readFileSync(path.join(REPO, 'scripts/fixtures/gh-protected-merge-loopback.mjs'), 'utf8')
    .replace("if (mode === 'protection-404' || protectBranch === 'main' || protectBranch === 'dev')", "if (mode === 'protection-404' || protectBranch === 'main')")
  fs.writeFileSync(path.join(binDir, 'gh-loopback.mjs'), loopbackSrc, { mode: 0o700 })
  const ghSource = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs")',
    'const bareMap = ' + JSON.stringify(bareMap) + ';',
    'const args = process.argv.slice(2)',
    'if (args[0] === "issue" && args[1] === "view") {',
    '  const num = Number(args[2]); const ri = args.indexOf("--repo"); const repoArg = ri >= 0 ? String(args[ri + 1] || "").split("/").pop() : ""',
    '  const doc = JSON.parse(fs.readFileSync(process.env.HIVE_FAKE_GH_ISSUE_STORE, "utf8"))',
    '  const iss = doc.issues.find(i => i.repo === repoArg && i.number === num)',
    '  if (!iss) { process.stderr.write("gh: Not Found\\n"); process.exit(1) }',
    '  const now = new Date().toISOString()',
    '  process.stdout.write(JSON.stringify({ number: iss.number, title: iss.title, body: "完成后需要正式合入，不要求发布或部署。", state: String(iss.state || "open").toUpperCase(), stateReason: null, labels: [], url: "https://github.com/acme-org/" + repoArg + "/issues/" + num, author: { login: "alice" }, createdAt: now, updatedAt: now, closedAt: iss.closedAt || null, subIssues: [], parent: null, blockedBy: [], closedByPullRequestsReferences: [] }))',
    '  process.exit(0)',
    '}',
    'const pathArg = args.find(a => a.startsWith("repos/")) || ""',
    'const seg = pathArg.split("/")',
    'if (pathArg.endsWith("/events") && !args.includes("--method")) process.argv.splice(3, 0, "--method", "GET")',
    'if (bareMap[seg[1] + "/" + seg[2]]) process.env.HIVE_FAKE_GH_BARE = bareMap[seg[1] + "/" + seg[2]]',
    'if (' + JSON.stringify(prFaultFile) + ' && /^repos\\/[^/]+\\/[^/]+\\/pulls$/.test(pathArg)) {',
    '  const fp = ' + JSON.stringify(prFaultFile) + ';',
    '  const fault = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf8")) : {};',
    '  const mIdx = args.indexOf("--method"); const httpMethod = mIdx >= 0 ? args[mIdx + 1] : (args.includes("--input") ? "POST" : "GET");',
    '  if (httpMethod === "POST" && fault.dropRepairCreateReply) {',
    '    const inIdx = args.indexOf("--input"); const payload = JSON.parse(fs.readFileSync(args[inIdx + 1], "utf8"));',
    '    if (String(payload.head || "").includes("-repair-")) {',
    '      const { spawnSync } = require("node:child_process");',
    '      const child = spawnSync(process.execPath, [' + JSON.stringify(path.join(binDir, 'gh-loopback.mjs')) + ', ...args], { env: process.env, encoding: "utf8" });',
    '      if (child.status !== 0) { process.stderr.write(String(child.stderr || "")); process.exit(child.status || 1); }',
    '      const prev = Number(fs.existsSync(fp + ".dropCount") ? fs.readFileSync(fp + ".dropCount", "utf8") : "0") + 1; fs.writeFileSync(fp + ".dropCount", String(prev));',
    '      process.stderr.write("simulated lost repair PR create receipt after landing\\n"); process.exit(124);',
    '    }',
    '  }',
    '  if (httpMethod === "GET" && fault.hideRepairPrList) {',
    '    process.stdout.write(JSON.stringify([[]])); process.exit(0);',
    '  }',
    '}',
    'import(' + JSON.stringify(pathToFileURL(path.join(binDir, 'gh-loopback.mjs')).href) + ')',
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(binDir, 'gh'), ghSource, { mode: 0o700 })
}

function refFor(repoKey, owner, repo, number) {
  return { repoKey, host: 'github.com', owner, repo, number, key: repoKey + '#' + number, url: 'https://github.com/' + owner + '/' + repo + '/issues/' + number }
}
function issueFacts(ref, title) {
  return { url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: '完成后需要正式合入，不要求发布或部署。', bodyTruncated: false, updatedAt: new Date().toISOString() }
}
function planItem(ref, role, title) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    relation: role, title, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true,
    readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null,
  }
}
function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
}

async function seedRepository({ temp, env, name, owner, repo, seedFiles }) {
  const remote = path.join(temp, name + '.git')
  const seed = path.join(temp, name + '-seed')
  const checkout = path.join(temp, name + '-checkout')
  await execFileAsync('git', ['init', '--bare', remote], { env })
  await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env })
  fs.mkdirSync(seed, { recursive: true })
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
  for (const [file, content] of Object.entries(seedFiles)) fs.writeFileSync(path.join(seed, file), content)
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'dev base'], env)
  await git(seed, ['push', 'origin', 'dev'], env)
  await execFileAsync('git', ['clone', remote, checkout], { env })
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + owner + '/' + repo + '.git'], env)
  return { remote, seed, checkout: fs.realpathSync(checkout) }
}

/**
 * Build an isolated multi-repository multi-repo space with real bare remotes, worktrees, reviews,
 * execution PRs merged+settled into iteration branches, and prepared final candidates per repo.
 * Coordination repo 'service' hosts main #60 and is ownerless (manager session drives it).
 */
export async function buildPostDeliveryRepairScene(options = {}) {
  fs.mkdirSync(options.temp, { recursive: true, mode: 0o700 })
  const temp = fs.realpathSync(options.temp)
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ownerName = options.ownerName ?? 'acme-org'
  const businessNames = options.businessNames ?? ['alpha', 'beta']
  const allNames = ['service', ...businessNames]
  const bareMap = Object.fromEntries(allNames.map(name => [ownerName + '/' + name, path.join(temp, name + '.git')]))
  const checkoutMap = Object.fromEntries(allNames.map(name => [name, path.join(temp, name + '-checkout')]))
  const prFaultFile = path.join(temp, 'gh-fault-215.json')
  const binaries = writeIsolatedBinaries(binDir, bareMap, checkoutMap, prFaultFile)
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  const issueStorePath = path.join(temp, 'issues.json')
  const issues = [{ repo: 'service', number: 60, title: '跨仓主单 60', state: 'open', closedAt: null, events: [] }]
  const childNumberOf = { service: 61, alpha: 71, beta: 81, gamma: 91 }
  for (const name of businessNames) issues.push({ repo: name, number: childNumberOf[name], title: name + ' 子单', state: 'open', closedAt: null, events: [] })
  fs.writeFileSync(issueStorePath, JSON.stringify({ nextEventId: 1, issues }, null, 2))

  const originalEnv = { ...process.env }
  Object.assign(process.env, {
    HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    PATH: binDir + ':' + (originalEnv.PATH || '/usr/bin:/bin'),
    HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: path.join(temp, 'fake-gh-store.json'),
    HIVE_FAKE_GH_ISSUE_STORE: issueStorePath,
  })

  const env = process.env
  const repos = {}
  for (const name of allNames) {
    const seeded = await seedRepository({ temp, env, name, owner: ownerName, repo: name, seedFiles: { 'feature.txt': name + '-base\n' } })
    repos[name] = {
      name, owner: ownerName, repo: name, repoKey: 'github.com/' + ownerName + '/' + name,
      workspaceId: 'ws-' + name, childNumber: childNumberOf[name],
      ...seeded, fakeUrl: 'https://github.com/' + ownerName + '/' + name + '.git',
      exec: localRemoteExec(seeded.remote, 'https://github.com/' + ownerName + '/' + name + '.git', env),
    }
  }

  const spacesFile = path.join(stateDir, 'spaces.json')
  const hive = openHiveStore(spacesFile)
  const created = hive.createSpace({ name: 'Alpha 多仓交付空间', multiRepoMode: true })
  const spaceId = created.id
  const repoFactsOf = r => ({
    gitRoot: r.checkout, repoName: r.name,
    remote: { name: 'origin', url: r.fakeUrl, host: 'github.com', owner: r.owner, repo: r.repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
  })
  hive.enableMultiRepo({ spaceId, workspace: { id: repos.service.workspaceId, title: 'service', path: repos.service.checkout }, repoFacts: repoFactsOf(repos.service) })
  for (const name of businessNames) {
    const r = repos[name]
    hive.bindWorkspace({ spaceId, workspace: { id: r.workspaceId, title: name, path: r.checkout }, repoFacts: repoFactsOf(r) })
  }
  hive.setManagerSession({ spaceId, sessionId: MANAGER_SESSION })
  for (const name of businessNames) {
    if (OWNER_NAMES[name]) hive.setOwnerSession({ spaceId, sessionId: OWNER_NAMES[name], workspaceId: repos[name].workspaceId })
  }
  let space = hive.getSpace(spaceId)

  const rootRef = refFor(repos.service.repoKey, ownerName, 'service', 60)
  const rootItem = planItem(rootRef, 'root', '跨仓主单 60')
  const childItems = businessNames.map(name => planItem(refFor(repos[name].repoKey, ownerName, name, repos[name].childNumber), 'child', name + ' 子单'))
  const plan = { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items: [rootItem, ...childItems], ignored: [], ignoredTotal: 0 }
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOverPlan({
    space, rootRef, rootIssue: issueFacts(rootRef, '跨仓主单 60'), plan,
    included: childItems.map(item => {
      const name = businessNames.find(n => repos[n].repoKey === item.repoKey)
      return { item, ref: refFor(item.repoKey, ownerName, name, item.number), issue: issueFacts(refFor(item.repoKey, ownerName, name, item.number), item.title) }
    }),
    sessionId: MANAGER_SESSION, startRequested: true, model: null, claimMainSession: true,
  })
  for (const name of businessNames) {
    const r = repos[name]
    const ref = refFor(r.repoKey, ownerName, name, r.childNumber)
    intakeStore.takeOver({ space, ref, sessionId: MANAGER_SESSION, startRequested: true, issue: issueFacts(ref, name + ' 子单') })
  }

  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
  const mergeStore = openIntegrationMergeStore(path.join(stateDir, 'integration-merges.json'))
  const settleStore = openIntegrationSettleStore(path.join(stateDir, 'integration-settles.json'))
  const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
  const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const jointSource = openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })

  let noJointDeclared = false
  for (const name of businessNames) {
    const r = repos[name]
    const number = r.childNumber
    const intake = intakeStore.getTakeover({ repoKey: r.repoKey, number })
    const slot = { slotId: 'slot-' + name + '-' + number, status: 'granted', spaceId, issueKey: r.repoKey + '#' + number }
    const ensured = await ensureIterationBranch({ space, intake, store: iterationStore, exec: r.exec, env })
    r.iteration = ensured.record
    await r.exec('git', ['-C', r.checkout, 'push', r.remote, 'refs/heads/' + ensured.record.branch + ':refs/heads/' + ensured.record.branch], {})
    const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, iterationStore, exec: r.exec, env })
    const worktreePath = prepared.record.path
    r.worktreePath = worktreePath
    const featureRel = 'feature-' + name + '.js'
    fs.writeFileSync(path.join(worktreePath, featureRel), 'export const value = "' + name + '-v1"\n')
    r.featureRel = featureRel
    await r.exec('git', ['-C', worktreePath, 'add', '.'], {})
    await r.exec('git', ['-C', worktreePath, 'commit', '-m', 'feat: ' + name + ' child'], {})
    const childCommit = (await r.exec('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {})).stdout.trim()
    const acquired = executionStore.acquireSeat({ space, intake, slot })
    const executorSessionId = 'session-executor-' + name
    executionStore.update(acquired.record.id, next => {
      next.worktreePath = worktreePath; next.branch = prepared.record.branch; next.baseCommit = prepared.record.baseCommit; next.status = 'settled'
      next.sessionId = executorSessionId; next.originalSessionId = executorSessionId
      next.sessions = [{ sessionId: executorSessionId, openedAt: '2026-12-26T00:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:00:00.000Z', workspaceId: 'ws-worktree-' + name }]
    })
    const review = reviewStore.start({ space, intake, executionId: acquired.record.id, executorSessionId: 'session-executor-' + name, worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit, requirements: { source: intake.url, title: intake.title, body: '实现 ' + name + ' 子单。' }, reviewer: { sessionId: 'session-reviewer-' + name, agentId: 'reviewer', model: null }, candidateCommit: childCommit })
    reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer-' + name, axes: completedAxes(), findings: [], skills: [], changedFiles: [featureRel], tests: [{ command: 'npm test', exitCode: 0, summary: 'unit pass', native: { sessionId: 'session-executor-' + name, seq: number, head: childCommit, cwd: worktreePath } }] })
    const prAdapter = createGhExecutionPrAdapter({ exec: execFileAsync, env, pushUrl: r.remote, pushTimeoutMs: 30_000 })
    const mergeAdapter = createGhIntegrationMergeAdapter({ exec: execFileAsync, env, pushUrl: r.remote })
    const settleAdapter = createGhIntegrationSettleAdapter({ exec: execFileAsync, env, pushUrl: r.remote })
    const prResult = await createExecutionPr({ space, intake, executionStore, reviewStore, iterationStore, prStore, prAdapter, exec: r.exec, env })
    if (prResult.record.status !== 'created') throw new Error('fixture execution PR failed: ' + JSON.stringify(prResult.record.lastError ?? prResult.record.status))
    const mergeResult = await mergeExecutionPr({ space, intake, executionStore, reviewStore, iterationStore, prStore, mergeStore, mergeAdapter, exec: r.exec, env })
    const settleResult = await settleIntegrationMerge({ space, intake, intakeStore, iterationStore, mergeStore, settleStore, settleAdapter, mergeRecordId: mergeResult.record.id, exec: r.exec, env })
    if (!settleResult.settled) throw new Error('fixture child settle failed for ' + name + ': ' + JSON.stringify(settleResult))
    executionStore.releaseSeat(acquired.record.id, { reason: 'fixture: initial child execution settled', evidence: { mergeId: mergeResult.record.id } })
    const mainIntake = intakeStore.getTakeover({ repoKey: repos.service.repoKey, number: 60 })
    if (!noJointDeclared && options.declareNoJoint !== false) { jointSource.declareNoJoint({ spaceId: space.id, mainKey: mainIntake.repoKey, mainNumber: 60, reason: '默认无跨仓前置联验场景（后续登记协议时协议生效）' }); noJointDeclared = true }
    const cand = await assembleFinalCandidate({ space, intake: mainIntake, repoKey: r.repoKey, intakeStore, iterationStore, mergeStore, reviewStore, executionStore, prStore, settleStore, candidateStore, prAdapter, exec: r.exec, env, jointSource })
    if (cand.record.status !== 'prepared' || cand.record.complete !== true || (cand.record.gaps ?? []).length > 0) throw new Error('fixture candidate not prepared: ' + name + ' ' + JSON.stringify(cand.record))
    r.candidate = cand.record
    r.childCommit = childCommit
  }

  const checkoutBefore = Object.fromEntries(allNames.map(name => [name, null]))
  const releaseSymlink = ensurePluginSymlink()
  const { apply } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href)
  const captured = []
  const commands = new Map()
  const noop = () => {}
  const sceneState = { managerState: { running: false }, modelDecision: 'allow', modelReason: 'model approve', beforeModelReply: null, revokedSessions: new Set() }
  const sessionsFor = name => (name === 'service' ? [sceneState.managerId ?? MANAGER_SESSION] : (OWNER_NAMES[name] ? [OWNER_NAMES[name]] : [])).filter(id => !sceneState.revokedSessions.has(id))
  const runtimeWorkspaces = new Map()
  const workspaceObjects = () => {
    const out = []
    for (const name of allNames) out.push({ id: repos[name].workspaceId, title: name, path: repos[name].checkout, sessionIds: sessionsFor(name) })
    for (const ws of runtimeWorkspaces.values()) out.push(ws)
    return out
  }
  const workspaceRegistry = {
    get: id => {
      const found = workspaceObjects().find(item => item.id === id)
      if (!found) return null
      const base = { id: found.id, title: found.title, path: found.path, sessionIds: [...found.sessionIds] }
      const live = runtimeWorkspaces.get(id) ?? found
      return { ...base, async attachSession(sessionId) { if (!live.sessionIds.includes(sessionId)) live.sessionIds.push(sessionId) } }
    },
    list: () => workspaceObjects().map(item => ({ id: item.id, title: item.title, path: item.path, sessionIds: [...item.sessionIds] })),
    async create(pathValue, title) {
      const id = 'ws-runtime-' + (runtimeWorkspaces.size + 1)
      const ws = { id, title: title ?? 'runtime', path: pathValue, sessionIds: [] }
      runtimeWorkspaces.set(id, ws)
      return workspaceRegistry.get(id)
    },
  }
  for (const name of businessNames) runtimeWorkspaces.set('ws-worktree-' + name, { id: 'ws-worktree-' + name, title: 'worktree-' + name, path: repos[name].worktreePath, sessionIds: ['session-executor-' + name] })
  const nativeSessions = new Map()
  const nativePrompts = []
  let nativeSeq = 0
  let nativeCreated = 0
  const ensureNativeSession = (sessionId, cwd, options = {}) => {
    if (!nativeSessions.has(sessionId)) nativeSessions.set(sessionId, { sessionId, cwd, running: options.running === true, agentAvailable: options.agentAvailable !== false, parentSessionId: options.parentSessionId ?? null, blank: options.blank === true, origin: options.origin ?? 'user', events: [] })
    return nativeSessions.get(sessionId)
  }
  const appendNativeEvent = (sessionId, event) => {
    const session = nativeSessions.get(sessionId)
    if (!session) throw new Error('native session missing: ' + sessionId)
    const seq = ++nativeSeq
    session.events.push({ seq, time: new Date().toISOString(), ...event })
    return seq
  }
  ensureNativeSession(MANAGER_SESSION, repos.service.checkout, { origin: 'manager' })
  for (const name of businessNames) {
    const r = repos[name]
    if (OWNER_NAMES[name]) ensureNativeSession(OWNER_NAMES[name], r.checkout, { origin: 'owner' })
    ensureNativeSession('session-executor-' + name, r.worktreePath, { origin: 'hive-executor' })
    ensureNativeSession('session-reviewer-' + name, r.checkout, { origin: 'reviewer' })
  }
  const nativeNotFound = sessionId => Object.assign(new Error('session/not-found: ' + sessionId), { code: 'session/not-found', name: 'ApiSessionNotFound' })
  const sessionController = {
    async state({ sessionId }) {
      const session = nativeSessions.get(sessionId)
      if (!session) throw nativeNotFound(sessionId)
      if (sessionId === MANAGER_SESSION) return { sessionId, ...sceneState.managerState, active: true, queue: [], pendingInput: [] }
      return { sessionId, running: session.running, active: true, queue: [], pendingInput: [] }
    },
    async list() {
      return { items: [...nativeSessions.values()].map(session => ({ sessionId: session.sessionId, parentSessionId: session.parentSessionId, running: session.running, agentAvailable: session.agentAvailable, cwd: session.cwd, blank: session.blank, origin: session.origin })) }
    },
    async events({ address }) {
      const session = nativeSessions.get(address?.sessionId)
      if (!session) throw nativeNotFound(address?.sessionId)
      return { records: session.events.map(event => ({ type: 'event', event: structuredClone(event) })), hasMore: false }
    },
    async prompt(args = {}) {
      const session = nativeSessions.get(args.sessionId)
      if (!session) return { accepted: false, requestId: args.requestId, reason: 'session/not-found' }
      const text = (Array.isArray(args.content) ? args.content : []).map(part => part?.text ?? '').join('\n')
      const seq = appendNativeEvent(args.sessionId, { type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: args.requestId }, content: structuredClone(args.content ?? []) } })
      nativePrompts.push({ requestId: args.requestId, sessionId: args.sessionId, text, seq, mode: args.mode ?? 'queue', at: new Date().toISOString() })
      return { accepted: true, requestId: args.requestId }
    },
    async create({ workspaceId }) {
      const ws = workspaceRegistry.get(workspaceId)
      const sessionId = 'native-created-' + (++nativeCreated)
      ensureNativeSession(sessionId, ws?.path ?? repos.service.checkout, { origin: 'hive-executor' })
      if (ws) ws.attachSession(sessionId)
      return { sessionId }
    },
    async resolveAgent(sessionId) {
      return { sessionId, agent: { model: { select() {} } } }
    },
  }
  const native = {
    sessions: nativeSessions, prompts: nativePrompts, ensureSession: ensureNativeSession, appendEvent: appendNativeEvent,
    setRunning: (sessionId, running) => { const s = nativeSessions.get(sessionId); if (s) s.running = running },
    recordTestRun: ({ repoName, command, exitCode, head, rootCallId = 'call-test-' + Math.random().toString(36).slice(2), callId = rootCallId }) => {
      const r = repos[repoName]
      const currentStore = getHostEntry('dsh-ghost-hive')?.executionStore ?? openExecutionStore(path.join(stateDir, 'executions.json'))
      const exec = currentStore.getByIssue(r.repoKey, r.childNumber)
      const sessionId = exec.sessionId
      const callSeq = appendNativeEvent(sessionId, { type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'run_code' } })
      const resultSeq = appendNativeEvent(sessionId, { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: callId, isError: false } } })
      currentStore.recordTestRun({ executionId: exec.id, spaceId, sessionId, rootCallId, callSeq, commandDigest: crypto.createHash('sha256').update(command.trim()).digest('hex'), cwd: exec.worktreePath, head, branch: exec.branch, exitCode })
      return { sessionId, callSeq, seq: resultSeq }
    },
    workspaceRegistry,
  }
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions: { get: () => undefined }, agents: { get: () => undefined },
    permissionPresets: {}, jobs: {}, subagents: {},
    llm: {
      listProviders: () => [{ id: 'test-provider', name: 'Test Provider' }],
      listModels: async () => [{ provider: 'test-provider', id: 'test-model', name: 'Test Model' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
      stream: (input) => {
        const prompt = String(input?.messages?.[0]?.content?.[0]?.text ?? '')
        let decision = sceneState.modelDecision
        if (typeof decision === 'function') decision = decision(prompt)
        else if (decision && typeof decision === 'object') {
          const hit = Object.entries(decision).find(([key]) => prompt.includes(key))
          decision = hit ? hit[1] : 'deny'
        }
        const payload = JSON.stringify({ decision, reason: sceneState.modelReason })
        return { [Symbol.asyncIterator]: async function* () {
          if (typeof sceneState.beforeModelReply === 'function') await sceneState.beforeModelReply({ prompt })
          yield { type: 'text-delta', text: payload }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } }
      },
    },
    commands: { register: def => commands.set(def.name, def) }, userQuestions: {},
  }
  const disposers = []
  const effect = fn => {
    if (typeof fn !== 'function') return
    const out = fn()
    if (typeof out === 'function') disposers.push(out)
    else if (out && typeof out.then === 'function') out.then(cleanup => { if (typeof cleanup === 'function') disposers.push(cleanup) }).catch(() => {})
  }
  const ctx = { workspaceRegistry, sessionController, get: name => stubs[name], on: noop, emit: noop, effect, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
  const refreshPlan = mutator => {
    const rootRef = refFor(repos.service.repoKey, ownerName, 'service', 60)
    const rootTakeover = intakeStore.getTakeover({ repoKey: repos.service.repoKey, number: 60 })
    const planNow = structuredClone(rootTakeover.plan)
    mutator(planNow, rootTakeover)
    return intakeStore.refreshPlan({ ref: rootRef, sessionId: MANAGER_SESSION, plan: planNow, summary: { recheck: 'owner-delivery fixture plan refresh' } })
  }
  seedDeliveryRecords(stateDir, space, childItems)
  await options.beforeApply?.({ space, repos, jointSource, candidateStore, mainSettleStore, intakeStore, policyViaFile: null, refreshPlan })
  apply(ctx, { stateDir, startAuthorizationModel: { provider: 'test-provider', model: 'test-merge-model' }, ...(options.capacity !== undefined ? { capacity: options.capacity } : {}), ...(options.applyConfig ?? {}) })
  const tool = name => { const found = captured.find(item => item.name === name); if (!found) throw new Error('missing tool ' + name); return found }
  await resumeManagement(tool('hive_lifecycle'), MANAGER_SESSION, repos.service.checkout)
  const cwdForSession = sessionId => {
    if (sessionId === OWNER_ALPHA && repos.alpha) return repos.alpha.checkout
    if (sessionId === OWNER_BETA && repos.beta) return repos.beta.checkout
    if (repos[Object.keys(repos).find(k => OWNER_NAMES[k] === sessionId)]?.checkout) return repos[Object.keys(repos).find(k => OWNER_NAMES[k] === sessionId)].checkout
    return repos.service.checkout
  }
  const execAs = sessionId => ({ agent: { id: sessionId, session: { id: sessionId, header: { cwd: cwdForSession(sessionId) } } }, signal: new AbortController().signal })
  for (const name of allNames) {
    const r = repos[name]
    r.checkoutHead = await git(r.checkout, ['rev-parse', 'HEAD'], env)
    r.checkoutStatus = await git(r.checkout, ['status', '--porcelain=v1'], env)
    r.devHeadBefore = await git(r.remote, ['rev-parse', 'refs/heads/dev'], env)
  }

  const ghLog = () => (fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
  const mergeCallsFor = repoName => {
    const fresh = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
    const numbers = new Set(fresh.list().filter(item => item.repoKey === repos[repoName].repoKey).flatMap(item => (item.receipts ?? []).map(receipt => receipt.prNumber)).filter(Number.isSafeInteger))
    if (Number.isSafeInteger(repos[repoName].candidate?.pr?.number)) numbers.add(repos[repoName].candidate.pr.number)
    return ghLog().filter(entry => entry.api === 'merge' && entry.base === 'dev' && numbers.has(entry.number))
  }
  const issueDoc = () => JSON.parse(fs.readFileSync(issueStorePath, 'utf8'))
  const mainIssueState = () => issueDoc().issues.find(item => item.repo === 'service' && item.number === 60)?.state
  const closeMainCalls = () => ghLog().filter(entry => entry.api === 'issue-close' && entry.repo === 'service' && entry.number === 60)
  const networkRefusals = () => (fs.existsSync(path.join(binDir, 'network-refusals.jsonl')) ? fs.readFileSync(path.join(binDir, 'network-refusals.jsonl'), 'utf8').trim().split('\n').filter(Boolean) : [])

  const policy = async rawInput => {
    const cmd = commands.get('hive-start-auth')
    if (!cmd) throw new Error('hive-start-auth command not registered')
    const result = await cmd.handler({ rawInput })
    if (result?.kind !== 'success') throw new Error('policy command failed: ' + rawInput + ' -> ' + JSON.stringify(result))
    return result
  }
  const callOrganize = async (args, sessionId = MANAGER_SESSION) => { const out = await tool('hive_organize_repo_delivery').execute(args, execAs(sessionId)); return out?.report ?? out }
  const perRepo = (report, nameOrRepoKey) => {
    const rk = nameOrRepoKey.includes('/') ? nameOrRepoKey : repos[nameOrRepoKey].repoKey
    return report.perRepo.find(entry => entry.repoKey === rk)
  }
  const assertCheckoutReadOnly = async () => {
    for (const name of allNames) {
      const r = repos[name]
      if (await git(r.checkout, ['rev-parse', 'HEAD'], env) !== r.checkoutHead) return false
      if (await git(r.checkout, ['status', '--porcelain=v1'], env) !== r.checkoutStatus) return false
    }
    return true
  }

  const lifecycleExec = text => ({
    agent: { id: MANAGER_SESSION, session: { id: MANAGER_SESSION, header: { cwd: repos.service.checkout, origin: 'main' }, readEvents: async () => [
      { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    ] } },
    signal: new AbortController().signal,
  })
  const pauseSpace = (reason = 'fixture pause') => tool('hive_pause_space').execute({ spaceId, reason }, lifecycleExec('暂停空间 ' + spaceId))
  const resumeSpace = () => tool('hive_resume_space').execute({ spaceId }, lifecycleExec('恢复空间 ' + spaceId))
  const revokeSession = sessionId => sceneState.revokedSessions.add(sessionId)
  const restoreSession = sessionId => sceneState.revokedSessions.delete(sessionId)

  const cleanup = async () => {
    try {
      for (const dispose of disposers.splice(0).reverse()) { try { await dispose() } catch { /* best effort */ } }
    } finally {
      try { releaseSymlink() } catch { /* symlink already removed */ }
      for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
      Object.assign(process.env, originalEnv)
      if (!options.keepTemp && (temp.startsWith('/tmp/') || temp.startsWith('/private/tmp/'))) fs.rmSync(temp, { recursive: true, force: true })
    }
  }

  return {
    temp, stateDir, userHome, binDir, spaceId, space, ownerName, repos, businessNames, git, env, candidateStore, mainSettleStore, readMainStore: () => openMainSettleStore(path.join(stateDir, 'main-settles.json')), intakeStore, jointSource, reviewStore, execFileAsync, native, executionStore, worktreeStore, prStore, mergeStore, settleStore, iterationStore,
    mainRef: 'acme-org/service#60', mainIntake: intakeStore.getTakeover({ repoKey: repos.service.repoKey, number: 60 }),
    sceneState, tool, execAs, policy, callOrganize, perRepo, ghLog, mergeCallsFor, mainIssueState, closeMainCalls, networkRefusals, assertCheckoutReadOnly, cleanup,
    refreshPlan, pauseSpace, resumeSpace, revokeSession, restoreSession, workspaceRegistry, sessionController,
    alphaKey: repos.alpha.repoKey, betaKey: repos.beta ? repos.beta.repoKey : null,
    setPrFault: fault => { if (!fault || Object.keys(fault).length === 0) { try { fs.rmSync(prFaultFile, { force: true }) } catch {} } else fs.writeFileSync(prFaultFile, JSON.stringify(fault)) },
    prFaultDropCount: () => { const p = prFaultFile + '.dropCount'; return fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) : 0 },
  }
}
