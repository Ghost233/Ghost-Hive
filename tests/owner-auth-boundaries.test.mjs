import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { createOwnerAsyncService } from '../plugin/dsh-ghost-hive/lib/owner-async.js'
import { HiveRemoteService } from '../plugin/dsh-ghost-hive/lib/service.js'
import { openManagerHandoverStore } from '../plugin/dsh-ghost-hive/lib/manager/handover-store.js'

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

async function makeTempGitRepo(root, name, { owner = 'acme-org', gitignore = null } = {}) {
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

function makeUserAgent(sessionId, text, { sourceKind = 'user', seq = 2, time = Date.now() - 500 } = {}) {
  const events = [
    { seq: 1, type: 'turn/start', time: time - 500, data: { turn: 1 } },
    { seq, type: 'user/message', time, data: { role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] } },
  ]
  return { id: sessionId, session: { id: sessionId, readEvents: async () => events } }
}

async function makeFixture(t, { spaceName = 'Conso', repoNames = ['repo-a', 'repo-b', 'repo-c'], managerHandoverStore = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auth-bounds-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const coordDir = await makeTempGitRepo(root, 'coord')
  const coord = makeRepoBinding(coordDir, 'coord')
  const repos = []
  for (const name of repoNames) {
    const dir = await makeTempGitRepo(root, name, { gitignore: '/.worktree/\n' })
    repos.push(makeRepoBinding(dir, name))
  }
  const space = {
    id: 'sp-conso',
    name: spaceName,
    multiRepoMode: true,
    managerSessionId: 'mgr-1',
    coordinationRepo: coord,
    businessRepos: repos,
    lifecycle: { state: 'active', since: new Date().toISOString(), reason: null },
  }
  const store = makeStore(space)
  const workspaceRegistry = {
    list: () => [
      { id: coord.workspaceId, path: coordDir, sessionIds: ['mgr-1', 'mgr-2'] },
      ...repos.map(r => ({ id: r.workspaceId, path: r.workspacePath, sessionIds: [r.owner.sessionId] })),
    ],
  }
  const svc = createOwnerAsyncService({
    ctx: { workspaceRegistry },
    store,
    stateDir: path.join(root, 'state'),
    managerHandoverStore,
    inspectRepo: async r => r,
    planAccount: async (r) => ({ login: 'stub', fixed: true, origin: r.remote.url }),
    applyPinAccount: async () => ({ login: 'stub' }),
  })
  t.after(() => svc.dispose())
  return { root, coord, repos, space, store, workspaceRegistry, svc }
}

test('/hive-init checks never pin an account and explicit account setup stays scoped', async t => {
  const { svc, repos } = await makeFixture(t)
  const submit = (text, operation = 'account-pin') => svc.submit({
    spaceId: 'sp-conso', operation, repository: 'acme-org/repo-a',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url },
  }, { agent: makeUserAgent('mgr-1', text) })
  const target = 'acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com'
  await assert.rejects(submit('/hive-init acme-org/repo-a'), e => e.code === 'AUTHORIZATION_INTENT_MISMATCH')
  await assert.rejects(submit('/hive-init 检查 ' + target), e => e.code === 'AUTHORIZATION_NOT_IMPERATIVE')
  await assert.rejects(submit('/hive-init ' + target, 'worktree-ignore'), e => e.code === 'AUTHORIZATION_TARGET_MISMATCH')
  assert.equal((await submit('/hive-init ' + target)).accepted, true)
})

test('account-pin blocks same-line comma-separated cross-repo identity mixing and accepts exact per-repo identities', async t => {
  const { svc, repos } = await makeFixture(t)
  const text = '请为 acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com，为 acme-org/repo-b 固定 GitHub 账号 bob，提交姓名 Bob B，邮箱 bob@example.com'
  const mgr = makeUserAgent('mgr-1', text)

  // Cross-repo swap rejected
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'bob', name: 'Bob B', email: 'bob@example.com', origin: repos[0].remote.url },
    }, { agent: mgr }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Partial field mixing across repos rejected
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Bob B', email: 'alice@example.com', origin: repos[0].remote.url },
    }, { agent: mgr }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-b',
      authorization: { source: 'user-turn' },
      params: { login: 'bob', name: 'Bob B', email: 'alice@example.com', origin: repos[1].remote.url },
    }, { agent: mgr }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Exact per-repo identities accepted
  const okA = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url },
  }, { agent: mgr })
  assert.equal(okA.accepted, true)
  const okB = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-b',
    authorization: { source: 'user-turn' },
    params: { login: 'bob', name: 'Bob B', email: 'bob@example.com', origin: repos[1].remote.url },
  }, { agent: mgr })
  assert.equal(okB.accepted, true)
})

