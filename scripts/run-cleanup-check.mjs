#!/usr/bin/env node
// T39 (#48, Q51-Q52, Q61) isolated acceptance: reclaim only delivered, clearly owned
// worktrees, execution branches and iteration branches; preserve dirty, occupied,
// unowned or session-unrecoverable scenes; never touch the user's main checkout.
// Two throwaway bare remotes stand in for GitHub; no DSH Host, model or real GitHub write.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { openCleanupStore } from '../plugin/dsh-ghost-hive/lib/cleanup-store.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { prepareIssueWorktree, iterationBranchName } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { planDeliveredCleanup, reclaimDeliveredResources, cleanupScopeOf, summarizeCleanupPlan } from '../plugin/dsh-ghost-hive/lib/cleanup.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NOW = '2026-12-22T03:00:00.000Z'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/cleanup'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

const args = parseArgs(process.argv.slice(2))
if (args.help) { process.stdout.write('usage: node scripts/run-cleanup-check.mjs [--out DIR] [--keep-temp]\n'); process.exit(0) }

const evidence = {
  issue: 'Ghost233/Ghost-Hive#48',
  title: 'T39 交付后安全清理',
  spec: 'Q51-Q52, Q61',
  generatedAt: new Date().toISOString(),
  environment: { platform: process.platform, node: process.version, isolatedTemp: true, realGitHubWrites: 0 },
  checks: [],
  scenarios: [],
  uncovered: [],
}
let checkCount = 0
function check(name, condition, facts = {}) {
  checkCount += 1
  const id = 'C' + String(checkCount).padStart(2, '0')
  const entry = { id, name, ok: Boolean(condition), facts }
  evidence.checks.push(entry)
  if (!condition) throw new Error('FAIL ' + id + ' ' + name)
  process.stdout.write(id + ' PASS ' + name + '\n')
}

async function git(cwd, gitArgs) {
  return execFileAsync('git', ['-C', cwd, ...gitArgs], { maxBuffer: 8 * 1024 * 1024 })
}

