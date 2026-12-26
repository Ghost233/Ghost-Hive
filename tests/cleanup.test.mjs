import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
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
const NOW = '2026-12-22T03:00:00.000Z'

async function git(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

/** Route Git fetch to the fixture's local bare remote while preserving FETCH_HEAD and tracking refs. */
function localFetchExec(localRemote) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, options)
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], options)
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head])
    return result
  }
}

async function initFixture({ owner = 'acme-org', repo = 'service' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-cleanup-'))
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
  const devTip = (await git(checkout, ['rev-parse', 'dev'])).stdout.trim()
  return { root, remote, seed, checkout: fs.realpathSync(checkout), devTip, owner, repo }
}

function repoBinding(fixture, id = 'ws-1') {
  return {
    workspaceId: id,
    workspaceTitle: path.basename(fixture.checkout),
    workspacePath: fixture.checkout,
    repoName: fixture.repo,
    displayName: fixture.repo,
    remote: { name: 'origin', url: 'https://github.com/' + fixture.owner + '/' + fixture.repo + '.git', host: 'github.com', owner: fixture.owner, repo: fixture.repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-1', role: 'repo-owner', displayName: fixture.repo + ' 仓库负责人', sessionId: null },
  }
}

function makeSpace(fixture, id = 'space-1') {
  return { id, name: 'Alpha 单仓空间', multiRepoMode: false, repo: repoBinding(fixture) }
}

function makeIntake(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 21,
    url: 'https://github.com/acme-org/service/issues/21',
    title: 'Prepare isolated worktree',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: NOW, sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: NOW, sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeSlot(intake, overrides = {}) {
  return { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: intake.repoKey + '#' + intake.number, acquiredAt: NOW, ...overrides }
}

async function prepare(fixture, { space, intake, store, iterationStore, slot }) {
  return prepareIssueWorktree({
    space,
    intake,
    slot: slot ?? makeSlot(intake),
    store,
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

/** Simulate the real delivered merge on the target branch without checking it out. */
async function mergeInto(checkout, targetBranch, sourceCommit) {
  const target = (await git(checkout, ['rev-parse', targetBranch])).stdout.trim()
  const tree = (await git(checkout, ['merge-tree', '--write-tree', target, sourceCommit])).stdout.trim().split('\n')[0]
  const commit = (await git(checkout, ['commit-tree', tree, '-p', target, '-p', sourceCommit, '-m', 'deliver ' + sourceCommit.slice(0, 8)])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/heads/' + targetBranch, commit])
  return commit
}

function settleExecution(executionStore, record, { worktree, branch, worktreeId = null }) {
  executionStore.update(record.id, next => {
    next.status = 'settled'
    next.worktreeId = worktreeId
    next.worktreePath = worktree
    next.branch = branch
    next.sessionId = 'session-exec-1'
    next.originalSessionId = 'session-exec-1'
    next.sessions = [{ sessionId: 'session-exec-1', replaces: null, reason: 'initial' }]
  })
  executionStore.releaseSeat(record.id, { reason: '交付完成' })
}

function recordDirectDelivery(store, { space, intake, source, targetHead, delivered, close = true }) {
  const record = store.approve({
    spaceId: space.id,
    intake,
    releaseId: 'release-1',
    candidate: { commit: source },
    target: { branch: 'dev', head: targetHead, verifiedAt: NOW },
    approvedBy: 'alice',
    instruction: '批准合入 repo=' + intake.repoKey + ' target=dev candidate=' + source,
    source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW },
  })
  store.recordReceipt(record.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: delivered, base: targetHead, detail: 'merged' })
  if (close) store.recordReceipt(record.id, { state: 'confirmed', phase: 'close', eventId: 'evt-close-1', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed' })
  return store.getById(record.id)
}

function sessionArchive(fixture) {
  const archive = path.join(fixture.root, 'session-archive')
  fs.mkdirSync(archive, { recursive: true })
  fs.writeFileSync(path.join(archive, 'session-exec-1.json'), '{}\n')
  return {
    archive,
    check: async ({ sessionIds, worktreePath }) => {
      const outside = !archive.startsWith(worktreePath + path.sep) && !worktreePath.startsWith(archive + path.sep)
      const present = sessionIds.every(id => fs.existsSync(path.join(archive, id + '.json')))
      return outside && present ? { recoverable: true, evidence: 'archived sessions at ' + archive } : { recoverable: false, reason: 'session archive incomplete or inside the worktree' }
    },
  }
}

async function setupDirect(t, options = {}) {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const space = makeSpace(fixture)
  const intake = makeIntake({ number: 21 })
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(fixture.root, 'state', 'executions.json'))
  const finalMergeStore = openFinalMergeStore(path.join(fixture.root, 'state', 'final-merges.json'))
  const slot = makeSlot(intake)
  const prepared = await prepare(fixture, { space, intake, store: worktreeStore, slot })
  const source = await commitIn(prepared.record.path, 'work.txt', 'work\n')
  const delivered = await mergeInto(fixture.checkout, 'dev', source)
  const execution = executionStore.acquireSeat({ space, intake, slot }).record
  if (!options.holdSeat) settleExecution(executionStore, execution, { worktree: prepared.record.path, branch: prepared.record.branch, worktreeId: prepared.record.id })
  recordDirectDelivery(finalMergeStore, { space, intake, source, targetHead: fixture.devTip, delivered, close: options.close !== false })
  const sessions = sessionArchive(fixture)
  return { fixture, space, intake, worktreeStore, executionStore, finalMergeStore, prepared, source, delivered, execution, sessions }
}

async function mainSnapshot(checkout) {
  return {
    head: (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(),
    branch: (await git(checkout, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim(),
    status: (await git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout,
  }
}

function reasonCodes(resource) {
  return resource.reasons.map(reason => reason.code)
}

function planOptions(scene, extra = {}) {
  return {
    space: scene.space,
    main: { key: scene.intake.repoKey, number: scene.intake.number },
    intake: scene.intake,
    scope: [{ repoKey: scene.intake.repoKey, number: scene.intake.number }],
    worktreeStore: scene.worktreeStore,
    executionStore: scene.executionStore,
    finalMergeStore: scene.finalMergeStore,
    sessionRecovery: scene.sessions.check,
    ...extra,
  }
}

function reclaimOptions(scene, extra = {}) {
  return {
    stores: {
      worktreeStore: scene.worktreeStore,
      executionStore: scene.executionStore,
      finalMergeStore: scene.finalMergeStore,
      ...(scene.mainSettleStore ? { mainSettleStore: scene.mainSettleStore } : {}),
      ...(scene.iterationStore ? { iterationStore: scene.iterationStore } : {}),
    },
    space: scene.space,
    main: { key: scene.intake.repoKey, number: scene.intake.number },
    intake: scene.intake,
    sessionRecovery: scene.sessions.check,
    ...extra,
  }
}

test('reclaims a delivered single-repo worktree and execution branch without touching the main checkout', async (t) => {
  const scene = await setupDirect(t)
  const cleanupStore = openCleanupStore(path.join(scene.fixture.root, 'state', 'cleanups.json'))
  const before = await mainSnapshot(scene.fixture.checkout)
  const plan = await planDeliveredCleanup(planOptions(scene))
  assert.equal(plan.delivery.kind, 'final-merge')
  assert.equal(plan.delivery.settled, true)
  assert.deepEqual(plan.preserved, [])
  assert.equal(plan.reclaimable.length, 1)
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene, { cleanupStore }))
  assert.equal(result.status, 'completed')
  assert.equal(result.reclaimed.length, 1)
  assert.equal(fs.existsSync(scene.prepared.record.path), false)
  assert.equal((await git(scene.fixture.checkout, ['branch', '--list', scene.prepared.record.branch])).stdout.trim(), '')
  assert.deepEqual(await mainSnapshot(scene.fixture.checkout), before)
  assert.equal(cleanupStore.list().length, 1)
  assert.equal(cleanupStore.list()[0].status, 'completed')
})

test('preserves a delivered worktree that has uncommitted changes', async (t) => {
  const scene = await setupDirect(t)
  fs.writeFileSync(path.join(scene.prepared.record.path, 'unsaved.txt'), 'mine\n')
  const plan = await planDeliveredCleanup(planOptions(scene))
  const worktree = plan.resources.find(item => item.kind === 'worktree')
  assert.equal(worktree.action, 'preserve')
  assert.ok(reasonCodes(worktree).includes('UNCOMMITTED_CHANGES'))
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene))
  assert.equal(result.status, 'preserved')
  assert.equal(fs.existsSync(scene.prepared.record.path), true)
  assert.equal(fs.readFileSync(path.join(scene.prepared.record.path, 'unsaved.txt'), 'utf8'), 'mine\n')
})

test('preserves while a formal seat is still held', async (t) => {
  const scene = await setupDirect(t, { holdSeat: true })
  const plan = await planDeliveredCleanup(planOptions(scene))
  const worktree = plan.resources.find(item => item.kind === 'worktree')
  assert.equal(worktree.action, 'preserve')
  assert.ok(reasonCodes(worktree).includes('SEAT_HELD'))
  assert.ok(reasonCodes(worktree).includes('EXECUTION_ACTIVE'))
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene))
  assert.equal(result.reclaimed.length, 0)
})

test('preserves when session recovery is unproven and reclaims only with archived evidence', async (t) => {
  const scene = await setupDirect(t)
  const without = await planDeliveredCleanup(planOptions(scene, { sessionRecovery: undefined }))
  assert.ok(reasonCodes(without.resources[0]).includes('SESSION_RECOVERY_UNVERIFIED'))
  assert.equal(without.reclaimable.length, 0)
  const withProof = await planDeliveredCleanup(planOptions(scene))
  assert.equal(withProof.reclaimable.length, 1)
  const result = await reclaimDeliveredResources(withProof, reclaimOptions(scene))
  assert.equal(result.status, 'completed')
})

test('preserves a registration whose recorded path no longer matches the binding', async (t) => {
  const scene = await setupDirect(t)
  scene.worktreeStore.update(scene.prepared.record.id, next => { next.path = path.join(scene.fixture.root, 'elsewhere') })
  const plan = await planDeliveredCleanup(planOptions(scene))
  const worktree = plan.resources.find(item => item.kind === 'worktree')
  assert.equal(worktree.action, 'preserve')
  assert.ok(reasonCodes(worktree).includes('OWNERSHIP_PATH_MISMATCH'))
})

test('does not reclaim before the delivery is settled', async (t) => {
  const scene = await setupDirect(t, { close: false })
  const plan = await planDeliveredCleanup(planOptions(scene))
  assert.equal(plan.delivery.settled, false)
  const worktree = plan.resources.find(item => item.kind === 'worktree')
  assert.equal(worktree.action, 'preserve')
  assert.ok(reasonCodes(worktree).includes('DELIVERY_ISSUE_NOT_SETTLED'))
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene))
  assert.equal(result.reclaimed.length, 0)
  assert.equal(fs.existsSync(scene.prepared.record.path), true)
})

test('leaves registrations of other rounds untouched', async (t) => {
  const scene = await setupDirect(t)
  scene.worktreeStore.register({
    spaceId: scene.space.id, repoKey: scene.intake.repoKey, number: 99,
    repoIdentity: scene.prepared.record.repoIdentity,
    path: path.join(scene.fixture.checkout, '.worktree', 'issue-99'),
    branch: 'issue/99-other', baseRef: 'refs/heads/dev', baseCommit: scene.fixture.devTip,
  })
  const plan = await planDeliveredCleanup(planOptions(scene))
  assert.equal(plan.untouched.length, 1)
  assert.equal(plan.untouched[0].issueKey, scene.intake.repoKey + '#99')
  assert.equal(plan.resources.some(item => String(item.issueKey).endsWith('#99')), false)
})

test('reclaims the iteration branch after its delivered worktree is reclaimed', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const space = makeSpace(fixture)
  const mainKey = 'github.com/acme-org/service'
  const plan = { items: [
    { role: 'root', included: true, cancelled: false, key: mainKey + '#20', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: mainKey + '#21', repoKey: mainKey },
  ] }
  const child = makeIntake({ id: 'intake-child', number: 21, parentKey: mainKey + '#20', plan })
  const rootIntake = makeIntake({ id: 'intake-main', number: 20, plan })
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const executionStore = openExecutionStore(path.join(fixture.root, 'state', 'executions.json'))
  const mainSettleStore = openMainSettleStore(path.join(fixture.root, 'state', 'main-settles.json'))
  const slot = makeSlot(child)
  const prepared = await prepare(fixture, { space, intake: child, store: worktreeStore, iterationStore, slot })
  const iteration = iterationStore.list()[0]
  assert.equal(iteration.branch, iterationBranchName(mainKey, 20))
  const source = await commitIn(prepared.record.path, 'work.txt', 'work\n')
  await git(fixture.checkout, ['update-ref', 'refs/heads/' + iteration.branch, source])
  const delivered = await mergeInto(fixture.checkout, 'dev', source)
  const execution = executionStore.acquireSeat({ space, intake: child, slot }).record
  settleExecution(executionStore, execution, { worktree: prepared.record.path, branch: prepared.record.branch, worktreeId: prepared.record.id })
  const delivery = mainSettleStore.approve({
    spaceId: space.id, mainKey, mainNumber: 20, repoKey: child.repoKey, candidateId: 'final-candidate-1',
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' },
    approval: { candidateCommit: source, targetBranch: 'dev', approvedBy: 'alice', approvedAt: NOW, instruction: 'approve', source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW } },
    target: { branch: 'dev', head: fixture.devTip, verifiedAt: NOW },
  })
  mainSettleStore.recordReceipt(delivery.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: delivered, base: fixture.devTip, detail: 'merged' })
  mainSettleStore.saveSummary({
    id: 'main-summary-1', spaceId: space.id, mainKey, mainNumber: 20, status: 'settled', generatedAt: NOW,
    repos: [{ repoKey: child.repoKey, candidateId: 'final-candidate-1', status: 'delivered', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approvedVersion: source, deliveredVersion: delivered, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' }],
    remaining: [], mainClose: { at: NOW, eventId: 'evt-main-close' },
    mainCloseAttempt: { number: 20, state: 'closed', closedAt: NOW, responseAt: NOW },
    planFingerprint: planFingerprintOf(rootIntake),
    receipts: [{ state: 'confirmed', eventId: 'evt-main-close', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: NOW }],
  })
  const sessions = sessionArchive(fixture)
  const options = { space, main: { key: mainKey, number: 20 }, intake: rootIntake, scope: cleanupScopeOf(rootIntake), worktreeStore, iterationStore, executionStore, mainSettleStore, sessionRecovery: sessions.check }
  const cleanup = await planDeliveredCleanup(options)
  assert.equal(cleanup.delivery.kind, 'main-settle')
  assert.equal(cleanup.delivery.settled, true)
  assert.equal(cleanup.resources.find(item => item.kind === 'iteration-branch').action, 'reclaim')
  const result = await reclaimDeliveredResources(cleanup, { stores: { worktreeStore, iterationStore, executionStore, mainSettleStore }, space, main: { key: mainKey, number: 20 }, intake: rootIntake, sessionRecovery: sessions.check })
  assert.equal(result.status, 'completed')
  assert.equal(fs.existsSync(prepared.record.path), false)
  assert.equal((await git(fixture.checkout, ['branch', '--list', iteration.branch])).stdout.trim(), '')
})

test('a second run reports already-absent resources and deletes nothing else', async (t) => {
  const scene = await setupDirect(t)
  const first = await planDeliveredCleanup(planOptions(scene))
  await reclaimDeliveredResources(first, reclaimOptions(scene))
  const second = await planDeliveredCleanup(planOptions(scene))
  const worktree = second.resources.find(item => item.kind === 'worktree')
  assert.equal(worktree.action, 'absent')
  const result = await reclaimDeliveredResources(second, reclaimOptions(scene))
  assert.equal(result.status, 'completed')
  assert.equal(result.absent.length, 1)
  assert.equal(fs.existsSync(scene.prepared.record.path), false)
})

test('cleanup store fails closed on corrupt content', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cleanup-store-'))
  const file = path.join(root, 'cleanups.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, rounds: [{ id: '' }] }))
  assert.throws(() => openCleanupStore(file), /invalid cleanup store/)
  fs.writeFileSync(file, '{not json')
  assert.throws(() => openCleanupStore(file))
  fs.rmSync(root, { recursive: true, force: true })
})

test('a seat that appears after planning makes the cached plan delete nothing', async (t) => {
  const scene = await setupDirect(t)
  const plan = await planDeliveredCleanup(planOptions(scene))
  assert.equal(plan.reclaimable.length, 1)
  scene.executionStore.acquireSeat({ space: scene.space, intake: scene.intake, slot: makeSlot(scene.intake, { slotId: 'slot-late' }) })
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene))
  assert.equal(result.reclaimed.length, 0)
  assert.ok(result.preserved.some(item => String(item.outcome.detail).includes('SEAT_HELD')))
  assert.equal(fs.existsSync(scene.prepared.record.path), true)
  assert.notEqual((await git(scene.fixture.checkout, ['branch', '--list', scene.prepared.record.branch])).stdout.trim(), '')
})

