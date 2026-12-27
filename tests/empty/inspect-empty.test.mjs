import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { inspectRepository } from '../../plugin/dsh-ghost-hive/lib/inspect.js'

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}

test('inspectRepository reports an unborn coordination repo as empty without inventing a branch, then sees commits once present', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-inspect-empty-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'coord')
  fs.mkdirSync(dir)
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Fixture'])
  git(dir, ['config', 'user.email', 'fixture@example.invalid'])
  git(dir, ['remote', 'add', 'origin', 'https://github.com/acme-org/coordination.git'])
  assert.equal(git(dir, ['for-each-ref', '--format=%(refname)']), '')
  assert.throws(() => git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))
  assert.equal(git(dir, ['branch', '--show-current']), 'main')

  const fakeBin = path.join(root, 'bin')
  fs.mkdirSync(fakeBin)
  const gh = path.join(fakeBin, 'gh')
  fs.writeFileSync(gh, '#!/bin/sh\nprintf "alice\\n"\n', { mode: 0o755 })
  // Isolate from the host operator's global Git credential helpers so the trusted gh stub is actually consulted.
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL
    if (saved.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = saved.GIT_CONFIG_NOSYSTEM
  })

  const empty = await inspectRepository(fs.realpathSync(dir), { ghPath: gh })
  assert.equal(empty.empty, true)
  assert.equal(empty.currentBranch, null)
  assert.deepEqual(empty.remote, { name: 'origin', url: 'https://github.com/acme-org/coordination.git', host: 'github.com', owner: 'acme-org', repo: 'coordination' })
  assert.equal(empty.account.status, 'verified')
  assert.equal(empty.account.login, 'alice')
  assert.equal(empty.repoName, 'coordination')

  fs.writeFileSync(path.join(dir, 'README.md'), '# coordination\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'first commit'])
  const populated = await inspectRepository(fs.realpathSync(dir), { ghPath: gh })
  assert.equal(populated.empty, false)
  assert.equal(populated.currentBranch, 'main')
  assert.equal(populated.account.status, 'verified')
})
