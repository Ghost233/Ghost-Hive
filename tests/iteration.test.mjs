import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { ensureIterationBranch, syncIterationBranch, iterationBranchName, mainIssueIdentity, prepareIssueWorktree, WorktreePreparationError } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args, options = {}) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, ...options })
}

/** Route Git fetch to the fixture's local bare remote while preserving real FETCH_HEAD and tracking refs. */
function localFetchExec(localRemote) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, options)
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], options)
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head])
    return result
  }
}

async function initFixture({ owner = 'acme-org', repo = 'service' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-iteration-'))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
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
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', `https://github.com/${owner}/${repo}.git`])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  const devTip = (await git(checkout, ['rev-parse', 'refs/remotes/origin/dev'])).stdout.trim()
  return { root, remote, seed, checkout: fs.realpathSync(checkout), home, devTip }
}

function cleanup(t, ...fixtures) {
  t.after(() => { for (const fixture of fixtures) fs.rmSync(fixture.root, { recursive: true, force: true }) })
}

function makeSpace(checkout, { id = 'space-1', owner = 'acme-org', repo = 'service' } = {}) {
  return {
    id,
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: `ws-${id}`,
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: `${repo} 仓库负责人`, sessionId: null },
    },
  }
}

function makeIntake({ number = 21, title = 'Child issue', parentKey = null, spaceId = 'space-1', repoKey = 'github.com/acme-org/service', owner = 'acme-org', repo = 'service', ...rest } = {}) {
  return {
    id: `intake-${repoKey}-${number}`,
    spaceId,
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey,
    host: 'github.com',
    owner,
    repo,
    number,
    url: `https://${repoKey}/issues/${number}`,
    title,
    issueState: 'OPEN',
    parentKey,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
    ...rest,
  }
}

function makeSlot(intake) {
  return { slotId: `slot-${intake.number}`, status: 'granted', spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` }
}

function options(fixture, store, intake, extra = {}) {
  return {
    space: makeSpace(fixture.checkout),
    intake,
    store,
    exec: localFetchExec(fixture.remote),
    env: { PATH: process.env.PATH, HOME: fixture.home, DSH_HOME: path.join(fixture.home, '.dsh') },
    ...extra,
  }
}

async function advanceDev(fixture, file = 'later.txt') {
  fs.writeFileSync(path.join(fixture.seed, file), `${file} change\n`)
  await git(fixture.seed, ['add', '.'])
  await git(fixture.seed, ['commit', '-m', `advance ${file}`])
  await git(fixture.seed, ['push', 'origin', 'dev'])
  return (await git(fixture.seed, ['rev-parse', 'HEAD'])).stdout.trim()
}

async function commitOnBranch(fixture, branch, { file = 'manual.txt', content = 'manual\n', message = 'manual work' } = {}) {
  const worktree = path.join(fixture.root, `manual-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  await git(fixture.checkout, ['worktree', 'add', worktree, branch])
  fs.writeFileSync(path.join(worktree, file), content)
  await git(worktree, ['add', '.'])
  await git(worktree, ['commit', '-m', message])
  const commit = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(fixture.checkout, ['worktree', 'remove', worktree])
  return commit
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, error => error instanceof WorktreePreparationError && error.code === code)
}