test('account-pin rejects substring name/email, login-from-email, and login===name without explicit name', async t => {
  const { svc, repos } = await makeFixture(t)
  const origin = repos[0].remote.url

  // Login matched from email local-part
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Bob', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 bob，提交姓名 Bob，邮箱 alice@example.com') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Missing login with email containing login
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号，邮箱 alice@example.com') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Email substring (alice@example.com vs alice@example.com.cn / x-alice@example.com)
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice Example', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice Example，邮箱 alice@example.com.cn') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice Example', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice Example，邮箱 x-alice@example.com') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Name substring (Alice vs Alice Example)
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice Example，邮箱 alice@example.com') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // Critical: login === name when ONLY login and email are provided (NO name label)
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'alice', email: 'alice@example.com', origin },
    }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 alice，邮箱 alice@example.com') }),
    e => e.code === 'AUTHORIZATION_IDENTITY_MISMATCH',
  )
  // login === name accepted when login, name, and email are ALL explicitly labeled separately
  const okSame = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'alice', email: 'alice@example.com', origin },
  }, { agent: makeUserAgent('mgr-1', '请为 acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 alice，邮箱 alice@example.com') })
  assert.equal(okSame.accepted, true)
})

test('separated-object negations, reported speech, quotes, and non-target spaces are rejected', async t => {
  const { svc, repos } = await makeFixture(t)
  const deniedTexts = [
    '不要把 acme-org/repo-a 初始化工作树忽略规则',
    '不要对 acme-org/repo-a 进行工作树忽略规则初始化',
    '请勿把 acme-org/repo-a 的工作树忽略规则写入',
    '请不要将 acme-org/repo-a 的工作树忽略规则提交',
    'acme-org/repo-a 不要初始化工作树忽略规则',
    '禁止对全部业务仓进行工作树忽略规则初始化',
  ]
  for (const text of deniedTexts) {
    await assert.rejects(
      svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', text) }),
      e => e.code === 'AUTHORIZATION_DENIED_BY_TEXT',
      `expected AUTHORIZATION_DENIED_BY_TEXT for: ${text}`,
    )
  }

  // Separated-object negation for account-pin
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice', email: 'alice@example.com', origin: repos[0].remote.url },
    }, { agent: makeUserAgent('mgr-1', '不要将 acme-org/repo-a 的 GitHub 账号固定为 alice，提交姓名 Alice，邮箱 alice@example.com') }),
    e => e.code === 'AUTHORIZATION_DENIED_BY_TEXT',
  )

  // Reported speech / quotes / examples / hypotheticals
  const nonImperatives = [
    '他说请初始化 acme-org/repo-a 的工作树忽略规则',
    '同事说：初始化 acme-org/repo-a 的工作树忽略规则',
    '评论里说请初始化 acme-org/repo-a 的工作树忽略规则',
    '引用：请初始化 acme-org/repo-a 的工作树忽略规则',
    '> 请初始化 acme-org/repo-a 的工作树忽略规则',
    '“请初始化 acme-org/repo-a 的工作树忽略规则”',
    '例如：请初始化 acme-org/repo-a 的工作树忽略规则',
    'Alice said initialize acme-org/repo-a worktree ignore',
  ]
  for (const text of nonImperatives) {
    await assert.rejects(
      svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', repository: 'acme-org/repo-a', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', text) }),
      e => e.code === 'AUTHORIZATION_NOT_IMPERATIVE',
      `expected AUTHORIZATION_NOT_IMPERATIVE for: ${text}`,
    )
  }

  // Wrong space name rejected
  await assert.rejects(
    svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '初始化 OtherSpace 下的全部业务仓库') }),
    e => e.code === 'AUTHORIZATION_TARGET_MISMATCH',
  )
  await assert.rejects(
    svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '请初始化 OtherSpace 下的全部业务仓库的工作树忽略规则') }),
    e => e.code === 'AUTHORIZATION_TARGET_MISMATCH',
  )
  await assert.rejects(
    svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', authorization: { source: 'user-turn' } }, { agent: makeUserAgent('mgr-1', '/hive-init OtherSpace 全部业务仓库') }),
    e => e.code === 'AUTHORIZATION_TARGET_MISMATCH',
  )
})

