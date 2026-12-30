import { sessionService } from './fixtures/owner-session.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { createOwnerAsyncService } from '../plugin/dsh-ghost-hive/lib/owner-async.js'
import { initializeWorktreeIgnore, repoWriteLockStatus, withRepoWriteLock } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)

async function git(cwd, ...args) {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return res.stdout.trim()
}

async function makeTempGitRepo(root, name, { owner = 'acme-org', remoteName = 'origin', remoteUrl = null, gitignore = null } = {}) {
  const repoDir = path.join(root, name)
  fs.mkdirSync(repoDir, { recursive: true })
  await git(repoDir, 'init', '-b', 'main')
  await git(repoDir, 'config', 'user.name', 'Test User')
  await git(repoDir, 'config', 'user.email', 'test@example.com')
  await git(repoDir, 'remote', 'add', remoteName, remoteUrl ?? `https://github.com/${owner}/${name}.git`)
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`)
  if (gitignore !== null) fs.writeFileSync(path.join(repoDir, '.gitignore'), gitignore)
  await git(repoDir, 'add', '.')
  await git(repoDir, 'commit', '-m', 'init')
  return fs.realpathSync(repoDir)
}

function makeRepoBinding(repoDir, name, { owner = 'acme-org', remoteName = 'origin', workspaceId = `ws-${name}`, ownerSessionId = `owner-${name}`, url = null } = {}) {
  return {
    workspaceId,
    workspacePath: repoDir,
    repoName: name,
    displayName: `${owner}/${name}`,
    remote: { name: remoteName, host: 'github.com', owner, repo: name, url: url ?? `https://github.com/${owner}/${name}.git` },
    devBranch: { name: 'main', remote: remoteName, source: 'remote' },
    owner: { id: `oid-${name}`, displayName: `${name} owner`, sessionId: ownerSessionId, permissionPreset: 'read-only' },
  }
}

function makeStore(space) {
  let current = structuredClone(space)
  return {
    getSpace: id => (id === current.id ? structuredClone(current) : undefined),
    listSpaces: () => [structuredClone(current)],
    updateSpace: next => { current = structuredClone(next) },
    mutate: fn => { fn(current) },
  }
}

function makeDeferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error('waitFor timed out')
}

function seedLedger(stateDir, batches, tasks) {
  fs.mkdirSync(stateDir, { recursive: true })
  const authorizations = {}
  for (const task of Object.values(tasks)) {
    if (task.status !== 'queued' || task.operation !== 'worktree-ignore') continue
    task.authorizationId = 'auth-' + task.taskId
    authorizations[task.authorizationId] = { id: task.authorizationId, operation: task.operation, status: 'active', targetRepoKeys: [task.repoKey] }
  }
  fs.writeFileSync(
    path.join(stateDir, 'owner-tasks.json'),
    JSON.stringify({ version: 1, batches, tasks, authorizations, deliveries: {} }, null, 2),
  )
}

function makeBatch(id, requestId, spaceId, repoKey, status = 'running', op = 'worktree-ignore') {
  const ts = new Date().toISOString()
  return {
    batchId: id,
    requestId,
    spaceId,
    operation: op,
    callerSessionId: 'owner-old',
    callerRole: 'owner',
    authorizationId: null,
    payloadDigest: id,
    frozenTargets: [repoKey],
    crossRepo: false,
    status,
    createdAt: ts,
    updatedAt: ts,
  }
}

function makeTask(id, batchId, requestId, spaceId, repo, overrides = {}) {
  const ts = new Date().toISOString()
  const repoKey = `github.com/${repo.remote.owner}/${repo.remote.repo}`
  return {
    taskId: id,
    batchId,
    requestId,
    spaceId,
    repoKey,
    workspaceId: repo.workspaceId,
    workspacePath: repo.workspacePath,
    displayName: repo.displayName,
    operation: 'worktree-ignore',
    source: 'host-maintenance',
    submittedRole: 'owner',
    callerSessionId: 'owner-old',
    crossRepo: false,
    authorizationId: null,
    params: {},
    ticket: null,
    status: 'running',
    beforeHead: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    recovered: false,
    resultDestination: { role: 'owner', sessionId: 'owner-old' },
    delivery: null,
    delegate: null,
    ...overrides,
  }
}

