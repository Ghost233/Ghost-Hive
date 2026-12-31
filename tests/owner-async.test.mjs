import { sessionService, recordedMaintenance, recordedTurn } from './fixtures/owner-session.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { createOwnerAsyncService, OWNER_TASK_BATCH_PREFIX, projectOwnerTaskExceptions } from '../plugin/dsh-ghost-hive/lib/owner-async.js'
import { withRepoWriteLock, repoWriteLockStatus } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { pinAccount } from '../plugin/dsh-ghost-hive/lib/repository-account.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { checkConsultWriteCapability } from '../plugin/dsh-ghost-hive/lib/consult-capability.js'
import { managerProtocolLines, ownerProtocolLines } from '../plugin/dsh-ghost-hive/lib/skills/role-protocol.js'

const execFileAsync = promisify(execFile)

async function git(cwd, ...args) {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'test@example.com' },
  })
  return res.stdout.trim()
}

async function makeTempGitRepo(root, name, { owner = 'acme-org', gitignore = null, dirtyGitignore = false, hookScript = null } = {}) {
  const repoDir = path.join(root, name)
  fs.mkdirSync(repoDir, { recursive: true })
  await git(repoDir, 'init', '-b', 'main')
  await git(repoDir, 'config', 'user.name', 'Test User')
  await git(repoDir, 'config', 'user.email', 'test@example.com')
  await git(repoDir, 'remote', 'add', 'origin', `https://github.com/${owner}/${name}.git`)
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`)
  if (gitignore !== null) fs.writeFileSync(path.join(repoDir, '.gitignore'), gitignore)
  await git(repoDir, 'add', '.')
  await git(repoDir, 'commit', '-m', 'init')
  if (dirtyGitignore) fs.writeFileSync(path.join(repoDir, '.gitignore'), (gitignore ?? '') + '# dirty\n')
  if (hookScript) {
    const hookPath = path.join(repoDir, '.git', 'hooks', 'pre-commit')
    fs.writeFileSync(hookPath, hookScript, { mode: 0o755 })
  }
  return fs.realpathSync(repoDir)
}

function makeRepoBinding(repoDir, name, { owner = 'acme-org', workspaceId = `ws-${name}`, ownerSessionId = `owner-${name}` } = {}) {
  return {
    workspaceId,
    workspacePath: repoDir,
    repoName: name,
    displayName: `${owner}/${name}`,
    remote: { name: 'origin', host: 'github.com', owner, repo: name, url: `https://github.com/${owner}/${name}.git` },
    devBranch: { name: 'main', remote: 'origin', source: 'remote' },
    owner: { id: `oid-${name}`, displayName: `${name} owner`, sessionId: ownerSessionId, permissionPreset: 'read-only' },
  }
}

function makeStore(space) {
  let current = structuredClone(space)
  return {
    getSpace: id => (id === current.id ? structuredClone(current) : undefined),
    listSpaces: () => [structuredClone(current)],
    updateSpace: next => { current = structuredClone(next) },
    updateRepository: ({ workspaceId, account }) => {
      const list = current.multiRepoMode ? current.businessRepos : [current.repo]
      const repo = list.find(r => r && r.workspaceId === workspaceId)
      if (repo) repo.account = account
    },
    mutate: fn => { fn(current) },
  }
}

function makeUserAgent(sessionId, text, { sourceKind = 'user', seq = 2, ended = false, role = 'user' } = {}) {
  const events = [
    { seq: 1, type: 'turn/start', time: Date.now() - 1000, data: { turn: 1 } },
    { seq, type: 'user/message', time: Date.now() - 500, data: { role, source: { kind: sourceKind }, content: [{ type: 'text', text }] } },
  ]
  if (ended) events.push({ seq: seq + 1, type: 'turn/end', time: Date.now() - 100, data: { turn: 1 } })
  return { id: sessionId, session: { id: sessionId, readEvents: async () => events } }
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 20 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error('waitFor timed out')
}

function makeDeferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('manager initialization: read-only owner preserved, real submit initializes /.worktree/ once and second run creates no extra commit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-init-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const coordDir = await makeTempGitRepo(root, 'coord')
  const repoDir = await makeTempGitRepo(root, 'API-Doc')
  const coord = makeRepoBinding(coordDir, 'coord')
  const repo = makeRepoBinding(repoDir, 'API-Doc')
  const space = { id: 'sp-1', name: 'Test Space', multiRepoMode: true, managerSessionId: 'mgr-1', coordinationRepo: coord, businessRepos: [repo], lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } }
  const store = makeStore(space)
  const delivered = []
  const ctx = {
    agents: { get: id => ({ status: 'idle', inject: async msg => { delivered.push({ id, msg }); return true } }) },
    workspaceRegistry: { list: () => [{ id: coord.workspaceId, path: coordDir, sessionIds: ['mgr-1'] }, { id: repo.workspaceId, path: repoDir, sessionIds: [repo.owner.sessionId] }] },
  }
  const svc = sessionService({ ctx, store, stateDir, notifyDebounceMs: 10 })
  t.after(() => svc.dispose())

  // Consult channel MUST still reject write requests to read-only owner
  const consultCheck = checkConsultWriteCapability({ ctx, repo, question: '请初始化 acme-org/API-Doc 的工作树忽略规则，仅添加 /.worktree/ 并单独提交。' })
  assert.equal(consultCheck.allowed, false)
  assert.equal(consultCheck.code, 'OWNER_READ_ONLY_WRITE_REQUEST')

  const beforeHead = await git(repoDir, 'rev-parse', 'HEAD')
  const mgrAgent = makeUserAgent('mgr-1', '请初始化 acme-org/API-Doc 的工作树忽略规则，仅添加 /.worktree/ 并单独提交。')
  const send = () => svc.submit({
    spaceId: 'sp-1',
    operation: 'worktree-ignore',
    requestId: 'req-init-1',
    repository: 'acme-org/API-Doc',
    authorization: { source: 'user-turn' },
  }, { agent: mgrAgent })
  const [receipt, dup] = await Promise.all([send(), send()])
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.duplicate, false)
  assert.equal(receipt.formalSlotUsed, false)
  assert.equal(receipt.backgroundStarted, true)
  assert.equal(receipt.items[0].status, 'queued')
  assert.equal(dup.duplicate, true)
  assert.equal(dup.batchId, receipt.batchId)
  assert.equal(svc.status({ spaceId: 'sp-1' }, { agent: mgrAgent }).items.length, 1)

  // Conflicting reuse of requestId rejects
  await assert.rejects(
    svc.submit({ spaceId: 'sp-1', operation: 'check-status', requestId: 'req-init-1', repository: 'acme-org/API-Doc' }, { agent: mgrAgent }),
    err => err.code === 'OWNER_TASK_CONFLICT',
  )

  // Wait for background execution
  const done = await waitFor(() => {
    const st = svc.status({ spaceId: 'sp-1', batchId: receipt.batchId }, { agent: mgrAgent })
    return st.items[0].status === 'succeeded' ? st.items[0] : null
  })
  const afterHead = await git(repoDir, 'rev-parse', 'HEAD')
  assert.notEqual(afterHead, beforeHead)
  assert.equal(done.verification.commit, afterHead)
  assert.deepEqual(done.verification.changedFiles, ['.gitignore'])
  assert.equal(done.verification.ignoreActive, true)
  assert.equal(fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8').trim(), '/.worktree/')

  // Wait for batched notification envelope
  await waitFor(() => delivered.length > 0)
  assert.equal(delivered[0].id, 'mgr-1')
  assert.ok(delivered[0].msg.content[0].text.startsWith(OWNER_TASK_BATCH_PREFIX))

  // Second initialization creates NO extra commit
  const receipt2 = await svc.submit({
    spaceId: 'sp-1',
    operation: 'worktree-ignore',
    requestId: 'req-init-2',
    repository: 'acme-org/API-Doc',
    authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '/hive-init acme-org/API-Doc') })
  const done2 = await waitFor(() => {
    const st = svc.status({ spaceId: 'sp-1', batchId: receipt2.batchId }, { agent: mgrAgent })
    return st.items[0].status === 'already-satisfied' ? st.items[0] : null
  })
  assert.equal(done2.verification.commit, null)
  assert.equal(await git(repoDir, 'rev-parse', 'HEAD'), afterHead)
})

test('A/B/C barrier concurrency: A held at barrier, same-repo B queues immediately, read C returns before A releases', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-abc-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'API-Doc')
  const repo = makeRepoBinding(repoDir, 'API-Doc')
  const space = { id: 'sp-abc', name: 'ABC', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } }
  const store = makeStore(space)
  const entered = makeDeferred()
  const release = makeDeferred()
  let initCalls = 0
  const svc = sessionService({
    store, stateDir, notifyDebounceMs: 10,
    initWorktreeIgnore: async (r, opts) => {
      if (opts.check) return '缺少规则'
      initCalls += 1
      if (initCalls === 1) {
        entered.resolve(true)
        await release.promise
        return '已覆盖'
      }
      return '已覆盖'
    },
  })
  t.after(() => { release.resolve(); svc.dispose() })

  const mgr = makeUserAgent('mgr-1', '请初始化 acme-org/API-Doc 的工作树忽略规则，仅添加 /.worktree/ 并单独提交。')
  const owner = makeUserAgent(repo.owner.sessionId, '查询状态')
  const order = []

  const resA = await svc.submit({ spaceId: 'sp-abc', operation: 'worktree-ignore', requestId: 'req-A', repository: 'acme-org/API-Doc', authorization: { source: 'user-turn' } }, { agent: mgr })
  await entered.promise
  order.push('A-barrier-entered')

  // Same-repo write B returns immediately as waiting-lock BEFORE A is released
  const resB = await svc.submit({ spaceId: 'sp-abc', operation: 'worktree-ignore', requestId: 'req-B', repository: 'acme-org/API-Doc', authorization: { source: 'user-turn' } }, { agent: mgr })
  assert.equal(resB.accepted, true)
  assert.equal(resB.items[0].status, 'waiting-lock')
  order.push('B-queued')

  // Unrelated query C and background read-only check-status BOTH return while A is still stuck
  const statusC = svc.status({ spaceId: 'sp-abc' }, { agent: owner })
  assert.equal(statusC.zeroWrite, true)
  assert.ok(statusC.items.some(i => i.requestId === 'req-A' && i.status === 'running'))
  assert.ok(statusC.items.some(i => i.requestId === 'req-B' && i.status === 'waiting-lock'))
  order.push('C-status-returned')

  const checkC = await svc.submit({ spaceId: 'sp-abc', operation: 'check-status', requestId: 'req-C-check', repository: 'acme-org/API-Doc' }, { agent: owner })
  const checkDone = await waitFor(() => {
    const st = svc.status({ spaceId: 'sp-abc', batchId: checkC.batchId }, { agent: owner })
    return st.items[0].status === 'succeeded' ? st.items[0] : null
  })
  assert.equal(checkDone.verification.checkOnly, true)
  order.push('C-check-returned')

  // Only NOW release A
  release.resolve()
  await waitFor(() => svc.status({ spaceId: 'sp-abc', batchId: resB.batchId }, { agent: mgr }).items[0].status === 'already-satisfied')
  order.push('B-completed')

  assert.deepEqual(order, ['A-barrier-entered', 'B-queued', 'C-status-returned', 'C-check-returned', 'B-completed'])
  assert.equal(resA.accepted, true)
})