test('all-repos exclusion affects only excluded repo while preserving explicit Conso batch and /hive-init', async t => {
  const { svc } = await makeFixture(t)

  // Explicit '初始化 Conso 下的全部业务仓库' preserved
  const rConso = await svc.submit({
    spaceId: 'sp-conso', operation: 'worktree-ignore', requestId: 'req-conso-all',
    authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '初始化 Conso 下的全部业务仓库') })
  assert.equal(rConso.accepted, true)
  assert.equal(rConso.items.length, 3)
  assert.ok(rConso.items.every(i => i.status !== 'blocked'))

  // Explicit exclusion with '不要初始化' only excludes repo-b
  const rExcl = await svc.submit({
    spaceId: 'sp-conso', operation: 'worktree-ignore', requestId: 'req-conso-excl',
    authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '初始化 Conso 下的全部业务仓库，不要初始化 acme-org/repo-b') })
  assert.equal(rExcl.accepted, true)
  const byRepo = Object.fromEntries(rExcl.items.map(i => [i.displayName, i]))
  assert.equal(byRepo['acme-org/repo-b'].status, 'blocked')
  assert.equal(byRepo['acme-org/repo-b'].errorCode, 'AUTHORIZATION_EXCLUDED')
  assert.notEqual(byRepo['acme-org/repo-a'].status, 'blocked')
  assert.notEqual(byRepo['acme-org/repo-c'].status, 'blocked')

  // '/hive-init' single repo and batch preserved
  const rHiveSingle = await svc.submit({
    spaceId: 'sp-conso', operation: 'worktree-ignore', requestId: 'req-hive-single',
    repository: 'acme-org/repo-a', authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '/hive-init acme-org/repo-a') })
  assert.equal(rHiveSingle.accepted, true)
  const rHiveAll = await svc.submit({
    spaceId: 'sp-conso', operation: 'worktree-ignore', requestId: 'req-hive-all',
    authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '/hive-init Conso 全部业务仓库') })
  assert.equal(rHiveAll.accepted, true)
  assert.equal(rHiveAll.items.length, 3)

  // Positive sentence containing '分别' is NOT treated as negation
  const rFenbie = await svc.submit({
    spaceId: 'sp-conso', operation: 'worktree-ignore', requestId: 'req-fenbie',
    authorization: { source: 'user-turn' },
  }, { agent: makeUserAgent('mgr-1', '请分别为 acme-org/repo-a 和 acme-org/repo-c 初始化工作树忽略规则') })
  assert.equal(rFenbie.accepted, true)
})

test('delegate-maintenance rejects case-variant .GIT/.Worktree, backslashes, drive letters, and traversal allowedPaths', async t => {
  const { svc } = await makeFixture(t)
  const owner = makeUserAgent('owner-repo-a', '请维护 acme-org/repo-a 的非业务配置')
  const badPaths = [
    '.GIT', '.Git/config', 'sub/.GIT/hooks',
    '.Worktree', '.WORKTREE/tmp', 'a/.workTree/b',
    '.git.', '.worktree.',
    'config\\app.json', '..\\secret', '.\\config',
    'C:/Windows/System32', 'C:\\Windows', 'd:relative',
    '//server/share', '/etc/passwd',
    '.', '..', 'config/../docs', './config',
    'config\0/app.json', ' config/', 'config//app.json',
  ]
  for (const bad of badPaths) {
    await assert.rejects(
      svc.submit({
        spaceId: 'sp-conso', operation: 'delegate-maintenance', repository: 'acme-org/repo-a',
        authorization: { source: 'user-turn' },
        params: { goal: '更新配置', requiresWrite: true, allowedPaths: [bad] },
      }, { agent: owner }),
      e => e.code === 'OWNER_TASK_INVALID_PARAMS',
      `expected OWNER_TASK_INVALID_PARAMS for allowedPath: ${JSON.stringify(bad)}`,
    )
  }
})

