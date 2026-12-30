import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { prepareIssueWorktree, issueBranchName, WorktreePreparationError } from '../plugin/dsh-ghost-hive/lib/worktree.js'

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

async function initFixture({ ignore = 'tracked', owner = 'acme-org', repo = 'service' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-worktree-'))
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
  if (ignore === 'tracked') fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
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
  await git(seed, ['checkout', '-b', 'feature'])
  fs.writeFileSync(path.join(seed, 'feature.txt'), 'feature base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'feature base'])
  await git(seed, ['push', 'origin', 'feature'])
  await git(seed, ['checkout', 'dev'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', `https://github.com/${owner}/${repo}.git`])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  if (ignore === 'exclude') fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '.worktree/\n')
  const devTip = (await git(checkout, ['rev-parse', 'refs/remotes/origin/dev'])).stdout.trim()
  const featureTip = (await git(checkout, ['rev-parse', 'refs/remotes/origin/feature'])).stdout.trim()
  return { root, remote, seed, checkout: fs.realpathSync(checkout), home, devTip, featureTip }
}

function makeSpace(checkout, id = 'space-1', { owner = 'acme-org', repo = 'service' } = {}) {
  return {
    id,
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      repoName: 'service',
      displayName: 'service',
      remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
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
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
    ...overrides,
  }
}

function makeSlot(intake, overrides = {}) {
  return {
    slotId: 'slot-1',
    status: 'granted',
    spaceId: intake.spaceId,
    issueKey: `${intake.repoKey}#${intake.number}`,
    acquiredAt: '2026-12-21T10:00:02.000Z',
    ...overrides,
  }
}

function prepareOptions(fixture, { space, intake, slot, store, postCreate, startPoint, exec, env, allowRecovery } = {}) {
  const realIntake = intake ?? makeIntake()
  const options = {
    space: space ?? makeSpace(fixture.checkout),
    intake: realIntake,
    slot: slot === undefined ? makeSlot(realIntake) : slot,
    store: store ?? openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json')),
    exec: exec ?? localFetchExec(fixture.remote),
    env: env ?? { PATH: process.env.PATH, HOME: fixture.home, DSH_HOME: path.join(fixture.home, '.dsh') },
  }
  if (postCreate !== undefined) options.postCreate = postCreate
  if (startPoint !== undefined) options.startPoint = startPoint
  if (allowRecovery !== undefined) options.allowRecovery = allowRecovery
  return options
}

function writeHook(fixture, { failFirst = false, delayMs = 0 } = {}) {
  const marker = path.join(fixture.root, 'hook-runs.log')
  const flag = path.join(fixture.root, 'hook-fail-once.flag')
  if (failFirst) fs.writeFileSync(flag, '1')
  const hook = path.join(fixture.root, 'post-create.mjs')
  fs.writeFileSync(hook, [
    "import fs from 'node:fs'",
    `const marker = ${JSON.stringify(marker)}`,
    `const flag = ${JSON.stringify(flag)}`,
    `await new Promise(resolve => setTimeout(resolve, ${delayMs}))`,
    "fs.appendFileSync(marker, 'run\\n')",
    'if (fs.existsSync(flag)) { fs.rmSync(flag); process.exit(3) }',
    "fs.appendFileSync(marker, 'ok\\n')",
    '',
  ].join('\n'))
  return { hook, marker, postCreate: `node ${JSON.stringify(hook)}` }
}


function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** Snapshot regular file hashes and git index/status of a worktree without running git write ops. */
function treeSnapshot(root) {
  const out = {}
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out[path.relative(root, full)] = sha256Buffer(fs.readFileSync(full))
      else out[path.relative(root, full)] = `non-regular:${entry.isSymbolicLink() ? 'symlink' : 'other'}`
    }
  }
  walk(root)
  return out
}

function adminFilesSnapshot(adminDir) {
  const out = {}
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(adminDir, full)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out[rel] = sha256Buffer(fs.readFileSync(full))
    }
  }
  walk(adminDir)
  return out
}

async function breakReverseLink(fixture, worktreePath, stalePath) {
  const adminPath = path.resolve(worktreePath, (fs.readFileSync(path.join(worktreePath, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()))
  const backlink = path.join(adminPath, 'gitdir')
  fs.writeFileSync(backlink, `${stalePath}\n`)
  return { adminPath, backlink }
}
async function mainSnapshot(checkout) {
  return {
    head: (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(),
    branch: (await git(checkout, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim(),
    status: (await git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout,
  }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, error => error instanceof WorktreePreparationError && error.code === code)
}

async function prepareOnce(t, options = {}) {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const result = await prepareIssueWorktree(prepareOptions(fixture, { store, ...options }))
  return { fixture, store, result, record: result.record }
}

async function rejectsWithError(promise, code) {
  let failure
  await assert.rejects(promise, error => {
    failure = error
    return error instanceof WorktreePreparationError && error.code === code
  })
  return failure
}

function adminDirOf(fixture, record) {
  return path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path))
}

test('worktree preparation rejects a cleared execution before creating a registration or branch', async t => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const options = prepareOptions(fixture)
  await assert.rejects(prepareIssueWorktree({
    ...options,
    assertRegistrationCurrent() { throw new Error('original execution cleared') },
  }), /original execution cleared/)
  assert.deepEqual(options.store.list(), [])
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree', 'issue-21')), false)
  assert.equal((await git(fixture.checkout, ['branch', '--list', 'issue/21-*'])).stdout, '')
})

test('a converted single repo cannot prepare a business worktree for its historical started intake, even with an explicit start point', async t => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const single = makeSpace(fixture.checkout)
  const converted = {
    ...single,
    multiRepoMode: true,
    coordinationRepo: { ...single.repo, owner: null, devBranch: null },
    repo: null,
    businessRepos: [],
  }
  const intake = makeIntake({ number: 12, title: 'old single task' })
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const refsBefore = (await git(fixture.checkout, ['show-ref'])).stdout
  const statusBefore = (await git(fixture.checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { space: converted, intake, store, startPoint: fixture.devTip })), 'COORDINATION_REPO_NOT_BUSINESS')
  assert.deepEqual(store.list(), [])
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree')), false)
  assert.equal((await git(fixture.checkout, ['show-ref'])).stdout, refsBefore)
  assert.equal((await git(fixture.checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout, statusBefore)
})

test('pinned worktree fetch uses the repository account without inherited GitHub overrides', async t => {
  const f = await initFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.checkout, '.ghswitch'), 'alice\n')
  const local = localFetchExec(f.remote)
  let fetched = false
  const exec = async (file, args, options) => {
    if (args.includes('fetch')) {
      assert.equal(options.env.GH_CONFIG_DIR, undefined)
      assert.equal(options.env.GH_TOKEN, undefined)
      assert.equal(options.env.GIT_TERMINAL_PROMPT, '0')
      fetched = true
    }
    return local(file, args, options)
  }
  const env = { PATH: process.env.PATH, HOME: f.home, GH_CONFIG_DIR: '/tmp/foreign-account', GH_TOKEN: 'fixture' }
  await prepareIssueWorktree(prepareOptions(f, { exec, env }))
  assert.equal(fetched, true)
})