test('recovery blocks concurrent writes until reconcileOnRestart completes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-race-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'alpha')
  const beforeHead = await git(repoDir, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '/.worktree/\n')
  await git(repoDir, 'add', '.gitignore')
  await git(repoDir, 'commit', '-m', 'chore: 忽略 Hive 工作树目录')
  const repo = makeRepoBinding(repoDir, 'alpha')
  const store = makeStore({ id: 'sp-1', name: 'S1', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })

  seedLedger(
    stateDir,
    {
      b1: makeBatch('b1', 'r1', 'sp-1', 'github.com/acme-org/alpha', 'running'),
      b2: makeBatch('b2', 'r2', 'sp-1', 'github.com/acme-org/alpha', 'queued'),
    },
    {
      t1: makeTask('t1', 'b1', 'r1', 'sp-1', repo, { status: 'running', beforeHead }),
      t2: makeTask('t2', 'b2', 'r2', 'sp-1', repo, { status: 'queued' }),
    },
  )

  const gate = makeDeferred()
  let scanEntered = false
  let initCalled = 0
  const svc = sessionService({
    store,
    stateDir,
    exec: async (cmd, args, opts) => {
      if (args.includes('check-ignore')) {
        scanEntered = true
        await gate.promise
      }
      return execFileAsync(cmd, args, opts)
    },
    initWorktreeIgnore: async () => { initCalled += 1; return '已覆盖' },
  })
  t.after(() => svc.dispose())

  // Before reconcile starts, needsReconcile must hold queued writes.
  svc.pumpQueue()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(initCalled, 0)

  const recPromise = svc.reconcileOnRestart({ notify: false, pump: true })
  await waitFor(() => scanEntered)

  // During reconcile, pumpQueue must not start queued write tasks.
  svc.pumpQueue()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(initCalled, 0)

  gate.resolve()
  await recPromise
  await waitFor(() => svc.status({ spaceId: 'sp-1' }, { uiAuthorized: true }).items.find(i => i.taskId === 't2')?.status === 'already-satisfied')
  const items = svc.status({ spaceId: 'sp-1' }, { uiAuthorized: true }).items
  assert.equal(items.find(i => i.taskId === 't1').status, 'succeeded')
  assert.equal(initCalled, 1)
})

test('clearAll and dispose prevent stale epoch reconcile from resurrecting ledger or notifying', async t => {
  for (const mode of ['clearAll', 'dispose']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `hive-rec-${mode}-`))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const stateDir = path.join(root, 'state')
    const repoDir = await makeTempGitRepo(root, 'beta')
    const repo = makeRepoBinding(repoDir, 'beta')
    const store = makeStore({ id: 'sp-2', name: 'S2', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })

    seedLedger(
      stateDir,
      { b1: makeBatch('b1', 'r1', 'sp-2', 'github.com/acme-org/beta', 'running') },
      { t1: makeTask('t1', 'b1', 'r1', 'sp-2', repo, { status: 'running' }) },
    )

    const gate = makeDeferred()
    let scanEntered = false
    const delivered = []
    const svc = createOwnerAsyncService({
      store,
      stateDir,
      notifyDebounceMs: 10,
      ctx: { agents: { get: id => ({ status: 'idle', inject: async msg => { delivered.push({ id, msg }); return true } }) } },
      exec: async (cmd, args, opts) => {
        if (args.includes('check-ignore')) {
          scanEntered = true
          await gate.promise
        }
        return execFileAsync(cmd, args, opts)
      },
    })
    t.after(() => svc.dispose())

    const recPromise = svc.reconcileOnRestart({ notify: true, pump: true })
    await waitFor(() => scanEntered)
    if (mode === 'clearAll') svc.clearAll()
    else svc.dispose()
    gate.resolve()
    const res = await recPromise
    await new Promise(r => setTimeout(r, 40))

    assert.equal(res.recovered, false)
    assert.equal(delivered.length, 0)
    if (mode === 'clearAll') {
      const disk = JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-tasks.json'), 'utf8'))
      assert.deepEqual(Object.keys(disk.tasks), [])
      assert.deepEqual(Object.keys(disk.batches), [])
      assert.equal(svc.status({ spaceId: 'sp-2' }, { uiAuthorized: true }).items.length, 0)
    }
  }
})