test('Web submitOwnerTask allows only check-status and worktree-ignore without control/account passthrough', async () => {
  const calls = []
  const fakeOwnerAsync = { submit: async (payload, opts) => { calls.push({ payload, opts }); return { ok: true } } }
  const remote = { submitOwnerTask: input => HiveRemoteService.prototype.submitOwnerTask.call({ ownerAsync: fakeOwnerAsync }, input) }

  // Allowed panel operations
  await remote.submitOwnerTask({ spaceId: 'sp-1', operation: 'check-status', repositories: ['ws-1'], requestId: 'r-1', params: { hack: true }, authorization: { source: 'user-turn' } })
  await remote.submitOwnerTask({ spaceId: 'sp-1', operation: 'worktree-ignore', repositories: ['ws-1'], requestId: 'r-2' })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].payload, { spaceId: 'sp-1', operation: 'check-status', repositories: ['ws-1'], requestId: 'r-1' })
  assert.equal(calls[0].opts.uiAuthorized, true)
  assert.deepEqual(calls[1].payload, { spaceId: 'sp-1', operation: 'worktree-ignore', repositories: ['ws-1'], requestId: 'r-2' })

  // Disallowed operations & control actions
  for (const op of ['account-pin', 'delegate-investigation', 'delegate-maintenance', 'arbitrary']) {
    await assert.rejects(remote.submitOwnerTask({ spaceId: 'sp-1', operation: op }))
  }
  for (const action of ['pause', 'resume', 'revoke', 'retry-notification', 'escalate']) {
    await assert.rejects(remote.submitOwnerTask({ spaceId: 'sp-1', operation: 'worktree-ignore', action, taskId: 't-1' }))
  }
  assert.equal(calls.length, 2)
})

test('resolveCallerAccess reuses managerHandoverStore.getSpace current manager and drops getCurrent dead fallback', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auth-mgr-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const mh = openManagerHandoverStore(path.join(tmp, 'manager-handover.json'))
  mh.ensureBaseline({ spaceId: 'sp-conso', sessionId: 'mgr-1' })
  const pending = mh.begin({ spaceId: 'sp-conso', kind: 'handover', fromSessionId: 'mgr-1', targetSessionId: 'mgr-2' })
  mh.commit({ spaceId: 'sp-conso', id: pending.id })

  const { svc } = await makeFixture(t, { managerHandoverStore: mh })
  // Retired manager (still in stale space.managerSessionId) MUST be rejected
  assert.throws(
    () => svc.status({ spaceId: 'sp-conso' }, { agent: { id: 'mgr-1' } }),
    e => e.code === 'OWNER_TASK_UNAUTHORIZED',
  )
  // Current manager from managerHandoverStore.getSpace MUST be accepted
  const ok = svc.status({ spaceId: 'sp-conso' }, { agent: { id: 'mgr-2' } })
  assert.equal(ok.zeroWrite, true)

  // Fake store exposing only dead getCurrent() is ignored
  const deadStore = { getCurrent: () => ({ sessionId: 'mgr-ghost' }) }
  const fxDead = await makeFixture(t, { managerHandoverStore: deadStore })
  assert.throws(
    () => fxDead.svc.status({ spaceId: 'sp-conso' }, { agent: { id: 'mgr-ghost' } }),
    e => e.code === 'OWNER_TASK_UNAUTHORIZED',
  )
})

function initSubmit(svc, agent, overrides = {}) {
  return svc.submit({ spaceId: 'sp-conso', operation: 'worktree-ignore', authorization: { source: 'user-turn' }, ...overrides }, { agent })
}

