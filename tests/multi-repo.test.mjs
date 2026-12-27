import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, HiveStoreError } from '../plugin/dsh-ghost-hive/lib/store.js'
import { repositoryKey, resolveIssueOwner } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-multi-'))
}

function workspace(id, dir) {
  return { id, title: path.basename(dir), path: dir }
}

function repoFacts(overrides = {}) {
  return {
    gitRoot: '/repo',
    repoName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    ...overrides,
  }
}

function bindCoord(store, spaceId, root, id = `ws-coord-${spaceId}`, dir = path.join(root, 'coord')) {
  const facts = repoFacts({ gitRoot: dir, repoName: 'coord', remote: { name: 'origin', url: 'https://github.com/acme-org/coord.git', host: 'github.com', owner: 'acme-org', repo: 'coord' } })
  return store.enableMultiRepo({ spaceId, workspace: workspace(id, dir), repoFacts: facts })
}

test('createSpace keeps the #16 single-repo shape and creates an unbound multi-repo shape only when explicit', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const single = store.createSpace({ name: 'Single' })
  assert.deepEqual(Object.keys(single).sort(), ['color', 'createdAt', 'icon', 'id', 'multiRepoMode', 'name', 'repo', 'repoDescriptionInitOnBind', 'updatedAt'])
  assert.equal(single.multiRepoMode, false)
  assert.equal(single.repoDescriptionInitOnBind, false)
  assert.equal(single.icon, 'hive')
  assert.equal(single.color, '#4176e6')

  const multi = store.createSpace({ name: 'Multi', multiRepoMode: true })
  assert.deepEqual(Object.keys(multi).sort(), ['businessRepos', 'color', 'coordinationRepo', 'createdAt', 'icon', 'id', 'multiRepoMode', 'name', 'repo', 'repoDescriptionInitOnBind', 'updatedAt'])
  assert.equal(multi.multiRepoMode, true)
  assert.equal(multi.repoDescriptionInitOnBind, false)
  assert.equal(multi.coordinationRepo, null)
  assert.deepEqual(multi.businessRepos, [])
  assert.equal(multi.repo, null)

  // 旧记录没有该字段时仍须可读，缺失字段不能被当成已显式开启。
  const legacyFile = path.join(root, 'legacy-spaces.json')
  const legacyDocument = JSON.parse(fs.readFileSync(path.join(root, 'spaces.json'), 'utf8'))
  for (const space of legacyDocument.spaces) delete space.repoDescriptionInitOnBind
  fs.writeFileSync(legacyFile, JSON.stringify(legacyDocument, null, 2) + '\n')
  const legacyStore = openHiveStore(legacyFile)
  for (const id of [single.id, multi.id]) {
    const legacy = legacyStore.getSpace(id)
    assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'repoDescriptionInitOnBind'), false)
    assert.notEqual(legacy.repoDescriptionInitOnBind, true, '缺失字段保持未开启，不把旧记录误判为已开启')
  }
  assert.equal(JSON.parse(fs.readFileSync(legacyFile, 'utf8')).spaces.every(space => !Object.prototype.hasOwnProperty.call(space, 'repoDescriptionInitOnBind')), true, '只读打开旧记录不补写或迁移字段')
})

test('enableMultiRepo designates a coordination workspace on an unbound space and refuses binding business repos before coordination exists', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Work', multiRepoMode: true })
  assert.throws(
    () => store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-biz', path.join(root, 'biz')), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'COORDINATION_REPO_REQUIRED',
  )
  assert.throws(
    () => resolveIssueOwner(space, { issueNumber: 17, kind: 'main' }),
    error => error instanceof HiveStoreError && error.code === 'COORDINATION_REPO_REQUIRED',
  )

  const coordDir = path.join(root, 'coord')
  const enabled = bindCoord(store, space.id, root)
  assert.equal(enabled.multiRepoMode, true)
  assert.equal(enabled.repo, null)
  assert.equal(enabled.coordinationRepo.workspaceId, `ws-coord-${space.id}`)
  assert.equal(enabled.coordinationRepo.repoName, 'coord')
  assert.equal(enabled.coordinationRepo.owner.sessionId, null)

  assert.throws(
    () => bindCoord(store, space.id, root, 'ws-other', path.join(root, 'other')),
    error => error instanceof HiveStoreError && error.code === 'MULTI_REPO_ALREADY_ENABLED',
  )
})