test('prepares one in-repo worktree from the fetched remote dev tip and leaves the main checkout unchanged', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const hook = writeHook(fixture)
  const mainBefore = await mainSnapshot(fixture.checkout)

  const result = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: hook.postCreate }))
  assert.equal(result.prepared, true)
  assert.equal(result.created, true)
  assert.equal(result.initializationRan, true)
  const record = result.record
  assert.equal(record.path, path.join(fixture.checkout, '.worktree', 'issue-21'))
  assert.equal(record.branch, 'issue/21-prepare-isolated-worktree')
  assert.equal(record.baseCommit, fixture.devTip)
  assert.equal(record.baseRef, 'refs/remotes/origin/dev')
  assert.equal(record.baseSource, 'remote')
  assert.equal(record.baseRemote, 'origin')
  assert.equal(record.baseBranch, 'dev')
  assert.equal(record.slotId, 'slot-1')
  assert.equal(record.status, 'ready')
  assert.equal(record.initialization.status, 'done')
  assert.equal(record.initialization.attempts, 1)
  assert.equal(record.initialization.lastExitCode, 0)
  assert.equal((await git(record.path, ['rev-parse', 'HEAD'])).stdout.trim(), fixture.devTip)
  assert.equal((await git(record.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), record.branch)
  assert.deepEqual(await mainSnapshot(fixture.checkout), mainBefore)
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\nok\n')

  // The remote advances, but the registered scene keeps its verified start point and completed init.
  fs.writeFileSync(path.join(fixture.seed, 'later.txt'), 'later\n')
  await git(fixture.seed, ['add', '.'])
  await git(fixture.seed, ['commit', '-m', 'later'])
  await git(fixture.seed, ['push', 'origin', 'dev'])
  const retry = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: hook.postCreate }))
  assert.equal(retry.record.id, record.id)
  assert.equal(retry.record.baseCommit, fixture.devTip)
  assert.equal(retry.record.createdAt, record.createdAt)
  assert.equal(retry.initializationRan, false)
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\nok\n')
})

test('creates nothing without a granted slot or a recorded start intent', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const intake = makeIntake()
  const target = path.join(fixture.checkout, '.worktree')

  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake, slot: null })), 'SLOT_REQUIRED')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake, slot: makeSlot(intake, { status: 'held' }) })), 'SLOT_REQUIRED')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake, slot: makeSlot(intake, { issueKey: 'github.com/acme-org/service#99' }) })), 'SLOT_MISMATCH')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake, slot: makeSlot(intake, { spaceId: 'space-2' }) })), 'SLOT_MISMATCH')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake, slot: makeSlot(intake, { expiresAt: '2000-01-01T00:00:00.000Z' }) })), 'SLOT_EXPIRED')
  const queued = makeIntake({ startIntent: { requested: false, requestedAt: null, sessionId: null, model: null } })
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake: queued })), 'START_NOT_REQUESTED')
  const notTaken = makeIntake({ takeover: { state: 'observed' } })
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store, intake: notTaken })), 'INTAKE_REQUIRED')

  assert.equal(fs.existsSync(target), false)
  assert.equal(store.list().length, 0)
  assert.equal((await git(fixture.checkout, ['branch', '--list', 'issue/*'])).stdout.trim(), '')
})