test('reconcile reuses assertBoundRemote for custom remote name, SSH/HTTPS equivalence, and mismatch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-remote-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  // Matching SSH remote with custom remote name "upstream" and uppercase owner
  const dirOk = await makeTempGitRepo(root, 'ok-repo', {
    remoteName: 'upstream',
    remoteUrl: 'git@github.com:Acme-Org/ok-repo',
  })
  const beforeOk = await git(dirOk, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(dirOk, '.gitignore'), '/.worktree/\n')
  await git(dirOk, 'add', '.gitignore')
  await git(dirOk, 'commit', '-m', 'chore: 忽略 Hive 工作树目录')
  const okSha = await git(dirOk, 'rev-parse', 'HEAD')
  const repoOk = makeRepoBinding(dirOk, 'ok-repo', {
    owner: 'acme-org',
    remoteName: 'upstream',
    url: 'https://github.com/acme-org/ok-repo.git',
  })

  // Mismatched remote (different owner)
  const dirBad = await makeTempGitRepo(root, 'bad-repo', {
    remoteName: 'upstream',
    remoteUrl: 'https://github.com/other-org/bad-repo.git',
  })
  const repoBad = makeRepoBinding(dirBad, 'bad-repo', {
    owner: 'acme-org',
    remoteName: 'upstream',
    url: 'https://github.com/acme-org/bad-repo.git',
  })

  const stateDir = path.join(root, 'state')
  const store = makeStore({
    id: 'sp-rem',
    name: 'Rem',
    multiRepoMode: true,
    managerSessionId: 'mgr-1',
    businessRepos: [repoOk, repoBad],
    lifecycle: { state: 'active', since: new Date().toISOString(), reason: null },
  })
  seedLedger(
    stateDir,
    {
      b1: makeBatch('b1', 'r1', 'sp-rem', 'github.com/acme-org/ok-repo', 'running'),
      b2: makeBatch('b2', 'r2', 'sp-rem', 'github.com/acme-org/bad-repo', 'running'),
    },
    {
      t1: makeTask('t1', 'b1', 'r1', 'sp-rem', repoOk, { status: 'running', beforeHead: beforeOk }),
      t2: makeTask('t2', 'b2', 'r2', 'sp-rem', repoBad, { status: 'running' }),
    },
  )

  const svc = createOwnerAsyncService({ store, stateDir })
  t.after(() => svc.dispose())
  await svc.reconcileOnRestart({ notify: false, pump: false })
  const items = svc.status({ spaceId: 'sp-rem' }, { uiAuthorized: true }).items
  const okItem = items.find(i => i.taskId === 't1')
  const badItem = items.find(i => i.taskId === 't2')
  assert.equal(okItem.status, 'succeeded')
  assert.equal(okItem.verification.commit, okSha)
  assert.equal(badItem.status, 'unknown')
  assert.equal(badItem.errorCode, 'REMOTE_MISMATCH')
})