test('an existing single-repo space is converted in place and its prior owner and dev branch no longer apply', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const space = store.createSpace({ name: 'Upgrade' })
  const bound = store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() })
  const ownerId = bound.repo.owner.id
  const beforeUpgrade = fs.readFileSync(file, 'utf8')
  assert.equal(JSON.parse(beforeUpgrade).spaces[0].multiRepoMode, false)

  const promoted = store.enableMultiRepo({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts({ gitRoot: path.join(root, 'one') }) })
  assert.equal(promoted.multiRepoMode, true)
  assert.equal(promoted.repo, null)
  assert.equal(promoted.coordinationRepo.owner, null)
  assert.equal(promoted.coordinationRepo.devBranch, null)
  assert.notEqual(bound.repo.owner.id, ownerId + '-reused')

  const reopened = openHiveStore(file)
  assert.equal(reopened.getSpace(space.id).coordinationRepo.owner, null)
  assert.equal(reopened.getSpace(space.id).coordinationRepo.devBranch, null)
  assert.equal(reopened.listSpaces().length, 1)
})

test('multi-repo mode binds out-of-tree business repositories while same remote identity stays unique within one space', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const a = store.createSpace({ name: 'A', multiRepoMode: true })
  const b = store.createSpace({ name: 'B', multiRepoMode: true })
  bindCoord(store, a.id, path.join(root, 'a'))
  bindCoord(store, b.id, path.join(root, 'b'))

  // Business repo directory is completely outside the coordination repo directory.
  const external = path.join(root, 'elsewhere', 'service-one')
  const bound = store.bindWorkspace({ spaceId: a.id, workspace: workspace('ws-s1', external), repoFacts: repoFacts({ gitRoot: external }) })
  assert.equal(bound.businessRepos.length, 1)
  assert.equal(bound.businessRepos[0].workspacePath, path.resolve(external))

  // Same remote repo in another space with an independent checkout is allowed.
  const otherCheckout = path.join(root, 'elsewhere', 'service-two')
  const boundB = store.bindWorkspace({ spaceId: b.id, workspace: workspace('ws-s2', otherCheckout), repoFacts: repoFacts({ gitRoot: otherCheckout }) })
  assert.equal(boundB.businessRepos.length, 1)

  // Same remote repo twice inside space A is rejected (ambiguous issue ownership).
  assert.throws(
    () => store.bindWorkspace({ spaceId: a.id, workspace: workspace('ws-s3', path.join(root, 'dup')), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'REPO_ALREADY_BOUND_IN_SPACE',
  )
  // Same workspace cannot be bound to another space.
  assert.throws(
    () => store.bindWorkspace({ spaceId: b.id, workspace: workspace('ws-s1', external), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'WORKSPACE_ALREADY_BOUND',
  )
})

test('resolveIssueOwner resolves main issues to the coordination repo and business issues to explicit target repos without persisting an issue table', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const a = store.createSpace({ name: 'A', multiRepoMode: true })
  const b = store.createSpace({ name: 'B', multiRepoMode: true })
  bindCoord(store, a.id, path.join(root, 'a'))
  bindCoord(store, b.id, path.join(root, 'b'))
  for (const spaceId of [a.id, b.id]) {
    const dir = path.join(root, spaceId, 'svc')
    store.bindWorkspace({ spaceId, workspace: workspace(`ws-svc-${spaceId}`, dir), repoFacts: repoFacts({ gitRoot: dir }) })
  }
  const savedBeforeResolve = fs.readFileSync(file)

  const mainA = resolveIssueOwner(store.getSpace(a.id), { issueNumber: 17, kind: 'main' })
  const bizA = resolveIssueOwner(store.getSpace(a.id), { issueNumber: 17, kind: 'business', repository: 'acme-org/service' })
  const mainB = resolveIssueOwner(store.getSpace(b.id), { issueNumber: 17, kind: 'main' })
  const bizB = resolveIssueOwner(store.getSpace(b.id), { issueNumber: 17, kind: 'business', repository: 'acme-org/service' })

  assert.equal(mainA.repoKey, 'github.com/acme-org/coord')
  assert.equal(mainA.workspaceId, store.getSpace(a.id).coordinationRepo.workspaceId)
  assert.equal(bizA.repoKey, 'github.com/acme-org/service')
  assert.equal(mainB.repoKey, 'github.com/acme-org/coord')
  assert.equal(bizB.repoKey, 'github.com/acme-org/service')
  assert.equal(mainA.spaceId, a.id)
  assert.equal(bizB.spaceId, b.id)
  assert.equal(bizA.ownerId, store.getSpace(a.id).businessRepos[0].owner.id)
  assert.equal(bizB.ownerId, store.getSpace(b.id).businessRepos[0].owner.id)

  // Read-only resolution never writes to spaces.json.
  assert.ok(fs.readFileSync(file).equals(savedBeforeResolve))
  assert.equal('issues' in store.getSpace(a.id), false)

  assert.throws(
    () => resolveIssueOwner(store.getSpace(a.id), { issueNumber: 18, kind: 'business' }),
    error => error instanceof HiveStoreError && error.code === 'TARGET_REPOSITORY_REQUIRED',
  )
  assert.throws(
    () => resolveIssueOwner(store.getSpace(a.id), { issueNumber: 18, kind: 'main', repository: 'acme-org/service' }),
    error => error instanceof HiveStoreError && error.code === 'MAIN_ISSUE_NOT_IN_COORDINATION_REPO',
  )
  assert.throws(
    () => resolveIssueOwner(store.getSpace(a.id), { issueNumber: 18, kind: 'business', repository: 'unknown/service' }),
    error => error instanceof HiveStoreError && error.code === 'REPOSITORY_NOT_FOUND',
  )
})

test('same-named repositories from different owners require an unambiguous selector', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'DupNames', multiRepoMode: true })
  bindCoord(store, space.id, root)
  for (const [id, owner] of [['ws-a', 'org-a'], ['ws-b', 'org-b']]) {
    const dir = path.join(root, owner)
    store.bindWorkspace({
      spaceId: space.id,
      workspace: workspace(id, dir),
      repoFacts: repoFacts({ gitRoot: dir, remote: { name: 'origin', url: `https://github.com/${owner}/service.git`, host: 'github.com', owner, repo: 'service' } }),
    })
  }
  const current = store.getSpace(space.id)
  assert.throws(
    () => resolveIssueOwner(current, { issueNumber: 5, kind: 'business', repository: 'service' }),
    error => error instanceof HiveStoreError && error.code === 'AMBIGUOUS_REPOSITORY',
  )
  const resolved = resolveIssueOwner(current, { issueNumber: 5, kind: 'business', repository: 'org-b/service' })
  assert.equal(resolved.repository, 'org-b/service')
  assert.equal(resolved.workspaceId, 'ws-b')
  assert.equal(repositoryKey(current.coordinationRepo), 'github.com/acme-org/coord')
})

