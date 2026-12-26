import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../../plugin/dsh-ghost-hive/lib/service.js')

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}
function makeRepo(dir, { empty, remote }) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Fixture'])
  git(dir, ['config', 'user.email', 'fixture@example.invalid'])
  git(dir, ['remote', 'add', 'origin', remote])
  if (!empty) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
    git(dir, ['add', 'README.md'])
    git(dir, ['commit', '-m', 'fixture'])
    git(dir, ['branch', 'dev'])
  }
  return fs.realpathSync(dir)
}

test('Remote service binds an empty verified coordination repo, preserves business checks, and reopens the manager after restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-empty-service-'))
  const oldPath = process.env.PATH
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(root, { recursive: true, force: true }) })
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const gh = path.join(bin, 'gh')
  fs.writeFileSync(gh, '#!/bin/sh\nprintf "alice\\n"\n', { mode: 0o755 })
  process.env.PATH = bin + path.delimiter + oldPath
  const savedGit = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    if (savedGit.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGit.GIT_CONFIG_GLOBAL
    if (savedGit.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = savedGit.GIT_CONFIG_NOSYSTEM
  })

  const coord = makeRepo(path.join(root, 'coord'), { empty: true, remote: 'https://github.com/acme-org/coordination.git' })
  const biz = makeRepo(path.join(root, 'biz'), { empty: false, remote: 'https://github.com/acme-org/service.git' })
  const other = makeRepo(path.join(root, 'other'), { empty: false, remote: 'https://github.com/acme-org/other.git' })
  const emptyBiz = makeRepo(path.join(root, 'empty-biz'), { empty: true, remote: 'https://github.com/acme-org/empty-biz.git' })
  const unverified = makeRepo(path.join(root, 'unverified'), { empty: true, remote: 'https://github.com/acme-org/unverified.git' })
  const stores = [
    { id: 'ws-coord', title: 'Coord', path: coord, sessionIds: [] },
    { id: 'ws-biz', title: 'Biz', path: biz, sessionIds: [] },
    { id: 'ws-other', title: 'Other', path: other, sessionIds: [] },
    { id: 'ws-empty-biz', title: 'Empty Biz', path: emptyBiz, sessionIds: [] },
    { id: 'ws-unverified', title: 'Unverified', path: unverified, sessionIds: [] },
  ]
  const registry = { list: () => stores }
  const file = path.join(root, 'spaces.json')
  let store = openHiveStore(file)
  const space = store.createSpace({ name: 'Empty Coord', multiRepoMode: true })
  const call = (method, ...args) => HiveRemoteService.prototype[method].call({ store, registry }, ...args)

  const inspected = await call('inspectWorkspace', 'ws-coord')
  assert.equal(inspected.empty, true)
  assert.equal(inspected.currentBranch, null)
  assert.deepEqual(inspected.branches, [])
  assert.equal(inspected.account.status, 'verified')

  const enabled = await call('enableMultiRepo', space.id, 'ws-coord', '')
  assert.equal(enabled.space.multiRepoMode, true)
  assert.equal(enabled.space.coordinationRepo.workspaceId, 'ws-coord')
  assert.equal(enabled.space.coordinationRepo.owner, null)
  assert.equal(enabled.space.coordinationRepo.devBranch, null)
  assert.equal(enabled.space.coordinationRepo.account.login, 'alice')

  await assert.rejects(call('bindWorkspace', space.id, 'ws-coord', 'dev', '重复'), /不允许|已绑定/)

  await assert.rejects(call('bindWorkspace', space.id, 'ws-empty-biz', 'dev', '空仓不能作为业务仓'), /开发分支|不存在|读取/)
  assert.deepEqual(store.getSpace(space.id).businessRepos, [])

  const bound = await call('bindWorkspace', space.id, 'ws-biz', 'dev', '业务服务')
  assert.equal(bound.space.businessRepos.length, 1)
  assert.equal(bound.space.businessRepos[0].owner.role, 'repo-owner')
  assert.equal(bound.space.businessRepos[0].devBranch.name, 'dev')
  assert.equal(bound.space.businessRepos[0].owner.id.length > 0, true)
  assert.equal(bound.space.coordinationRepo.owner, null)

  const renamed = await call('updateRepository', space.id, 'ws-coord', '空协调仓', '')
  assert.equal(renamed.repository.displayName, '空协调仓')
  assert.equal(renamed.repository.owner, null)
  assert.equal(renamed.repository.devBranch, null)

  const single = store.createSpace({ name: 'Single' })
  await assert.rejects(call('bindWorkspace', single.id, 'ws-empty-biz', '', '空仓不能按业务分支绑定'), /开发分支名称不能为空/)
  assert.equal(store.getSpace(single.id).repo, null)

  let createCalls = 0
  const controller = {
    async create({ workspaceId }) { createCalls++; assert.equal(workspaceId, 'ws-coord'); stores[0].sessionIds.push('manager-session'); return { sessionId: 'manager-session' } },
    async rename({ sessionId }) { assert.equal(sessionId, 'manager-session') },
    async resolveAgent() { return { agent: { inject() {}, model: { select() {} } } } },
  }
  const managerCtx = { store, registry, intakeStore: { listTakeovers: () => [] }, ctx: { sessionController: controller } }
  const manager = await HiveRemoteService.prototype.managerChat.call(managerCtx, space.id)
  assert.equal(manager.sessionId, 'manager-session')
  assert.equal(createCalls, 1)

  store = openHiveStore(file)
  const reopenedCtx = { store, registry, intakeStore: { listTakeovers: () => [] }, ctx: { sessionController: controller } }
  const restarted = await HiveRemoteService.prototype.managerChat.call(reopenedCtx, space.id)
  assert.equal(restarted.sessionId, 'manager-session')
  assert.equal(createCalls, 1)
  const snapshot = await HiveRemoteService.prototype.snapshot.call({ store, registry })
  const persisted = snapshot.spaces.find(item => item.id === space.id)
  assert.equal(persisted.coordinationRepo.owner, null)
  assert.equal(persisted.coordinationRepo.devBranch, null)
  assert.equal(persisted.businessRepos[0].owner.role, 'repo-owner')
  assert.equal(persisted.businessRepos[0].devBranch.name, 'dev')
  const roles = Object.fromEntries(snapshot.workspaces.filter(item => item.binding).map(item => [item.id, item.binding.role]))
  assert.equal(roles['ws-coord'], 'coordination')
  assert.equal(roles['ws-biz'], 'business')

  fs.writeFileSync(gh, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const bad = store.createSpace({ name: 'Unverified Coord', multiRepoMode: true })
  await assert.rejects(call('enableMultiRepo', bad.id, 'ws-unverified', ''), /尚未核实|未绑定/)
  assert.equal(openHiveStore(file).getSpace(bad.id).coordinationRepo, null)
  const badNonEmpty = store.createSpace({ name: 'Non-empty Coord', multiRepoMode: true })
  await assert.rejects(call('enableMultiRepo', badNonEmpty.id, 'ws-other', ''), /只有空仓库|开发分支/)
  assert.equal(openHiveStore(file).getSpace(badNonEmpty.id).coordinationRepo, null)
  assert.equal(openHiveStore(file).getSpace(badNonEmpty.id).businessRepos.length, 0)
})
