import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { openHiveStore, HiveStoreError } from '../plugin/dsh-ghost-hive/lib/store.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-store-'))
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

test('createSpace validates names and creates an unbound single-repo space', () => {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  assert.throws(() => store.createSpace({ name: '   ' }), error => error instanceof HiveStoreError && error.code === 'INVALID_SPACE_NAME')
  const space = store.createSpace({ name: '  个人项目  ' })
  assert.match(space.id, /^space-[0-9a-f-]{36}$/)
  assert.equal(space.name, '个人项目')
  assert.equal(space.multiRepoMode, false)
  assert.equal(space.repo, null)
  assert.deepEqual(store.listSpaces().map(item => item.id), [space.id])
  fs.rmSync(root, { recursive: true, force: true })
})

test('bindWorkspace persists remote, account, remote-tracking dev branch and a single owner without sessions', () => {
  const root = tempDir()
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const space = store.createSpace({ name: 'Alpha' })
  const wsDir = path.join(root, 'checkout')
  const bound = store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', wsDir), repoFacts: repoFacts() })

  assert.equal(bound.repo.displayName, 'service')
  assert.equal(bound.repo.workspaceId, 'ws-1')
  assert.equal(bound.repo.devBranch.name, 'dev')
  assert.equal(bound.repo.devBranch.source, 'remote')
  assert.equal(bound.repo.account.status, 'verified')
  assert.equal(bound.repo.account.login, 'alice')
  assert.match(bound.repo.owner.id, /^owner-[0-9a-f-]{36}$/)
  assert.equal(bound.repo.owner.role, 'repo-owner')
  assert.equal(bound.repo.owner.sessionId, null)

  const before = fs.readFileSync(file)
  const reopened = openHiveStore(file)
  assert.equal(fs.readFileSync(file).toString(), before.toString())
  const after = reopened.getSpace(space.id)
  assert.equal(after.repo.owner.id, bound.repo.owner.id)
  assert.equal(after.repo.devBranch.name, 'dev')
  assert.equal(after.repo.workspacePath, path.resolve(wsDir))
  assert.equal(reopened.listSpaces().length, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('rebinding a space is rejected whether it is the same workspace or a second repository', () => {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Single' })
  store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() })

  assert.throws(
    () => store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'SPACE_ALREADY_BOUND',
  )
  assert.throws(
    () => store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-2', path.join(root, 'two')), repoFacts: repoFacts({ repoName: 'second' }) }),
    error => error instanceof HiveStoreError && error.code === 'SPACE_ALREADY_BOUND',
  )
  assert.equal(store.getSpace(space.id).repo.repoName, 'service')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a native workspace or its canonical path can only belong to one space at a time', () => {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const a = store.createSpace({ name: 'A' })
  const b = store.createSpace({ name: 'B' })
  const shared = path.join(root, 'shared')
  store.bindWorkspace({ spaceId: a.id, workspace: workspace('ws-1', shared), repoFacts: repoFacts() })

  assert.throws(
    () => store.bindWorkspace({ spaceId: b.id, workspace: workspace('ws-1', shared), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'WORKSPACE_ALREADY_BOUND',
  )
  assert.throws(
    () => store.bindWorkspace({ spaceId: b.id, workspace: workspace('ws-recreated', shared), repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'WORKSPACE_ALREADY_BOUND',
  )
  assert.throws(
    () => store.bindWorkspace({ spaceId: b.id, workspace: { id: 'ws-1', title: 'other', path: path.join(root, 'other') }, repoFacts: repoFacts() }),
    error => error instanceof HiveStoreError && error.code === 'WORKSPACE_ALREADY_BOUND',
  )
  fs.rmSync(root, { recursive: true, force: true })
})

test('corrupt or duplicate persisted bindings fail closed on load', () => {
  const root = tempDir()
  const file = path.join(root, 'spaces.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    spaces: [
      { id: 'space-a', name: 'A', multiRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', repo: { workspaceId: 'ws-1', workspacePath: '/repo', owner: { id: 'owner-a', sessionId: null } } },
      { id: 'space-b', name: 'B', multiRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', repo: { workspaceId: 'ws-1', workspacePath: '/repo', owner: { id: 'owner-b', sessionId: null } } },
    ],
  }))
  assert.throws(() => openHiveStore(file), /duplicate workspace binding/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('createSpace and updateSpace persist icon, color and name without touching bindings or rewriting legacy files on read', () => {
  const root = tempDir()
  const file = path.join(root, 'spaces.json')
  const legacy = {
    version: 1,
    spaces: [{
      id: 'space-legacy', name: 'Legacy', multiRepoMode: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      repo: { workspaceId: 'ws-legacy', workspacePath: path.join(root, 'legacy'), repoName: 'service', displayName: 'service', remote: null, account: { status: 'unknown' }, devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' }, owner: { id: 'owner-legacy', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null }, boundAt: '2026-01-01T00:00:00.000Z' },
    }],
  }
  fs.writeFileSync(file, JSON.stringify(legacy, null, 2) + '\n')
  const beforeRead = fs.readFileSync(file)
  const store = openHiveStore(file)
  assert.equal(fs.readFileSync(file).toString(), beforeRead.toString())
  assert.equal(store.getSpace('space-legacy').icon, undefined)

  const updated = store.updateSpace({ spaceId: 'space-legacy', name: ' 新名称 ', icon: 'rocket', color: '#0D9488' })
  assert.equal(updated.name, '新名称')
  assert.equal(updated.icon, 'rocket')
  assert.equal(updated.color, '#0d9488')
  assert.equal(updated.repo.owner.id, 'owner-legacy')
  assert.equal(updated.repo.devBranch.name, 'dev')
  assert.throws(() => store.updateSpace({ spaceId: 'space-legacy', icon: 'unknown-icon' }), e => e.code === 'INVALID_SPACE_ICON')
  assert.throws(() => store.updateSpace({ spaceId: 'space-legacy', color: 'red' }), e => e.code === 'INVALID_SPACE_COLOR')
  assert.throws(() => store.updateSpace({ spaceId: 'space-legacy', name: '  ' }), e => e.code === 'INVALID_DISPLAY_NAME')

  const created = store.createSpace({ name: 'Styled', multiRepoMode: true, icon: 'layers', color: '#7c3aed' })
  assert.equal(created.icon, 'layers')
  assert.equal(created.color, '#7c3aed')
  assert.equal(openHiveStore(file).getSpace(created.id).icon, 'layers')
  fs.rmSync(root, { recursive: true, force: true })
})

test('an invalid display name aborts the binding commit, and a valid retry binds exactly once', () => {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Atomic' })
  const ws = workspace('ws-1', path.join(root, 'repo'))
  assert.throws(
    () => store.bindWorkspace({ spaceId: space.id, workspace: ws, repoFacts: repoFacts(), displayName: '   ' }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_DISPLAY_NAME',
  )
  assert.equal(store.getSpace(space.id).repo, null)
  const bound = store.bindWorkspace({ spaceId: space.id, workspace: ws, repoFacts: repoFacts(), displayName: ' 合法名 ' })
  assert.equal(bound.repo.displayName, '合法名')
  assert.equal(bound.repo.owner.sessionId, null)
  assert.equal(store.listSpaces().length, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('updateRepository edits displayName and devBranch while preserving owner identity, remote, account and workspace', () => {
  const root = tempDir()
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Multi', multiRepoMode: true })
  const ws = workspace('ws-1', path.join(root, 'coord'))
  store.enableMultiRepo({ spaceId: space.id, workspace: ws, repoFacts: repoFacts() })
  const before = store.getSpace(space.id).coordinationRepo
  const result = store.updateRepository({
    spaceId: space.id,
    workspaceId: 'ws-1',
    displayName: ' 协调服务 ',
    devBranch: { name: 'release/dev', source: 'remote', ref: 'refs/remotes/origin/release/dev', remote: 'origin' },
  })
  const after = result.repository
  assert.equal(after.displayName, '协调服务')
  assert.equal(after.devBranch.name, 'release/dev')
  assert.deepEqual(after.owner, before.owner)
  assert.deepEqual(after.remote, before.remote)
  assert.deepEqual(after.account, before.account)
  assert.equal(after.workspaceId, before.workspaceId)
  assert.equal(after.boundAt, before.boundAt)
  assert.throws(() => store.updateRepository({ spaceId: space.id, workspaceId: 'ws-1', displayName: '' }), e => e.code === 'INVALID_DISPLAY_NAME')
  assert.throws(() => store.updateRepository({ spaceId: space.id, workspaceId: 'missing', displayName: 'x' }), e => e.code === 'REPOSITORY_NOT_FOUND')
  fs.rmSync(root, { recursive: true, force: true })
})

test('setOwnerSession persists the first native owner session and rejects invalid or conflicting reassignment', () => {
  const root = tempDir()
  const file = path.join(root, 'spaces.json')
  const store = openHiveStore(file)
  const space = store.createSpace({ name: 'OwnerSession' })
  store.bindWorkspace({ spaceId: space.id, workspace: workspace('ws-1', path.join(root, 'one')), repoFacts: repoFacts() })

  const bound = store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner-1' })
  assert.equal(bound.repo.owner.sessionId, 'session-owner-1')
  assert.equal(bound.repo.owner.id, store.getSpace(space.id).repo.owner.id)
  assert.equal(openHiveStore(file).getSpace(space.id).repo.owner.sessionId, 'session-owner-1')

  // Re-opening the same session is idempotent; switching to another session or blank ID is refused.
  assert.equal(store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner-1' }).repo.owner.sessionId, 'session-owner-1')
  assert.throws(
    () => store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner-2' }),
    error => error instanceof HiveStoreError && error.code === 'OWNER_SESSION_CONFLICT',
  )
  assert.throws(
    () => store.setOwnerSession({ spaceId: space.id, sessionId: '  ' }),
    error => error instanceof HiveStoreError && error.code === 'INVALID_OWNER_SESSION',
  )
  fs.rmSync(root, { recursive: true, force: true })
})