test('single-repo spaces resolve issues to their sole repository and reject cross-repo selectors', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const single = store.createSpace({ name: 'Single' })
  store.bindWorkspace({ spaceId: single.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() })
  const current = store.getSpace(single.id)
  assert.equal(resolveIssueOwner(current, { issueNumber: 9, kind: 'main' }).repoKey, 'github.com/acme-org/service')
  assert.equal(resolveIssueOwner(current, { issueNumber: 9, kind: 'business', repository: 'acme-org/service' }).workspaceId, 'ws-1')
  assert.throws(
    () => resolveIssueOwner(current, { issueNumber: 9, kind: 'business', repository: 'other-org/service' }),
    error => error instanceof HiveStoreError && error.code === 'REPOSITORY_NOT_FOUND',
  )
})
test('promoting a bound single-repo space rejects a different coordination workspace', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Bound' })
  store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() })
  assert.throws(
    () => store.enableMultiRepo({ spaceId: space.id, workspace: workspace('ws-2', path.join(root, 'two')) }),
    error => error instanceof HiveStoreError && error.code === 'MULTI_REPO_ALREADY_ENABLED',
  )
  assert.equal(store.getSpace(space.id).multiRepoMode, false)
})

test('corrupt multi-repo records without a coordination repo or with duplicate remote identity fail closed on load', (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'spaces.json')
  const baseBinding = {
    workspaceId: 'ws-1',
    workspacePath: path.join(root, 'coord'),
    repoName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    owner: { id: 'owner-1' },
  }
  const baseSpace = { id: 'space-m', name: 'M', multiRepoMode: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', repo: null }
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    spaces: [{ ...baseSpace, coordinationRepo: null, businessRepos: [{ ...baseBinding, owner: { id: 'owner-2' } }] }],
  }))
  assert.throws(() => openHiveStore(file), /business repos require a coordination repo/)

  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    spaces: [{ ...baseSpace, coordinationRepo: baseBinding, businessRepos: [{ ...baseBinding, workspaceId: 'ws-2', workspacePath: path.join(root, 'other'), owner: { id: 'owner-2' } }] }],
  }))
  assert.throws(() => openHiveStore(file), /duplicate repository in space/)
})