test('revoking one queued repository leaves siblings authorized and releases external write locks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-partial-revoke-'))
  const [coord, a, b] = await Promise.all(['coord', 'svc-a', 'svc-b'].map(async name => makeRepoBinding(await makeTempGitRepo(root, name), name)))
  const spaceId = 'sp-partial'
  const store = makeStore({ id: spaceId, name: 'Fleet', multiRepoMode: true, managerSessionId: 'manager', coordinationRepo: coord, businessRepos: [a, b] })
  const svc = sessionService({ store, stateDir: path.join(root, 'state') })
  t.after(() => { svc.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  const agent = makeUserAgent('manager', '帮我初始化 Fleet 下的全部业务仓库')
  const request = { spaceId, operation: 'worktree-ignore', authorization: { source: 'user-turn' } }
  const receipt = await withRepoWriteLock(b.workspacePath, async () => {
    const result = await svc.submit(request, { agent })
    const taskId = result.items.find(x => x.workspaceId === a.workspaceId).taskId
    await svc.submit({ action: 'revoke', taskId, spaceId }, { agent })
    await new Promise(resolve => setImmediate(resolve))
    return result
  })
  const view = () => svc.status({ spaceId, batchId: receipt.batchId }, { agent })
  await waitFor(() => view().counts.succeeded === 1)
  assert.equal(view().counts.revoked, 1)
  assert.equal(fs.existsSync(path.join(a.workspacePath, '.gitignore')), false)
  assert.equal((await git(b.workspacePath, 'check-ignore', '.worktree/test')).trim(), '.worktree/test')
})

