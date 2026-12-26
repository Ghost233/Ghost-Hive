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

function makeRepo(dir, remote) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Fixture'])
  git(dir, ['config', 'user.email', 'fixture@example.invalid'])
  git(dir, ['remote', 'add', 'origin', remote])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'fixture'])
  git(dir, ['branch', 'dev'])
  return fs.realpathSync(dir)
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-convert-service-'))
  const oldPath = process.env.PATH
  const savedGit = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  t.after(() => {
    process.env.PATH = oldPath
    if (savedGit.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGit.GIT_CONFIG_GLOBAL
    if (savedGit.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = savedGit.GIT_CONFIG_NOSYSTEM
    fs.rmSync(root, { recursive: true, force: true })
  })
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const gh = path.join(bin, 'gh')
  fs.writeFileSync(gh, '#!/bin/sh\nprintf "alice\\n"\n', { mode: 0o755 })
  process.env.PATH = bin + path.delimiter + oldPath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  const serviceDir = makeRepo(path.join(root, 'service'), 'https://github.com/acme-org/service.git')
  const billingDir = makeRepo(path.join(root, 'billing'), 'https://github.com/acme-org/billing.git')
  const stores = [
    { id: 'ws-service', title: 'Service', path: serviceDir, sessionIds: ['manager-before', 'owner-before'] },
    { id: 'ws-billing', title: 'Billing', path: billingDir, sessionIds: [] },
  ]
  const registry = { list: () => stores }
  const file = path.join(root, 'spaces.json')
  return { root, gh, stores, registry, file, store: openHiveStore(file) }
}

test('Remote service converts a bound non-empty single repo in place; manager and history records survive restart', async (t) => {
  const h = setup(t)
  const space = h.store.createSpace({ name: 'Single Service' })
  const call = (method, ...args) => HiveRemoteService.prototype[method].call({ store: h.store, registry: h.registry }, ...args)
  await call('bindWorkspace', space.id, 'ws-service', 'dev', '主服务')
  h.store.setManagerSession({ spaceId: space.id, sessionId: 'manager-before' })
  h.store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-service', sessionId: 'owner-before' })
  const intakeFile = path.join(h.root, 'intakes.json')
  const executionFile = path.join(h.root, 'executions.json')
  fs.writeFileSync(intakeFile, '{"version":1,"takeovers":[{"repoKey":"github.com/acme-org/service","number":17,"spaceId":"' + space.id + '"}],"mainSessionId":"manager-before"}\n')
  fs.writeFileSync(executionFile, '{"version":1,"issues":[{"repoKey":"github.com/acme-org/service","number":17,"sessionId":"executor-before"}]}\n')
  const beforeIntake = fs.readFileSync(intakeFile, 'utf8')
  const beforeExec = fs.readFileSync(executionFile, 'utf8')
  const original = h.store.getSpace(space.id)
  const beforeSessions = [...h.stores[0].sessionIds]

  const converted = await call('enableMultiRepo', space.id, undefined, 'missing-branch-is-irrelevant')
  assert.equal(converted.space.multiRepoMode, true)
  assert.equal(converted.space.coordinationRepo.workspaceId, 'ws-service')
  assert.equal(converted.space.coordinationRepo.displayName, '主服务')
  assert.equal(converted.space.coordinationRepo.owner, null)
  assert.equal(converted.space.coordinationRepo.devBranch, null)
  assert.equal(converted.space.coordinationRepo.account.login, 'alice')
  assert.equal(converted.space.managerSessionId, original.managerSessionId)
  assert.deepEqual(converted.space.businessRepos, [])

  let createCalls = 0
  const controller = {
    async create() { createCalls++; throw new Error('existing manager must be reused') },
    async rename() {},
    async resolveAgent() { return { agent: { inject() {}, model: { select() {} } } } },
  }
  const reopened = openHiveStore(h.file)
  const managerCtx = { store: reopened, registry: h.registry, intakeStore: { listTakeovers: () => [] }, ctx: { sessionController: controller } }
  const manager = await HiveRemoteService.prototype.managerChat.call(managerCtx, space.id)
  assert.equal(manager.sessionId, 'manager-before')
  assert.equal(createCalls, 0)
  const snapshot = await HiveRemoteService.prototype.snapshot.call({ store: reopened, registry: h.registry })
  const persisted = snapshot.spaces.find(item => item.id === space.id)
  assert.equal(persisted.coordinationRepo.owner, null)
  assert.equal(persisted.coordinationRepo.devBranch, null)
  assert.equal(snapshot.workspaces.find(item => item.id === 'ws-service').binding.role, 'coordination')
  assert.deepEqual(h.stores[0].sessionIds, beforeSessions)
  assert.equal(fs.readFileSync(intakeFile, 'utf8'), beforeIntake)
  assert.equal(fs.readFileSync(executionFile, 'utf8'), beforeExec)

  const bound = await HiveRemoteService.prototype.bindWorkspace.call({ store: reopened, registry: h.registry }, space.id, 'ws-billing', 'dev', '计费')
  assert.equal(bound.space.businessRepos.length, 1)
  assert.equal(bound.space.businessRepos[0].owner.role, 'repo-owner')
  assert.equal(bound.space.coordinationRepo.owner, null)
  assert.equal(bound.space.coordinationRepo.workspaceId, 'ws-service')
})

test('Remote service refuses conversion with unverified identity and leaves the single-repo file byte-for-byte unchanged', async (t) => {
  const h = setup(t)
  const space = h.store.createSpace({ name: 'Single Unverified' })
  const call = (method, ...args) => HiveRemoteService.prototype[method].call({ store: h.store, registry: h.registry }, ...args)
  await call('bindWorkspace', space.id, 'ws-service', 'dev', '主服务')
  fs.writeFileSync(h.gh, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const before = fs.readFileSync(h.file, 'utf8')
  await assert.rejects(call('enableMultiRepo', space.id), /尚未核实|未绑定/)
  assert.equal(fs.readFileSync(h.file, 'utf8'), before)
  const persisted = openHiveStore(h.file).getSpace(space.id)
  assert.equal(persisted.multiRepoMode, false)
  assert.equal(persisted.repo.owner.role, 'repo-owner')
  assert.equal(persisted.repo.devBranch.name, 'dev')
})
