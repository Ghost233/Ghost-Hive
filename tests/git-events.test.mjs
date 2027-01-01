import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitEvents } from '../plugin/dsh-ghost-hive/lib/git-events.js'

test('external commits wake only their released issue, including atomic ref replacement', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hive-watch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })
  git(dir, 'init', '-b', 'main')
  git(dir, 'commit', '--allow-empty', '-m', 'base')
  const calls = []
  const events = createGitEvents(record => calls.push(record.number))
  t.after(() => events.dispose())
  const records = [1, 2].map(number => {
    const worktreePath = path.join(dir, 'wt' + number)
    git(dir, 'worktree', 'add', '-b', 'issue/' + number, worktreePath)
    return { repoKey: 'org/repo', number, issueKey: 'org/repo#' + number, worktreePath, branch: 'issue/' + number, status: 'settled', seats: [{ status: 'released' }] }
  })
  git(dir, 'pack-refs', '--all', '--prune')
  await Promise.all(records.map(events.track))
  for (const index of [1, 2]) {
    git(records[0].worktreePath, 'commit', '--allow-empty', '-m', 'advance-' + index)
    for (let i = 0; i < 80 && calls.length < index; i++) await delay(25)
    assert.deepEqual(calls, Array(index).fill(1))
  }
  await events.track({ ...records[0], seats: [{ status: 'held' }] })
  git(records[0].worktreePath, 'commit', '--allow-empty', '-m', 'held')
  events.dispose()
  git(records[1].worktreePath, 'commit', '--allow-empty', '-m', 'disposed')
  await delay(220)
  assert.deepEqual(calls, [1, 1])
})
