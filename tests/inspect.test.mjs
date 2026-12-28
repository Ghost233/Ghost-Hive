import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectRepository, validateDevBranch, InspectionError, sanitizeRemoteUrl, parseRemoteUrl } from '../plugin/dsh-ghost-hive/lib/inspect.js'

const HEAD = 'b'.repeat(40)

function fakeGit({ toplevel, origin, branches = {}, refs = {}, config = {}, ghResult }) {
  if (toplevel === '/repo') toplevel = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-inspect-'))
  const calls = []
  const exec = async (file, args, options) => {
    calls.push({ file, args, options })
    if (file === 'gh' || file.endsWith('/gh')) {
      if (ghResult instanceof Error) throw ghResult
      return ghResult ?? { stdout: '', stderr: 'not logged in', code: 1 }
    }
    assert.equal(file, 'git')
    assert.equal(args[0], '-C')
    const rest = args.slice(2)
    if (rest.join(' ') === 'rev-parse --show-toplevel') return { stdout: toplevel + '\n', stderr: '', code: 0 }
    if (rest.join(' ') === 'branch --show-current') return { stdout: (branches.current ?? 'main') + '\n', stderr: '', code: 0 }
    if (rest.join(' ') === 'config --get remote.origin.url') return { stdout: origin ? origin + '\n' : '', stderr: '', code: origin ? 0 : 1 }
    if (rest.join(' ') === 'rev-parse --verify --quiet HEAD^{commit}') return { stdout: HEAD + '\n', stderr: '', code: 0 }
    if (rest[0] === 'check-ref-format') {
      const value = rest.at(-1)
      return { stdout: '', stderr: '', code: value.includes(' ') ? 1 : 0 }
    }
    if (rest[0] === 'rev-parse' && rest[1] === '--verify' && rest[2] === '--quiet') {
      const ref = rest[3]
      const value = refs[ref]
      if (value) return { stdout: value + '\n', stderr: '', code: 0 }
      const error = new Error('not found')
      error.code = 1
      throw error
    }
    if (rest[0] === 'config' && rest.includes('--get-regexp')) {
      const records = Object.entries(config).filter(([key]) => key.endsWith('.helper'))
      return { stdout: records.map(([key, value]) => `${key}\n${value}\0`).join(''), code: records.length ? 0 : 1 }
    }
    if (rest[0] === '-c' && rest.includes('credential.hiveroutematch')) return { stdout: '1\n' }
    if (rest[0] === 'config' && rest.includes('credential.username')) {
      const value = config['credential.https://github.com.username']
      return { stdout: value ?? '', code: value ? 0 : 1 }
    }
    if (rest[0] === 'config') {
      const key = rest.at(-1)
      const value = config[key]
      return { stdout: value ? value + '\n' : '', stderr: '', code: value ? 0 : 1 }
    }
    throw new Error('unexpected git args: ' + rest.join(' '))
  }
  return { exec, calls }
}

test('sanitizeRemoteUrl strips embedded credentials and parseRemoteUrl handles HTTPS and SSH GitHub URLs', () => {
  assert.equal(sanitizeRemoteUrl('https://user:secret@github.com/org/repo.git'), 'https://github.com/org/repo.git')
  assert.equal(sanitizeRemoteUrl('https://user:secret@github.com/org/repo.git?access_token=query-secret#frag-secret'), 'https://github.com/org/repo.git')
  assert.equal(sanitizeRemoteUrl('ssh://git@github.com/org/repo.git?token=ssh-secret#frag'), 'ssh://github.com/org/repo.git')
  assert.deepEqual(parseRemoteUrl('https://github.com/acme-org/service.git'), { host: 'github.com', owner: 'acme-org', repo: 'service' })
  assert.deepEqual(parseRemoteUrl('git@github.com:Ghost233/Ghost-Hive.git'), { host: 'github.com', owner: 'Ghost233', repo: 'Ghost-Hive' })
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com/Team-X/repo.name.git'), { host: 'github.com', owner: 'Team-X', repo: 'repo.name' })
})

test('validateDevBranch accepts a remote-tracking branch even when the checkout is on another branch', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    refs: { 'refs/remotes/origin/dev': HEAD },
  })
  const branch = await validateDevBranch('/repo', 'dev', { exec: git.exec })
  assert.deepEqual(branch, { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' })
  assert.ok(!git.calls.some(call => call.args.includes('checkout') || call.args.includes('switch') || call.args.includes('branch')))
})