test('binds one integration branch per full main issue and target repository', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const first = await ensureIterationBranch(options(fixture, store, main))
  assert.equal(first.branch, 'dev-acme--org-service-14')
  assert.equal(first.commit, fixture.devTip)
  assert.equal(first.record.mainKey, 'github.com/acme-org/service')
  assert.equal(first.record.mainNumber, 14)
  assert.equal(first.record.baseSource, 'remote')
  assert.equal(first.record.baseRef, 'refs/remotes/origin/dev')
  assert.equal(first.record.baseCommit, fixture.devTip)
  assert.equal(store.list().length, 1)

  const child = makeIntake({ number: 21, parentKey: 'github.com/acme-org/service#14' })
  const second = await ensureIterationBranch(options(fixture, store, child))
  assert.equal(second.record.id, first.record.id)
  assert.equal(second.commit, fixture.devTip)
  assert.equal(second.created, false)
  assert.equal(store.list().length, 1)
  assert.equal((await git(fixture.checkout, ['rev-parse', 'refs/heads/dev-acme--org-service-14'])).stdout.trim(), fixture.devTip)

  const explicitMain = makeIntake({ number: 15, title: 'Explicit start' })
  const mainTip = (await git(fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const explicit = await ensureIterationBranch(options(fixture, store, explicitMain, { startPoint: 'HEAD' }))
  assert.equal(explicit.record.baseSource, 'user')
  assert.equal(explicit.commit, mainTip)
  assert.equal(store.list().length, 2)
})

test('same issue number in different main repositories never shares an integration branch', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const childA = makeIntake({ number: 21, parentKey: 'github.com/acme-org/service#14' })
  const childB = makeIntake({ number: 22, parentKey: 'github.com/acme-org/other#14' })
  const a = await ensureIterationBranch(options(fixture, store, childA))
  const b = await ensureIterationBranch(options(fixture, store, childB))
  assert.equal(a.record.mainNumber, b.record.mainNumber)
  assert.notEqual(a.record.mainKey, b.record.mainKey)
  assert.notEqual(a.branch, b.branch)
  assert.equal(store.list().length, 2)

  const manual = await commitOnBranch(fixture, a.branch)
  assert.notEqual(manual, fixture.devTip)
  assert.equal((await ensureIterationBranch(options(fixture, store, childA))).commit, manual)
  const bAgain = await ensureIterationBranch(options(fixture, store, childB))
  assert.equal(bAgain.commit, fixture.devTip)
  assert.notEqual(bAgain.commit, manual)
})

test('a later ticket reuses the latest integration commit while the remote development branch advances', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const first = await ensureIterationBranch(options(fixture, store, main))
  const newDev = await advanceDev(fixture)
  const later = await ensureIterationBranch(options(fixture, store, makeIntake({ number: 21, parentKey: 'github.com/acme-org/service#14' })))
  assert.equal(later.commit, first.commit)
  assert.notEqual(later.commit, newDev)
  assert.equal((await git(fixture.checkout, ['rev-parse', 'refs/remotes/origin/dev'])).stdout.trim(), fixture.devTip)

  const synced = await syncIterationBranch(options(fixture, store, main))
  assert.equal(synced.status, 'fast-forward')
  assert.equal(synced.commit, newDev)
  assert.equal((await ensureIterationBranch(options(fixture, store, main))).commit, newDev)
})

test('explicit sync merges without discarding manual commits on the integration branch', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const iteration = await ensureIterationBranch(options(fixture, store, main))
  const manual = await commitOnBranch(fixture, iteration.branch, { file: 'manual.txt', content: 'keep me\n' })
  const newDev = await advanceDev(fixture)
  const synced = await syncIterationBranch(options(fixture, store, main))
  assert.equal(synced.status, 'merged')
  assert.equal(synced.previous, manual)
  assert.equal(synced.devCommit, newDev)
  const parents = (await git(fixture.checkout, ['rev-list', '--parents', '-n', '1', synced.commit])).stdout.trim().split(' ').slice(1)
  assert.deepEqual(parents.sort(), [manual, newDev].sort())
  assert.equal((await git(fixture.checkout, ['show', `${iteration.branch}:manual.txt`])).stdout, 'keep me\n')
  assert.equal((await git(fixture.checkout, ['show', `${iteration.branch}:later.txt`])).stdout, 'later.txt change\n')
  assert.equal(synced.record.integrationCommit, synced.commit)
})

test('explicit sync leaves the integration branch untouched on conflict', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const iteration = await ensureIterationBranch(options(fixture, store, main))
  const manual = await commitOnBranch(fixture, iteration.branch, { file: 'README.md', content: '# manual\n' })
  fs.writeFileSync(path.join(fixture.seed, 'README.md'), '# remote\n')
  await git(fixture.seed, ['add', '.'])
  await git(fixture.seed, ['commit', '-m', 'conflicting readme'])
  await git(fixture.seed, ['push', 'origin', 'dev'])
  const synced = await syncIterationBranch(options(fixture, store, main))
  assert.equal(synced.status, 'conflict')
  assert.equal(synced.commit, manual)
  assert.equal((await git(fixture.checkout, ['rev-parse', iteration.branch])).stdout.trim(), manual)
  assert.equal(synced.record.lastSync.status, 'conflict')
})