test('hive-init checks a bound repository, commits once and refuses remote drift', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const dir = path.join(f.home, 'custom hive')
  fs.mkdirSync(dir, { recursive: true })
  const space = makeSpace(f.checkout)
  fs.writeFileSync(path.join(dir, 'spaces.json'), JSON.stringify({ version: 1, spaces: [space] }))
  const run = (...args) => execFileAsync(process.execPath, ['plugin/dsh-ghost-hive/skills/hive-init/init.mjs', path.join(dir, 'spaces.json'), space.id, ...args],
    { env: { ...process.env, DSH_HOME: f.home } })
  const head = async () => (await git(f.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const before = await head()
  assert.match((await run('service', '--check')).stdout, /缺少规则/)
  assert.equal(await head(), before)
  assert.match((await run('acme-org/service')).stdout, /已提交/)
  const commit = await head()
  assert.notEqual(commit, before)
  assert.match((await run('--all')).stdout, /已覆盖/)
  assert.equal(await head(), commit)
  assert.equal(fs.existsSync(path.join(f.checkout, '.worktree')), false)
  await git(f.checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/other.git'])
  await assert.rejects(run('service'), /REMOTE_MISMATCH/)
  assert.equal(await head(), commit)
})

test('a hook cannot include an unrelated edit in the ignore commit', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const head = () => git(f.checkout, ['rev-parse', 'HEAD']).then(r => r.stdout)
  const before = await head()
  fs.writeFileSync(path.join(f.checkout, 'notes.txt'), 'private')
  fs.writeFileSync(path.join(f.checkout, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit add -- notes.txt\n', { mode: 0o755 })
  await rejectsWith(prepareIssueWorktree(prepareOptions(f)), 'WORKTREE_IGNORE_COMMIT_FAILED')
  assert.equal(await head(), before)
  assert.equal((await git(f.checkout, ['status', '--porcelain'])).stdout, '?? notes.txt\n')
})

test('a concurrent edit after staging cannot enter the ignore commit', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const options = prepareOptions(f)
  const exec = (file, args, opts) => {
    if (args.includes('update-ref') && args.includes('-m')) fs.appendFileSync(path.join(f.checkout, '.gitignore'), 'private/\n')
    return options.exec(file, args, opts)
  }
  await prepareIssueWorktree({ ...options, exec })
  assert.equal((await git(f.checkout, ['show', 'HEAD:.gitignore'])).stdout, '/.worktree/\n')
  assert.equal(fs.readFileSync(path.join(f.checkout, '.gitignore'), 'utf8'), '/.worktree/\nprivate/\n')
})

test('missing ignore rule is committed once before concurrent issues, leaving staged changes alone', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const repo = f.checkout
  const before = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  fs.appendFileSync(path.join(repo, 'README.md'), 'staged\n')
  await git(repo, ['add', 'README.md'])
  fs.appendFileSync(path.join(repo, 'README.md'), 'unstaged\n')
  const status = async () => (await git(repo, ['status', '--porcelain'])).stdout
  const original = await status()
  const first = prepareOptions(f)
  const second = prepareOptions(f, { store: first.store, intake: makeIntake({ number: 22, id: 'other' }) })
  const results = await Promise.all([first, second].map(prepareIssueWorktree))
  assert.ok(results.every(r => r.prepared && r.record.baseCommit === f.devTip))
  await prepareIssueWorktree(first)
  assert.equal((await git(repo, ['rev-parse', 'HEAD^'])).stdout.trim(), before)
  assert.equal((await git(repo, ['diff', '--name-only', 'HEAD^', 'HEAD'])).stdout, '.gitignore\n')
  assert.equal((await git(repo, ['show', 'HEAD:.gitignore'])).stdout, '/.worktree/\n')
  assert.equal(await status(), original)
})

test('missing ignore rule preserves existing lines and a failed commit can retry', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const file = path.join(f.checkout, '.gitignore')
  fs.writeFileSync(file, 'cache/\r\noutput/')
  await git(f.checkout, ['add', '.gitignore'])
  await git(f.checkout, ['commit', '-m', 'existing'])
  const opts = prepareOptions(f)
  const failCommit = (file, args, options) => args.includes('commit-tree') ? { code: 1, stderr: 'rejected' } : opts.exec(file, args, options)
  await rejectsWith(prepareIssueWorktree({ ...opts, exec: failCommit }), 'WORKTREE_IGNORE_COMMIT_FAILED')
  assert.equal(fs.readFileSync(file, 'utf8'), 'cache/\r\noutput/')
  assert.equal((await git(f.checkout, ['status', '--porcelain'])).stdout, '')
  assert.equal(opts.store.list().length, 0)
  assert.ok((await prepareIssueWorktree(opts)).prepared)
  assert.equal(fs.readFileSync(file, 'utf8'), 'cache/\r\noutput/\r\n/.worktree/\r\n')
})

test('missing ignore rule never commits a dirty file or follows a link', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const file = path.join(f.checkout, '.gitignore')
  const outside = path.join(f.root, 'outside')
  fs.writeFileSync(outside, 'user data')
  fs.symlinkSync(outside, file)
  const opts = prepareOptions(f)
  await rejectsWith(prepareIssueWorktree(opts), 'WORKTREE_IGNORE_COMMIT_FAILED')
  assert.equal(fs.readFileSync(outside, 'utf8'), 'user data')
  fs.unlinkSync(file)
  fs.writeFileSync(file, 'staged\n')
  await git(f.checkout, ['add', '.gitignore'])
  fs.appendFileSync(file, 'not staged\n')
  await rejectsWith(prepareIssueWorktree(opts), 'WORKTREE_IGNORE_COMMIT_FAILED')
  assert.equal((await git(f.checkout, ['show', ':.gitignore'])).stdout, 'staged\n')
  assert.equal(fs.readFileSync(file, 'utf8'), 'staged\nnot staged\n')
  assert.equal(opts.store.list().length, 0)
})

test('missing ignore rule does not commit when the worktree root is a file', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.checkout, '.worktree'), 'keep')
  await rejectsWith(prepareIssueWorktree(prepareOptions(f)), 'WORKTREE_DIR_UNAVAILABLE')
  assert.equal(fs.existsSync(path.join(f.checkout, '.gitignore')), false)
})

test('missing ignore rule rolls back a new file when a real hook rejects the commit', async t => {
  const f = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.checkout, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await rejectsWith(prepareIssueWorktree(prepareOptions(f)), 'WORKTREE_IGNORE_COMMIT_FAILED')
  assert.equal(fs.existsSync(path.join(f.checkout, '.gitignore')), false)
  assert.equal((await git(f.checkout, ['status', '--porcelain'])).stdout, '')
})

test('reuses an existing local ignore rule without creating a commit', async t => {
  const fixture = await initFixture({ ignore: 'none' })
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const head = await git(fixture.checkout, ['rev-parse', 'HEAD'])
  const exclude = path.join(fixture.checkout, '.git', 'info', 'exclude')
  const before = fs.readFileSync(exclude, 'utf8')
  fs.appendFileSync(exclude, '.worktree/\n')
  const result = await prepareIssueWorktree(prepareOptions(fixture, { store }))
  assert.equal(result.prepared, true)
  assert.equal(fs.readFileSync(exclude, 'utf8'), `${before}.worktree/\n`)
  assert.equal((await git(fixture.checkout, ['rev-parse', 'HEAD'])).stdout, head.stdout)
})

