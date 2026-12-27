import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, HiveStoreError } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { resolveIssueOwner } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'

function tempFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-convert-store-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return path.join(root, 'spaces.json')
}

function verifiedRepoFacts() {
  return {
    gitRoot: '/repo/service',
    currentBranch: 'dev',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    repoName: 'service',
    account: { status: 'verified', login: 'alice', host: 'github.com', configuredLogin: 'alice', via: 'default-gh', reason: 'verified', checkedAt: '2026-01-01T00:00:00.000Z' },
    empty: false,
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
  }
}

function seedSingle(file) {
  const store = openHiveStore(file)
  const space = store.createSpace({ name: 'Single' })
  const workspace = { id: 'ws-service', title: 'Service', path: '/repo/service' }
  store.bindWorkspace({ spaceId: space.id, workspace, repoFacts: verifiedRepoFacts() })
  store.updateRepository({ spaceId: space.id, workspaceId: 'ws-service', displayName: '主服务' })
  store.setManagerSession({ spaceId: space.id, sessionId: 'manager-before' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-service', sessionId: 'owner-before' })
  return { store, spaceId: space.id, workspace }
}

test('existing single repo converts in place to a verified ownerless coordination repo without touching history or manager', (t) => {
  const file = tempFile(t)
  const { store, spaceId, workspace } = seedSingle(file)
  const before = store.getSpace(spaceId)
  const converted = store.enableMultiRepo({ spaceId, workspace, repoFacts: verifiedRepoFacts() })
  assert.equal(converted.multiRepoMode, true)
  assert.equal(converted.repo, null)
  assert.deepEqual(converted.businessRepos, [])
  assert.equal(converted.managerSessionId, 'manager-before')
  assert.equal(converted.name, before.name)
  assert.equal(converted.coordinationRepo.workspaceId, 'ws-service')
  assert.equal(converted.coordinationRepo.workspacePath, before.repo.workspacePath)
  assert.equal(converted.coordinationRepo.displayName, '主服务')
  assert.equal(converted.coordinationRepo.boundAt, before.repo.boundAt)
  assert.equal(converted.coordinationRepo.owner, null)
  assert.equal(converted.coordinationRepo.devBranch, null)
  assert.equal(converted.coordinationRepo.account.status, 'verified')

  const reopenedStore = openHiveStore(file)
  const reopened = reopenedStore.getSpace(spaceId)
  assert.equal(reopened.coordinationRepo.owner, null)
  assert.equal(reopened.coordinationRepo.devBranch, null)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).spaces[0].coordinationRepo.owner, null)

  const main = resolveIssueOwner(reopened, { issueNumber: 129, kind: 'main' })
  assert.equal(main.repoKey, 'github.com/acme-org/service')
  assert.equal(main.workspaceId, 'ws-service')
  assert.equal(main.ownerId, null)
  assert.equal(main.devBranch, null)
  assert.throws(
    () => resolveIssueOwner(reopened, { issueNumber: 130, kind: 'business', repository: 'ws-service' }),
    error => error instanceof HiveStoreError && error.code === 'COORDINATION_REPO_NOT_BUSINESS',
  )
  assert.throws(
    () => reopenedStore.updateRepository({ spaceId, workspaceId: 'ws-service', devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null } }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_DEV_BRANCH',
  )
  assert.throws(
    () => reopenedStore.setOwnerSession({ spaceId, workspaceId: 'ws-service', sessionId: 'owner-after' }),
    error => error instanceof HiveStoreError && error.code === 'OWNER_NOT_APPLICABLE',
  )
  assert.equal(reopenedStore.getSpace(spaceId).coordinationRepo.owner, null)
})

test('failed conversion leaves the single-repo record byte-for-byte unchanged and has no partial coordination state', (t) => {
  const file = tempFile(t)
  const { store, spaceId, workspace } = seedSingle(file)
  const before = fs.readFileSync(file, 'utf8')
  const invalid = [
    undefined,
    { ...verifiedRepoFacts(), account: { ...verifiedRepoFacts().account, status: 'unverified', login: null } },
    { ...verifiedRepoFacts(), remote: null },
    { ...verifiedRepoFacts(), remote: { ...verifiedRepoFacts().remote, host: 'git.internal.example.com' } },
  ]
  for (const repoFacts of invalid) {
    assert.throws(
      () => store.enableMultiRepo({ spaceId, workspace, ...(repoFacts ? { repoFacts } : {}) }),
      error => error instanceof HiveStoreError && error.code === 'COORDINATION_IDENTITY_UNVERIFIED',
    )
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    const persisted = openHiveStore(file).getSpace(spaceId)
    assert.equal(persisted.multiRepoMode, false)
    assert.equal(persisted.repo.owner.sessionId, 'owner-before')
    assert.equal(persisted.repo.devBranch.name, 'dev')
  }
  assert.throws(
    () => store.enableMultiRepo({ spaceId, workspace: { id: 'ws-service', title: 'Service', path: '/repo/other-checkout' }, repoFacts: verifiedRepoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'MULTI_REPO_ALREADY_ENABLED',
  )
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('converted space accepts externally bound business repos while retaining original manager and records', (t) => {
  const file = tempFile(t)
  const { store, spaceId, workspace } = seedSingle(file)
  store.enableMultiRepo({ spaceId, workspace, repoFacts: verifiedRepoFacts() })
  const facts = {
    ...verifiedRepoFacts(),
    gitRoot: '/repo/billing',
    remote: { name: 'origin', url: 'https://github.com/acme-org/billing.git', host: 'github.com', owner: 'acme-org', repo: 'billing' },
    repoName: 'billing',
  }
  const bound = store.bindWorkspace({ spaceId, workspace: { id: 'ws-billing', title: 'Billing', path: '/repo/billing' }, repoFacts: facts })
  assert.equal(bound.businessRepos.length, 1)
  assert.equal(bound.businessRepos[0].owner.role, 'repo-owner')
  assert.equal(bound.businessRepos[0].owner.id !== store.getSpace(spaceId).repo?.owner?.id, true)
  assert.equal(bound.coordinationRepo.owner, null)
  assert.equal(bound.managerSessionId, 'manager-before')
  assert.equal(store.listSpaces().find(item => item.id === spaceId).coordinationRepo.workspaceId, 'ws-service')
})