test('two code sub-issues of one single-repo main issue both start from the iteration branch', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const iterationStore = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const childA = makeIntake({ number: 21, title: 'First code child', parentKey: 'github.com/acme-org/service#14' })
  const childB = makeIntake({ number: 22, title: 'Second code child', parentKey: 'github.com/acme-org/service#14' })
  await ensureIterationBranch(options(fixture, iterationStore, main))
  const newDev = await advanceDev(fixture)

  const prepA = await prepareIssueWorktree({
    ...options(fixture, worktreeStore, childA),
    slot: makeSlot(childA),
    iterationStore,
  })
  const prepB = await prepareIssueWorktree({
    ...options(fixture, worktreeStore, childB),
    slot: makeSlot(childB),
    iterationStore,
  })
  assert.equal(prepA.record.baseSource, 'iteration')
  assert.equal(prepB.record.baseSource, 'iteration')
  assert.equal(prepA.record.baseCommit, fixture.devTip)
  assert.equal(prepB.record.baseCommit, fixture.devTip)
  assert.notEqual(prepA.record.baseCommit, newDev)
  assert.notEqual(prepB.record.baseCommit, newDev)
  assert.equal(prepA.record.baseBranch, 'dev-acme--org-service-14')
  assert.equal(prepB.record.baseBranch, 'dev-acme--org-service-14')
  assert.equal(prepA.record.baseRef, 'refs/heads/dev-acme--org-service-14')
  assert.notEqual(prepA.record.branch, prepB.record.branch)
  assert.equal((await git(prepA.record.path, ['rev-parse', 'HEAD'])).stdout.trim(), fixture.devTip)
  assert.equal((await git(prepB.record.path, ['rev-parse', 'HEAD'])).stdout.trim(), fixture.devTip)
  assert.equal(iterationStore.list().length, 1)
})

test('refuses an unregistered integration branch instead of reusing it', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  await git(fixture.checkout, ['branch', iterationBranchName('github.com/acme-org/service', 14), fixture.devTip])
  await rejectsWith(ensureIterationBranch(options(fixture, store, makeIntake({ number: 14 }))), 'ITERATION_BRANCH_EXISTS_UNREGISTERED')
  assert.equal(store.list().length, 0)
})

test('iteration store fails closed on duplicate registrations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-iteration-store-'))
  const file = path.join(root, 'iterations.json')
  const base = {
    id: 'iteration-a',
    spaceId: 'space-1',
    mainKey: 'github.com/acme-org/service',
    mainNumber: 14,
    repoKey: 'github.com/acme-org/service',
    repoIdentity: path.join(root, 'repo.git'),
    path: path.join(root, 'repo'),
    branch: 'dev-acme-org-service-14',
    baseRef: 'refs/remotes/origin/dev',
    baseCommit: 'a'.repeat(40),
    integrationCommit: 'a'.repeat(40),
    status: 'active',
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  }
  for (const records of [
    [base, { ...base, id: 'iteration-b', branch: 'dev-other-14' }],
    [base, { ...base, id: 'iteration-b', mainKey: 'github.com/acme-org/other' }],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, iterations: records }))
    assert.throws(() => openIterationStore(file), /duplicate/)
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, iterations: [base, { ...base, id: 'iteration-b', mainNumber: 15, branch: 'dev-acme-org-service-15' }] }))
  assert.equal(openIterationStore(file).list().length, 2)
  assert.equal(mainIssueIdentity({ repoKey: 'github.com/acme-org/service', number: 7 }).key, 'github.com/acme-org/service')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a planned code child refuses the official branch without iteration context', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const child = makeIntake({ number: 21, parentKey: 'github.com/acme-org/service#14' })
  const planMain = makeIntake({
    number: 14,
    plan: { version: 1, items: [
      { role: 'root', included: true, key: 'github.com/acme-org/service#14' },
      { role: 'child', included: true, key: 'github.com/acme-org/service#21' },
    ] },
  })
  await rejectsWith(prepareIssueWorktree({ ...options(fixture, store, child), slot: makeSlot(child) }), 'ITERATION_STORE_REQUIRED')
  await rejectsWith(prepareIssueWorktree({ ...options(fixture, store, planMain), slot: makeSlot(planMain) }), 'ITERATION_STORE_REQUIRED')
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree')), false)
  assert.equal(store.list().length, 0)
  assert.equal((await git(fixture.checkout, ['branch', '--list', 'issue/*'])).stdout.trim(), '')

  // An independent single issue keeps the existing direct behaviour.
  const independent = makeIntake({ number: 30, title: 'Independent issue' })
  const prepared = await prepareIssueWorktree({ ...options(fixture, store, independent), slot: makeSlot(independent) })
  assert.equal(prepared.record.baseSource, 'remote')
  assert.equal(prepared.record.baseCommit, fixture.devTip)
})