test('keeps a failed scene and resumes the same registration without repeating a completed init', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const hook = writeHook(fixture, { failFirst: true })
  let failure
  await assert.rejects(
    prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: hook.postCreate })),
    error => { failure = error; return error.code === 'INITIALIZATION_FAILED' },
  )
  assert.equal(failure.exitCode, 3)
  const failed = store.list()[0]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.initialization.status, 'failed')
  assert.equal(failed.initialization.attempts, 1)
  assert.equal(failed.initialization.lastExitCode, 3)
  assert.equal(failed.creation.completed, true)
  assert.equal(fs.existsSync(failed.path), true)
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\n')

  fs.writeFileSync(path.join(failed.path, 'keep.txt'), 'keep\n')
  const resume = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: hook.postCreate }))
  assert.equal(resume.record.id, failed.id)
  assert.equal(resume.record.path, failed.path)
  assert.equal(resume.record.branch, failed.branch)
  assert.equal(resume.record.baseCommit, failed.baseCommit)
  assert.equal(resume.record.createdAt, failed.createdAt)
  assert.equal(resume.record.initialization.attempts, 2)
  assert.equal(resume.record.initialization.status, 'done')
  assert.equal(fs.readFileSync(path.join(failed.path, 'keep.txt'), 'utf8'), 'keep\n')
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\nrun\nok\n')

  const third = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: hook.postCreate }))
  assert.equal(third.initializationRan, false)
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\nrun\nok\n')
})

test('concurrent preparations for one issue serialize and initialize once', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const hook = writeHook(fixture, { delayMs: 300 })
  const options = prepareOptions(fixture, { store, postCreate: hook.postCreate })
  const [first, second] = await Promise.all([
    prepareIssueWorktree(options),
    prepareIssueWorktree(options),
  ])
  assert.equal(first.record.id, second.record.id)
  assert.equal(store.list().length, 1)
  assert.equal(fs.readFileSync(hook.marker, 'utf8'), 'run\nok\n')
})

test('a failed worktree creation stays registered and resumes without re-registering', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  let failed = false
  const baseExec = localFetchExec(fixture.remote)
  const flakyExec = async (file, args, options) => {
    if (!failed && args.includes('worktree') && args.includes('add')) {
      failed = true
      const error = new Error('simulated git failure')
      error.code = 128
      error.stderr = 'simulated failure'
      throw error
    }
    return baseExec(file, args, options)
  }
  await assert.rejects(
    prepareIssueWorktree(prepareOptions(fixture, { store, exec: flakyExec })),
    error => error.code === 'WORKTREE_CREATE_FAILED',
  )
  const failedRecord = store.list()[0]
  assert.equal(failedRecord.status, 'failed')
  assert.equal(failedRecord.creation.completed, false)
  assert.equal(failedRecord.baseCommit, fixture.devTip)
  assert.equal(fs.existsSync(failedRecord.path), false)

  const retry = await prepareIssueWorktree(prepareOptions(fixture, { store }))
  assert.equal(retry.record.id, failedRecord.id)
  assert.equal(retry.record.baseCommit, failedRecord.baseCommit)
  assert.equal(retry.record.branch, failedRecord.branch)
  assert.equal(retry.record.createdAt, failedRecord.createdAt)
  assert.equal(retry.record.creation.completed, true)
  assert.equal(retry.record.status, 'ready')
  assert.equal((await git(retry.record.path, ['rev-parse', 'HEAD'])).stdout.trim(), fixture.devTip)
})

test('never overwrites an unregistered path or branch, or a registration owned by another space', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const target = path.join(fixture.checkout, '.worktree', 'issue-21')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'user-file.txt'), 'mine\n')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_PATH_EXISTS')
  assert.equal(fs.readFileSync(path.join(target, 'user-file.txt'), 'utf8'), 'mine\n')
  assert.equal(store.list().length, 0)
  fs.rmSync(target, { recursive: true })

  const branch = issueBranchName(21, 'Prepare isolated worktree')
  await git(fixture.checkout, ['branch', branch, fixture.devTip])
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'BRANCH_EXISTS_UNREGISTERED')
  assert.equal(store.list().length, 0)
  await git(fixture.checkout, ['branch', '-D', branch])

  const registered = store.register({
    spaceId: 'space-2',
    spaceName: 'Beta',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 21,
    issueUrl: 'https://github.com/acme-org/service/issues/21',
    title: 'Prepare isolated worktree',
    path: target,
    repoIdentity: path.join(fixture.checkout, '.git'),
    branch: 'issue/21-other-space',
    baseRef: 'refs/remotes/origin/dev',
    baseCommit: fixture.devTip,
    baseSource: 'remote',
  }).record
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'REGISTERED_OWNERSHIP_CONFLICT')
  assert.deepEqual(store.getByIssue('github.com/acme-org/service', 21), registered)
})

test('records an explicit start point and the actual worktree commit', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const mainTip = (await git(fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const result = await prepareIssueWorktree(prepareOptions(fixture, { store, startPoint: 'HEAD' }))
  assert.equal(result.record.baseSource, 'user')
  assert.equal(result.record.baseCommit, mainTip)
  assert.notEqual(result.record.baseCommit, fixture.devTip)
  assert.equal((await git(result.record.path, ['rev-parse', 'HEAD'])).stdout.trim(), mainTip)
})

test('keeps a dirty main checkout byte-for-byte in place', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  fs.appendFileSync(path.join(fixture.checkout, 'README.md'), 'local edit\n')
  fs.writeFileSync(path.join(fixture.checkout, 'untracked.txt'), 'untracked\n')
  const before = await mainSnapshot(fixture.checkout)
  const readme = fs.readFileSync(path.join(fixture.checkout, 'README.md'), 'utf8')
  await prepareIssueWorktree(prepareOptions(fixture, { store }))
  assert.deepEqual(await mainSnapshot(fixture.checkout), before)
  assert.equal(fs.readFileSync(path.join(fixture.checkout, 'README.md'), 'utf8'), readme)
  assert.equal(fs.readFileSync(path.join(fixture.checkout, 'untracked.txt'), 'utf8'), 'untracked\n')
})

