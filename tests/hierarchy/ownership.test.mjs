import test from 'node:test'
import assert from 'node:assert/strict'
import { mainIssueIdentity, iterationBranchName, prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'

test('main issue identity follows the persisted parent ownership before any legacy plan root', () => {
  const repoKey = 'github.com/acme-org/service-alpha'
  const parentKey = repoKey + '#100'
  const child = {
    repoKey,
    number: 101,
    parentKey,
    plan: { version: 1, items: [{ key: repoKey + '#101', role: 'root', repoKey, number: 101 }] },
  }
  assert.deepEqual(mainIssueIdentity(child), { key: repoKey, number: 100 })
  assert.deepEqual(mainIssueIdentity({ repoKey, number: 102, parentKey: null, plan: { version: 1, items: [{ key: repoKey + '#102', role: 'root', repoKey, number: 102 }] } }), { key: repoKey, number: 102 })
  assert.deepEqual(mainIssueIdentity({ repoKey, number: 103, parentKey: null }), { key: repoKey, number: 103 })
  assert.equal(iterationBranchName(repoKey, 100), 'dev-acme--org-service--alpha-100')
})

test('a cancelled or replaced child record cannot prepare a new worktree even with preserved start intent', async () => {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: '负责人', sessionId: null },
  }
  const space = { id: 'space-1', name: 'Alpha 空间', multiRepoMode: false, repo }
  const intake = {
    repoKey: 'github.com/acme-org/service-alpha', host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 101,
    spaceId: 'space-1', title: '已替换子单', parentKey: 'github.com/acme-org/service-alpha#100',
    takeover: { state: 'taken-over' },
    startIntent: { requested: true },
    scope: { state: 'cancelled', replacementKey: 'github.com/acme-org/service-alpha#103' },
  }
  const slot = { slotId: 'slot-101', status: 'granted', spaceId: 'space-1', issueKey: 'github.com/acme-org/service-alpha#101' }
  await assert.rejects(
    prepareIssueWorktree({ space, intake, slot, store: null }),
    error => error.code === 'SCOPE_CANCELLED',
  )
})