test('an accepted delegate cannot be paused and blindly dispatched twice', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-live-delegate-'))
  const repo = makeRepoBinding(await makeTempGitRepo(root, 'service'), 'service')
  const spaceId = 'sp-live'
  const store = makeStore({ id: spaceId, multiRepoMode: false, repo, managerSessionId: 'mgr' })
  const entered = makeDeferred(), release = makeDeferred()
  let runs = 0
  const svc = sessionService({ store, stateDir: path.join(root, 'state'), onTurn: async () => {
    runs++; entered.resolve(); await release.promise
  } })
  t.after(() => { release.resolve(); svc.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  const agent = makeUserAgent('mgr', '调查 acme-org/service')
  const receipt = await svc.submit({ spaceId, operation: 'delegate-investigation', repository: repo.displayName, params: { goal: '调查仓库' } }, { agent })
  await entered.promise
  const control = { spaceId, taskId: receipt.items[0].taskId }
  await assert.rejects(svc.submit({ ...control, action: 'pause' }, { agent }), { code: 'OWNER_TASK_ALREADY_RUNNING' })
  assert.equal(svc.status(control, { agent }).items[0].status, 'running')
  release.resolve()
  await waitFor(() => svc.status(control, { agent }).items[0].status === 'succeeded')
  assert.equal(runs, 1)
})

test('finishing a native pin rechecks authorization and retries a failed fetch only once even after restart', async t => {
  const { createCapacityService } = await import('../plugin/dsh-ghost-hive/lib/capacity-service.js')
  const { openExecutionStore } = await import('../plugin/dsh-ghost-hive/lib/execution-store.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-fetch-retry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = makeRepoBinding(await makeTempGitRepo(root, 'svc', { gitignore: '/.worktree/\n' }), 'svc')
  const space = { id: 's', name: 'Project', managerSessionId: 'mgr', repo }
  const store = makeStore(space), stateDir = path.join(root, 'state')
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const repoKey = 'github.com/acme-org/svc', issueKey = repoKey + '#24'
  const intake = { repoKey, number: 24, issueState: 'OPEN', spaceId: space.id, spaceName: space.name,
    title: 'fix', queue: { ready: true }, startIntent: { requested: true }, createdAt: new Date().toISOString() }
  const intakeStore = { listTakeovers: () => [intake] }
  function fail() {
    const slot = { slotId: 'slot', status: 'granted', spaceId: space.id, issueKey, resources: [] }
    const { record } = executionStore.acquireSeat({ space, intake, slot })
    executionStore.update(record.id, r => { r.status = 'failed'; r.lastError = { phase: 'preparation', code: 'FETCH_FAILED' } })
    executionStore.releaseSeat(record.id, { reason: 'preparation-failed' })
  }
  fail()
  let allow = false, attempts = 0, nudges = 0, capacity
  const account = { login: 'alice', name: 'Alice Example', email: 'alice@example.invalid', origin: repo.remote.url }
  const ownerAsync = sessionService({ store, stateDir, executionStore, inspectRepo: async () => repo,
    planAccount: async () => ({ ...account, fixed: true }),
    exec: (file, args, opts) => args.includes('ls-remote') ? Promise.resolve({ stdout: 'a'.repeat(40) + '\trefs/heads/main' }) : execFileAsync(file, args, opts),
    onRepositoryReady: (id, key) => { nudges++; capacity.onRepositoryReady(id, key) },
  })
  t.after(() => ownerAsync.dispose())
  const create = service => createCapacityService({}, { executionStore, intakeStore, store, ownerAsync: service }, {
    capacity: 2, capacityResolveSpace: () => space,
    startAuthorization: { peek: () => ({ effect: allow ? 'allow' : 'deny' }), recheck: async () => ({ effect: allow ? 'allow' : 'deny' }), preflight: async () => ({ changed: false }) },
    capacityDispatchOverride: async () => { attempts++; fail(); throw new Error('fetch failed again') },
  }).capacityService
  capacity = create(ownerAsync)
  const agent = makeUserAgent('mgr', '为 acme-org/svc 固定 GitHub 账号 alice，提交姓名 Alice Example，邮箱 alice@example.invalid')
  const pin = async requestId => {
    await ownerAsync.submit({ spaceId: space.id, requestId, operation: 'account-pin', params: account, authorization: { source: 'user-turn' } }, { agent })
    return waitFor(() => ownerAsync.status({ requestId }, { agent }).items[0]?.finishedAt)
  }
  await pin('denied')
  assert.equal(nudges, 1)
  assert.deepEqual(capacity.backfill.preview().wouldGrant, [])
  assert.equal(attempts, 0)
  allow = true
  await pin('permitted')
  await waitFor(() => attempts === 1)
  await capacity.tick()
  const restarted = createOwnerAsyncService({ store, stateDir })
  t.after(() => restarted.dispose())
  await create(restarted).tick()
  assert.equal(attempts, 1)
  assert.equal(executionStore.getByIssue(repoKey, 24).seats.length, 2)
})

test('account maintenance reports local pin and actual branch access separately', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-pin-check-'))
  const repo = makeRepoBinding(await makeTempGitRepo(root, 'svc'), 'svc')
  const spaceId = 'sp-pin'
  const store = makeStore({ id: spaceId, name: 'Pin', managerSessionId: 'mgr', repo })
  const account = { login: 'alice', name: 'Alice Example', email: 'alice@example.invalid', origin: repo.remote.url }
  const inherited = process.env.GH_TOKEN
  const inheritedConfigDir = process.env.GH_CONFIG_DIR
  process.env.GH_TOKEN = 'isolated-test-only'
  process.env.GH_CONFIG_DIR = path.join(root, 'foreign-gh-config')
  t.after(() => {
    if (inherited === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = inherited
    if (inheritedConfigDir === undefined) delete process.env.GH_CONFIG_DIR; else process.env.GH_CONFIG_DIR = inheritedConfigDir
  })
  let available = false
  let pins = 0
  const svc = sessionService({ store, stateDir: path.join(root, 'state'),
    inspectRepo: async () => repo, planAccount: async () => ({ ...account, fixed: pins > 0 }),
    applyPinAccount: async () => { pins++; return { login: account.login } },
    exec: async (file, args, opts) => {
      if (file === 'git' && args.includes('ls-remote')) {
        assert.deepEqual(args, ['-C', repo.workspacePath, 'ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
        assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0')
        assert.equal(opts.env.GH_PROMPT_DISABLED, '1')
        assert.equal(opts.env.GCM_INTERACTIVE, 'never')
        assert.equal(opts.env.GH_TOKEN, undefined)
        assert.equal(opts.env.GH_CONFIG_DIR, undefined)
        return { code: available ? 0 : 128, stdout: available ? 'a'.repeat(40) + '\trefs/heads/main' : '' }
      }
      return execFileAsync(file, args, opts)
    },
  })
  t.after(() => { svc.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  const agent = makeUserAgent('mgr', '请为 acme-org/svc 固定 GitHub 账号 alice，提交姓名 Alice Example，邮箱 alice@example.invalid')
  const run = async requestId => {
    await svc.submit({ spaceId, requestId, operation: 'account-pin', repository: repo.displayName, params: account, authorization: { source: 'user-turn' } }, { agent })
    return waitFor(() => { const item = svc.status({ spaceId, requestId }, { agent }).items[0]; return item.finishedAt && item })
  }
  const failed = await run('pin-first')
  assert.equal(failed.status, 'blocked')
  assert.equal(failed.verification.localPinned, true)
  assert.equal(failed.verification.accountFixed, true)
  assert.equal(failed.verification.remoteVerified, false)
  assert.equal(failed.verification.ignoreActive, false)
  assert.equal(failed.verification.ignoreStatus, '缺少规则')
  assert.equal(failed.verification.accountHint, null)
  available = true
  const verified = await run('pin-recheck')
  assert.equal(verified.status, 'already-satisfied')
  assert.equal(verified.verification.remoteVerified, true)
  assert.equal(verified.verification.ignoreActive, false)
  assert.equal(verified.verification.verified, true)
  fs.writeFileSync(path.join(repo.workspacePath, '.gitignore'), '/.worktree/\n')
  await git(repo.workspacePath, 'add', '.gitignore')
  await git(repo.workspacePath, 'commit', '-m', 'chore: ignore worktree')
  const withIgnore = await run('pin-with-ignore')
  assert.equal(withIgnore.status, 'already-satisfied')
  assert.equal(withIgnore.verification.ignoreActive, true)
  assert.equal(withIgnore.verification.ignoreStatus, '已覆盖')
  assert.equal(withIgnore.verification.remoteVerified, true)
  assert.equal(pins, 1)
})

test('unified verification across worktree-ignore, check-status, and account-pin distinguishes false vs null and returns safe accountHint', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-unified-verify-'))
  const repoDir = await makeTempGitRepo(root, 'uni')
  const repo = makeRepoBinding(repoDir, 'uni')
  const spaceId = 'sp-uni'
  const store = makeStore({ id: spaceId, name: 'Uni', managerSessionId: 'mgr', repo })
  const inheritedToken = process.env.GITHUB_TOKEN
  const inheritedConfig = process.env.GH_CONFIG_DIR
  process.env.GITHUB_TOKEN = 'ambient-token-should-be-stripped'
  process.env.GH_CONFIG_DIR = path.join(root, 'ambient-gh-config')
  t.after(() => {
    if (inheritedToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = inheritedToken
    if (inheritedConfig === undefined) delete process.env.GH_CONFIG_DIR; else process.env.GH_CONFIG_DIR = inheritedConfig
  })
  let planMode = 'unpinned'
  let remoteMode = 'fail'
  const lsRemoteEnvs = []
  const svc = sessionService({
    store,
    stateDir: path.join(root, 'state'),
    notifyDebounceMs: 10,
    inspectRepo: async () => {
      if (planMode === 'throw') throw new Error('inspect unavailable')
      if (planMode === 'remote-mismatch') return { ...repo, remote: { ...repo.remote, owner: 'other-org', url: 'https://github.com/other-org/uni.git' } }
      return { ...repo, remote: { ...repo.remote, url: 'https://user:pass@github.com/acme-org/uni.git?foo=1' }, account: { configuredLogin: 'alice' } }
    },
    planAccount: async () => {
      if (planMode === 'unpinned') {
        return {
          candidates: ['alice', 'bob'],
          declared: '',
          login: '',
          name: 'Alice A',
          email: '',
          fixed: false,
          problem: '尚未固定仓库账号',
          origin: 'https://user:pass@github.com/acme-org/uni.git?token=leak',
        }
      }
      if (planMode === 'verify-fail') {
        return {
          candidates: ['alice'],
          declared: 'alice',
          login: 'alice',
          name: 'Wrong Name',
          email: 'alice@example.invalid',
          fixed: false,
          problem: '',
          origin: repo.remote.url,
        }
      }
      return {
        candidates: ['alice'],
        declared: 'alice',
        login: 'alice',
        name: 'Alice A',
        email: 'alice@example.invalid',
        fixed: true,
        problem: '',
        origin: repo.remote.url,
      }
    },
    applyPinAccount: async () => ({ login: 'alice' }),
    exec: async (file, args, opts) => {
      if (file === 'git' && args.includes('ls-remote')) {
        lsRemoteEnvs.push(opts.env)
        if (remoteMode === 'ok') return { code: 0, stdout: 'b'.repeat(40) + '\trefs/heads/main\n' }
        if (remoteMode === 'malformed') return { code: 0, stdout: 'not-a-sha\trefs/heads/main\n' }
        return { code: 128, stdout: '', stderr: 'auth failed' }
      }
      return execFileAsync(file, args, opts)
    },
  })
  t.after(() => { svc.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  const mgrCheck = makeUserAgent('mgr', '检查 acme-org/uni 状态')
  const mgrInit = makeUserAgent('mgr', '请初始化 acme-org/uni 的工作树忽略规则')
  const runTask = async (requestId, payload, agent = mgrCheck) => {
    await svc.submit({ spaceId, requestId, repository: repo.displayName, ...payload }, { agent })
    return waitFor(() => { const item = svc.status({ spaceId, requestId }, { agent }).items[0]; return item.finishedAt && item })
  }

  // 1. check-status on unpinned + missing ignore + failing ls-remote
  const chk1 = await runTask('chk-unpinned', { operation: 'check-status' })
  assert.equal(chk1.status, 'succeeded')
  assert.equal(chk1.verification.verified, false)
  assert.equal(chk1.verification.ignoreActive, false)
  assert.equal(chk1.verification.accountFixed, false)
  assert.equal(chk1.verification.localPinned, false)
  assert.equal(chk1.verification.remoteVerified, false)
  assert.equal(chk1.verification.accountProblem, '尚未固定仓库账号')
  assert.deepEqual(chk1.verification.accountHint, {
    candidates: ['alice', 'bob'],
    declared: null,
    configuredLogin: 'alice',
    suggestedLogin: 'alice',
    login: null,
    name: 'Alice A',
    email: null,
    origin: 'https://github.com/acme-org/uni.git',
    missing: ['email'],
  })
  assert.equal(lsRemoteEnvs.at(-1).GITHUB_TOKEN, undefined)
  assert.equal(lsRemoteEnvs.at(-1).GH_CONFIG_DIR, undefined)
  assert.equal(lsRemoteEnvs.at(-1).GIT_TERMINAL_PROMPT, '0')
  assert.equal(lsRemoteEnvs.at(-1).GH_PROMPT_DISABLED, '1')
  assert.equal(lsRemoteEnvs.at(-1).GCM_INTERACTIVE, 'never')

  // 2. worktree-ignore check-only also reports account and remote checks
  const wtCheck = await runTask('wt-check', { operation: 'worktree-ignore', params: { check: true } })
  assert.equal(wtCheck.status, 'succeeded')
  assert.equal(wtCheck.verification.verified, false)
  assert.equal(wtCheck.verification.checkOnly, true)
  assert.equal(wtCheck.verification.ignoreActive, false)
  assert.equal(wtCheck.verification.accountFixed, false)
  assert.equal(wtCheck.verification.remoteVerified, false)
  assert.equal(wtCheck.verification.accountHint.suggestedLogin, 'alice')

  // 3. malformed ls-remote output is treated as false (attempted, failed)
  remoteMode = 'malformed'
  const chkMalformed = await runTask('chk-malformed', { operation: 'check-status' })
  assert.equal(chkMalformed.verification.remoteVerified, false)

  // 4. inspect failure reports accountFixed=null (unverified), not false; unconfigured branch reports remoteVerified=null
  planMode = 'throw'
  store.mutate(s => { s.repo.devBranch = { name: '', remote: 'origin', source: 'remote' } })
  const chkUnverified = await runTask('chk-null', { operation: 'check-status' })
  assert.equal(chkUnverified.verification.verified, false)
  assert.equal(chkUnverified.verification.accountFixed, null)
  assert.equal(chkUnverified.verification.localPinned, null)
  assert.equal(chkUnverified.verification.accountHint, null)
  assert.equal(chkUnverified.verification.remoteVerified, null)

  // 5. worktree-ignore normal commit keeps succeeded semantics while exposing accountFixed/remoteVerified
  store.mutate(s => { s.repo.devBranch = { name: 'main', remote: 'origin', source: 'remote' } })
  planMode = 'unpinned'
  remoteMode = 'fail'
  const wtWrite = await runTask('wt-write', { operation: 'worktree-ignore', authorization: { source: 'user-turn' } }, mgrInit)
  assert.equal(wtWrite.status, 'succeeded')
  assert.equal(wtWrite.verification.verified, true)
  assert.equal(wtWrite.verification.ignoreActive, true)
  assert.equal(wtWrite.verification.accountFixed, false)
  assert.equal(wtWrite.verification.remoteVerified, false)
  assert.equal(wtWrite.verification.accountHint.suggestedLogin, 'alice')

  // 6. worktree-ignore already-satisfied also checks account and remote
  planMode = 'fixed'
  remoteMode = 'ok'
  const wtAgain = await runTask('wt-again', { operation: 'worktree-ignore', authorization: { source: 'user-turn' } }, mgrInit)
  assert.equal(wtAgain.status, 'already-satisfied')
  assert.equal(wtAgain.verification.ignoreActive, true)
  assert.equal(wtAgain.verification.accountFixed, true)
  assert.equal(wtAgain.verification.accountHint, null)
  assert.equal(wtAgain.verification.remoteVerified, true)

  // 7. check-status returns verified=true only when all three checks pass
  const chkAllOk = await runTask('chk-all-ok', { operation: 'check-status' })
  assert.equal(chkAllOk.status, 'succeeded')
  assert.equal(chkAllOk.verification.verified, true)
  assert.equal(chkAllOk.verification.ignoreActive, true)
  assert.equal(chkAllOk.verification.accountFixed, true)
  assert.equal(chkAllOk.verification.accountHint, null)
  assert.equal(chkAllOk.verification.remoteVerified, true)

  // 8. account-pin early block leaves unchecked fields as null, and ACCOUNT_VERIFY_FAILED reads back ignore rules
  const pinAgent = makeUserAgent('mgr', '请为 acme-org/uni 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.invalid')
  planMode = 'remote-mismatch'
  const pinMismatch = await runTask('pin-mismatch', {
    operation: 'account-pin',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'Alice A', email: 'alice@example.invalid', origin: repo.remote.url },
  }, pinAgent)
  assert.equal(pinMismatch.status, 'blocked')
  assert.equal(pinMismatch.errorCode, 'REMOTE_MISMATCH')
  assert.equal(pinMismatch.verification.remoteMatches, false)
  assert.equal(pinMismatch.verification.accountFixed, null)
  assert.equal(pinMismatch.verification.localPinned, null)
  assert.equal(pinMismatch.verification.remoteVerified, null)
  assert.equal(pinMismatch.verification.ignoreActive, null)

  planMode = 'verify-fail'
  const pinVerifyFail = await runTask('pin-verify-fail', {
    operation: 'account-pin',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'Alice A', email: 'alice@example.invalid', origin: repo.remote.url },
  }, pinAgent)
  assert.equal(pinVerifyFail.status, 'unknown')
  assert.equal(pinVerifyFail.errorCode, 'ACCOUNT_VERIFY_FAILED')
  assert.equal(pinVerifyFail.verification.ignoreActive, true)
  assert.equal(pinVerifyFail.verification.accountFixed, false)
  assert.equal(pinVerifyFail.verification.remoteVerified, null)
  assert.equal(pinVerifyFail.verification.accountHint.name, 'Wrong Name')
})

test('shared repo write mutex serializes same canonical root and runs distinct repos in parallel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-repo-lock-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dirA = path.join(root, 'a')
  const dirB = path.join(root, 'b')
  fs.mkdirSync(dirA); fs.mkdirSync(dirB)
  const events = []
  const p1 = withRepoWriteLock(dirA, async () => {
    events.push('a1-start')
    assert.equal(repoWriteLockStatus(dirA).locked, true)
    await new Promise(r => setTimeout(r, 60))
    events.push('a1-end')
  })
  const p2 = withRepoWriteLock(dirA, async () => {
    events.push('a2-start')
    events.push('a2-end')
  })
  const p3 = withRepoWriteLock(dirB, async () => {
    events.push('b-parallel')
  })
  await Promise.all([p1, p2, p3])
  assert.ok(events.indexOf('a1-end') < events.indexOf('a2-start'))
  assert.ok(events.indexOf('b-parallel') < events.indexOf('a1-end'))
  assert.equal(repoWriteLockStatus(dirA).locked, false)
  // pinAccount uses the exact same shared mutex (queues cleanly instead of throwing active error)
  let accountRanAfterLock = false
  const hold = withRepoWriteLock(dirA, async () => { await new Promise(r => setTimeout(r, 40)); events.push('lock-released') })
  const pinAttempt = pinAccount({ gitRoot: dirA, remote: { url: 'https://github.com/acme/a.git', owner: 'acme', repo: 'a' }, account: {} }, {}, () => {}).catch(() => { events.push('pin-ran'); accountRanAfterLock = events.indexOf('lock-released') >= 0 })
  await Promise.all([hold, pinAttempt])
  assert.equal(accountRanAfterLock, true)
})

test('strict server-side authorization rejects consults, spoofed fields, missing 3-field account identity, forbidden args, and cross-repo owners', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-auth-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const dirA = await makeTempGitRepo(root, 'repo-a')
  const dirB = await makeTempGitRepo(root, 'repo-b')
  const repoA = makeRepoBinding(dirA, 'repo-a')
  const repoB = makeRepoBinding(dirB, 'repo-b')
  const store = makeStore({ id: 'sp-auth', name: 'Auth', multiRepoMode: true, managerSessionId: 'mgr-1', coordinationRepo: repoA, businessRepos: [repoA, repoB], lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })
  // Fix coordinationRepo to separate dir so repoA/repoB are business repos
  const coordDir = await makeTempGitRepo(root, 'coord')
  store.mutate(s => { s.coordinationRepo = makeRepoBinding(coordDir, 'coord') })
  const svc = createOwnerAsyncService({ store, stateDir })
  t.after(() => svc.dispose())

  const goodMgr = makeUserAgent('mgr-1', '请初始化 acme-org/repo-a 的工作树忽略规则')
  // 1. Spoofed authorization fields rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn', confirmed: true } }, { agent: goodMgr }), e => e.code === 'AUTHORIZATION_SPOOFED_FIELD')
  // 2. Unsupported source rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'space-setting' } }, { agent: goodMgr }), e => e.code === 'AUTHORIZATION_SOURCE_INVALID')
  // 3. Consult envelope or non-user source rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '请初始化 acme-org/repo-a 的工作树忽略规则', { sourceKind: 'hive-consult' }) }), e => e.code === 'AUTHORIZATION_SOURCE_REQUIRED')
  // 4. Ended turn rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '请初始化 acme-org/repo-a 的工作树忽略规则', { ended: true }) }), e => e.code === 'AUTHORIZATION_SOURCE_REQUIRED')
  // 5. Question/negation rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '是否需要初始化 acme-org/repo-a 的工作树忽略规则？') }), e => e.code === 'AUTHORIZATION_NOT_IMPERATIVE')
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '请不要初始化 acme-org/repo-a 的工作树忽略规则') }), e => e.code === 'AUTHORIZATION_DENIED_BY_TEXT')
  // 6. Wrong repo rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-b', authorization: { source: 'user-turn' } }, { agent: goodMgr }), e => e.code === 'AUTHORIZATION_TARGET_MISMATCH')
  // 7. Cross-repo owner rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'worktree-ignore', repository: 'acme-org/repo-b', authorization: { source: 'user-turn' } }, { agent: makeUserAgent(repoA.owner.sessionId, '请初始化 acme-org/repo-b 的工作树忽略规则') }), e => e.code === 'OWNER_CROSS_REPO_FORBIDDEN')
  // 8. Forbidden script/cwd/secret fields rejected
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'check-status', repository: 'acme-org/repo-a', params: { script: 'rm -rf /' } }, { agent: goodMgr }), e => e.code === 'OWNER_TASK_FORBIDDEN_FIELD')
  await assert.rejects(svc.submit({ spaceId: 'sp-auth', operation: 'check-status', repository: 'acme-org/repo-a', params: { token: 'ghp_secret' } }, { agent: goodMgr }), e => e.code === 'OWNER_TASK_SECRET_FORBIDDEN')
  // 9. account-pin requires ALL THREE (login, name, email) in user turn for same repo
  await assert.rejects(
    svc.submit({ spaceId: 'sp-auth', operation: 'account-pin', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' }, params: { login: 'alice', name: 'Alice', email: 'alice@example.com', origin: 'https://github.com/acme-org/repo-a.git' } }, { agent: makeUserAgent('mgr-1', '请将 acme-org/repo-a 的 GitHub 账号固定为 alice') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
})

test('60-repo mixed batch freezes target list, preserves already-covered/conflict/excluded, and routes only actionable exceptions to owners', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-60-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repos = []
  for (let i = 1; i <= 60; i++) {
    const name = `svc-${String(i).padStart(2, '0')}`
    const opts = i <= 20 ? { gitignore: '/.worktree/\n' } : (i <= 40 ? {} : (i <= 55 ? { dirtyGitignore: true } : {}))
    const dir = await makeTempGitRepo(root, name, opts)
    repos.push(makeRepoBinding(dir, name))
  }
  const coordDir = await makeTempGitRepo(root, 'coord')
  const coord = makeRepoBinding(coordDir, 'coord')
  const store = makeStore({ id: 'sp-60', name: 'Sixty', multiRepoMode: true, managerSessionId: 'mgr-1', coordinationRepo: coord, businessRepos: repos, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })
  const notified = new Set()
  const svc = sessionService({
    store, stateDir, maxMaintenanceConcurrency: 6, notifyDebounceMs: 10,
    ctx: { agents: { get: id => { if (id.startsWith('owner-')) notified.add(id); return { status: 'idle', inject: async () => true } } } },
  })
  t.after(() => svc.dispose())

  const userText = '请初始化全部业务仓的工作树忽略规则，排除 acme-org/svc-56, acme-org/svc-57, acme-org/svc-58, acme-org/svc-59, acme-org/svc-60'
  const mgr = makeUserAgent('mgr-1', userText)
  const receipt = await svc.submit({ spaceId: 'sp-60', operation: 'worktree-ignore', requestId: 'req-60', repositories: repos.map(r => r.displayName), authorization: { source: 'user-turn' } }, { agent: mgr })
  assert.equal(receipt.frozenTargets.length, 60)

  // Binding a new repo later must NOT join the frozen batch
  const lateDir = await makeTempGitRepo(root, 'late-61')
  store.mutate(s => s.businessRepos.push(makeRepoBinding(lateDir, 'late-61')))

  await waitFor(() => {
    const st = svc.status({ spaceId: 'sp-60', batchId: receipt.batchId, limit: 100 }, { agent: mgr })
    return st.counts.queued === 0 && st.counts.running === 0 && st.counts.waitingLock === 0
  }, { timeoutMs: 30000 })
  const final = svc.status({ spaceId: 'sp-60', batchId: receipt.batchId, limit: 100 }, { agent: mgr })
  assert.equal(final.counts.total, 60)
  assert.equal(new Set(final.items.map(i => i.sessionId).filter(Boolean)).size, 55)
  assert.ok(final.items.every(i => i.source === 'delegated-session'))
  assert.equal(final.counts.alreadySatisfied, 20)
  assert.equal(final.counts.succeeded, 20)
  assert.equal(final.counts.blocked, 20) // 15 dirty + 5 excluded
  assert.equal(final.items.some(i => i.repoKey.includes('late-61')), false)
  await waitFor(() => notified.size >= 15)
  assert.deepEqual(notified, new Set(repos.slice(40, 55).map(r => r.owner.sessionId)))
})