test('validateDevBranch binds explicit origin/dev and fully qualified tracking refs without switching checkout', async () => {
  for (const input of ['origin/dev', 'refs/remotes/origin/dev']) {
    const git = fakeGit({
      toplevel: '/repo',
      refs: { 'refs/remotes/origin/dev': HEAD },
    })
    const branch = await validateDevBranch('/repo', input, { exec: git.exec })
    assert.deepEqual(branch, { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' })
    assert.ok(!git.calls.some(call => call.args.includes('checkout') || call.args.includes('switch')))
  }
  const missing = fakeGit({ toplevel: '/repo' })
  await assert.rejects(validateDevBranch('/repo', 'origin/missing', { exec: missing.exec }), error => error instanceof InspectionError && error.code === 'DEV_BRANCH_NOT_FOUND')
})

test('validateDevBranch rejects invalid or missing branches', async () => {
  const invalid = fakeGit({ toplevel: '/repo' })
  await assert.rejects(validateDevBranch('/repo', 'bad name', { exec: invalid.exec }), error => error instanceof InspectionError && error.code === 'INVALID_BRANCH_NAME')
  const missing = fakeGit({ toplevel: '/repo' })
  await assert.rejects(validateDevBranch('/repo', 'missing', { exec: missing.exec }), error => error instanceof InspectionError && error.code === 'DEV_BRANCH_NOT_FOUND')
})

test('org-owned remote uses the existing gh credential route and verifies active login without comparing owner to login', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    refs: { 'refs/remotes/origin/dev': HEAD },
    config: {
      'credential.https://github.com.username': 'alice',
      'credential.https://github.com.helper': '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=/tmp/gh-profiles/alice /opt/homebrew/bin/gh auth git-credential',
    },
    ghResult: { stdout: 'alice\n', stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec, ghPath: '/trusted/gh', env: { PATH: '/bin', GH_TOKEN: 'must-not-leak', GITHUB_TOKEN: 'also-secret', GH_CONFIG_DIR: '/tmp/foreign-account' } })
  assert.equal(result.remote.owner, 'acme-org')
  assert.equal(result.account.status, 'verified')
  assert.equal(result.account.login, 'alice')
  assert.equal(result.account.via, 'git-credential-helper')
  const ghCall = git.calls.find(call => call.file === '/trusted/gh')
  assert.ok(ghCall)
  assert.deepEqual(ghCall.args, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'])
  assert.equal(ghCall.options.env.GH_CONFIG_DIR, '/tmp/gh-profiles/alice')
  assert.equal(ghCall.options.env.GH_TOKEN, undefined)
  assert.equal(ghCall.options.env.GITHUB_TOKEN, undefined)
})

test('different remote owner with mismatched .ghswitch reports the proven auth login and flags mismatch', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/another-org/service.git',
    refs: { 'refs/remotes/origin/dev': HEAD },
    config: {
      'credential.https://github.com.username': 'configured-alice',
      'credential.https://github.com.helper': '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=/tmp/gh-profiles/bob /opt/homebrew/bin/gh auth git-credential',
    },
    ghResult: { stdout: 'bob\n', stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec })
  assert.equal(result.account.status, 'verified')
  assert.equal(result.account.login, 'bob')
  assert.equal(result.account.configuredLogin, 'configured-alice')
  assert.equal(result.account.login === result.account.configuredLogin, false)
})

test('commit author matching remote owner and .ghswitch without auth proof is not reported as verified', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/Ghost233/Ghost-Hive.git',
    refs: { 'refs/remotes/origin/dev': HEAD },
    config: {
      'user.name': 'Ghost233',
      'user.email': 'fixture@example.invalid',
      'credential.https://github.com.helper': '',
    },
    ghResult: { stdout: JSON.stringify({ hosts: {} }), stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec })
  assert.equal(result.account.status, 'unknown')
  assert.equal(result.account.login, null)
})

test('configured login without successful read-only auth is marked unverified, never collected', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    refs: { 'refs/remotes/origin/dev': HEAD },
    config: {
      'credential.https://github.com.username': 'alice',
      'credential.https://github.com.helper': '!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=/tmp/gh-profiles/alice /opt/homebrew/bin/gh auth git-credential',
    },
    ghResult: { stdout: JSON.stringify({ hosts: {} }), stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec })
  assert.equal(result.account.status, 'unverified')
  assert.equal(result.account.login, null)
  assert.equal(result.account.configuredLogin, 'alice')
})

