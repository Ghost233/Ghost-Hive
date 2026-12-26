import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, HiveStoreError } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { resolveIssueOwner } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'

function verifiedEmptyFacts(root) {
  return {
    gitRoot: path.join(root, 'coord'),
    currentBranch: null,
    remote: { name: 'origin', url: 'https://github.com/acme-org/coordination.git', host: 'github.com', owner: 'acme-org', repo: 'coordination' },
    repoName: 'coordination',
    account: { status: 'verified', login: 'alice', host: 'github.com', configuredLogin: null, via: 'default-gh', reason: '已通过只读 gh api user 实时核对。', checkedAt: '2026-01-01T00:00:00.000Z' },
    empty: true,
  }
}

function businessFacts(root, { empty = false } = {}) {
  return {
    gitRoot: path.join(root, 'biz'),
    currentBranch: 'dev',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    repoName: 'service',
    account: { status: 'unverified', login: null, host: 'github.com', configuredLogin: 'bob', via: 'default-gh', reason: '只读认证入口不可用，配置值未验证（未实时核实）。', checkedAt: '2026-01-01T00:00:00.000Z' },
    empty,
    ...(empty ? {} : { devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null } }),
  }
}

function workspace(root, id, dir) {
  return { id, title: id, path: path.join(root, dir) }
}

test('empty coordination repo binds with verified identity and no owner or development branch across restart', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-empty-store-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const space = store.createSpace({ name: 'Empty Coord', multiRepoMode: true })
  const enabled = store.enableMultiRepo({ spaceId: space.id, workspace: workspace(root, 'ws-coord', 'coord'), repoFacts: verifiedEmptyFacts(root) })
  assert.equal(enabled.multiRepoMode, true)
  assert.equal(enabled.repo, null)
  assert.equal(enabled.coordinationRepo.owner, null)
  assert.equal(enabled.coordinationRepo.devBranch, null)
  assert.equal(enabled.coordinationRepo.account.status, 'verified')
  assert.equal(enabled.coordinationRepo.remote.repo, 'coordination')
  assert.deepEqual(enabled.businessRepos, [])
  assert.equal(Object.hasOwn(enabled.coordinationRepo, 'owner'), true)
  assert.equal(Object.hasOwn(enabled.coordinationRepo, 'devBranch'), true)

  const reopened = openHiveStore(file)
  const persisted = reopened.getSpace(space.id)
  assert.equal(persisted.coordinationRepo.owner, null)
  assert.equal(persisted.coordinationRepo.devBranch, null)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).spaces[0].coordinationRepo.owner, null)

  const main = resolveIssueOwner(persisted, { issueNumber: 128, kind: 'main' })
  assert.equal(main.repoKey, 'github.com/acme-org/coordination')
  assert.equal(main.workspaceId, 'ws-coord')
  assert.equal(main.devBranch, null)
  assert.equal(main.ownerId, null)

  const bound = reopened.bindWorkspace({ spaceId: space.id, workspace: workspace(root, 'ws-biz', 'biz'), repoFacts: businessFacts(root) })
  assert.equal(bound.businessRepos.length, 1)
  assert.notEqual(bound.businessRepos[0].owner, null)
  assert.equal(bound.businessRepos[0].owner.sessionId, null)
  assert.equal(bound.businessRepos[0].devBranch.name, 'dev')
  assert.equal(bound.coordinationRepo.owner, null)

  const renamed = reopened.updateRepository({ spaceId: space.id, workspaceId: 'ws-coord', displayName: '协调仓显示名' })
  assert.equal(renamed.repository.displayName, '协调仓显示名')
  assert.equal(renamed.space.coordinationRepo.owner, null)
  assert.equal(renamed.space.coordinationRepo.devBranch, null)
  assert.throws(
    () => reopened.updateRepository({ spaceId: space.id, workspaceId: 'ws-coord', devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null } }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_DEV_BRANCH',
  )
  assert.throws(
    () => reopened.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-coord', sessionId: 'owner-session' }),
    error => error instanceof HiveStoreError,
  )
  assert.throws(
    () => reopened.updateOwnerSettings({ spaceId: space.id, displayName: '不能设置' }),
    error => error instanceof HiveStoreError,
  )
  assert.equal(openHiveStore(file).getSpace(space.id).coordinationRepo.owner, null)
})

test('coordination repo with unverified, unknown, or missing remote identity is never bound', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-empty-store-identity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cases = [
    ['unverified login', facts => ({ ...facts, account: { ...facts.account, status: 'unverified', login: null } })],
    ['unknown login', facts => ({ ...facts, account: { ...facts.account, status: 'unknown', login: null } })],
    ['verified status without login', facts => ({ ...facts, account: { ...facts.account, status: 'verified', login: null } })],
    ['missing remote', facts => ({ ...facts, remote: null })],
    ['remote without owner/repo', facts => ({ ...facts, remote: { name: 'origin', url: 'https://github.com/', host: 'github.com', owner: null, repo: null } })],
    ['non-GitHub remote', facts => ({ ...facts, remote: { name: 'origin', url: 'https://git.internal.example.com/acme/coordination.git', host: 'git.internal.example.com', owner: 'acme', repo: 'coordination' } })],
  ]
  for (const [label, mutate] of cases) {
    const file = path.join(root, `${label.replace(/[^a-z]+/gi, '-')}.json`)
    const store = openHiveStore(file)
    const space = store.createSpace({ name: label, multiRepoMode: true })
    const before = fs.readFileSync(file, 'utf8')
    assert.throws(
      () => store.enableMultiRepo({ spaceId: space.id, workspace: workspace(root, 'ws-coord', 'coord'), repoFacts: mutate(verifiedEmptyFacts(root)) }),
      error => error instanceof HiveStoreError && error.code === 'COORDINATION_IDENTITY_UNVERIFIED',
      label,
    )
    assert.equal(fs.readFileSync(file, 'utf8'), before, label + ' must not mutate the store')
    assert.equal(openHiveStore(file).getSpace(space.id).coordinationRepo, null, label)
  }
})

test('business and single repos still require an existing development branch and keep their owner identity', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-empty-store-business-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const single = store.createSpace({ name: 'Single' })
  const emptyBusiness = businessFacts(root, { empty: true })
  assert.throws(
    () => store.bindWorkspace({ spaceId: single.id, workspace: workspace(root, 'ws-empty', 'empty'), repoFacts: emptyBusiness }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_DEV_BRANCH',
  )
  assert.equal(store.getSpace(single.id).repo, null)

  const multi = store.createSpace({ name: 'Multi', multiRepoMode: true })
  store.enableMultiRepo({ spaceId: multi.id, workspace: workspace(root, 'ws-coord', 'coord'), repoFacts: verifiedEmptyFacts(root) })
  assert.throws(
    () => store.bindWorkspace({ spaceId: multi.id, workspace: workspace(root, 'ws-empty-biz', 'biz'), repoFacts: emptyBusiness }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_DEV_BRANCH',
  )
  assert.deepEqual(store.getSpace(multi.id).businessRepos, [])
  store.bindWorkspace({ spaceId: multi.id, workspace: workspace(root, 'ws-biz', 'biz'), repoFacts: businessFacts(root) })
  const business = store.getSpace(multi.id).businessRepos[0]
  assert.equal(business.account.status, 'unverified')
  assert.equal(business.owner.role, 'repo-owner')
  assert.equal(business.devBranch.name, 'dev')
})