test('bare /hive-init freezes exactly the current manager or owner scope without granting other writes', async t => {
  const { svc, repos, store } = await makeFixture(t)
  const manager = makeUserAgent('mgr-1', '/hive-init')
  const owner = makeUserAgent('owner-repo-a', '/hive-init')
  const names = repos.map(r => r.displayName)
  for (const [agent, expected] of [[manager, names], [owner, names.slice(0, 1)]]) {
    const result = await initSubmit(svc, agent)
    assert.deepEqual(result.items.map(i => i.displayName).sort(), expected)
    const retry = await initSubmit(svc, agent, { repositories: expected })
    assert.equal(retry.batchId, result.batchId)
    assert.equal(retry.duplicate, true)
  }
  for (const [agent, input, code] of [
    [manager, { repository: names[0] }, 'AUTHORIZATION_TARGET_MISMATCH'],
    [manager, { repositories: names.slice(0, 2) }, 'AUTHORIZATION_TARGET_MISMATCH'],
    [manager, { repository: 'acme-org/coord' }, 'COORDINATION_REPO_NOT_BUSINESS'],
    [owner, { repository: names[1] }, 'OWNER_CROSS_REPO_FORBIDDEN'],
    [manager, { operation: 'account-pin' }, 'AUTHORIZATION_INTENT_MISMATCH'],
    [owner, { operation: 'delegate-maintenance', params: { goal: '写配置', requiresWrite: true, allowedPaths: ['README.md'] } }, 'AUTHORIZATION_INTENT_MISMATCH'],
    [manager, { authorization: undefined }, 'AUTHORIZATION_REQUIRED'],
    [makeUserAgent('mgr-1', '/hive-init', { sourceKind: 'hive-consult' }), {}, 'AUTHORIZATION_SOURCE_REQUIRED'],
  ]) await assert.rejects(initSubmit(svc, agent, input), { code })
  for (const scope of ['', ' acme-org/repo-a', ' Conso 全部业务仓']) {
    await assert.rejects(initSubmit(svc, makeUserAgent('mgr-1', '/hive-init 检查' + scope)), { code: 'AUTHORIZATION_NOT_IMPERATIVE' })
  }
  const racing = makeUserAgent('mgr-1', '/hive-init')
  const readEvents = racing.session.readEvents
  racing.session.readEvents = () => {
    store.mutate(space => { space.businessRepos.pop() })
    return readEvents()
  }
  await assert.rejects(initSubmit(svc, racing), { code: 'AUTHORIZATION_TARGET_MISMATCH' })
})

test('bare /hive-init in a single repository resolves its own checkout', async t => {
  const { svc, repos, store, workspaceRegistry } = await makeFixture(t)
  store.mutate(s => { s.multiRepoMode = false; s.repo = repos[0] })
  workspaceRegistry.list = () => [{ id: repos[0].workspaceId, path: repos[0].workspacePath, sessionIds: ['mgr-1'] }]
  const result = await initSubmit(svc, makeUserAgent('mgr-1', '/hive-init'))
  assert.deepEqual(result.items.map(i => i.displayName), [repos[0].displayName])
})

test('same native init message deduplicates concurrent and sequential submissions, fresh turns may rerun', async t => {
  const { svc, repos } = await makeFixture(t)
  const time = 1700000010000
  const manager = makeUserAgent('mgr-1', '/hive-init', { time })
  const [a, b] = await Promise.all([initSubmit(svc, manager), initSubmit(svc, manager)])
  assert.equal(a.batchId, b.batchId)
  assert.notEqual(a.duplicate, b.duplicate)
  assert.equal((await initSubmit(svc, manager, { params: { check: false } })).batchId, a.batchId)
  await assert.rejects(initSubmit(svc, manager, { params: { extra: true } }), { code: 'OWNER_TASK_CONFLICT' })
  for (const event of [{ seq: 4, time }, { seq: 2, time: time + 1 }]) {
    assert.notEqual((await initSubmit(svc, makeUserAgent('mgr-1', '/hive-init', event))).batchId, a.batchId)
  }
  for (const requestId of ['exp-1', 'exp-2']) assert.equal((await initSubmit(svc, manager, { requestId })).requestId, requestId)
  const repository = repos[0].displayName
  const params = { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url }
  for (const [text, input] of [
    ['/hive-init', {}],
    ['/hive-init 检查', { operation: 'check-status', authorization: undefined }],
    ['/hive-init 检查', { params: { check: true }, authorization: undefined }],
    ['/hive-init ' + repository, { repository }],
    [`/hive-init ${repository} 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com`, { operation: 'account-pin', repository, params }],
  ]) {
    const agent = makeUserAgent('mgr-1', text)
    const first = await initSubmit(svc, agent, input)
    const retry = await initSubmit(svc, agent, input)
    assert.equal(first.batchId, retry.batchId)
    assert.equal(retry.duplicate, true)
  }
})

