import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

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
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
const { openHiveStore } = await import('../../plugin/dsh-ghost-hive/lib/store.js')
const { openIntakeStore } = await import('../../plugin/dsh-ghost-hive/lib/intake-store.js')

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}

function boot(stateDir, registry) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: definition => captured.push(definition) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: registry,
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const { hiveRemote } = apply(ctx, { stateDir })
  return { hiveRemote, tool: name => captured.find(item => item.name === name), captured }
}

test('public hive_enable_multi_repo tool converts a bound non-empty single repo without a branch argument and preserves records', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-convert-tool-'))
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
  const repo = path.join(root, 'service')
  fs.mkdirSync(repo)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Fixture'])
  git(repo, ['config', 'user.email', 'fixture@example.invalid'])
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'fixture'])
  git(repo, ['branch', 'dev'])
  const registry = { list: () => [{ id: 'ws-service', title: 'Service', path: fs.realpathSync(repo), sessionIds: ['manager-session', 'owner-session'] }] }
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: 'Single Tool' })
  const spaceId = created.id
  store.bindWorkspace({
    spaceId,
    workspace: registry.list()[0],
    repoFacts: {
      gitRoot: fs.realpathSync(repo),
      currentBranch: 'main',
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    },
  })
  store.setManagerSession({ spaceId, sessionId: 'manager-session' })
  store.setOwnerSession({ spaceId, workspaceId: 'ws-service', sessionId: 'owner-session' })
  const before = store.getSpace(spaceId)
  const intake = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = { host: 'github.com', owner: 'acme-org', repo: 'service', repoKey: 'github.com/acme-org/service', number: 5, key: 'github.com/acme-org/service#5' }
  intake.takeOver({ space: before, ref, sessionId: 'manager-session', startRequested: true, queue: { ready: true, blockers: [] },
    issue: { title: '原业务单', url: 'https://github.com/acme-org/service/issues/5', state: 'OPEN', labels: [], bodyExcerpt: '原任务', bodyTruncated: false } })
  const original = fs.readFileSync(path.join(stateDir, 'intakes.json'))
  const { tool, captured, hiveRemote } = boot(stateDir, registry)
  assert.ok(captured.some(item => item.name === 'hive_enable_multi_repo'))
  const exec = { agent: { id: 'manager-session' } }
  const queue = () => tool('hive_list_ready_queue').execute({}, exec)
  assert.deepEqual((await queue()).dispatchable.map(row => row.key), [ref.key])
  const result = await tool('hive_enable_multi_repo').execute({ spaceId }, exec)
  assert.deepEqual((await queue()).dispatchable, [])
  const history = hiveRemote.board().rows.find(row => row.number === 5)
  assert.equal(history.queuePartition, null)
  assert.equal(history.status, 'taken-over')
  assert.deepEqual(fs.readFileSync(path.join(stateDir, 'intakes.json')), original)
  assert.equal(result.space.multiRepoMode, true)
  assert.equal(result.space.coordinationRepo.workspaceId, 'ws-service')
  assert.equal(result.space.coordinationRepo.owner, null)
  assert.equal(result.space.coordinationRepo.devBranch, null)
  assert.equal(result.space.coordinationRepo.displayName, before.repo.displayName)
  assert.equal(result.space.managerSessionId, 'manager-session')
  assert.deepEqual(registry.list()[0].sessionIds, ['manager-session', 'owner-session'])
  const rendered = tool('hive_enable_multi_repo').output.render({ spaceId }, result)
  assert.match(rendered[0].text, /不设开发分支或负责人/)
  assert.match(rendered[0].text, /原任务和会话记录保留/)

  const reopened = openHiveStore(path.join(stateDir, 'spaces.json'))
  assert.equal(reopened.getSpace(spaceId).coordinationRepo.owner, null)
  assert.equal(reopened.getSpace(spaceId).coordinationRepo.devBranch, null)
  assert.equal(reopened.getSpace(spaceId).managerSessionId, 'manager-session')
  assert.equal(reopened.getSpace(spaceId).coordinationRepo.remote.repo, 'service')
})