test('stopping cleanup after worktree removal preserves the execution branch and records a partial round', async (t) => {
  const scene = await setupDirect(t)
  const plan = await planDeliveredCleanup(planOptions(scene))
  const worktree = scene.prepared.record.path
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene, { canReclaim: () => fs.existsSync(worktree) }))
  assert.equal(result.status, 'partial')
  assert.equal(result.preserved[0].outcome.state, 'failed')
  assert.equal(fs.existsSync(worktree), false)
  assert.notEqual((await git(scene.fixture.checkout, ['branch', '--list', scene.prepared.record.branch])).stdout.trim(), '')
})

test('a session that appears after planning invalidates the recovery proof', async (t) => {
  const scene = await setupDirect(t)
  const plan = await planDeliveredCleanup(planOptions(scene))
  const execution = scene.executionStore.getByIssue(scene.intake.repoKey, scene.intake.number)
  scene.executionStore.update(execution.id, next => {
    next.sessionId = 'session-exec-2'
    next.sessions = [...next.sessions, { sessionId: 'session-exec-2', replaces: 'session-exec-1', reason: 'user-requested' }]
  })
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene))
  assert.equal(result.reclaimed.length, 0)
  assert.ok(result.preserved.some(item => String(item.outcome.detail).includes('SESSION_SET_CHANGED')))
})