test('a held formal execution prevents a lightweight writer in the same repository', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-del-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repoDir = await makeTempGitRepo(root, 'app', { gitignore: '/.worktree/\n' })
  const repo = makeRepoBinding(repoDir, 'app')
  const store = makeStore({ id: 'sp-del', name: 'Del', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })
  const owner = makeUserAgent(repo.owner.sessionId, '请维护 acme-org/app 的非业务配置')
  const svcConflict = createOwnerAsyncService({
    store, stateDir,
    executionStore: { list: () => [{ repoKey: 'github.com/acme-org/app', issueKey: 'github.com/acme-org/app#9', status: 'dispatched', seats: [{ status: 'held' }] }] },
  })
  t.after(() => svcConflict.dispose())
  const cRes = await svcConflict.submit({ spaceId: 'sp-del', operation: 'delegate-maintenance', repository: 'acme-org/app', authorization: { source: 'user-turn' }, params: { goal: '调整配置', requiresWrite: true, allowedPaths: ['config/'] } }, { agent: owner })
  const cDone = await waitFor(() => {
    const st = svcConflict.status({ spaceId: 'sp-del', batchId: cRes.batchId }, { agent: owner })
    return st.items[0].status === 'blocked' ? st.items[0] : null
  })
  assert.equal(cDone.errorCode, 'FORMAL_EXECUTION_CONFLICT')
})