test('worktree preparation applies an explicit start point to the first integration binding only', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const iterationStore = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const child = makeIntake({ number: 21, title: 'Explicit iteration start', parentKey: 'github.com/acme-org/service#14' })
  const mainTip = (await git(fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const prepared = await prepareIssueWorktree({
    ...options(fixture, worktreeStore, child),
    slot: makeSlot(child),
    iterationStore,
    startPoint: 'HEAD',
  })
  assert.equal(prepared.record.baseSource, 'iteration')
  assert.equal(prepared.record.baseCommit, mainTip)
  assert.notEqual(prepared.record.baseCommit, fixture.devTip)
  assert.equal(prepared.record.baseRef, 'refs/heads/dev-acme--org-service-14')
  assert.equal((await git(prepared.record.path, ['rev-parse', 'HEAD'])).stdout.trim(), mainTip)
  const registered = iterationStore.list()[0]
  assert.equal(registered.baseSource, 'user')
  assert.equal(registered.integrationCommit, mainTip)

  // The same full reference with a different start point never moves the existing iteration.
  const childB = makeIntake({ number: 22, title: 'Second child', parentKey: 'github.com/acme-org/service#14' })
  const later = await ensureIterationBranch(options(fixture, iterationStore, childB, { startPoint: fixture.devTip }))
  assert.equal(later.commit, mainTip)
  assert.equal(later.created, false)
  assert.equal((await git(fixture.checkout, ['rev-parse', 'refs/heads/dev-acme--org-service-14'])).stdout.trim(), mainTip)
})

test('a regressed integration tip is refused and later re-adopted only forward', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14 })
  const iteration = await ensureIterationBranch(options(fixture, store, main))
  const manual = await commitOnBranch(fixture, iteration.branch, { file: 'manual.txt', content: 'keep me\n' })
  assert.equal((await ensureIterationBranch(options(fixture, store, main))).commit, manual)

  // Someone resets the branch behind the confirmed integration commit.
  await git(fixture.checkout, ['branch', '-f', iteration.branch, iteration.record.baseCommit])
  await rejectsWith(ensureIterationBranch(options(fixture, store, main)), 'ITERATION_TIP_REGRESSED')
  await rejectsWith(syncIterationBranch(options(fixture, store, main)), 'ITERATION_TIP_REGRESSED')
  assert.equal((await git(fixture.checkout, ['rev-parse', iteration.branch])).stdout.trim(), iteration.record.baseCommit)
  const unchanged = store.getById(iteration.record.id)
  assert.equal(unchanged.integrationCommit, manual)

  // Restoring the confirmed tip and moving forward makes the same full reference usable again.
  await git(fixture.checkout, ['branch', '-f', iteration.branch, manual])
  assert.equal((await ensureIterationBranch(options(fixture, store, main))).commit, manual)
  const forward = await commitOnBranch(fixture, iteration.branch, { file: 'forward.txt', content: 'forward\n', message: 'forward work' })
  const resumed = await ensureIterationBranch(options(fixture, store, main))
  assert.equal(resumed.commit, forward)
  assert.equal(resumed.record.integrationCommit, forward)
  assert.equal((await git(fixture.checkout, ['show', `${iteration.branch}:manual.txt`])).stdout, 'keep me\n')
})