test('/hive-init batch account-pin restricts to current space, preserves owner scope, and keeps per-repo syntax', async t => {
  const { svc, repos } = await makeFixture(t)
  const batchText = '/hive-init Conso 全部业务仓 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com'
  const byRepoAlice = Object.fromEntries(repos.map(r => [
    `github.com/${r.displayName}`,
    { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: r.remote.url },
  ]))

  // Manager batch account-pin for current space Conso succeeds across all 3 business repos
  const rBatch = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin',
    authorization: { source: 'user-turn' },
    params: { byRepo: byRepoAlice },
  }, { agent: makeUserAgent('mgr-1', batchText) })
  assert.equal(rBatch.accepted, true)
  assert.equal(rBatch.items.length, 3)
  assert.ok(rBatch.items.every(i => i.status !== 'blocked'))

  // Mixed identity inside byRepo blocks only the mismatched repo
  const byRepoMixed = {
    ...byRepoAlice,
    'github.com/acme-org/repo-b': { login: 'bob', name: 'Bob B', email: 'bob@example.com', origin: repos[1].remote.url },
  }
  const rMixed = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin',
    authorization: { source: 'user-turn' },
    params: { byRepo: byRepoMixed },
  }, { agent: makeUserAgent('mgr-1', batchText) })
  const mixedByRepo = Object.fromEntries(rMixed.items.map(i => [i.displayName, i]))
  assert.notEqual(mixedByRepo['acme-org/repo-a'].status, 'blocked')
  assert.notEqual(mixedByRepo['acme-org/repo-c'].status, 'blocked')
  assert.equal(mixedByRepo['acme-org/repo-b'].status, 'blocked')
  assert.equal(mixedByRepo['acme-org/repo-b'].errorCode, 'AUTHORIZATION_IDENTITY_MISMATCH')

  // Batch account-pin confirmation never authorizes worktree-ignore
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'worktree-ignore',
      authorization: { source: 'user-turn' },
    }, { agent: makeUserAgent('mgr-1', batchText) }),
    e => e.code === 'AUTHORIZATION_TARGET_MISMATCH',
  )

  // Wrong space or omitted space in /hive-init batch account-pin rejected
  for (const badText of [
    '/hive-init OtherSpace 全部业务仓 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com',
    '/hive-init 全部业务仓 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com',
    '请为 OtherSpace 下的全部业务仓固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com',
  ]) {
    await assert.rejects(
      svc.submit({
        spaceId: 'sp-conso', operation: 'account-pin',
        authorization: { source: 'user-turn' },
        params: { byRepo: byRepoAlice },
      }, { agent: makeUserAgent('mgr-1', badText) }),
      e => e.code === 'AUTHORIZATION_TARGET_MISMATCH',
      `expected AUTHORIZATION_TARGET_MISMATCH for: ${badText}`,
    )
  }

  // Owner cannot elevate scope via batch account-pin text
  const ownerBatch = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin',
    authorization: { source: 'user-turn' },
    params: { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url },
  }, { agent: makeUserAgent('owner-repo-a', batchText) })
  assert.equal(ownerBatch.accepted, true)
  assert.equal(ownerBatch.items.length, 1)
  assert.equal(ownerBatch.items[0].displayName, 'acme-org/repo-a')
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-b',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[1].remote.url },
    }, { agent: makeUserAgent('owner-repo-a', batchText) }),
    e => e.code === 'OWNER_CROSS_REPO_FORBIDDEN',
  )

  // Global negation mentioning 全部业务仓 is still rejected
  const negatedBatchTail = '/hive-init acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com，不要动全部业务仓'
  await assert.rejects(
    svc.submit({
      spaceId: 'sp-conso', operation: 'account-pin', repository: 'acme-org/repo-a',
      authorization: { source: 'user-turn' },
      params: { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url },
    }, { agent: makeUserAgent('mgr-1', negatedBatchTail) }),
    e => e.code === 'AUTHORIZATION_DENIED_BY_TEXT',
  )

  // Per-repo /hive-init multi-assignment syntax remains preserved
  const multiPerRepo = '/hive-init acme-org/repo-a 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com，为 acme-org/repo-b 固定 GitHub 账号 bob，提交姓名 Bob B，邮箱 bob@example.com'
  const rMultiPerRepo = await svc.submit({
    spaceId: 'sp-conso', operation: 'account-pin',
    repositories: ['acme-org/repo-a', 'acme-org/repo-b'],
    authorization: { source: 'user-turn' },
    params: {
      byRepo: {
        'github.com/acme-org/repo-a': { login: 'alice', name: 'Alice A', email: 'alice@example.com', origin: repos[0].remote.url },
        'github.com/acme-org/repo-b': { login: 'bob', name: 'Bob B', email: 'bob@example.com', origin: repos[1].remote.url },
      },
    },
  }, { agent: makeUserAgent('mgr-1', multiPerRepo) })
  assert.equal(rMultiPerRepo.accepted, true)
  assert.equal(rMultiPerRepo.items.length, 2)
  assert.ok(rMultiPerRepo.items.every(i => i.status !== 'blocked'))
})