function localFetchExec(localRemote) {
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

async function initFixture({ owner = 'acme-org', repo = 'service' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cleanup-check-'))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
  await execFileAsync('git', ['init', '--bare', remote])
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await git(seed, ['checkout', 'main'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + owner + '/' + repo + '.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  await git(checkout, ['branch', 'dev', 'refs/remotes/origin/dev'])
  return { root, remote, seed, checkout: fs.realpathSync(checkout), devTip: (await git(checkout, ['rev-parse', 'dev'])).stdout.trim(), owner, repo }
}

function repoBinding(fixture, id) {
  return {
    workspaceId: id, workspaceTitle: path.basename(fixture.checkout), workspacePath: fixture.checkout,
    repoName: fixture.repo, displayName: fixture.repo,
    remote: { name: 'origin', url: 'https://github.com/' + fixture.owner + '/' + fixture.repo + '.git', host: 'github.com', owner: fixture.owner, repo: fixture.repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-' + id, role: 'repo-owner', displayName: fixture.repo + ' 仓库负责人', sessionId: null },
  }
}

function singleSpace(fixture) {
  return { id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false, repo: repoBinding(fixture, 'ws-1') }
}

function multiSpace(home, business) {
  return { id: 'space-1', name: '多仓协作空间', multiRepoMode: true, coordinationRepo: repoBinding(home, 'ws-1'), businessRepos: [repoBinding(business, 'ws-2')] }
}

function intake({ space, repoKey, number, parentKey = null, plan = null, id = 'intake-' + number }) {
  const [host, owner, repo] = repoKey.split('/')
  return {
    id, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-1',
    repoKey, host, owner, repo, number, url: 'https://' + repoKey + '/issues/' + number,
    title: 'Ticket ' + number, issueState: 'OPEN',
    ...(parentKey ? { parentKey } : {}),
    ...(plan ? { plan } : {}),
    takeover: { state: 'taken-over', takenOverAt: NOW, sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: NOW, sessionId: 'session-main-1', model: null },
    activity: [], createdAt: NOW, updatedAt: NOW,
  }
}

function slotOf(item, id) {
  return { slotId: id, status: 'granted', spaceId: item.spaceId, issueKey: item.repoKey + '#' + item.number, acquiredAt: NOW }
}

async function prepare(fixture, { space, item, store, iterationStore, slot }) {
  return prepareIssueWorktree({
    space, intake: item, slot, store,
    ...(iterationStore ? { iterationStore } : {}),
    exec: localFetchExec(fixture.remote),
    env: { PATH: process.env.PATH, HOME: fixture.root },
  })
}

async function commitIn(worktree, file, content) {
  fs.writeFileSync(path.join(worktree, file), content)
  await git(worktree, ['add', '.'])
  await git(worktree, ['commit', '-m', 'work ' + file])
  return (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
}

async function mergeInto(checkout, targetBranch, sourceCommit) {
  const target = (await git(checkout, ['rev-parse', targetBranch])).stdout.trim()
  const tree = (await git(checkout, ['merge-tree', '--write-tree', target, sourceCommit])).stdout.trim().split('\n')[0]
  const commit = (await git(checkout, ['commit-tree', tree, '-p', target, '-p', sourceCommit, '-m', 'deliver ' + sourceCommit.slice(0, 8)])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/heads/' + targetBranch, commit])
  return commit
}

function settleExecution(executionStore, record, { worktree, branch, worktreeId, sessionId }) {
  executionStore.update(record.id, next => {
    next.status = 'settled'
    next.worktreeId = worktreeId
    next.worktreePath = worktree
    next.branch = branch
    next.sessionId = sessionId
    next.originalSessionId = sessionId
    next.sessions = [{ sessionId, replaces: null, reason: 'initial' }]
  })
  executionStore.releaseSeat(record.id, { reason: '交付完成' })
}

function sessionArchive(root, sessionIds) {
  const archive = path.join(root, 'session-archive')
  fs.mkdirSync(archive, { recursive: true })
  for (const id of sessionIds) fs.writeFileSync(path.join(archive, id + '.json'), '{}\n')
  return { archive, check: async ({ sessionIds: ids, worktreePath }) => {
    const outside = !archive.startsWith(worktreePath + path.sep) && !worktreePath.startsWith(archive + path.sep)
    const present = ids.every(id => fs.existsSync(path.join(archive, id + '.json')))
    return outside && present ? { recoverable: true, evidence: 'archived sessions at ' + archive } : { recoverable: false, reason: 'session archive incomplete or inside the worktree' }
  } }
}

async function mainSnapshot(checkout) {
  return {
    head: (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(),
    branch: (await git(checkout, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim(),
    status: (await git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout,
  }
}

function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }

const roots = []
async function newFixture(options = {}) {
  const fixture = await initFixture(options)
  roots.push(fixture.root)
  return fixture
}

function trimPlan(plan) {
  return {
    mainRef: plan.mainRef,
    delivery: {
      kind: plan.delivery.kind,
      settled: plan.delivery.settled,
      repos: plan.delivery.repos.map(item => ({ repoKey: item.repoKey, targetBranch: item.targetBranch, deliveredCommit: item.deliveredCommit, evidence: item.evidence })),
      blocked: plan.delivery.blocked,
    },
    resources: plan.resources.map(item => ({ id: item.id, kind: item.kind, issueKey: item.issueKey, repoKey: item.repoKey, path: item.path ?? null, branch: item.branch ?? null, action: item.action, reasons: item.reasons, targetRef: item.targetRef ?? null, targetCommit: item.targetCommit ?? null, sessions: item.sessions ?? [] })),
    untouched: plan.untouched,
    mainCheckouts: plan.mainCheckouts.map(item => ({ repoPath: item.repoPath, before: item.before })),
  }
}

function trimResult(result) {
  return {
    status: result.status,
    reclaimed: result.reclaimed.map(item => ({ id: item.id, kind: item.kind, issueKey: item.issueKey, branch: item.branch ?? null, detail: item.outcome.detail })),
    preserved: result.preserved.map(item => ({ id: item.id, kind: item.kind, issueKey: item.issueKey, reasons: item.reasons.map(reason => reason.code), outcome: item.outcome })),
    absent: result.absent.map(item => ({ id: item.id, kind: item.kind, issueKey: item.issueKey })),
  }
}

async function directScenario() {
  const fixture = await newFixture()
  const space = singleSpace(fixture)
  const item = intake({ space, repoKey: 'github.com/acme-org/service', number: 21 })
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(fixture.root, 'state', 'executions.json'))
  const finalMergeStore = openFinalMergeStore(path.join(fixture.root, 'state', 'final-merges.json'))
  const cleanupStore = openCleanupStore(path.join(fixture.root, 'state', 'cleanups.json'))
  const slot = slotOf(item, 'slot-21')
  const prepared = await prepare(fixture, { space, item, store: worktreeStore, slot })
  const source = await commitIn(prepared.record.path, 'work.txt', 'work\n')
  const delivered = await mergeInto(fixture.checkout, 'dev', source)
  const execution = executionStore.acquireSeat({ space, intake: item, slot }).record
  settleExecution(executionStore, execution, { worktree: prepared.record.path, branch: prepared.record.branch, worktreeId: prepared.record.id, sessionId: 'session-exec-21' })
  const merge = finalMergeStore.approve({
    spaceId: space.id, intake: item, releaseId: 'release-21', candidate: { commit: source },
    target: { branch: 'dev', head: fixture.devTip, verifiedAt: NOW }, approvedBy: 'alice',
    instruction: '批准合入 repo=' + item.repoKey + ' target=dev candidate=' + source,
    source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW },
  })
  finalMergeStore.recordReceipt(merge.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: delivered, base: fixture.devTip, detail: 'merged' })
  finalMergeStore.recordReceipt(merge.id, { state: 'confirmed', phase: 'close', eventId: 'evt-close-21', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed' })
  const sessions = sessionArchive(fixture.root, ['session-exec-21'])
  const before = await mainSnapshot(fixture.checkout)
  const plan = await planDeliveredCleanup({ space, main: { key: item.repoKey, number: item.number }, intake: item, scope: [{ repoKey: item.repoKey, number: item.number }], worktreeStore, executionStore, finalMergeStore, sessionRecovery: sessions.check })
  const result = await reclaimDeliveredResources(plan, { cleanupStore, stores: { worktreeStore, executionStore, finalMergeStore }, space, main: { key: item.repoKey, number: item.number }, sessionRecovery: sessions.check })
  const after = await mainSnapshot(fixture.checkout)
  const branchLeft = (await git(fixture.checkout, ['branch', '--list', prepared.record.branch])).stdout.trim()
  check('单仓直提：交付后回收工作树与执行分支', !fs.existsSync(prepared.record.path) && branchLeft === '' && result.status === 'completed', { worktree: prepared.record.path, branch: prepared.record.branch, deliveryKind: plan.delivery.kind })
  check('单仓直提：主检出逐字节不变', JSON.stringify(before) === JSON.stringify(after), { before, after })
  evidence.scenarios.push({
    id: 'S1', name: '单仓直提（无迭代分支）',
    input: { repo: 'github.com/acme-org/service#21', source, delivered, targetBranch: 'dev', execution: execution.id, finalMerge: merge.id },
    plan: trimPlan(plan),
    result: trimResult(result),
    cleanupRounds: cleanupStore.list().length,
  })
}

async function multiRepoScenario() {
  const home = await newFixture({ repo: 'service' })
  const business = await newFixture({ repo: 'other' })
  const space = multiSpace(home, business)
  const mainKey = 'github.com/acme-org/service'
  const plan = { items: [
    { role: 'root', included: true, cancelled: false, key: mainKey + '#20', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: mainKey + '#21', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: 'github.com/acme-org/other#22', repoKey: 'github.com/acme-org/other' },
  ] }
  const childA = intake({ space, repoKey: mainKey, number: 21, parentKey: mainKey + '#20', plan })
  const rootIntake = intake({ space, repoKey: mainKey, number: 20, plan })
  const childB = intake({ space, repoKey: 'github.com/acme-org/other', number: 22, parentKey: mainKey + '#20', plan })
  const worktreeStore = openWorktreeStore(path.join(home.root, 'state', 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(home.root, 'state', 'iterations.json'))
  const executionStore = openExecutionStore(path.join(home.root, 'state', 'executions.json'))
  const mainSettleStore = openMainSettleStore(path.join(home.root, 'state', 'main-settles.json'))
  const cleanupStore = openCleanupStore(path.join(home.root, 'state', 'cleanups.json'))
  const scenes = [
    { fixture: home, item: childA, slot: slotOf(childA, 'slot-21'), sessionId: 'session-exec-21' },
    { fixture: business, item: childB, slot: slotOf(childB, 'slot-22'), sessionId: 'session-exec-22' },
  ]
  const done = []
  for (const scene of scenes) {
    const prepared = await prepare(scene.fixture, { space, item: scene.item, store: worktreeStore, iterationStore, slot: scene.slot })
    const source = await commitIn(prepared.record.path, 'work-' + scene.item.number + '.txt', 'work\n')
    const iteration = iterationStore.list().find(record => record.repoKey === scene.item.repoKey)
    await git(scene.fixture.checkout, ['update-ref', 'refs/heads/' + iteration.branch, source])
    const delivered = await mergeInto(scene.fixture.checkout, 'dev', source)
    const execution = executionStore.acquireSeat({ space, intake: scene.item, slot: scene.slot }).record
    settleExecution(executionStore, execution, { worktree: prepared.record.path, branch: prepared.record.branch, worktreeId: prepared.record.id, sessionId: scene.sessionId })
    const delivery = mainSettleStore.approve({
      spaceId: space.id, mainKey, mainNumber: 20, repoKey: scene.item.repoKey, candidateId: 'final-candidate-' + scene.item.number,
      pr: { number: 1000 + scene.item.number, url: 'https://' + scene.item.repoKey + '/pull/' + (1000 + scene.item.number) },
      approval: { candidateCommit: source, targetBranch: 'dev', approvedBy: 'alice', approvedAt: NOW, instruction: 'approve', source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW } },
      target: { branch: 'dev', head: scene.fixture.devTip, verifiedAt: NOW },
    })
    mainSettleStore.recordReceipt(delivery.id, { state: 'confirmed', phase: 'merge', prNumber: 1000 + scene.item.number, prUrl: 'https://' + scene.item.repoKey + '/pull/' + (1000 + scene.item.number), head: delivered, base: scene.fixture.devTip, detail: 'merged' })
    done.push({ ...scene, prepared, source, delivered, iteration, execution, delivery })
  }
  mainSettleStore.saveSummary({
    id: 'main-summary-20', spaceId: space.id, mainKey, mainNumber: 20, status: 'settled', generatedAt: NOW,
    repos: done.map(entry => ({ repoKey: entry.item.repoKey, candidateId: 'final-candidate-' + entry.item.number, status: 'delivered', pr: { number: 1000 + entry.item.number, url: 'https://' + entry.item.repoKey + '/pull/' + (1000 + entry.item.number) }, approvedVersion: entry.source, deliveredVersion: entry.delivered, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' })),
    remaining: [], mainClose: { at: NOW, eventId: 'evt-main-close' },
    mainCloseAttempt: { number: 20, state: 'closed', closedAt: NOW, responseAt: NOW },
    planFingerprint: planFingerprintOf(rootIntake),
    receipts: [{ state: 'confirmed', eventId: 'evt-main-close', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: NOW }],
  })
  const sessions = sessionArchive(home.root, ['session-exec-21', 'session-exec-22'])
  const checkoutsBefore = []
  for (const fixture of [home, business]) checkoutsBefore.push([fixture.checkout, await mainSnapshot(fixture.checkout)])
  const cleanupPlan = await planDeliveredCleanup({ space, main: { key: mainKey, number: 20 }, intake: rootIntake, scope: cleanupScopeOf(rootIntake), worktreeStore, iterationStore, executionStore, mainSettleStore, sessionRecovery: sessions.check })
  const result = await reclaimDeliveredResources(cleanupPlan, { cleanupStore, stores: { worktreeStore, iterationStore, executionStore, mainSettleStore }, space, main: { key: mainKey, number: 20 }, intake: rootIntake, sessionRecovery: sessions.check })
  const worktreesGone = done.every(entry => !fs.existsSync(entry.prepared.record.path))
  const branchesGone = []
  for (const entry of done) branchesGone.push((await git(entry.fixture.checkout, ['branch', '--list', entry.iteration.branch])).stdout.trim() === '')
  const checkoutsUnchanged = []
  for (const [checkout, before] of checkoutsBefore) checkoutsUnchanged.push(JSON.stringify(before) === JSON.stringify(await mainSnapshot(checkout)))
  check('多仓：两张执行工作树全部回收', worktreesGone && result.status === 'completed', { worktrees: done.map(entry => entry.prepared.record.path), status: result.status, preserved: result.preserved.map(entry => ({ kind: entry.kind, issueKey: entry.issueKey, reasons: entry.reasons.map(reason => reason.code), outcome: entry.outcome })) })
  check('多仓：两个迭代分支全部回收', branchesGone.every(Boolean), { branches: done.map(entry => entry.iteration.branch), results: branchesGone })
  check('多仓：两个主检出逐字节不变', checkoutsUnchanged.every(Boolean), { checkouts: checkoutsBefore.map(([checkout, before]) => ({ checkout, before })) })
  const nextItem = intake({ space, repoKey: mainKey, number: 30 })
  const nextPrepared = await prepare(home, { space, item: nextItem, store: worktreeStore, slot: slotOf(nextItem, 'slot-30') })
  check('多仓：清理后同一仓库仍能准备新一轮工作树', fs.existsSync(nextPrepared.record.path), { worktree: nextPrepared.record.path })
  evidence.scenarios.push({
    id: 'S2', name: '多仓交付（迭代分支 + 分仓批准）',
    input: { main: mainKey + '#20', scope: cleanupScopeOf(childA), repos: done.map(entry => ({ repoKey: entry.item.repoKey, source: entry.source, delivered: entry.delivered, iterationBranch: entry.iteration.branch, execution: entry.execution.id, delivery: entry.delivery.id })) },
    plan: trimPlan(cleanupPlan),
    result: trimResult(result),
    affectedFeature: { newRoundWorktree: nextPrepared.record.path },
  })
}

async function preservationScenario() {
  const fixture = await newFixture()
  const space = singleSpace(fixture)
  const item = intake({ space, repoKey: 'github.com/acme-org/service', number: 41 })
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(fixture.root, 'state', 'executions.json'))
  const finalMergeStore = openFinalMergeStore(path.join(fixture.root, 'state', 'final-merges.json'))
  const slot = slotOf(item, 'slot-41')
  const prepared = await prepare(fixture, { space, item, store: worktreeStore, slot })
  const source = await commitIn(prepared.record.path, 'work.txt', 'work\n')
  const delivered = await mergeInto(fixture.checkout, 'dev', source)
  const execution = executionStore.acquireSeat({ space, intake: item, slot }).record
  executionStore.update(execution.id, next => {
    next.sessionId = 'session-exec-41'
    next.originalSessionId = 'session-exec-41'
    next.sessions = [{ sessionId: 'session-exec-41', replaces: null, reason: 'initial' }]
  })
  const merge = finalMergeStore.approve({
    spaceId: space.id, intake: item, releaseId: 'release-41', candidate: { commit: source },
    target: { branch: 'dev', head: fixture.devTip, verifiedAt: NOW }, approvedBy: 'alice',
    instruction: '批准合入 repo=' + item.repoKey + ' target=dev candidate=' + source,
    source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW },
  })
  finalMergeStore.recordReceipt(merge.id, { state: 'confirmed', phase: 'merge', prNumber: 1041, prUrl: 'https://github.com/acme-org/service/pull/1041', head: delivered, base: fixture.devTip, detail: 'merged' })
  finalMergeStore.recordReceipt(merge.id, { state: 'confirmed', phase: 'close', eventId: 'evt-close-41', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed' })
  fs.writeFileSync(path.join(prepared.record.path, 'unsaved.txt'), 'mine\n')
  const before = await mainSnapshot(fixture.checkout)
  const plan = await planDeliveredCleanup({ space, main: { key: item.repoKey, number: item.number }, intake: item, scope: [{ repoKey: item.repoKey, number: item.number }], worktreeStore, executionStore, finalMergeStore })
  const worktree = plan.resources.find(resource => resource.kind === 'worktree')
  const codes = worktree.reasons.map(reason => reason.code)
  const expected = ['UNCOMMITTED_CHANGES', 'SEAT_HELD', 'SESSION_RECOVERY_UNVERIFIED']
  check('保留：未提交改动、占用名额与会话恢复无保障同时报告', expected.every(code => codes.includes(code)), { codes })
  const preview = summarizeCleanupPlan(plan)
  check('保留：只读预览零删除且明确关闭自动清理', preview.readOnly === true && preview.automaticCleanupEnabled === false && preview.reclaimable.length === 0 && preview.preserved.some(entry => entry.reasons.some(reason => reason.code === 'SESSION_RECOVERY_UNVERIFIED')), { reclaimable: preview.reclaimable.length, preserved: preview.preserved.length })
  const result = await reclaimDeliveredResources(plan, { stores: { worktreeStore, executionStore, finalMergeStore }, space, main: { key: item.repoKey, number: item.number } })
  const after = await mainSnapshot(fixture.checkout)
  check('保留：零删除且现场原样', result.reclaimed.length === 0 && fs.existsSync(prepared.record.path) && fs.readFileSync(path.join(prepared.record.path, 'unsaved.txt'), 'utf8') === 'mine\n', { status: result.status, worktree: prepared.record.path })
  check('保留：主检出逐字节不变', JSON.stringify(before) === JSON.stringify(after), { before, after })
  evidence.scenarios.push({
    id: 'S3', name: '不安全时不清理（脏树 + 名额占用 + 会话恢复无证据）',
    input: { repo: 'github.com/acme-org/service#41', source, delivered, sessionRecoveryAdapter: null },
    plan: trimPlan(plan),
    result: trimResult(result),
  })
}

function writeEvidence() {
  fs.mkdirSync(args.out, { recursive: true })
  const file = path.join(args.out, 'evidence.json')
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n')
  process.stdout.write('evidence: ' + file + ' sha256=' + sha256(file) + '\n')
}

try {
  await directScenario()
  await multiRepoScenario()
  await preservationScenario()
  evidence.affectedExistingFeatures = ['node --test tests/*.test.mjs', 'prepareIssueWorktree resume path', 'main checkout snapshot guard']
  evidence.result = { ok: true, checks: evidence.checks.length, passed: evidence.checks.filter(entry => entry.ok).length }
} catch (error) {
  evidence.result = { ok: false, error: error.stack ?? String(error) }
  writeEvidence()
  throw error
} finally {
  if (!args.keepTemp) for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
}
writeEvidence()
process.stdout.write('ALL ' + evidence.checks.length + ' CHECKS PASS\n')