test('two independent repositories can prepare the same issue number and title', async (t) => {
  const first = await initFixture()
  const second = await initFixture({ repo: 'other' })
  t.after(() => {
    fs.rmSync(first.root, { recursive: true, force: true })
    fs.rmSync(second.root, { recursive: true, force: true })
  })
  const store = openWorktreeStore(path.join(first.root, 'state', 'worktrees.json'))
  const intakeA = makeIntake()
  const intakeB = makeIntake({ id: 'intake-2', spaceId: 'space-2', spaceName: 'Beta 单仓空间', repoKey: 'github.com/acme-org/other', repo: 'other' })
  const a = await prepareIssueWorktree(prepareOptions(first, { store, space: makeSpace(first.checkout, 'space-1'), intake: intakeA }))
  const b = await prepareIssueWorktree(prepareOptions(second, { store, space: makeSpace(second.checkout, 'space-2', { repo: 'other' }), intake: intakeB }))
  assert.equal(a.record.branch, b.record.branch)
  assert.notEqual(a.record.repoIdentity, b.record.repoIdentity)
  assert.equal(store.list().length, 2)
})

test('re-verifies ignore rules and the registered directory before resuming', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const first = await prepareIssueWorktree(prepareOptions(fixture, { store }))
  const registered = store.getById(first.record.id)

  fs.writeFileSync(path.join(fixture.checkout, '.gitignore'), '')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_NOT_IGNORED')
  assert.deepEqual(store.getById(registered.id), registered)

  fs.writeFileSync(path.join(fixture.checkout, '.gitignore'), '.worktree/\n')
  fs.renameSync(registered.path, `${registered.path}-moved`)
  fs.mkdirSync(registered.path)
  fs.writeFileSync(path.join(registered.path, 'replacement.txt'), 'replacement\n')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_INVALID')
  assert.deepEqual(store.getById(registered.id), registered)
  assert.equal(fs.readFileSync(path.join(registered.path, 'replacement.txt'), 'utf8'), 'replacement\n')
})

test('refuses a fork-rewritten effective remote before fetching or registering', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  await git(fixture.checkout, ['update-ref', '-d', 'refs/remotes/origin/dev'])
  // Real Git URL rewrite: the configured URL still names the bound repo, the effective fetch target does not.
  await git(fixture.checkout, ['config', 'url.https://github.com/fork-owner/service.git.insteadOf', 'https://github.com/acme-org/service.git'])
  assert.equal((await git(fixture.checkout, ['remote', 'get-url', '--all', 'origin'])).stdout.trim(), 'https://github.com/fork-owner/service.git')
  await rejectsWith(prepareIssueWorktree(prepareOptions(fixture, { store })), 'REMOTE_MISMATCH')
  assert.equal(fs.existsSync(path.join(fixture.checkout, '.worktree')), false)
  assert.equal(store.list().length, 0)
  let trackingMissing = false
  try { await git(fixture.checkout, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/dev']) } catch { trackingMissing = true }
  assert.equal(trackingMissing, true)
})

test('does not auto-run an executable checked out from the remote', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  fs.mkdirSync(path.join(fixture.seed, '.hive'))
  const repoHook = path.join(fixture.seed, '.hive', 'post-create')
  fs.writeFileSync(repoHook, '#!/bin/sh\necho ran > .hive-ran\n')
  fs.chmodSync(repoHook, 0o755)
  await git(fixture.seed, ['add', '.'])
  await git(fixture.seed, ['commit', '-m', 'add repo hook'])
  await git(fixture.seed, ['push', 'origin', 'dev'])

  const result = await prepareIssueWorktree(prepareOptions(fixture, { store }))
  assert.equal(result.record.initialization.status, 'skipped')
  assert.equal(fs.existsSync(path.join(result.record.path, '.hive-ran')), false)
})