test('sync does not move the reference while another worktree checks the branch out', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const main = makeIntake({ number: 14 })
  const iteration = await ensureIterationBranch(options(fixture, store, main))
  await advanceDev(fixture)
  const holder = path.join(fixture.root, 'holder')
  await git(fixture.checkout, ['worktree', 'add', holder, iteration.branch])
  const synced = await syncIterationBranch(options(fixture, store, main))
  assert.equal(synced.status, 'checked-out')
  assert.equal(synced.commit, undefined)
  assert.equal((await git(fixture.checkout, ['rev-parse', iteration.branch])).stdout.trim(), iteration.record.integrationCommit)
  await git(fixture.checkout, ['worktree', 'remove', '--force', holder])
})

test('distinct full main identities cannot collide on one integration branch name', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const target = makeSpace(fixture.checkout).repo
  const intakeA = makeIntake({ number: 21, repoKey: 'github.com/acme-org/foo-bar', owner: 'acme-org', repo: 'foo-bar', parentKey: 'github.com/acme-org/foo-bar#14' })
  const intakeB = makeIntake({ number: 22, repoKey: 'github.com/acme-org-foo/bar', owner: 'acme-org-foo', repo: 'bar', parentKey: 'github.com/acme-org-foo/bar#14' })
  const nameA = iterationBranchName('github.com/acme-org/foo-bar', 14)
  const nameB = iterationBranchName('github.com/acme-org-foo/bar', 14)
  assert.notEqual(nameA, nameB)
  assert.notEqual(iterationBranchName('github.com/acme-org/foo-bar', 14), iterationBranchName('github.com/acme-org/foo/bar', 14))

  const a = await ensureIterationBranch(options(fixture, store, intakeA, { repo: target }))
  const b = await ensureIterationBranch(options(fixture, store, intakeB, { repo: target }))
  const dotted = await ensureIterationBranch(options(fixture, store, makeIntake({ number: 23, parentKey: 'github.com/acme-org/foo.bar#14' }), { repo: target }))
  const underscored = await ensureIterationBranch(options(fixture, store, makeIntake({ number: 24, parentKey: 'github.com/acme-org/foo_bar#14' }), { repo: target }))
  assert.equal(new Set([a.branch, b.branch, dotted.branch, underscored.branch]).size, 4)
  assert.equal(store.list().length, 4)
  assert.equal((await git(fixture.checkout, ['rev-parse', a.branch])).stdout.trim(), fixture.devTip)
  assert.equal((await git(fixture.checkout, ['rev-parse', b.branch])).stdout.trim(), fixture.devTip)
})

test('iteration branch creation and synchronization refuse a converted coordination repo before any Git or store write', async (t) => {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const store = openIterationStore(path.join(fixture.root, 'state', 'iterations.json'))
  const single = makeSpace(fixture.checkout)
  const main = makeIntake({ number: 14, title: 'Iteration main' })
  const ensured = await ensureIterationBranch(options(fixture, store, main))
  const iterationFile = path.join(fixture.root, 'state', 'iterations.json')
  const beforeConvert = fs.readFileSync(iterationFile, 'utf8')
  await advanceDev(fixture)
  const refsBefore = (await git(fixture.checkout, ['show-ref'])).stdout
  const converted = {
    ...single,
    multiRepoMode: true,
    coordinationRepo: { ...single.repo, owner: null, devBranch: null },
    repo: null,
    businessRepos: [],
  }
  await rejectsWith(syncIterationBranch({ ...options(fixture, store, main), space: converted }), 'COORDINATION_REPO_NOT_BUSINESS')
  assert.equal(fs.readFileSync(iterationFile, 'utf8'), beforeConvert)
  assert.equal((await git(fixture.checkout, ['show-ref'])).stdout, refsBefore)

  const freshStore = openIterationStore(path.join(fixture.root, 'state', 'iterations-fresh.json'))
  await rejectsWith(ensureIterationBranch({ ...options(fixture, freshStore, makeIntake({ number: 15, title: 'Blocked coord main' })), space: converted, startPoint: fixture.devTip }), 'COORDINATION_REPO_NOT_BUSINESS')
  assert.deepEqual(freshStore.list(), [])
  assert.equal((await git(fixture.checkout, ['show-ref'])).stdout, refsBefore)
  assert.equal((await git(fixture.checkout, ['rev-parse', ensured.branch])).stdout.trim(), ensured.commit)
})
