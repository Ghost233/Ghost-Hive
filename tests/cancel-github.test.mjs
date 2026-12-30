import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { closeCancelledIssue } from '../plugin/dsh-ghost-hive/lib/cancel-github.js'

const run = promisify(execFile)
const OWNER = 'Team-X'
const REPO = 'Backend-Go'
const ORIGIN = `https://github.com/${OWNER}/${REPO}.git`
const REPO_KEY = `github.com/${OWNER.toLowerCase()}/${REPO.toLowerCase()}`
const ISSUE_NUMBER = 42
const ISSUE_URL = `https://github.com/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`
const API_REPO_URL = `https://api.github.com/repos/${OWNER}/${REPO}`
const AMBIENT_TOKEN = 'ghp_AmbientSecretToken1234567890abcd'
const LEAK_TOKEN = 'ghp_LeakedRemoteSecret1234567890xyz'
const LEAK_BEARER = 'Bearer superSecretBearerValue12345'
const LEAK_URL = 'https://alice:SuperPass99@github.com/Team-X/Backend-Go.git'

async function makeFixture(t, {
  originUrl = ORIGIN,
  helper = null,
  globalHelper = null,
  ghConfigDir = null,
  login = 'alice',
  viewer = 'alice',
  issueResponse = null,
  patchHandler = null,
  authHandler = null,
  readHandler = null,
  accounts = null,
  insteadOf = null,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-cancel-gh-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const globalConfig = path.join(root, 'global.gitconfig')
  const profileDir = ghConfigDir ?? path.join(root, 'gh-profile')
  await fs.mkdir(profileDir, { recursive: true })
  const baseEnv = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file:git',
  }
  const git = (...args) => run('git', ['-C', root, ...args], { env: baseEnv })
  await git('init', '-q')
  await git('remote', 'add', 'origin', originUrl)
  if (globalHelper) {
    await git('config', '--global', 'credential.https://github.com.helper', globalHelper)
  }
  if (helper !== false) {
    const value = helper ?? `!env -u GH_TOKEN GH_CONFIG_DIR=${profileDir} gh auth git-credential`
    await git('config', '--local', 'credential.https://github.com.helper', value)
  }
  if (insteadOf) {
    await git('config', '--local', `url.${insteadOf.base}.insteadOf`, insteadOf.prefix)
  }

  const calls = []
  const order = []
  const defaultIssue = {
    number: ISSUE_NUMBER,
    state: 'open',
    state_reason: null,
    html_url: ISSUE_URL,
    repository_url: API_REPO_URL,
    title: 'Sample formal issue',
    body: 'body',
  }

  const exec = async (file, args, options = {}) => {
    if (file === 'git') {
      return run(file, args, { ...options, env: baseEnv })
    }
    calls.push({ file, args: [...args], env: { ...options.env } })
    assert.notEqual(options.env?.GH_TOKEN, AMBIENT_TOKEN, 'ambient GH_TOKEN must be stripped')
    assert.notEqual(options.env?.GH_CONFIG_DIR, '/foreign/config', 'foreign GH_CONFIG_DIR must be stripped')
    assert.equal(options.env?.GH_PROMPT_DISABLED, '1')

    if (args[0] === 'auth' && args[1] === 'status') {
      return { stdout: JSON.stringify(accounts ?? [login]) }
    }
    if (args[0] === 'auth' && args[1] === 'token') {
      const user = args[args.indexOf('--user') + 1]
      return { stdout: `fixture-${user}\n` }
    }
    if (args[0] === 'api' && args.includes('user')) {
      order.push('auth')
      if (authHandler) return authHandler({ args, options })
      return { stdout: `${viewer}\n` }
    }
    const methodIdx = args.indexOf('--method')
    const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'
    if (args[0] === 'api' && method === 'GET' && args.includes(`repos/${OWNER.toLowerCase()}/${REPO.toLowerCase()}/issues/${ISSUE_NUMBER}`)) {
      order.push('read')
      if (readHandler) return readHandler({ args, options })
      return { stdout: JSON.stringify(issueResponse ?? defaultIssue) }
    }
    if (args[0] === 'api' && method === 'PATCH') {
      order.push('patch')
      const inputIdx = args.indexOf('--input')
      const payload = inputIdx >= 0 ? JSON.parse(await fs.readFile(args[inputIdx + 1], 'utf8')) : null
      const endpoint = args.find(arg => arg.startsWith('repos/'))
      calls.at(-1).payload = payload
      calls.at(-1).endpoint = endpoint
      if (patchHandler) return patchHandler({ args, options, payload, endpoint })
      return {
        stdout: JSON.stringify({
          number: ISSUE_NUMBER,
          state: 'closed',
          state_reason: payload?.state_reason ?? null,
          closed_at: '2026-12-30T10:00:00Z',
          html_url: ISSUE_URL,
          repository_url: API_REPO_URL,
        }),
      }
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
  }

  const repo = {
    workspaceId: 'ws-1',
    workspacePath: root,
    remote: { name: 'origin', url: originUrl, host: 'github.com', owner: OWNER, repo: REPO },
    account: { status: 'verified', host: 'github.com', login, via: 'git-credential-helper' },
  }
  const record = {
    id: 'intake-1',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: OWNER.toLowerCase(),
    repo: REPO.toLowerCase(),
    number: ISSUE_NUMBER,
    url: ISSUE_URL,
    title: 'Sample formal issue',
    issueState: 'OPEN',
  }
  const env = {
    ...baseEnv,
    GH_TOKEN: AMBIENT_TOKEN,
    GITHUB_TOKEN: AMBIENT_TOKEN,
    GH_CONFIG_DIR: '/foreign/config',
  }
  return { root, git, profileDir, calls, order, repo, record, exec, env }
}

test('closes open issue as not_planned with isolated gh config and assertCurrent before PATCH', async t => {
  const f = await makeFixture(t)
  const result = await closeCancelledIssue({
    repo: f.repo,
    record: f.record,
    exec: f.exec,
    env: f.env,
    assertCurrent: async () => {
      f.order.push('assertCurrent')
    },
  })
  assert.equal(result.github, 'closed')
  assert.match(result.reason, /not_planned/)
  assert.deepEqual(f.order, ['auth', 'read', 'assertCurrent', 'patch'])
  const patchCalls = f.calls.filter(call => call.args.includes('PATCH'))
  assert.equal(patchCalls.length, 1)
  assert.equal(patchCalls[0].endpoint, 'repos/team-x/backend-go/issues/42')
  assert.deepEqual(patchCalls[0].payload, { state: 'closed', state_reason: 'not_planned' })
  assert.equal(patchCalls[0].env.GH_CONFIG_DIR, f.profileDir)
})

test('supports standard global gh credential helper with explicit .ghswitch isolation', async t => {
  const f = await makeFixture(t, {
    helper: false,
    globalHelper: '!gh auth git-credential',
    accounts: ['alice', 'charlotte'],
    login: 'charlotte',
    viewer: 'charlotte',
  })
  await fs.writeFile(path.join(f.root, '.ghswitch'), 'charlotte\n')
  const result = await closeCancelledIssue({ repo: f.repo, record: f.record, exec: f.exec, env: f.env })
  assert.equal(result.github, 'closed')
  const patchCalls = f.calls.filter(call => call.args.includes('PATCH'))
  assert.equal(patchCalls.length, 1)
  assert.equal(patchCalls[0].env.GH_TOKEN, 'fixture-charlotte')
  assert.equal(patchCalls[0].env.GH_CONFIG_DIR, undefined)
})

test('does not rewrite already closed issues regardless of existing state_reason', async t => {
  for (const stateReason of ['completed', 'not_planned', null]) {
    const f = await makeFixture(t, {
      issueResponse: {
        number: ISSUE_NUMBER,
        state: 'closed',
        state_reason: stateReason,
        html_url: ISSUE_URL,
        repository_url: API_REPO_URL,
      },
    })
    let assertCalls = 0
    const result = await closeCancelledIssue({
      repo: f.repo,
      record: f.record,
      exec: f.exec,
      env: f.env,
      assertCurrent: async () => { assertCalls += 1 },
    })
    assert.equal(result.github, 'closed')
    assert.match(result.reason, /未重写/)
    assert.equal(assertCalls, 0)
    assert.equal(f.calls.filter(call => call.args.includes('PATCH')).length, 0)
  }
})

test('rejects PR URLs, PR markers on record, and pull_request responses from issues API', async t => {
  const f1 = await makeFixture(t)
  const r1 = await closeCancelledIssue({
    repo: f1.repo,
    record: { ...f1.record, url: `https://github.com/${OWNER}/${REPO}/pull/${ISSUE_NUMBER}` },
    exec: f1.exec,
    env: f1.env,
  })
  assert.equal(r1.github, 'failed')
  assert.equal(f1.calls.length, 0)

  const f2 = await makeFixture(t)
  const r2 = await closeCancelledIssue({
    repo: f2.repo,
    record: { ...f2.record, isPullRequest: true },
    exec: f2.exec,
    env: f2.env,
  })
  assert.equal(r2.github, 'failed')
  assert.equal(f2.calls.length, 0)

  const f3 = await makeFixture(t, {
    issueResponse: {
      number: ISSUE_NUMBER,
      state: 'open',
      html_url: ISSUE_URL,
      repository_url: API_REPO_URL,
      pull_request: { url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${ISSUE_NUMBER}` },
    },
  })
  const r3 = await closeCancelledIssue({ repo: f3.repo, record: f3.record, exec: f3.exec, env: f3.env })
  assert.equal(r3.github, 'failed')
  assert.match(r3.reason, /PR/)
  assert.equal(f3.calls.filter(call => call.args.includes('PATCH')).length, 0)
})

test('rejects repository mismatches including insteadOf rewrites and transferred live issues', async t => {
  const mismatchOrigin = await makeFixture(t, { originUrl: 'https://github.com/Other-Org/Other-Repo.git' })
  assert.equal((await closeCancelledIssue({ repo: mismatchOrigin.repo, record: mismatchOrigin.record, exec: mismatchOrigin.exec, env: mismatchOrigin.env })).github, 'failed')
  assert.equal(mismatchOrigin.calls.length, 0)

  const rewrite = await makeFixture(t, {
    insteadOf: { prefix: 'https://github.com/Team-X/', base: 'https://github.com/Evil-Org/' },
  })
  assert.equal((await closeCancelledIssue({ repo: rewrite.repo, record: rewrite.record, exec: rewrite.exec, env: rewrite.env })).github, 'failed')
  assert.equal(rewrite.calls.length, 0)

  const wrongRecord = await makeFixture(t)
  assert.equal((await closeCancelledIssue({
    repo: wrongRecord.repo,
    record: { ...wrongRecord.record, repoKey: 'github.com/other/repo' },
    exec: wrongRecord.exec,
    env: wrongRecord.env,
  })).github, 'failed')
  assert.equal(wrongRecord.calls.length, 0)

  const transferred = await makeFixture(t, {
    issueResponse: {
      number: ISSUE_NUMBER,
      state: 'open',
      html_url: `https://github.com/Other-Org/Other-Repo/issues/${ISSUE_NUMBER}`,
      repository_url: 'https://api.github.com/repos/Other-Org/Other-Repo',
    },
  })
  assert.equal((await closeCancelledIssue({ repo: transferred.repo, record: transferred.record, exec: transferred.exec, env: transferred.env })).github, 'failed')
  assert.equal(transferred.calls.filter(call => call.args.includes('PATCH')).length, 0)
})

test('rejects unverified account, live account mismatch, and unsupported credential helper', async t => {
  const unverified = await makeFixture(t)
  unverified.repo.account = { status: 'unverified', host: 'github.com', login: 'alice' }
  assert.equal((await closeCancelledIssue({ repo: unverified.repo, record: unverified.record, exec: unverified.exec, env: unverified.env })).github, 'failed')
  assert.equal(unverified.calls.length, 0)

  const mismatch = await makeFixture(t, { login: 'alice', viewer: 'charlotte' })
  assert.equal((await closeCancelledIssue({ repo: mismatch.repo, record: mismatch.record, exec: mismatch.exec, env: mismatch.env })).github, 'failed')
  assert.equal(mismatch.calls.filter(call => call.args.includes('PATCH')).length, 0)

  const unsupported = await makeFixture(t, { helper: '!custom-credential-helper' })
  assert.equal((await closeCancelledIssue({ repo: unsupported.repo, record: unsupported.record, exec: unsupported.exec, env: unsupported.env })).github, 'failed')
  assert.equal(unsupported.calls.length, 0)
})

test('honors assertCurrent rejection and signal abort before and during PATCH', async t => {
  const rejected = await makeFixture(t)
  const r1 = await closeCancelledIssue({
    repo: rejected.repo,
    record: rejected.record,
    exec: rejected.exec,
    env: rejected.env,
    assertCurrent: async () => { throw new Error(`stale state ${LEAK_TOKEN}`) },
  })
  assert.equal(r1.github, 'failed')
  assert.equal(r1.reason.includes(LEAK_TOKEN), false)
  assert.equal(rejected.calls.filter(call => call.args.includes('PATCH')).length, 0)

  const preAborted = await makeFixture(t)
  const c1 = new AbortController()
  c1.abort()
  const r2 = await closeCancelledIssue({ repo: preAborted.repo, record: preAborted.record, exec: preAborted.exec, env: preAborted.env, signal: c1.signal })
  assert.equal(r2.github, 'failed')
  assert.equal(preAborted.calls.length, 0)

  const midAssert = await makeFixture(t)
  const c2 = new AbortController()
  const r3 = await closeCancelledIssue({
    repo: midAssert.repo,
    record: midAssert.record,
    exec: midAssert.exec,
    env: midAssert.env,
    signal: c2.signal,
    assertCurrent: async () => { c2.abort() },
  })
  assert.equal(r3.github, 'failed')
  assert.equal(midAssert.calls.filter(call => call.args.includes('PATCH')).length, 0)

  const midPatch = await makeFixture(t, {
    patchHandler: async () => {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      throw err
    },
  })
  const c3 = new AbortController()
  const r4 = await closeCancelledIssue({ repo: midPatch.repo, record: midPatch.record, exec: midPatch.exec, env: midPatch.env, signal: c3.signal })
  assert.equal(r4.github, 'unknown')
  assert.equal(midPatch.calls.filter(call => call.args.includes('PATCH')).length, 1)
})

test('treats ambiguous PATCH errors and incomplete receipts as unknown without replay and redacts secrets', async t => {
  const networkFail = await makeFixture(t, {
    patchHandler: async () => {
      const err = new Error(`502 Bad Gateway ${LEAK_TOKEN} ${LEAK_BEARER} ${LEAK_URL}`)
      throw err
    },
  })
  const r1 = await closeCancelledIssue({ repo: networkFail.repo, record: networkFail.record, exec: networkFail.exec, env: networkFail.env })
  assert.equal(r1.github, 'unknown')
  assert.equal(networkFail.calls.filter(call => call.args.includes('PATCH')).length, 1)
  assert.equal(r1.reason.includes(LEAK_TOKEN), false)
  assert.equal(r1.reason.includes('superSecretBearerValue12345'), false)
  assert.equal(r1.reason.includes('SuperPass99'), false)

  const nonZeroExit = await makeFixture(t, {
    patchHandler: async () => ({ code: 1, stdout: '', stderr: `ETIMEDOUT ${LEAK_TOKEN}` }),
  })
  const r2 = await closeCancelledIssue({ repo: nonZeroExit.repo, record: nonZeroExit.record, exec: nonZeroExit.exec, env: nonZeroExit.env })
  assert.equal(r2.github, 'unknown')
  assert.equal(r2.reason.includes(LEAK_TOKEN), false)
  assert.equal(nonZeroExit.calls.filter(call => call.args.includes('PATCH')).length, 1)

  const wrongReason = await makeFixture(t, {
    patchHandler: async () => ({
      stdout: JSON.stringify({
        number: ISSUE_NUMBER,
        state: 'closed',
        state_reason: 'completed',
        closed_at: '2026-12-30T10:00:00Z',
        html_url: ISSUE_URL,
      }),
    }),
  })
  const r3 = await closeCancelledIssue({ repo: wrongReason.repo, record: wrongReason.record, exec: wrongReason.exec, env: wrongReason.env })
  assert.equal(r3.github, 'unknown')
  assert.match(r3.reason, /not_planned/)
  assert.equal(wrongReason.calls.filter(call => call.args.includes('PATCH')).length, 1)

  const forbidden = await makeFixture(t, {
    patchHandler: async () => ({ code: 1, stdout: '', stderr: `HTTP 403 Forbidden ${LEAK_TOKEN}` }),
  })
  const r4 = await closeCancelledIssue({ repo: forbidden.repo, record: forbidden.record, exec: forbidden.exec, env: forbidden.env })
  assert.equal(r4.github, 'failed')
  assert.equal(r4.reason.includes(LEAK_TOKEN), false)
  assert.equal(forbidden.calls.filter(call => call.args.includes('PATCH')).length, 1)

  const authLeak = await makeFixture(t, {
    authHandler: async () => { throw new Error(`auth failed ${LEAK_TOKEN} ${LEAK_BEARER}`) },
  })
  const r5 = await closeCancelledIssue({ repo: authLeak.repo, record: authLeak.record, exec: authLeak.exec, env: authLeak.env })
  assert.equal(r5.github, 'failed')
  assert.equal(r5.reason.includes(LEAK_TOKEN), false)
  assert.equal(r5.reason.includes('superSecretBearerValue12345'), false)
})