test('runs only an explicit hook with a minimal environment and redacted output', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const envOut = path.join(fixture.root, 'hook-env.json')
  const hook = path.join(fixture.root, 'env-hook.mjs')
  fs.writeFileSync(hook, [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({`,
    "  ghToken: process.env.GH_TOKEN ?? null,",
    "  githubToken: process.env.GITHUB_TOKEN ?? null,",
    "  sshAuthSock: process.env.SSH_AUTH_SOCK ?? null,",
    "  hiveIssue: process.env.HIVE_ISSUE ?? null,",
    "  pathPresent: Boolean(process.env.PATH),",
    "}))",
    "console.log('token=super-secret-token https://user:pass@example.test/x')",
    '',
  ].join('\n'))
  const env = { PATH: process.env.PATH, HOME: fixture.home, GH_TOKEN: 'super-secret-token', GITHUB_TOKEN: 'another-secret', SSH_AUTH_SOCK: '/tmp/agent.sock' }
  const result = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: `node ${JSON.stringify(hook)}`, env }))
  const captured = JSON.parse(fs.readFileSync(envOut, 'utf8'))
  assert.equal(captured.ghToken, null)
  assert.equal(captured.githubToken, null)
  assert.equal(captured.sshAuthSock, null)
  assert.equal(captured.hiveIssue, 'acme-org/service#21')
  assert.equal(captured.pathPresent, true)
  const output = result.record.initialization.lastOutput
  assert.equal(output.includes('super-secret-token'), false)
  assert.equal(output.includes('user:pass'), false)
})

test('serializes fetches per repository so concurrent issues cannot cross-verify FETCH_HEAD', async (t) => {
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const devSpace = makeSpace(fixture.checkout, 'space-dev')
  const featureSpace = makeSpace(fixture.checkout, 'space-feature')
  featureSpace.repo.devBranch = { name: 'feature', source: 'remote', ref: 'refs/remotes/origin/feature', remote: 'origin' }
  const devIntake = makeIntake({ number: 21, spaceId: 'space-dev' })
  const featureIntake = makeIntake({ id: 'intake-2', number: 22, spaceId: 'space-feature' })
  let fetchCalls = 0
  const baseExec = localFetchExec(fixture.remote)
  const delayedExec = async (file, args, options) => {
    const result = await baseExec(file, args, options)
    if (args.includes('fetch')) {
      fetchCalls += 1
      if (fetchCalls === 1) await new Promise(resolve => setTimeout(resolve, 300))
    }
    return result
  }
  const [dev, feature] = await Promise.all([
    prepareIssueWorktree(prepareOptions(fixture, { store, space: devSpace, intake: devIntake, exec: delayedExec })),
    prepareIssueWorktree(prepareOptions(fixture, { store, space: featureSpace, intake: featureIntake, exec: delayedExec })),
  ])
  assert.equal(dev.record.baseCommit, fixture.devTip)
  assert.equal(feature.record.baseCommit, fixture.featureTip)
})

test('worktree store fails closed on corrupt or duplicate registrations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-worktree-store-'))
  const file = path.join(root, 'worktrees.json')
  const base = {
    id: 'worktree-a',
    spaceId: 'space-1',
    repoKey: 'github.com/acme-org/service',
    number: 21,
    repoIdentity: path.join(root, 'repo.git'),
    path: path.join(root, 'issue-21'),
    branch: 'issue/21',
    baseRef: 'refs/remotes/origin/dev',
    baseCommit: 'a'.repeat(40),
    status: 'ready',
    initialization: { status: 'done' },
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  }
  const cases = [
    [{ ...base, baseCommit: 'not-a-commit' }, /invalid base commit/],
    [base, { ...base, id: 'worktree-b', path: path.join(root, 'issue-22'), branch: 'issue/22' }, /duplicate issue registration/],
    [base, { ...base, id: 'worktree-b', number: 22, branch: 'issue/22' }, /duplicate worktree path/],
  ]
  for (const entry of cases) {
    const records = Array.isArray(entry[0]) ? entry[0] : entry.slice(0, -1)
    const pattern = entry.at(-1)
    fs.writeFileSync(file, JSON.stringify({ version: 1, worktrees: records }))
    assert.throws(() => openWorktreeStore(file), pattern)
  }
  fs.writeFileSync(file, '{not json')
  assert.throws(() => openWorktreeStore(file))
  fs.rmSync(root, { recursive: true, force: true })
})

test('keeps a missing registered worktree blocked and preserves admin evidence', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.writeFileSync(path.join(record.path, 'work.txt'), 'done\n')
  await git(record.path, ['add', '.'])
  await git(record.path, ['commit', '-m', 'issue work'])
  const branchTip = (await git(fixture.checkout, ['rev-parse', record.branch])).stdout.trim()
  const adminDir = adminDirOf(fixture, record)
  const adminBefore = fs.readdirSync(adminDir).sort()
  fs.rmSync(record.path, { recursive: true })

  const failure = await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'RECOVERY_REQUIRES_USER_DECISION')
  assert.equal(failure.evidence.branchTip, branchTip)
  assert.deepEqual(failure.evidence.unverified, ['unstaged-and-untracked-files-in-missing-directory'])
  assert.match(failure.message, /未收到用户决定/)
  assert.deepEqual(store.getById(record.id), record)
  assert.equal(fs.existsSync(record.path), false)
  assert.deepEqual(fs.readdirSync(adminDir).sort(), adminBefore)
  assert.equal((await git(fixture.checkout, ['rev-parse', record.branch])).stdout.trim(), branchTip)
})

test('an explicit permission alone does not recover while unstaged and untracked evidence is unverifiable', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.writeFileSync(path.join(record.path, 'work.txt'), 'done\n')
  await git(record.path, ['add', '.'])
  await git(record.path, ['commit', '-m', 'issue work'])
  const branchTip = (await git(fixture.checkout, ['rev-parse', record.branch])).stdout.trim()
  const mainBefore = await mainSnapshot(fixture.checkout)
  const adminDir = adminDirOf(fixture, record)
  const adminBefore = fs.readdirSync(adminDir).sort()
  fs.rmSync(record.path, { recursive: true })

  const failure = await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_REQUIRES_USER_DECISION')
  assert.match(failure.message, /没有可核实的保全证据/)
  assert.deepEqual(store.getById(record.id), record)
  assert.equal(fs.existsSync(record.path), false)
  assert.deepEqual(fs.readdirSync(adminDir).sort(), adminBefore)
  assert.deepEqual(await mainSnapshot(fixture.checkout), mainBefore)
  assert.equal((await git(fixture.checkout, ['rev-parse', record.branch])).stdout.trim(), branchTip)
})

test('refuses recovery while the damaged index holds staged work and keeps it readable', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.writeFileSync(path.join(record.path, 'staged.txt'), 'keep\n')
  await git(record.path, ['add', 'staged.txt'])
  const adminDir = adminDirOf(fixture, record)
  fs.rmSync(record.path, { recursive: true })

  const failure = await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_INDEX_UNSAFE')
  assert.equal(failure.exitCode, 1)
  assert.deepEqual(store.getById(record.id), record)
  assert.equal(fs.existsSync(record.path), false)
  const staged = await git(fixture.checkout, ['--git-dir', adminDir, '--work-tree', record.path, 'diff-index', '--cached', '--stat', record.branch])
  assert.ok(staged.stdout.includes('staged.txt'))
})

test('refuses recovery when the damaged worktree HEAD is a detached commit outside the branch', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  await git(record.path, ['checkout', '--detach'])
  fs.writeFileSync(path.join(record.path, 'detached.txt'), 'keep\n')
  await git(record.path, ['add', 'detached.txt'])
  await git(record.path, ['commit', '-m', 'detached work'])
  const detached = (await git(record.path, ['rev-parse', 'HEAD'])).stdout.trim()
  fs.rmSync(record.path, { recursive: true })

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_HEAD_UNSAFE')
  assert.equal((await git(fixture.checkout, ['cat-file', '-e', detached])).stdout.trim(), '')
  assert.deepEqual(store.getById(record.id), record)
})

test('refuses recovery when the reflog records a reset-away commit', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.writeFileSync(path.join(record.path, 'second.txt'), 'second\n')
  await git(record.path, ['add', '.'])
  await git(record.path, ['commit', '-m', 'second'])
  const resetAway = (await git(record.path, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(record.path, ['reset', '--hard', 'HEAD~1'])
  fs.rmSync(record.path, { recursive: true })

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_REFLOG_UNSAFE')
  await git(fixture.checkout, ['cat-file', '-e', resetAway])
  assert.deepEqual(store.getById(record.id), record)
})

test('never overwrites an occupied registered path when recovery is allowed', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.rmSync(record.path, { recursive: true })
  fs.mkdirSync(record.path)
  fs.writeFileSync(path.join(record.path, 'replacement.txt'), 'replacement\n')

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'WORKTREE_INVALID')
  assert.equal(fs.readFileSync(path.join(record.path, 'replacement.txt'), 'utf8'), 'replacement\n')
  assert.deepEqual(store.getById(record.id), record)
})

test('treats a native empty directory at the registered path as occupied', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.rmSync(record.path, { recursive: true })
  fs.mkdirSync(record.path)

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'WORKTREE_INVALID')
  assert.equal(fs.existsSync(record.path), true)
  assert.deepEqual(fs.readdirSync(record.path), [])
})

test('refuses recovery when the issue branch no longer exists', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.rmSync(record.path, { recursive: true })
  await git(fixture.checkout, ['update-ref', '-d', `refs/heads/${record.branch}`])

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_BRANCH_MISSING')
  assert.deepEqual(store.getById(record.id), record)
})

test('refuses recovery when the Git admin metadata is gone', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  fs.rmSync(record.path, { recursive: true })
  await git(fixture.checkout, ['worktree', 'prune'])

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_EVIDENCE_MISSING')
  assert.equal((await git(fixture.checkout, ['rev-parse', '--verify', record.branch])).stdout.trim(), record.baseCommit)
})

test('refuses recovery when the branch is checked out in another worktree', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const other = path.join(fixture.root, 'other-worktree')
  fs.rmSync(record.path, { recursive: true })
  await git(fixture.checkout, ['worktree', 'prune'])
  await git(fixture.checkout, ['worktree', 'add', other, record.branch])

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_BRANCH_CHECKED_OUT_ELSEWHERE')
})

test('refuses recovery while a Git operation is unfinished', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const adminDir = adminDirOf(fixture, record)
  fs.rmSync(record.path, { recursive: true })
  fs.writeFileSync(path.join(adminDir, 'index.lock'), '')

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_OPERATION_IN_PROGRESS')
  fs.rmSync(path.join(adminDir, 'index.lock'))
})

test('refuses recovery when the admin index cannot be read', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const adminDir = adminDirOf(fixture, record)
  fs.rmSync(record.path, { recursive: true })
  fs.writeFileSync(path.join(adminDir, 'index'), 'not an index')

  const failure = await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_EVIDENCE_UNREADABLE')
  assert.notEqual(failure.exitCode, 0)
})

test('refuses recovery when the registered start is no longer an ancestor of the branch', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const mainTip = (await git(fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  fs.rmSync(record.path, { recursive: true })
  await git(fixture.checkout, ['update-ref', `refs/heads/${record.branch}`, mainTip])

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store, allowRecovery: true })), 'RECOVERY_BRANCH_REWRITTEN')
})

test('repairs only a stale admin gitdir reverse link and keeps every byte, staged/untracked/ignored file and hook state', async (t) => {
  const hook = { marker: null }
  const fixture = await initFixture()
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }))
  const store = openWorktreeStore(path.join(fixture.root, 'state', 'worktrees.json'))
  const h = writeHook(fixture)
  const first = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: h.postCreate }))
  const record = first.record
  const wt = record.path
  // Commit work, stage a file, leave unstaged and untracked and ignored files.
  fs.writeFileSync(path.join(wt, 'committed.txt'), 'v1\n')
  await git(wt, ['add', 'committed.txt'])
  await git(wt, ['commit', '-m', 'committed work'])
  fs.appendFileSync(path.join(wt, 'committed.txt'), 'unstaged edit\n')
  fs.writeFileSync(path.join(wt, 'staged.txt'), 'staged\n')
  await git(wt, ['add', 'staged.txt'])
  fs.writeFileSync(path.join(wt, 'untracked.txt'), 'untracked\n')
  fs.writeFileSync(path.join(fixture.checkout, '.git', 'info', 'exclude'), (fs.readFileSync(path.join(fixture.checkout, '.git', 'info', 'exclude'), 'utf8')) + 'ignored-local.txt\n')
  fs.writeFileSync(path.join(wt, 'ignored-local.txt'), 'ignored\n')

  const filesBefore = treeSnapshot(wt)
  const dotGitBefore = fs.readFileSync(path.join(wt, '.git'), 'utf8')
  const indexBefore = sha256Buffer(fs.readFileSync(path.join(fixture.checkout, '.git', 'worktrees', path.basename(wt), 'index')))
  const statusBefore = (await git(wt, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'])).stdout
  const headBefore = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim()
  const mainBefore = await mainSnapshot(fixture.checkout)

  const { adminPath, backlink } = await breakReverseLink(fixture, wt, '/nonexistent/old-worktree-path/.git')
  assert.ok((await git(fixture.checkout, ['worktree', 'list', '--porcelain'])).stdout.includes('prunable'))

  const result = await prepareIssueWorktree(prepareOptions(fixture, { store, postCreate: h.postCreate }))
  assert.equal(result.record.id, record.id)
  assert.equal(result.record.path, record.path)
  assert.equal(result.record.branch, record.branch)
  assert.equal(result.record.baseCommit, record.baseCommit)
  assert.equal(result.initializationRan, false)
  assert.equal(fs.readFileSync(h.marker, 'utf8'), 'run\nok\n')

  assert.equal(fs.readFileSync(backlink, 'utf8').trim(), path.join(wt, '.git'))
  assert.equal(fs.readFileSync(path.join(wt, '.git'), 'utf8'), dotGitBefore)
  assert.deepEqual(treeSnapshot(wt), filesBefore)
  assert.equal(sha256Buffer(fs.readFileSync(path.join(adminPath, 'index'))), indexBefore)
  assert.equal((await git(wt, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'])).stdout, statusBefore)
  assert.equal((await git(wt, ['rev-parse', 'HEAD'])).stdout.trim(), headBefore)
  assert.deepEqual(await mainSnapshot(fixture.checkout), mainBefore)
})

test('repairs only the target worktree when a second worktree reverse link is also stale', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const secondPath = path.join(fixture.checkout, '.worktree', 'issue-22')
  await git(fixture.checkout, ['worktree', 'add', '-b', 'issue/22-other', secondPath])
  const a = await breakReverseLink(fixture, record.path, '/nonexistent/a/.git')
  const b = await breakReverseLink(fixture, secondPath, '/nonexistent/b/.git')
  const bGitdirBefore = fs.readFileSync(b.backlink, 'utf8')

  const result = await prepareIssueWorktree(prepareOptions(fixture, { store }))
  assert.equal(result.record.id, record.id)
  assert.equal(fs.readFileSync(a.backlink, 'utf8').trim(), path.join(record.path, '.git'))
  assert.equal(fs.readFileSync(b.backlink, 'utf8'), bGitdirBefore)
  assert.equal((await git(secondPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), 'issue/22-other')
})

test('leaves another worktree’s damaged forward pointer byte-identical', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const secondPath = path.join(fixture.checkout, '.worktree', 'issue-22')
  await git(fixture.checkout, ['worktree', 'add', '-b', 'issue/22-other', secondPath])
  const target = await breakReverseLink(fixture, record.path, '/nonexistent/a/.git')
  const secondDotGit = path.join(secondPath, '.git')
  const secondPointer = 'gitdir: /obsolete-parent/.git/worktrees/issue-22\n'
  fs.writeFileSync(secondDotGit, secondPointer)

  await prepareIssueWorktree(prepareOptions(fixture, { store }))

  assert.equal(fs.readFileSync(secondDotGit, 'utf8'), secondPointer)
  assert.equal(fs.readFileSync(target.backlink, 'utf8').trim(), path.join(record.path, '.git'))
})

test('blocks an unreadable index or a pre-existing backlink write lock without touching either', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const { adminPath, backlink } = await breakReverseLink(fixture, record.path, '/nonexistent/a/.git')
  const before = fs.readFileSync(backlink)
  const index = path.join(adminPath, 'index')
  const savedIndex = fs.readFileSync(index)
  fs.writeFileSync(index, 'corrupt index')
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_INDEX_UNREADABLE')
  assert.deepEqual(fs.readFileSync(backlink), before)
  assert.equal(fs.readFileSync(index, 'utf8'), 'corrupt index')
  fs.writeFileSync(index, savedIndex)

  fs.writeFileSync(backlink + '.lock', 'existing lock')
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_METADATA_LOCKED')
  assert.deepEqual(fs.readFileSync(backlink), before)
  assert.equal(fs.readFileSync(backlink + '.lock', 'utf8'), 'existing lock')
})

test('refuses to repair a reverse link when the old gitdir path still exists on disk', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const staleDir = path.join(fixture.checkout, '.worktree', 'issue-99')
  fs.mkdirSync(staleDir, { recursive: true })
  const staleDotGit = path.join(staleDir, '.git')
  fs.writeFileSync(staleDotGit, `gitdir: ${path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path))}\n`)
  const backlink = path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path), 'gitdir')
  fs.writeFileSync(backlink, `${staleDotGit}\n`)
  const backBefore = fs.readFileSync(backlink, 'utf8')

  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'REPAIR_OLD_TARGET_EXISTS')
  assert.equal(fs.readFileSync(backlink, 'utf8'), backBefore)
})

test('refuses to repair a reverse link when the old path points into the main checkout or outside .worktree', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const backlink = path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path), 'gitdir')
  const backBefore = fs.readFileSync(backlink, 'utf8')
  for (const stale of [path.join(fixture.checkout, '.git'), path.join(fixture.checkout, 'README.md'), '/etc/passwd']) {
    fs.writeFileSync(backlink, `${stale}\n`)
    await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'REPAIR_OLD_TARGET_UNSAFE')
  }
  assert.ok(fs.existsSync(record.path))
})

test('refuses to repair when admin HEAD is not the issue branch, locked, or base is not an ancestor', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const adminPath = path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path))
  const backlink = path.join(adminPath, 'gitdir')
  const staleBack = `${path.join(fixture.checkout, '.worktree', 'stale-dir', '.git')}\n`
  fs.writeFileSync(backlink, staleBack)

  // Detach admin HEAD without touching files
  fs.writeFileSync(path.join(adminPath, 'HEAD'), `${fixture.devTip}\n`)
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_BRANCH_MISMATCH')
  fs.writeFileSync(path.join(adminPath, 'HEAD'), `ref: refs/heads/${record.branch}\n`)

  // Lock file
  fs.writeFileSync(path.join(adminPath, 'locked'), 'manual lock\n')
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_METADATA_LOCKED')
  fs.rmSync(path.join(adminPath, 'locked'))

  // In-progress operation
  fs.writeFileSync(path.join(adminPath, 'MERGE_HEAD'), `${fixture.devTip}\n`)
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_METADATA_LOCKED')
  fs.rmSync(path.join(adminPath, 'MERGE_HEAD'))

  // Base not ancestor of branch
  const mainTip = (await git(fixture.checkout, ['rev-parse', 'main'])).stdout.trim()
  await git(fixture.checkout, ['update-ref', `refs/heads/${record.branch}`, mainTip])
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_BASE_MISMATCH')
  assert.equal(fs.readFileSync(backlink, 'utf8'), staleBack)
})

test('refuses to repair a link pointing to another repository or a missing admin directory', async (t) => {
  const { fixture, store, record } = await prepareOnce(t)
  const other = await initFixture({ repo: 'other' })
  t.after(() => fs.rmSync(other.root, { recursive: true, force: true }))
  await git(other.checkout, ['worktree', 'add', '-b', 'other-branch', path.join(other.checkout, 'wt')])
  fs.writeFileSync(path.join(record.path, '.git'), `gitdir: ${other.checkout}/.git/worktrees/wt\n`)
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_OWNERSHIP_MISMATCH')

  const backlinkAdmin = path.join(fixture.checkout, '.git', 'worktrees', path.basename(record.path))
  fs.writeFileSync(path.join(record.path, '.git'), `gitdir: ${backlinkAdmin}\n`)
  fs.renameSync(backlinkAdmin, `${backlinkAdmin}-gone`)
  await rejectsWithError(prepareIssueWorktree(prepareOptions(fixture, { store })), 'WORKTREE_ADMIN_MISSING')
})
