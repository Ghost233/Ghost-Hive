import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { inspectRepository } from '../plugin/dsh-ghost-hive/lib/inspect.js'
import { createGitHubIssue, parseIssueReference, readGitHubIssue } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'

const run = promisify(execFile)
const originUrl = 'https://github.com/Team-X/Backend-Go.git'
const issueUrl = 'https://github.com/Team-X/Backend-Go/issues/531'
const ref = parseIssueReference(issueUrl)
const ghPath = '/trusted/gh'

async function fixture(t, { accounts = ['alice', 'charlotte'], viewer } = {}) {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-standard-gh-'))
  t.after(() => fs.rm(repoPath, { recursive: true, force: true }))
  const globalConfig = path.join(repoPath, 'global.gitconfig')
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig }
  const git = (...args) => run('git', ['-C', repoPath, ...args], { env })
  await git('init', '-q')
  await git('remote', 'add', 'origin', originUrl)
  await git('config', '--global', 'credential.https://github.com.helper', '!/external/gh auth git-credential')
  const calls = []
  const exec = async (file, args, options) => {
    if (file === 'git' && args.includes('config')) return run(file, args, { ...options, env })
    if (file === 'git' && args.includes('rev-parse')) return run(file, args, { ...options, env })
    if (file === 'git' && args.includes('branch')) return run(file, args, { ...options, env })
    assert.equal(file, ghPath)
    calls.push({ args, token: options.env.GH_TOKEN, configDir: options.env.GH_CONFIG_DIR })
    if (args[0] === 'auth' && args[1] === 'status') {
      assert.ok(args.includes('--no-refresh'))
      return { stdout: JSON.stringify(accounts) }
    }
    if (args[0] === 'auth' && args[1] === 'token') {
      assert.ok(args.includes('--no-refresh'))
      assert.equal(options.env.GH_TOKEN, undefined)
      const login = args[args.indexOf('--user') + 1]
      if (!accounts.includes(login)) return { code: 1, stdout: '' }
      return { stdout: `fixture-${login}\n` }
    }
    const login = options.env.GH_TOKEN?.replace(/^fixture-/, '')
    if (args[0] === 'api' && args.includes('user')) return { stdout: viewer ?? login }
    assert.ok(accounts.includes(login))
    if (args[1] === 'view') return { stdout: JSON.stringify({ number: 531, url: issueUrl, title: 'Fixture', state: 'OPEN' }) }
    if (args[1] === 'create') return { stdout: issueUrl }
    throw new Error('Unexpected fixture command')
  }
  return { git, calls, options: { exec, repoPath, ghPath, env: { ...env, GH_TOKEN: 'ambient', GH_CONFIG_DIR: '/foreign/profile' } } }
}

test('standard global helper uses the organization username for binding, issue reads and API writes', async t => {
  const { git, calls, options } = await fixture(t)
  await git('config', '--global', 'credential.https://github.com/Other-Team.username', 'alice')
  await git('config', '--global', 'credential.https://github.com/Team-X.username', 'charlotte')
  const facts = await inspectRepository(options.repoPath, options)
  assert.equal(facts.account.status, 'verified')
  assert.equal(facts.account.configuredLogin, 'charlotte')
  assert.equal(facts.account.login, 'charlotte')
  assert.equal((await readGitHubIssue({ ...options, ref })).number, 531)
  assert.equal((await createGitHubIssue({ ...options, ref, title: 'Fixture' })).url.toLowerCase(), issueUrl.toLowerCase())
  assert.deepEqual(calls.filter(call => call.args[0] === 'issue').map(call => call.token), ['fixture-charlotte', 'fixture-charlotte'])
  assert.equal(calls.some(call => call.args.includes('status') || call.configDir), false)
  assert.equal(JSON.stringify(facts).includes('fixture-charlotte'), false)
})

test('standard helpers require a unique verified account or an explicit declaration', async t => {
  const { calls, options } = await fixture(t)
  const ordinary = () => readGitHubIssue({ ...options, ref })
  await assert.rejects(ordinary(), error => error.code === 'AUTH_ROUTE_UNSUPPORTED' && error.message.includes('.ghswitch'))
  assert.deepEqual(calls.map(call => call.args[1]), ['status'])
  await fs.writeFile(path.join(options.repoPath, '.ghswitch'), 'charlotte\n')
  assert.equal((await ordinary()).number, 531)
})

test('a single logged-in account is verified and an identity mismatch blocks the issue business command', async t => {
  const unique = await fixture(t, { accounts: ['alice'] })
  const issue = await readGitHubIssue({ ...unique.options, ref })
  assert.equal(issue.number, 531)
  assert.deepEqual(unique.calls.map(call => call.args[1]), ['status', 'token', '--hostname', 'view'])
  const wrong = await fixture(t, { accounts: ['alice'], viewer: 'charlotte' })
  await assert.rejects(readGitHubIssue({ ...wrong.options, ref }), { code: 'AUTH_ROUTE_UNSUPPORTED' })
  assert.equal(wrong.calls.some(call => call.args[0] === 'issue'), false)
})

test('unrelated helpers are ignored and matching custom helpers require an explicit Git reset', async t => {
  const { git, calls, options } = await fixture(t, { accounts: ['alice'] })
  await git('config', 'credential.https://github.com/Unrelated.helper', '!custom-helper')
  assert.equal((await readGitHubIssue({ ...options, ref })).number, 531)
  await git('config', 'credential.https://github.com/Team-X.helper', '!custom-helper')
  const previousCalls = calls.length
  await assert.rejects(readGitHubIssue({ ...options, ref }), { code: 'AUTH_ROUTE_UNSUPPORTED' })
  assert.equal(calls.length, previousCalls)
  await git('config', '--add', 'credential.https://github.com/Team-X.helper', '')
  await git('config', '--add', 'credential.https://github.com/Team-X.helper', '!gh auth git-credential')
  assert.equal((await readGitHubIssue({ ...options, ref })).number, 531)
})

test('standard API route stays out of Git push and its hooks', async t => {
  const { options } = await fixture(t, { accounts: ['alice'] })
  const adapter = createGhExecutionPrAdapter(options)
  await assert.rejects(adapter.pushHead({ worktreePath: options.repoPath, host: ref.host, originUrl, head: 'reviewed', candidateCommit: 'a'.repeat(40) }), error => error.code === 'AUTH_ROUTE_UNSUPPORTED' && error.phase === 'auth')
})