test('ignored files are preserved unless proven to be regenerable cache', async (t) => {
  const scene = await setupDirect(t)
  fs.appendFileSync(path.join(scene.fixture.checkout, '.git', 'info', 'exclude'), 'cache/\n')
  fs.mkdirSync(path.join(scene.prepared.record.path, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(scene.prepared.record.path, 'cache', 'user.bin'), 'precious\n')
  const kept = await planDeliveredCleanup(planOptions(scene))
  assert.ok(reasonCodes(kept.resources.find(item => item.kind === 'worktree')).includes('IGNORED_FILES_PRESENT'))
  const keptResult = await reclaimDeliveredResources(kept, reclaimOptions(scene))
  assert.equal(keptResult.reclaimed.length, 0)
  assert.equal(fs.readFileSync(path.join(scene.prepared.record.path, 'cache', 'user.bin'), 'utf8'), 'precious\n')
  const classifyIgnored = ({ entries }) => entries.every(entry => entry.startsWith('cache/'))
    ? { regenerable: true, evidence: 'cache/ is a disposable build cache' }
    : { regenerable: false, reason: 'unknown ignored files' }
  const reclaimable = await planDeliveredCleanup(planOptions(scene, { classifyIgnored }))
  assert.equal(reclaimable.reclaimable.length, 1)
  const result = await reclaimDeliveredResources(reclaimable, reclaimOptions(scene, { classifyIgnored }))
  assert.equal(result.reclaimed.length, 1)
  assert.equal(fs.existsSync(scene.prepared.record.path), false)
})

test('an unreadable stash list preserves the scene instead of assuming no stash', async (t) => {
  const scene = await setupDirect(t)
  const unreadableExec = async (file, commandArgs, options) => {
    if (file === 'git' && commandArgs.includes('stash') && commandArgs.includes('list')) {
      const error = new Error('stash unreadable')
      error.code = 128
      error.stderr = 'stash unreadable'
      throw error
    }
    return execFileAsync(file, commandArgs, options)
  }
  const plan = await planDeliveredCleanup(planOptions(scene, { exec: unreadableExec }))
  assert.ok(reasonCodes(plan.resources.find(item => item.kind === 'worktree')).includes('STASH_UNREADABLE'))
  assert.equal(plan.reclaimable.length, 0)
})

test('a branch that moves before the conditional delete is never force-deleted', async (t) => {
  const scene = await setupDirect(t)
  const plan = await planDeliveredCleanup(planOptions(scene))
  const branch = scene.prepared.record.branch
  const moved = (await git(scene.fixture.checkout, ['commit-tree', scene.source + '^{tree}', '-p', scene.source, '-m', 'moved'])).stdout.trim()
  const racingExec = async (file, commandArgs, options) => {
    if (file === 'git' && commandArgs.includes('update-ref') && commandArgs.includes('-d') && commandArgs.includes('refs/heads/' + branch)) {
      await execFileAsync('git', ['-C', scene.fixture.checkout, 'update-ref', 'refs/heads/' + branch, moved])
    }
    return execFileAsync(file, commandArgs, options)
  }
  const result = await reclaimDeliveredResources(plan, reclaimOptions(scene, { exec: racingExec }))
  const branchTip = (await git(scene.fixture.checkout, ['rev-parse', 'refs/heads/' + branch])).stdout.trim()
  assert.equal(branchTip, moved)
  assert.equal(result.reclaimed.length, 0)
  assert.ok(result.preserved.some(item => item.outcome.state === 'failed' && String(item.outcome.detail).includes('未强删')))
})

test('the read-only preview reports decisions without deleting anything', async (t) => {
  const scene = await setupDirect(t)
  const plan = await planDeliveredCleanup(planOptions(scene, { sessionRecovery: undefined }))
  const preview = summarizeCleanupPlan(plan)
  assert.equal(preview.readOnly, true)
  assert.equal(preview.automaticCleanupEnabled, false)
  assert.equal(preview.reclaimable.length, 0)
  assert.ok(preview.preserved.some(item => item.reasons.some(reason => reason.code === 'SESSION_RECOVERY_UNVERIFIED')))
  assert.equal(fs.existsSync(scene.prepared.record.path), true)
  assert.notEqual((await git(scene.fixture.checkout, ['branch', '--list', scene.prepared.record.branch])).stdout.trim(), '')
})

test('a planned repository without a worktree, or a stale summary fingerprint, stops the round', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cleanup-scope-'))
  const space = { id: 'space-1', name: 'No binding', multiRepoMode: false }
  const worktreeStore = openWorktreeStore(path.join(root, 'worktrees.json'))
  const mainKey = 'github.com/acme-org/service'
  const intake = makeIntake({ number: 20, repoKey: mainKey, plan: { items: [
    { role: 'root', included: true, cancelled: false, key: mainKey + '#20', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: mainKey + '#21', repoKey: mainKey },
    { role: 'child', included: true, cancelled: false, key: 'github.com/acme-org/other#22', repoKey: 'github.com/acme-org/other' },
  ] } })
  const summary = {
    id: 'main-summary-1', spaceId: space.id, mainKey, mainNumber: 20, status: 'settled', generatedAt: NOW,
    repos: [{ repoKey: mainKey, candidateId: 'c1', status: 'delivered', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approvedVersion: 'a'.repeat(40), deliveredVersion: 'b'.repeat(40), changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' }],
    remaining: [], mainClose: { at: NOW, eventId: 'evt-1' },
    mainCloseAttempt: { number: 20, state: 'closed', closedAt: NOW, responseAt: NOW },
    planFingerprint: planFingerprintOf(intake),
    receipts: [{ state: 'confirmed', eventId: 'evt-1', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: NOW }],
  }
  const store = openMainSettleStore(path.join(root, 'main-settles.json'))
  const withoutSummary = await planDeliveredCleanup({ space, intake, worktreeStore, mainSettleStore: store, finalMergeStore: { list() { throw new Error('an iteration must not fall back to direct merge records') } } })
  assert.equal(withoutSummary.delivery.settled, false)
  assert.equal(withoutSummary.delivery.blocked[0].code, 'DELIVERY_SUMMARY_REQUIRED')
  store.saveSummary(summary)
  const missingRepo = await planDeliveredCleanup({ space, intake, worktreeStore, mainSettleStore: store })
  assert.equal(missingRepo.delivery.settled, false)
  assert.ok(missingRepo.delivery.blocked.some(item => item.code === 'DELIVERY_SUMMARY_REPO_NOT_DELIVERED'))
  const changedPlan = { ...intake, plan: { items: [...intake.plan.items, { role: 'child', included: true, cancelled: false, key: 'github.com/acme-org/other#24', repoKey: 'github.com/acme-org/other' }] } }
  const stale = await planDeliveredCleanup({ space, intake: changedPlan, worktreeStore, mainSettleStore: store })
  assert.equal(stale.delivery.settled, false)
  assert.ok(stale.delivery.blocked.some(item => item.code === 'PLAN_FINGERPRINT_MISMATCH'))
  store.saveSummary({ ...summary, mainCloseAttempt: null })
  const incomplete = await planDeliveredCleanup({ space, intake, worktreeStore, mainSettleStore: store })
  assert.equal(incomplete.delivery.settled, false)
  assert.ok(incomplete.delivery.blocked.some(item => item.code === 'CLOSE_EVIDENCE_INCOMPLETE'))
  fs.rmSync(root, { recursive: true, force: true })
})