test('beforeHead is captured inside withRepoWriteLock via onBeforeWrite after external commit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-beforehead-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'locked-repo')
  const initialHead = await git(repoDir, 'rev-parse', 'HEAD')
  const repo = makeRepoBinding(repoDir, 'locked-repo')

  // Direct unit check on initializeWorktreeIgnore callback contract
  let callbackSawLock = false
  let callbackBeforeWrite = false
  let callbackHead = null
  const out = await initializeWorktreeIgnore(repo, {
    check: false,
    onBeforeWrite: ({ beforeHead }) => {
      callbackSawLock = repoWriteLockStatus(repoDir).locked
      callbackBeforeWrite = !fs.existsSync(path.join(repoDir, '.gitignore'))
      callbackHead = beforeHead
    },
  })
  assert.match(out, /^已提交 /)
  assert.equal(callbackSawLock, true)
  assert.equal(callbackBeforeWrite, true)
  assert.equal(callbackHead, initialHead)

  // Now verify owner-async records the post-lock HEAD, not a stale pre-lock HEAD
  const repoDir2 = await makeTempGitRepo(root, 'locked-repo-2')
  const repo2 = makeRepoBinding(repoDir2, 'locked-repo-2')
  const store = makeStore({
    id: 'sp-lock',
    name: 'Lock',
    multiRepoMode: false,
    managerSessionId: 'mgr-1',
    repo: repo2,
    lifecycle: { state: 'active', since: new Date().toISOString(), reason: null },
  })
  const svc = sessionService({ store, stateDir })
  t.after(() => svc.dispose())

  const releaseLock = makeDeferred()
  const lockHeld = makeDeferred()
  let externalCommitSha = null
  const externalWork = withRepoWriteLock(repoDir2, async () => {
    lockHeld.resolve()
    await releaseLock.promise
    fs.writeFileSync(path.join(repoDir2, 'OTHER.md'), 'other\n')
    await git(repoDir2, 'add', 'OTHER.md')
    await git(repoDir2, 'commit', '-m', 'other commit inside lock')
    externalCommitSha = await git(repoDir2, 'rev-parse', 'HEAD')
  })
  await lockHeld.promise

  const receipt = await svc.submit({
    spaceId: 'sp-lock',
    operation: 'worktree-ignore',
    repository: 'acme-org/locked-repo-2',
  }, { uiAuthorized: true })
  const taskId = receipt.items[0].taskId
  await new Promise(r => setTimeout(r, 30))

  // While lock is held, beforeHead must not have been recorded yet
  const beforeDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-tasks.json'), 'utf8'))
  assert.equal(beforeDisk.tasks[taskId].beforeHead, null)

  releaseLock.resolve()
  await externalWork

  const done = await waitFor(() => {
    const it = svc.status({ spaceId: 'sp-lock', taskId }, { uiAuthorized: true }).items[0]
    return it.status === 'succeeded' ? it : null
  })
  assert.equal(done.verification.verified, true)
  const afterDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-tasks.json'), 'utf8'))
  assert.equal(afterDisk.tasks[taskId].beforeHead, externalCommitSha)
})