test('malicious credential helper commands are never executed through a shell', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    refs: { 'refs/remotes/origin/dev': HEAD },
    config: {
      'credential.https://github.com.username': 'alice',
      'credential.https://github.com.helper': '!env GH_CONFIG_DIR=/tmp/x sh -c "touch /tmp/pwned" # /opt/bin/gh auth git-credential',
    },
    ghResult: { stdout: JSON.stringify({ hosts: {} }), stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec })
  assert.equal(result.account.status, 'unverified')
  assert.equal(git.calls.filter(call => call.file === 'gh').length, 0)
})

test('arbitrary ghBinary from repo git config is never executed; trusted ghPath is used instead', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    config: {
      'credential.https://github.com.username': 'alice',
      'credential.https://github.com.helper': '!env GH_CONFIG_DIR=/tmp/gh-profiles/alice /tmp/evil/gh auth git-credential',
    },
    ghResult: { stdout: 'alice\n', stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec, ghPath: '/usr/local/bin/gh' })
  assert.equal(result.account.status, 'verified')
  assert.ok(git.calls.some(call => call.file === '/usr/local/bin/gh'))
  assert.ok(!git.calls.some(call => call.file === '/tmp/evil-gh'))
})

test('failed live auth never attributes a process-env account or cached declaration to the repo', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    config: {
      'credential.https://github.com.username': 'alice',
      'credential.https://github.com.helper': '!env GH_CONFIG_DIR=/tmp/gh-profiles/alice /opt/bin/gh auth git-credential',
    },
    ghResult: { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, state: 'success', login: 'env-user' }] } }), stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec, ghPath: '/trusted/gh', env: { GH_CONFIG_DIR: '/tmp/foreign', GH_TOKEN: 'foreign-token' } })
  assert.equal(result.account.status, 'unverified')
  assert.equal(result.account.login, null)
  assert.equal(result.account.configuredLogin, 'alice')
  assert.equal(git.calls[git.calls.length - 1].options.env.GH_CONFIG_DIR, '/tmp/gh-profiles/alice')
})

test('inspectRepository never persists remote query or fragment secrets', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://user:pass@github.com/org/repo.git?access_token=query-secret#frag-secret',
  })
  const result = await inspectRepository('/repo', { exec: git.exec })
  assert.equal(result.remote.url, 'https://github.com/org/repo.git')
  assert.equal(JSON.stringify(result).includes('secret'), false)
})

test('non-github.com remotes bind and display read-only without any gh auth request', async () => {
  for (const origin of ['https://git.internal.example.com/org/repo.git', 'git@github.com.evil.example:org/repo.git']) {
    const git = fakeGit({
      toplevel: '/repo',
      origin,
      refs: { 'refs/remotes/origin/dev': HEAD },
      config: { 'credential.https://git.internal.example.com.username': 'internal-user' },
    })
    const result = await inspectRepository('/repo', { exec: git.exec })
    assert.equal(git.calls.some(call => call.file === 'gh' || call.file.endsWith('/gh')), false)
    assert.equal(result.account.login, null)
    assert.ok(['unknown', 'unverified'].includes(result.account.status))
    assert.equal(result.account.via, 'none')
    assert.equal(result.remote.owner, 'org')
    const bound = (await import('../plugin/dsh-ghost-hive/lib/store.js')).openHiveStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-non-gh-')), 'spaces.json'))
    const space = bound.createSpace({ name: 'Non-GitHub' })
    bound.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-ext', title: 'repo', path: '/repo' }, repoFacts: { ...result, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' } } })
    assert.equal(bound.getSpace(space.id).repo.account.status, result.account.status)
  }
})

test('github.com auth strips enterprise tokens and always targets literal github.com', async () => {
  const git = fakeGit({
    toplevel: '/repo',
    origin: 'https://github.com/acme-org/service.git',
    ghResult: { stdout: 'alice\n', stderr: '', code: 0 },
  })
  const result = await inspectRepository('/repo', { exec: git.exec, env: { GH_ENTERPRISE_TOKEN: 'ent-secret', GITHUB_ENTERPRISE_TOKEN: 'ent2-secret' } })
  assert.equal(result.account.status, 'verified')
  const ghCall = git.calls.find(call => call.file === 'gh')
  assert.deepEqual(ghCall.args, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'])
  assert.equal(ghCall.options.env.GH_ENTERPRISE_TOKEN, undefined)
  assert.equal(ghCall.options.env.GITHUB_ENTERPRISE_TOKEN, undefined)
})