test('restart recovery, pause/revoke, owner handover, retry-notification only, and inbox exception projection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-async-rec-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const repoDir = await makeTempGitRepo(root, 'rec')
  const beforeHead = await git(repoDir, 'rev-parse', 'HEAD')
  // Simulate a commit that happened right before a crash/restart
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '/.worktree/\n')
  await git(repoDir, 'add', '.gitignore')
  await git(repoDir, 'commit', '-m', 'chore: 忽略 Hive 工作树目录')
  const commitSha = await git(repoDir, 'rev-parse', 'HEAD')
  const repo = makeRepoBinding(repoDir, 'rec', { ownerSessionId: 'owner-new' })
  const store = makeStore({ id: 'sp-rec', name: 'Rec', multiRepoMode: false, managerSessionId: 'mgr-1', repo, lifecycle: { state: 'active', since: new Date().toISOString(), reason: null } })

  const seeded = {
    version: 1,
    batches: { 'otb-1': { batchId: 'otb-1', requestId: 'req-rec', spaceId: 'sp-rec', operation: 'worktree-ignore', callerSessionId: 'owner-old', callerRole: 'owner', authorizationId: null, payloadDigest: 'x', frozenTargets: ['github.com/acme-org/rec'], crossRepo: false, status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
    tasks: {
      'ot-1': { taskId: 'ot-1', batchId: 'otb-1', requestId: 'req-rec', spaceId: 'sp-rec', repoKey: 'github.com/acme-org/rec', workspaceId: repo.workspaceId, workspacePath: repoDir, displayName: 'acme-org/rec', operation: 'worktree-ignore', ...recordedMaintenance(commitSha), submittedRole: 'owner', callerSessionId: 'owner-old', crossRepo: false, authorizationId: null, params: {}, ticket: null, status: 'running', beforeHead, createdAt: new Date(Date.now() - 15 * 60_000).toISOString(), startedAt: new Date(Date.now() - 15 * 60_000).toISOString(), updatedAt: new Date().toISOString(), resultDestination: { role: 'owner', sessionId: 'owner-old' }, delivery: { status: 'sending', toSessionId: 'owner-old', attempts: 1 } },
    },
    authorizations: {}, deliveries: {},
  }
  fs.writeFileSync(path.join(stateDir, 'owner-tasks.json'), JSON.stringify(seeded))
  const delivered = []
  let initCalled = 0
  const svc = createOwnerAsyncService({
    store, stateDir, notifyDebounceMs: 10,
    initWorktreeIgnore: async () => { initCalled += 1; return '已覆盖' },
    ctx: { sessionController: recordedTurn(), agents: { get: id => ({ status: 'idle', inject: async msg => { delivered.push({ id, msg }); return true } }) } },
  })
  t.after(() => svc.dispose())

  // Stall detection reports without auto-retrying
  assert.equal(svc.inspectStalledTasks().length, 1)
  await svc.reconcileOnRestart()
  const item = svc.status({ spaceId: 'sp-rec' }, { uiAuthorized: true }).items[0]
  assert.equal(item.status, 'succeeded')
  assert.equal(item.recovered, true)
  assert.equal(item.verification.commit, commitSha)
  assert.equal(initCalled, 0) // Never blind-retried!
  await waitFor(() => delivered.length > 0)
  assert.equal(delivered[0].id, 'owner-new') // Handover routed to NEW owner, not owner-old!

  // Inbox only projects active exceptions, never normal successes
  const snapClean = buildInboxSnapshot({ ownerTasks: svc.listExceptions(), spaces: store.listSpaces() })
  assert.equal(snapClean.pending.filter(r => r.type === 'owner-task-exception').length, 0)
  const exRows = projectOwnerTaskExceptions([{ taskId: 'ot-err', batchId: 'b', requestId: 'r', spaceId: 'sp-rec', repoKey: 'github.com/acme-org/rec', displayName: 'acme-org/rec', operation: 'worktree-ignore', status: 'blocked', errorCode: 'X', reason: 'conflict', evidence: [], updatedAt: new Date().toISOString() }], store.listSpaces())
  const snapErr = buildInboxSnapshot({ ownerTasks: exRows, spaces: store.listSpaces() })
  assert.equal(snapErr.pending.filter(r => r.type === 'owner-task-exception').length, 1)

  // retry-notification never re-runs write
  await svc.submit({ spaceId: 'sp-rec', action: 'retry-notification', taskId: 'ot-1' }, { uiAuthorized: true })
  assert.equal(initCalled, 0)

  // Role protocol guidance points to new async handoff tools
  assert.ok(managerProtocolLines().join('\n').includes('hive_owner_task_submit'))
  assert.ok(ownerProtocolLines().join('\n').includes('hive_owner_task_status'))
})