test('startup recovery is read-only during pause and manual resume delivers to current binding without duplicate writes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-paused-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'paused-repo')
  const beforeHead = await git(repoDir, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '/.worktree/\n')
  await git(repoDir, 'add', '.gitignore')
  await git(repoDir, 'commit', '-m', 'chore: 忽略 Hive 工作树目录')
  const commitSha = await git(repoDir, 'rev-parse', 'HEAD')
  const repo = makeRepoBinding(repoDir, 'paused-repo', { ownerSessionId: 'owner-old' })
  const store = makeStore({ id: 'sp-p', name: 'P', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })

  seedLedger(
    stateDir,
    {
      b1: makeBatch('b1', 'r1', 'sp-p', 'github.com/acme-org/paused-repo', 'running'),
      b2: makeBatch('b2', 'r2', 'sp-p', 'github.com/acme-org/paused-repo', 'queued'),
    },
    {
      t1: makeTask('t1', 'b1', 'r1', 'sp-p', repo, { status: 'running', beforeHead }),
      t2: makeTask('t2', 'b2', 'r2', 'sp-p', repo, { status: 'queued' }),
    },
  )

  let paused = true
  let initCalled = 0
  const delivered = []
  const svc = sessionService({
    store,
    stateDir,
    notifyDebounceMs: 10,
    canActInSpace: () => !paused,
    initWorktreeIgnore: async () => { initCalled += 1; return '已覆盖' },
    ctx: { agents: { get: id => ({ status: 'idle', inject: async msg => { delivered.push({ id, msg }); return true } }) } },
  })
  t.after(() => svc.dispose())

  await svc.reconcileOnRestart({ notify: false, pump: false })
  svc.pumpQueue()
  await svc.flushNotifications()
  await new Promise(r => setTimeout(r, 40))

  assert.equal(initCalled, 0)
  assert.equal(delivered.length, 0)
  const pausedItems = svc.status({ spaceId: 'sp-p' }, { uiAuthorized: true }).items
  assert.equal(pausedItems.find(i => i.taskId === 't1').status, 'succeeded')
  assert.equal(pausedItems.find(i => i.taskId === 't1').verification.commit, commitSha)
  assert.equal(pausedItems.find(i => i.taskId === 't2').status, 'queued')

  // Simulate owner handover before manual resume
  store.mutate(sp => { sp.repo.owner.sessionId = 'owner-new' })
  paused = false
  await svc.reconcileOnRestart({ notify: false, pump: false })
  svc.pumpQueue()
  await svc.flushNotifications()

  await waitFor(() => svc.status({ spaceId: 'sp-p' }, { uiAuthorized: true }).items.find(i => i.taskId === 't2')?.status === 'already-satisfied')
  assert.equal(initCalled, 1) // Only t2 ran; t1 was not duplicated
  assert.ok(delivered.length > 0)
  assert.ok(delivered.every(d => d.id === 'owner-new'))
})

test('interrupted read-only worktree-ignore check is never recorded as write success', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-checkonly-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'chk-repo')
  const beforeHead = await git(repoDir, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '/.worktree/\n')
  await git(repoDir, 'add', '.gitignore')
  await git(repoDir, 'commit', '-m', 'chore: 忽略 Hive 工作树目录')
  const repo = makeRepoBinding(repoDir, 'chk-repo')
  const store = makeStore({ id: 'sp-chk', name: 'Chk', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })

  seedLedger(
    stateDir,
    { b1: makeBatch('b1', 'r1', 'sp-chk', 'github.com/acme-org/chk-repo', 'running') },
    { t1: makeTask('t1', 'b1', 'r1', 'sp-chk', repo, { status: 'running', beforeHead, params: { check: true } }) },
  )

  const svc = createOwnerAsyncService({ store, stateDir })
  t.after(() => svc.dispose())
  await svc.reconcileOnRestart({ notify: false, pump: false })
  const item = svc.status({ spaceId: 'sp-chk' }, { uiAuthorized: true }).items[0]
  assert.equal(item.status, 'unknown')
  assert.equal(item.errorCode, 'RECOVERY_NEEDS_CHECK')
  assert.equal(item.verification.checkOnly, true)
  assert.equal(item.verification.commit, null)
  assert.equal(item.verification.ignoreActive, true)
})

test('unclear launched delegate write blocks same-repo writers and never blindly redispatches deliveryId', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rec-delegate-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const dirA = await makeTempGitRepo(root, 'repo-a', { gitignore: '/.worktree/\n' })
  const dirB = await makeTempGitRepo(root, 'repo-b')
  const repoA = makeRepoBinding(dirA, 'repo-a')
  const repoB = makeRepoBinding(dirB, 'repo-b')
  const coordDir = await makeTempGitRepo(root, 'coord-dg')
  const coordRepo = makeRepoBinding(coordDir, 'coord-dg')
  const store = makeStore({
    id: 'sp-dg',
    name: 'DG',
    multiRepoMode: true,
    managerSessionId: 'mgr-1',
    coordinationRepo: coordRepo,
    businessRepos: [repoA, repoB],
    lifecycle: { state: 'active', since: new Date().toISOString(), reason: null },
  })

  seedLedger(
    stateDir,
    {
      bDel: makeBatch('bDel', 'rDel', 'sp-dg', 'github.com/acme-org/repo-a', 'paused', 'delegate-maintenance'),
      bNoSess: makeBatch('bNoSess', 'rNoSess', 'sp-dg', 'github.com/acme-org/repo-b', 'queued', 'delegate-investigation'),
    },
    {
      tDel: makeTask('tDel', 'bDel', 'rDel', 'sp-dg', repoA, {
        operation: 'delegate-maintenance',
        source: 'delegated-session',
        status: 'paused',
        params: { requiresWrite: true, allowedPaths: ['config/'] },
        delegate: { sessionId: 'sess-a', deliveryId: 'otm-a', permissionPreset: 'workspace-write' },
      }),
      tNoSess: makeTask('tNoSess', 'bNoSess', 'rNoSess', 'sp-dg', repoB, {
        operation: 'delegate-investigation',
        source: 'delegated-session',
        status: 'queued',
        params: { requiresWrite: false },
        delegate: { sessionId: null, deliveryId: 'otm-b', permissionPreset: 'read-only' },
      }),
    },
  )

  let createCalls = 0
  let promptCalls = 0
  let initCalledA = 0
  let initCalledB = 0
  const svc = sessionService({
    store,
    stateDir,
    ctx: {
      sessionController: {
        create: async () => { createCalls += 1; return { sessionId: 'should-not-create' } },
        prompt: async () => { promptCalls += 1; return { accepted: true } },
        readEvents: async ({ sessionId }) => ({
          events: sessionId === 'sess-a'
            ? [
                { seq: 1, type: 'turn/start', data: { turn: 1 } },
                { seq: 2, type: 'user/message', data: { role: 'user', id: 'otm-a', source: { kind: 'hive', rpcId: 'otm-a' }, content: [{ type: 'text', text: 'hi' }] } },
              ]
            : [],
        }),
      },
    },
    initWorktreeIgnore: async repo => {
      if (repo.repoName === 'repo-a') initCalledA += 1
      if (repo.repoName === 'repo-b') initCalledB += 1
      return '已覆盖'
    },
  })
  t.after(() => svc.dispose())

  await svc.reconcileOnRestart({ notify: false, pump: false })
  const afterRec = svc.status({ spaceId: 'sp-dg' }, { uiAuthorized: true }).items
  assert.equal(afterRec.find(i => i.taskId === 'tDel').status, 'unknown')
  assert.equal(afterRec.find(i => i.taskId === 'tDel').errorCode, 'DELEGATE_TURN_PENDING')
  assert.equal(afterRec.find(i => i.taskId === 'tNoSess').status, 'unknown')
  assert.equal(createCalls, 0)
  assert.equal(promptCalls, 0)

  // Submitting a new write on repo-a must stay waiting-lock; repo-b write proceeds normally
  const subA = await svc.submit({ spaceId: 'sp-dg', operation: 'worktree-ignore', repository: 'acme-org/repo-a' }, { uiAuthorized: true })
  const subB = await svc.submit({ spaceId: 'sp-dg', operation: 'worktree-ignore', repository: 'acme-org/repo-b' }, { uiAuthorized: true })

  await waitFor(() => svc.status({ spaceId: 'sp-dg', batchId: subB.batchId }, { uiAuthorized: true }).items[0].status === 'already-satisfied')
  await new Promise(r => setTimeout(r, 60))
  const itemA = svc.status({ spaceId: 'sp-dg', batchId: subA.batchId }, { uiAuthorized: true }).items[0]
  assert.equal(itemA.status, 'waiting-lock')
  assert.match(itemA.queueReason, /回执未确认/)
  assert.equal(initCalledA, 0)
  assert.equal(initCalledB, 1)
  assert.equal(createCalls, 0)
  assert.equal(promptCalls, 0)
})
