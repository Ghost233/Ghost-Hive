import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { createDecisionService } from '../plugin/dsh-ghost-hive/lib/decisions.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'

// The worktree intentionally has no node_modules install; resolve DSH peer packages
// against the installed Host exactly as the profile-linked plugin does at runtime.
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
const { HiveRemoteService, listWorkspaceBranches } = await import('../plugin/dsh-ghost-hive/lib/service.js')
const { remoteMethods, bindTypertRemote } = await import('@deepseek-ai/dsh-typert-protocol')
const { TypertGatewayService } = await import('@deepseek-ai/dsh-api-gateway')
const { HiveDiagnosticsService } = await import('../plugin/dsh-ghost-hive/lib/diagnostics-service.js')

function makeGitRepo(dir, branch = 'dev') {
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Fixture'])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  execFileSync('git', ['-C', dir, 'add', 'README.md'])
  execFileSync('git', ['-C', dir, 'commit', '-m', 'fixture'])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme-org/demo.git'])
  execFileSync('git', ['-C', dir, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD'])
  execFileSync('git', ['-C', dir, 'branch', branch])
}

function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-service-'))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const repoDir = path.join(root, 'repo')
  makeGitRepo(repoDir)
  const registry = { list: () => [{ id: 'ws-1', title: 'Demo', path: repoDir }] }
  const ctx = { store, registry }
  return { root, store, ctx, repoDir, call: (method, ...args) => HiveRemoteService.prototype[method].call(ctx, ...args) }
}

function installFakeGh(t, { login = null } = {}) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-fake-gh-'))
  const logPath = path.join(binDir, 'calls.log')
  fs.writeFileSync(path.join(binDir, 'gh'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${logPath}"`,
    '[ "$*" = "api --hostname github.com user --jq .login" ] || exit 2',
    login === null ? 'exit 1' : `printf '%s\\n' '${login}'`,
    '',
  ].join('\n'))
  fs.chmodSync(path.join(binDir, 'gh'), 0o755)
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ''}`
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  })
  return {
    calls() {
      return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) : []
    },
  }
}

test('account pinning uses the bundled script, verifies the origin and never changes an unrelated workspace', async t => {
  const { root, store, repoDir, call } = harness()
  const base = fs.realpathSync(root)
  const env = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH }
  t.after(() => {
    for (const [key,value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    fs.rmSync(root, { recursive: true, force: true })
  })
  const alias = path.join(root, 'config-alias')
  fs.symlinkSync(base, alias, 'dir')
  process.env.XDG_CONFIG_HOME = alias
  process.env.PATH = base + path.delimiter + env.PATH
  for (const login of ['alice', 'bob']) fs.mkdirSync(path.join(base, 'gh-profiles', login), { recursive: true })
  fs.writeFileSync(path.join(base, 'gh'), [
    '#!/bin/sh',
    'case "$*" in',
    '  "api --hostname github.com user --jq .login") basename "$GH_CONFIG_DIR" ;;',
    '  "api --hostname github.com repos/acme-org/demo --jq .full_name") [ -f "'+base+'/permit" ] || exit 1; echo acme-org/demo ;;',
    '  *) exit 1 ;;',
    'esac', '',
  ].join('\n'), { mode: 0o755 })
  const { space } = await call('createSpace', 'Accounts', false, 'rocket', '#0d9488')
  const inspect = () => call('inspectWorkspace', 'ws-1')
  const before = (await inspect()).accountPlan
  assert.equal(before.login, '')
  const setup = { login: 'alice', name: 'Alice', email: 'alice@example.org', origin: before.origin, confirmed: true }
  const bind = data => call('bindWorkspace', space.id, 'ws-1', 'dev', 'Repo', data)
  await assert.rejects(bind({ ...setup, login: '../alice' }), /所选账号/)
  await assert.rejects(bind({ ...setup, confirmed: false }), /所选账号/)
  await assert.rejects(bind(setup), /访问权限/)
  assert.equal(store.getSpace(space.id).repo, null)
  assert.equal(fs.existsSync(path.join(repoDir, '.ghswitch')), false)
  fs.writeFileSync(path.join(base, 'permit'), '')
  const { repository } = await bind(setup)
  assert.equal(repository.account.login, 'alice')
  assert.equal(fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8'), '/.ghswitch\n')
  const bound = setup => call('repositoryAccount', { spaceId: space.id, workspaceId: 'ws-1', setup })
  assert.equal((await bound()).accountPlan.fixed, true)
  await assert.rejects(bound({ ...setup, login: 'bob' }), /声明冲突/)
  const config = path.join(repoDir, '.git/config')
  const stamp = fs.statSync(config).mtimeMs
  fs.renameSync(path.join(base, 'permit'), path.join(base, 'denied'))
  assert.match((await bound()).accountPlan.problem, /访问权限/)
  fs.renameSync(path.join(base, 'denied'), path.join(base, 'permit'))
  await bound(setup)
  assert.equal(fs.statSync(config).mtimeMs, stamp)
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'dist/\n')
  assert.equal((await bound()).accountPlan.fixed, false)
  assert.equal((await bound(setup)).accountPlan.fixed, true)
  assert.equal(store.getSpace(space.id).repo.owner.id, repository.owner.id)
  const multi = await call('createSpace', 'Multi', true, 'rocket', '#0d9488')
  const coord = path.join(base, 'coord')
  makeGitRepo(coord)
  const registry = { list: () => [{ id: 'coord', title: 'Coord', path: coord }] }
  const enabled = await HiveRemoteService.prototype.enableMultiRepo.call({ store, registry }, multi.space.id, 'coord', 'dev', setup)
  assert.equal(enabled.space.coordinationRepo.account.login, 'alice')
  assert.equal(fs.readFileSync(path.join(coord, '.ghswitch'), 'utf8'), 'alice\n')
  execFileSync('git', ['-C', repoDir, 'remote', 'set-url', 'origin', 'https://github.com/acme-org/drift.git'])
  await assert.rejects(bound(setup), /远端已变更/)
})

test('HiveRemoteService exposes valid plain-JS Remote markers for Gateway source-mode discovery', () => {
  const markers = remoteMethods(Object.create(HiveRemoteService.prototype))
  assert.deepEqual(markers.map(m => m.method), ['inspectionHistory', 'inspectionSession', 'inspectionTargets', 'inspectionSetTargetPaused', 'inspectionCheckNow', 'snapshot', 'inspectWorkspace', 'repositoryAccount', 'branches', 'createSpace', 'updateSpace', 'managerChat', 'newManagerChat', 'mainIssueChat', 'newMainIssueChat', 'managerHandoverStatus', 'managerHandover', 'managerConfigure', 'managerBrief', 'managerOldSession', 'managerResultArrive', 'managerResults', 'managerResultDeliver', 'managerRecover', 'managerRecoverSession', 'managerRecoveryStatus', 'ownerHandoverStatus', 'ownerHandover', 'ownerConfigure', 'ownerBrief', 'ownerOldSession', 'ownerConsultations', 'ownerRecover', 'ownerRecoverSession', 'ownerRecoveryStatus', 'deleteSpace', 'enableMultiRepo', 'bindWorkspace', 'setRepoDescriptionInitOnBind', 'updateRepository', 'board', 'capacity', 'setCapacityDefault', 'setCapacityOverride', 'setReviewCapacityDefault', 'setReviewCapacityOverride', 'setCapacityPaused', 'schedulingStatus', 'changeScheduling', 'stopIssue', 'continueIssue', 'taskDetail', 'adjustTaskPriority', 'inbox', 'suggestions', 'inboxPriority', 'inboxAnswerPending', 'reminderRules', 'saveReminderRule', 'setReminderRuleEnabled', 'deleteReminderRule', 'eventNotificationRules', 'saveEventNotificationRule', 'setEventNotificationRuleEnabled', 'deleteEventNotificationRule', 'handoff', 'inboxRetryPreparation', 'inboxDecide', 'inboxMarkRead', 'onboarding', 'setServiceModel', 'completeOnboarding', 'skipOnboarding', 'capabilities', 'markInboxRead', 'actionAuthorization', 'ownerTasks', 'submitOwnerTask', 'ownerTaskAction', 'cancelIssues', 'boardEventsStream'])
  for (const marker of markers) assert.equal(marker.invocation.kind, 'direct')
})

test('real Gateway SRC signature registration accepts every HiveRemoteService Remote method', () => {
  const service = Object.create(HiveRemoteService.prototype)
  const gateway = Object.assign(Object.create(TypertGatewayService.prototype), {
    ctx: { typert: { lookups: { definitions: () => [] }, contexts: { getHost: () => undefined } } },
  })
  const binding = { service, serviceKey: 'hiveRemote', namespace: 'hive' }
  const byMethod = new Map()
  for (const marker of remoteMethods(service)) {
    const endpoint = `hive/${marker.method}`
    const descriptor = gateway.srcDescriptor(binding, marker, marker.method, endpoint)
    assert.equal(descriptor.namespace, 'hive', endpoint)
    assert.equal(descriptor.method, marker.method, endpoint)
    assert.equal(descriptor.parameters.every(parameter => parameter.source === 'json'), true, endpoint)
    byMethod.set(marker.method, { marker, descriptor })
  }
  const mainChat = byMethod.get('mainIssueChat')
  assert.equal(mainChat.marker.invocation.kind, 'direct')
  assert.equal(mainChat.marker.mode, undefined)
  assert.equal(mainChat.descriptor.id, 'src:hiveRemote#hive/mainIssueChat')
  assert.deepEqual(mainChat.descriptor.result, { mode: 'src-json' })
  assert.deepEqual(mainChat.descriptor.parameters.map(p => p.name), ['repoKey', 'number'])
  assert.deepEqual(mainChat.descriptor.parameters.map(p => p.wire), ['repoKey', 'number'])
  const newMainChat = byMethod.get('newMainIssueChat')
  assert.equal(newMainChat.marker.invocation.kind, 'direct')
  assert.equal(newMainChat.marker.mode, undefined)
  assert.equal(newMainChat.descriptor.id, 'src:hiveRemote#hive/newMainIssueChat')
  assert.deepEqual(newMainChat.descriptor.result, { mode: 'src-json' })
  assert.deepEqual(newMainChat.descriptor.parameters.map(p => p.name), ['repoKey', 'number', 'expectedSessionId'])
  assert.deepEqual(newMainChat.descriptor.parameters.map(p => p.wire), ['repoKey', 'number', 'expectedSessionId'])
})

test('scheduling gateway accepts explicit owner confirmation, rejects unprivileged requests', async () => {
  const calls = []
  const service = Object.assign(Object.create(HiveRemoteService.prototype), {
    scheduling: { status: () => ({ generation: 4 }), change: (...args) => { calls.push(args); return { phase: 'active' } } },
  })
  service.typertRemote = bindTypertRemote(service, 'hiveRemote', { namespace: 'hive' })
  const ctx = {
    typert: { resources: { entries: () => [] }, local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] } },
    reflect: { props: { hiveRemote: { type: 'service' } } },
    remoteAccess: { decide: () => ({ kind: 'deny', reason: 'test' }) },
    get: key => key === 'hiveRemote' ? service : undefined,
    extend: () => ({ get: () => service }),
  }
  const gateway = Object.assign(Object.create(TypertGatewayService.prototype), { ctx })
  const invoke = (method, args, kind = 'owner') => gateway.invoke({ namespace: 'hive', method, args,
    peer: { principal: { kind }, signal: new AbortController().signal },
  })
  const expected = await invoke('schedulingStatus', {})
  const args = { action: 'resume', expected, confirmed: true }
  await assert.rejects(invoke('changeScheduling', args, 'remote'), /access denied/)
  assert.equal(calls.length, 0)
  assert.equal((await invoke('changeScheduling', args)).phase, 'active')
  assert.deepEqual(calls, [['resume', { generation: 4 }, true]])
  const input = { targets: [{ spaceId: 'sp', repoKey: 'github.com/acme/app', number: 24 }], confirmed: true, closeGitHub: false }
  service.store = { getSpace: () => null }
  service.intakeStore = { getTakeover: () => null }
  await assert.rejects(invoke('cancelIssues', { input }, 'remote'), /access denied/)
  const result = await invoke('cancelIssues', { input })
  assert.equal(result.items[0].status, 'blocked')
  assert.equal(result.items[0].number, 24)
})

test('sidebar phase follows global lifecycle even with no tasks', () => {
  const service = { store: { listSpaces: () => [] }, registry: { list: () => [] } }
  for (const phase of ['active', 'disabled', 'awaiting-manual-resume']) {
    service.lifecycle = { snapshot: () => ({ phase, entries: ['private'] }) }
    assert.equal(HiveRemoteService.prototype.board.call(service).schedulingPhase, phase)
  }
})

test('board identifies the verified manager with no tickets and drops stale or archived claims', () => {
  const workspace = { id: 'w', sessionIds: ['manager'] }
  const space = { id: 's', name: 'Demo', repo: { workspaceId: 'w' }, managerSessionId: 'manager' }
  const registry = { list: () => [workspace], archivedSessionIds: [] }
  const service = { registry, store: { listSpaces: () => [space] }, intakeStore: { listTakeovers: () => [] } }
  const current = () => HiveRemoteService.prototype.board.call(service).spaces[0].managerSessionId
  assert.equal(current(), 'manager')
  registry.archivedSessionIds = ['manager']
  assert.ok(!current())
  registry.archivedSessionIds = []
  workspace.sessionIds = []
  assert.ok(!current())
})

test('manager chat creates once on coordination workspace and honors prior claims and membership', async () => {
  const home = { id: 'home', path: '/home', sessionIds: [] }
  const space = { id: 's', name: 'Demo', multiRepoMode: true, coordinationRepo: { workspaceId: 'home', workspacePath: '/home' } }
  const records = []
  let creates = 0, notices = 0
  const ctx = {
    store: { getSpace: () => space, setManagerSession: ({ sessionId }) => { space.managerSessionId = sessionId } },
    intakeStore: { listTakeovers: () => records },
    registry: { list: () => [home] },
    ctx: { sessionController: {
      async create({ workspaceId }) { assert.equal(workspaceId, home.id); creates++; home.sessionIds.push('chat'); return { sessionId: 'chat' } },
      async rename({ title }) { assert.match(title, /Demo/) },
      async resolveAgent() { return { agent: { inject(message) { assert.equal(message.source.form, 'notice'); notices++ } } } },
    } },
  }
  const open = () => HiveRemoteService.prototype.managerChat.call(ctx, space.id)
  records.push({ spaceId: 's', mainSessionId: 'prior' })
  home.sessionIds.push('prior')
  assert.equal((await open()).sessionId, 'prior')
  records.pop()
  const pair = await Promise.all([open(), open()])
  assert.deepEqual(pair.map(x => x.sessionId), ['chat', 'chat'])
  assert.equal((await open()).sessionId, 'chat')
  records.push({ spaceId: 's', mainSessionId: 'prior' })
  await assert.rejects(open(), /冲突/)
  records.pop()
  home.sessionIds = []
  await assert.rejects(open(), /离开/)
  home.path = '/elsewhere'
  await assert.rejects(open(), /绑定/)
  assert.equal(creates, 1)
  assert.equal(notices, 1)
})

test('Web deletion checks confirmation and in-flight work, then removes only the selected space', async t => {
  const { root, store, ctx, call } = harness()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const a = store.createSpace({ name: 'Alpha' })
  const b = store.createSpace({ name: 'Beta', multiRepoMode: true })
  const ticket = { spaceId: a.id, repoKey: 'org/app', number: 7, startIntent: { requested: true } }
  ctx.intakeStore = { listTakeovers: () => [ticket] }
  ctx.executionStore = { getByIssue: () => null }
  const remove = () => call('deleteSpace', a.id, a.name, a.updatedAt)
  await assert.rejects(remove(), /org\/app#7/)
  ticket.issueState = 'CLOSED'
  ctx.executionStore.getByIssue = () => ({ spaceId: a.id, seats: [{ status: 'held' }] })
  await assert.rejects(remove(), /org\/app#7/)
  ctx.executionStore.getByIssue = () => null
  await assert.rejects(call('deleteSpace', a.id, b.name, a.updatedAt))
  await assert.rejects(call('deleteSpace', a.id, a.name, 'stale'))
  assert.deepEqual(store.getSpace(a.id), a)
  await remove()
  await assert.rejects(remove())
  assert.equal(store.isRemovedSpace(a.id), true)
  assert.deepEqual(store.listSpaces(), [b])
  await call('deleteSpace', b.id, b.name, b.updatedAt)
  assert.deepEqual(store.listSpaces(), [])
  assert.equal(ctx.intakeStore.listTakeovers()[0], ticket)
})

test('handoff of an unclaimed business issue targets only the registered coordinating workspace manager', () => {
  const space = {
    id: 'space-multi', name: '多仓空间', multiRepoMode: true,
    coordinationRepo: { workspaceId: 'ws-home' },
    businessRepos: [{ workspaceId: 'ws-service', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' } }],
  }
  const records = [{ spaceId: space.id, mainSessionId: 'manager' }]
  const home = { id: 'ws-home', sessionIds: ['manager', 'former-manager'] }
  const business = { id: 'ws-service', sessionIds: ['owner'] }
  const ctx = {
    store: { getSpace: id => id === space.id ? space : null },
    intakeStore: { listTakeovers: () => records },
    registry: { list: () => [home, business] },
  }
  const resolve = () => HiveRemoteService.prototype.handoff.call(ctx, space.id, 'acme-org/service#19')
  assert.equal(resolve().managerSessionId, 'manager')
  records.push({ spaceId: space.id, mainSessionId: 'former-manager' })
  assert.throws(resolve, /无法确认唯一/)
  records.pop()
  home.sessionIds = []
  business.sessionIds.push('manager')
  assert.throws(resolve, /绑定工作区成员/)
})

test('snapshot and inspectWorkspace report registered workspaces and branch lists without scanning', async () => {
  const { root, ctx, call } = harness()
  try {
    const initial = call('snapshot')
    assert.deepEqual(initial.spaces, [])
    assert.equal(initial.workspaces.length, 1)
    assert.equal(initial.workspaces[0].binding, null)
    const facts = await call('inspectWorkspace', 'ws-1')
    assert.equal(facts.remote.owner, 'acme-org')
    assert.ok(facts.branches.some(b => b.name === 'dev' && b.source === 'local'))
    assert.ok(facts.branches.some(b => b.name === 'origin/dev' && b.source === 'remote'))
    await assert.rejects(call('inspectWorkspace', 'unregistered'), /未找到原生 DSH 工作区/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('environment workspace binds only its primary, keeps the ID and refuses a moved or unreadable environment', async t => {
  const { root, call, ctx, repoDir, store } = harness()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const entries = ['one', 'two'].map(id => ({ id, title: 'Demo', defaultEnvironmentId: id, sessionIds: [] }))
  const primary = fs.realpathSync(repoDir)
  const other = path.join(root, 'extra')
  makeGitRepo(other)
  const dirs = new Map([['one', primary], ['two', primary]])
  ctx.registry.list = () => entries
  ctx.registry.environments = {
    mainDirectory(id) {
      if (!dirs.has(id)) throw new Error('unavailable')
      return dirs.get(id)
    },
    get(id) { return { resources: [dirs.get(id), other].map(path => ({ kind: 'dir', path })) } },
  }
  const { space } = await call('createSpace', 'Demo', false)
  const { repository } = await call('bindWorkspace', space.id, 'two', 'dev', 'Selected')
  assert.equal(repository.workspaceId, 'two')
  assert.equal(repository.workspacePath, primary)
  assert.equal(call('snapshot').workspaces[0].binding, null)
  dirs.set('two', other)
  await assert.rejects(call('updateRepository', space.id, 'two', 'Drifted', 'dev'), /主目录已变更/)
  dirs.delete('two')
  entries[1].path = primary // stale field must not override an unavailable environment
  assert.equal(call('snapshot').workspaces[1].path, '')
  await assert.rejects(call('inspectWorkspace', 'two'), /主目录/)
  assert.equal(store.getSpace(space.id).repo.displayName, 'Selected')
})

test('Remote bind, duplicate binding rejection and display/devBranch updates preserve owner and skip gh re-auth', async t => {
  for (const scenario of [{ status: 'unknown', login: null }, { status: 'verified', login: 'octocat' }]) {
    await t.test(`first-bind account ${scenario.status}`, async t => {
      const gh = installFakeGh(t, { login: scenario.login })
      const { root, store, call } = harness()
      try {
        const { space } = await call('createSpace', 'Demo Space', false, 'rocket', '#0d9488')
        const { space: bound } = await call('bindWorkspace', space.id, 'ws-1', 'origin/dev', '自定义显示名')
        assert.equal(bound.repo.displayName, '自定义显示名')
        assert.equal(bound.repo.devBranch.name, 'origin/dev')
        assert.equal(bound.repo.account.status, scenario.status)
        assert.equal(bound.repo.account.login, scenario.login)
        assert.deepEqual(gh.calls(), ['api --hostname github.com user --jq .login'])
        const ownerBefore = bound.repo.owner.id
        await assert.rejects(call('bindWorkspace', space.id, 'ws-1', 'dev', 'again'), /单仓空间不允许重复绑定/)
        await assert.rejects(call('createSpace', '   ', false), /空间名称不能为空/)
        assert.deepEqual(gh.calls(), ['api --hostname github.com user --jq .login'])

        const updated = await call('updateRepository', space.id, 'ws-1', '新显示名', 'dev')
        assert.equal(updated.repository.displayName, '新显示名')
        assert.equal(updated.repository.devBranch.name, 'dev')
        assert.equal(updated.repository.owner.id, ownerBefore)
        assert.equal(updated.repository.account.status, scenario.status)
        assert.equal(updated.repository.account.login, scenario.login)
        assert.deepEqual(updated.repository.account, bound.repo.account)
        assert.deepEqual(gh.calls(), ['api --hostname github.com user --jq .login'])
        assert.equal(store.getSpace(space.id).icon, 'rocket')
      } finally { fs.rmSync(root, { recursive: true, force: true }) }
    })
  }
})

test('an invalid display name aborts the Remote binding before persistence, and a valid retry binds once', async () => {
  const { root, store, call } = harness()
  try {
    const { space } = await call('createSpace', 'Atomic Remote', false)
    await assert.rejects(call('bindWorkspace', space.id, 'ws-1', 'origin/dev', '   '), /仓库显示名不能为空/)
    assert.equal(store.getSpace(space.id).repo, null)
    const retried = await call('bindWorkspace', space.id, 'ws-1', 'origin/dev', '合法重试')
    assert.equal(retried.repository.displayName, '合法重试')
    assert.equal(retried.repository.owner.sessionId, null)
    assert.equal(store.listSpaces().length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('listWorkspaceBranches filters symbolic HEAD refs', async () => {
  const { root, repoDir } = harness()
  try {
    execFileSync('git', ['-C', repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev'])
    const branches = await listWorkspaceBranches(repoDir)
    assert.equal(branches.some(b => b.name.endsWith('/HEAD')), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('board is a read-only derivation over intake and execution stores with honest unknowns', async () => {
  const { root, ctx, call } = harness()
  try {
    // Rows live in the default visible space set: the fixture space must exist.
    const space = ctx.store.createSpace({ name: 'X 空间' })
    const intakes = [{
      id: 'intake-1', spaceId: space.id, spaceName: 'X 空间', repoKey: 'github.com/acme-org/service-alpha',
      host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18,
      url: 'https://github.com/acme-org/service-alpha/issues/18', title: '看板行', issueState: 'OPEN',
      takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 's-main', model: { model: 'mock-echo' } },
      startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
      activity: [{ type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 's-main' }],
    }]
    const executions = []
    const intakeStore = { listTakeovers: () => structuredClone(intakes) }
    const executionStore = { list: () => structuredClone(executions) }
    const ctxWithStores = { ...ctx, intakeStore, executionStore }
    const board = HiveRemoteService.prototype.board.call(ctxWithStores)
    assert.equal(board.rows.length, 1)
    assert.equal(board.rows[0].status, 'taken-over')
    assert.equal(board.rows[0].actionable, true)
    assert.equal(board.rows[0].progress, null)
    assert.equal(board.rows[0].model, null)
    assert.equal(board.rows[0].iteration, null)
    assert.equal(board.metrics.occupancy.source, 'seats')
    assert.equal(board.metrics.supervision, 'unavailable')
    assert.equal(board.metrics.activeMembers.live, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('taskDetail derives one managed issue read-only, lists native children of the current execution session and refuses unknown full keys', async () => {
  const { root, ctx, call } = harness()
  try {
    const intakes = [{
      id: 'intake-1', spaceId: 'space-x', spaceName: 'X 空间', repoKey: 'github.com/acme-org/service-alpha',
      host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18,
      url: 'https://github.com/acme-org/service-alpha/issues/18', title: '详情单', issueState: 'OPEN',
      labels: [], bodyExcerpt: '正文摘录', bodyTruncated: false,
      mainSessionId: 's-main', parentKey: null,
      takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 's-main', model: { model: 'mock-echo' } },
      startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
      queue: { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
      activity: [{ type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 's-main' }],
    }]
    const executions = [{
      id: 'ex-1', spaceId: 'space-x', repoKey: 'github.com/acme-org/service-alpha', number: 18, issueKey: 'github.com/acme-org/service-alpha#18',
      status: 'active', sessionId: 's-exec', branch: 'hive/18-work', worktreePath: '/tmp/wt/18', baseCommit: null,
      sessions: [{ sessionId: 's-exec', openedAt: '2026-12-22T02:00:00.000Z', reason: 'initial', replaces: null, workspaceId: 'ws-exec' }],
      seats: [], deliveries: [],
    }]
    const intakeStore = { listTakeovers: () => structuredClone(intakes) }
    const executionStore = { list: () => structuredClone(executions) }
    const sessionController = { list: async () => ({ items: [
      { sessionId: 's-exec', parentSessionId: null, running: true, origin: null },
      { sessionId: 's-child', parentSessionId: 's-exec', running: true, origin: 'side' },
      { sessionId: 's-other-child', parentSessionId: 's-other', running: true, origin: 'side' },
    ] }) }
    const visibleStore = { ...ctx.store, listSpaces: () => [{ id: 'space-x', name: 'X 空间', multiRepoMode: false, repo: { workspaceId: 'ws-x', repoName: 'service-alpha' } }] }
    const ctxWithStores = { ...ctx, store: visibleStore, intakeStore, executionStore, ctx: { get: name => (name === 'sessionController' ? sessionController : undefined) } }
    const detail = await HiveRemoteService.prototype.taskDetail.call(ctxWithStores, 'github.com/acme-org/service-alpha', 18)
    assert.equal(detail.key, 'github.com/acme-org/service-alpha#18')
    assert.equal(detail.requirement.excerpt, '正文摘录')
    assert.deepEqual(detail.delivery, { pr: null, tests: null, review: null })
    assert.equal(detail.workspace.branch, 'hive/18-work')
    const child = detail.collaborators.entries.find(entry => entry.sessionId === 's-child')
    assert.equal(child.role, 'native-child')
    assert.equal(child.running, true)
    // 只取当前执行会话的属下：别的父会话下的子会话不混入。
    assert.equal(detail.collaborators.entries.some(entry => entry.sessionId === 's-other-child'), false)
    assert.equal(detail.collaborators.entries[0].sessionId, 's-main')
    await assert.rejects(
      HiveRemoteService.prototype.taskDetail.call(ctxWithStores, 'github.com/acme-org/service-alpha', 99),
      /尚未被 Hive 接管/,
    )
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
test('inboxDecide records only the addressed item, and read never approves or expires into a decision', () => {
  const { root, call } = harness()
  try {
    const spaces = [
      { id: 'space-a', name: 'A 空间', multiRepoMode: false, repo: { workspaceId: 'ws-a' } },
      { id: 'space-b', name: 'B 空间', multiRepoMode: false, repo: { workspaceId: 'ws-b' } },
    ]
    const intake = (spaceId, spaceName, repoKey, mainSessionId) => ({
      id: 'intake-' + spaceId, spaceId, spaceName, repoKey, number: 18,
      host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(),
      url: 'https://github.com/acme-org/' + repoKey.split('/').pop() + '/issues/18', title: '同号 ' + spaceId,
      issueState: 'OPEN', mainSessionId,
      takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: mainSessionId, model: null },
      startIntent: { requested: true, requestedAt: '2026-12-22T02:00:00.000Z', sessionId: mainSessionId, model: null },
      activity: [
        { type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: mainSessionId },
        { type: 'start-requested', at: '2026-12-22T02:00:00.000Z', sessionId: mainSessionId },
      ],
    })
    const intakes = [
      intake('space-a', 'A 空间', 'github.com/acme-org/service-alpha', 'manager-a'),
      intake('space-b', 'B 空间', 'github.com/acme-org/service-beta', 'manager-b'),
    ]
    const workspaces = [
      { id: 'ws-a', sessionIds: ['manager-a'] },
      { id: 'ws-b', sessionIds: ['manager-b'] },
    ]
    const decisions = createDecisionService({ stateDir: path.join(root, 'hive-state') })
    const ctx = {
      store: { listSpaces: () => spaces, getSpace: id => spaces.find(space => space.id === id) ?? null },
      registry: { list: () => workspaces },
      intakeStore: { listTakeovers: () => structuredClone(intakes) },
      executionStore: { list: () => [] },
      decisions,
    }
    const before = HiveRemoteService.prototype.inbox.call(ctx)
    const alpha = before.events.find(event => event.spaceId === 'space-a' && event.type === 'start-requested')
    const beta = before.events.find(event => event.spaceId === 'space-b' && event.type === 'start-requested')
    assert.ok(alpha && beta)
    assert.equal(alpha.issueKey, 'github.com/acme-org/service-alpha#18')
    assert.equal(beta.issueKey, 'github.com/acme-org/service-beta#18')
    assert.equal(alpha.manager.sessionId, 'manager-a')
    assert.equal(beta.manager.sessionId, 'manager-b')
    // 同名同号不同空间：决定只落在被点的那一项。
    HiveRemoteService.prototype.inboxDecide.call(ctx, alpha.id, { kind: 'agree' })
    const after = HiveRemoteService.prototype.inbox.call(ctx)
    assert.equal(after.events.find(event => event.id === alpha.id).decision.kind, 'agree')
    assert.equal(after.events.find(event => event.id === beta.id).decision, null)
    // 已读只写阅读标记：不批准，也没有任何超时把它变成决定。
    const read = HiveRemoteService.prototype.inboxMarkRead.call(ctx, beta.id)
    assert.equal(read.approved, false)
    assert.equal(decisions.decisionFor(beta.id), null)
    assert.equal(decisions.readFor(beta.id).id, beta.id)
    assert.equal(after.decisionSummary.pending >= 1, true)
    assert.throws(() => HiveRemoteService.prototype.inboxDecide.call(ctx, 'missing-event', { kind: 'agree' }), /没有该事项/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Remote 绑定初始化开关默认关闭、持久化、校验布尔值，真实绑定只调用一次且重复绑定不重复初始化', async t => {
  const { root, store, ctx, call } = harness()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { space } = await call('createSpace', 'Switch Space', false)
  assert.equal(space.repoDescriptionInitOnBind, false)
  await assert.rejects(call('setRepoDescriptionInitOnBind', space.id, 'yes'), /布尔/)
  assert.equal(openHiveStore(path.join(root, 'spaces.json')).getSpace(space.id).repoDescriptionInitOnBind, false)
  const enabled = await call('setRepoDescriptionInitOnBind', space.id, true)
  assert.equal(enabled.space.repoDescriptionInitOnBind, true)
  assert.equal(openHiveStore(path.join(root, 'spaces.json')).getSpace(space.id).repoDescriptionInitOnBind, true, '重开 store 仍保持显式开启')
  const invocations = []
  ctx.repoDescriptions = {
    async initializeRepositoryDescriptionOnBind(args) {
      invocations.push(structuredClone(args))
      return { ...args, status: 'pending', updated: false, delivered: true, created: true, trigger: 'binding' }
    },
  }
  const bound = await call('bindWorkspace', space.id, 'ws-1', 'origin/dev')
  assert.equal(bound.space.repo.workspaceId, 'ws-1')
  assert.equal(bound.initialization.updated, false, 'pending 投递保留未更新语义')
  assert.deepEqual(invocations, [{ spaceId: space.id, workspaceId: 'ws-1', repository: 'ws-1' }], '仅绑定成功后按持久开关发起一次目标仓初始化')
  await assert.rejects(call('bindWorkspace', space.id, 'ws-1', 'origin/dev'), /单仓空间不允许重复绑定/)
  assert.equal(invocations.length, 1, '重复绑定失败时不再次唤醒')
  const disabled = await call('setRepoDescriptionInitOnBind', space.id, false)
  assert.equal(disabled.space.repoDescriptionInitOnBind, false)
  assert.equal(openHiveStore(path.join(root, 'spaces.json')).getSpace(space.id).repoDescriptionInitOnBind, false)
})

test('Remote 绑定初始化集成意外失败时绑定仍已持久化，响应明确未更新并保留原因', async t => {
  const { root, store, ctx, call } = harness()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { space } = await call('createSpace', 'Fail Space', false)
  await call('setRepoDescriptionInitOnBind', space.id, true)
  ctx.repoDescriptions = { async initializeRepositoryDescriptionOnBind() { throw new Error('初始化接线暂时不可用') } }
  const bound = await call('bindWorkspace', space.id, 'ws-1', 'origin/dev', '仍成功')
  assert.equal(bound.space.repo.displayName, '仍成功')
  assert.equal(bound.repository.workspaceId, 'ws-1')
  assert.equal(bound.initialization.status, 'failed')
  assert.equal(bound.initialization.updated, false)
  assert.match(bound.initialization.reason, /接线暂时不可用/)
  assert.equal(openHiveStore(path.join(root, 'spaces.json')).getSpace(space.id).repo.displayName, '仍成功')
  assert.equal(store.getSpace(space.id).repoDescriptionInitOnBind, true)
})

test('actionAuthorization exposes a read-only, revisioned policy and override-chain view without mutating user settings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-auth-view-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const startAuthorizationStore = openStartAuthorizationStore({ filePath: path.join(root, 'start-authorization.json') })
  const ctx = { startAuthorizationStore }
  const repo = 'github.com/acme-org/service-alpha'
  const issue = `${repo}#18`
  const space = 'space-a'
  startAuthorizationStore.setMode({ scope: 'repo', id: repo }, 'full', { action: 'start' })
  startAuthorizationStore.setMode({ scope: 'repo', id: repo }, 'model')
  startAuthorizationStore.setForbidden({ scope: 'repo', id: repo }, true, { action: 'start' })
  startAuthorizationStore.addAllow({ scope: 'space', id: space }, issue, { action: 'start' })
  startAuthorizationStore.setMode({ scope: 'repo', id: 'github.com/acme-org/service-beta' }, 'full')
  const fileBefore = fs.readFileSync(startAuthorizationStore.filePath, 'utf8')
  const revision = startAuthorizationStore.revision()
  const snapshot = HiveRemoteService.prototype.actionAuthorization.call(ctx, { action: 'start', spaceId: space, repoKey: repo, issueKey: issue })
  assert.equal(snapshot.readOnly, true)
  assert.equal(snapshot.revision, revision)
  assert.deepEqual(snapshot.actions, ['discover', 'takeover', 'start', 'merge', 'publish', 'deploy', 'cleanup'])
  assert.deepEqual(snapshot.policy, startAuthorizationStore.policy())
  assert.deepEqual(snapshot.target, { action: 'start', spaceId: space, repoKey: repo, issueKey: issue })
  assert.equal(snapshot.resolved.forbidden, true)
  assert.equal(snapshot.resolved.forbiddenSource, 'repo')
  assert.equal(snapshot.resolved.forbiddenSourceRule, 'repo:action')
  assert.equal(snapshot.resolved.mode, 'full')
  assert.equal(snapshot.resolved.modeSourceRule, 'repo:action')
  const forbiddenIndex = snapshot.chain.findIndex(item => item.status === 'forbidden')
  assert.equal(forbiddenIndex >= 0, true)
  assert.equal(snapshot.chain.slice(forbiddenIndex + 1).every(item => item.status === 'skipped'), true, 'layers after the effective prohibition do not claim authority')
  assert.deepEqual(snapshot.chain.find(item => item.rule === 'repo:default').value.mode, 'model')
  // Viewing policy never edits it, and unrelated repository settings stay unchanged.
  assert.equal(fs.readFileSync(startAuthorizationStore.filePath, 'utf8'), fileBefore)
  const other = HiveRemoteService.prototype.actionAuthorization.call(ctx, { action: 'start', spaceId: 'space-b', repoKey: 'github.com/acme-org/service-beta', issueKey: 'github.com/acme-org/service-beta#18' })
  assert.equal(other.resolved.forbidden, false)
  assert.equal(other.resolved.mode, 'full')
  assert.equal(other.resolved.modeSourceRule, 'repo:default')
  assert.equal(other.resolved.allowlist.includes(issue), false)
  assert.equal(other.resolved.forbiddenSourceRule, null)
  assert.equal(other.revision, revision)
})

test('actionAuthorization validates lookup queries and fails closed when no user policy store exists', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-auth-view-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const startAuthorizationStore = openStartAuthorizationStore({ filePath: path.join(root, 'start-authorization.json') })
  const ctx = { startAuthorizationStore }
  assert.throws(() => HiveRemoteService.prototype.actionAuthorization.call(ctx, {}), error => error.code === 'START_POLICY_TARGET_INVALID')
  assert.throws(() => HiveRemoteService.prototype.actionAuthorization.call(ctx, { action: 'unknown', repoKey: 'github.com/acme-org/service-alpha' }), error => error.code === 'START_POLICY_ACTION_INVALID')
  assert.throws(() => HiveRemoteService.prototype.actionAuthorization.call(ctx, { action: 'start', repoKey: 'bad' }), error => error.code === 'START_POLICY_SCOPE_INVALID')
  assert.throws(() => HiveRemoteService.prototype.actionAuthorization.call(ctx, { action: 'start', spaceId: '', repoKey: 'github.com/acme-org/service-alpha' }), error => error.code === 'START_POLICY_SCOPE_INVALID')
  assert.throws(() => HiveRemoteService.prototype.actionAuthorization.call({}, { action: 'start', repoKey: 'github.com/acme-org/service-alpha' }), error => error.code === 'START_POLICY_STORE_UNAVAILABLE')
})

test('自动化页 eventDeliveries 在清扫间隙也按 30 天保留期过滤，与收件箱投影一致', () => {
  const now = Date.now()
  const oldAt = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString()
  const freshAt = new Date(now - 5_000).toISOString()
  const rows = [
    { id: 'event:old', ruleId: 'r1', ruleType: 'event', kind: 'event', title: '过期事件通知', message: '旧', eventId: 'k/comment/1', eventKind: 'comment', issueKey: 'github.com/acme/example#1', scheduledAt: oldAt, eventAt: oldAt, triggeredAt: oldAt, deliveredAt: oldAt, status: 'delivered', spaceId: null, noticeStatus: 'not-requested' },
    { id: 'event:fresh', ruleId: 'r1', ruleType: 'event', kind: 'event', title: '新鲜事件通知', message: '新', eventId: 'k/comment/2', eventKind: 'comment', issueKey: 'github.com/acme/example#1', scheduledAt: freshAt, eventAt: freshAt, triggeredAt: freshAt, deliveredAt: freshAt, status: 'delivered', spaceId: null, noticeStatus: 'not-requested' },
  ]
  const ctx = {
    reminders: {
      listRules: () => [],
      ruleDeliveries: () => [],
      ruleSummary: () => ({ rules: 0, active: 0, delivered: 0, noticePending: 0, noticeUnavailable: 0 }),
    },
    eventNotifications: {
      listRules: () => [],
      deliveries: () => structuredClone(rows),
      summary: () => ({ rules: 1, active: 1, deliveries: 2, delivered: 2, noticePending: 0, noticeUnavailable: 0 }),
    },
    store: { listSpaces: () => [] },
    intakeStore: { listTakeovers: () => [] },
    registry: { list: () => [] },
  }
  const snap = HiveRemoteService.prototype.reminderRules.call(ctx)
  assert.deepEqual(snap.eventDeliveries.map(row => row.id), ['event:fresh'], 'expired event deliveries are hidden even before physical prune')
  assert.equal(snap.eventDeliveries[0].title, '新鲜事件通知')
})

test('自动化页事件视图暴露固定会话候选、归档标记与唤醒回执/工作回合字段，旧规则默认普通通知', () => {
  const spaces = [{ id: 's1', name: 'Alpha', multiRepoMode: false, repo: { workspaceId: 'ws1' } }]
  const wakeRow = {
    id: 'event:e2@g/l/comment/2', ruleId: 'e2', ruleType: 'event', kind: 'event', deliveryMode: 'wake',
    title: '唤醒规则', message: '通知', eventId: 'g/l/comment/2', eventKind: 'comment', issueKey: 'github.com/acme/example#1',
    eventSummary: '新评论', eventAt: '2026-12-25T10:01:00.000Z', scheduledAt: '2026-12-25T10:01:00.000Z', triggeredAt: '2026-12-25T10:01:00.000Z',
    deliveredAt: '2026-12-25T10:01:00.000Z', status: 'delivered', spaceId: 's1', sessionId: 'fixed-a', targetSessionId: 'fixed-a',
    prompt: '只读核对新评论', noticeStatus: 'accepted', noticeDeliveredAt: '2026-12-25T10:01:01.000Z', noticeError: null, noticeErrorCode: null,
    noticeDeliveredNote: 'observed', workStatus: 'completed', workStartedAt: '2026-12-25T10:01:02.000Z', workCompletedAt: '2026-12-25T10:01:05.000Z',
    workCheckedAt: '2026-12-25T10:01:06.000Z', workTurn: 1, workStartSeq: 3, workEndSeq: 7, workEndKind: 'completed', workError: null,
  }
  const ctx = {
    reminders: { listRules: () => [], ruleDeliveries: () => [], ruleSummary: () => null },
    eventNotifications: {
      listRules: () => [
        { id: 'e1', title: '旧规则', message: '', eventTypes: ['comment'], issueKey: null, spaceId: 's1', enabled: true },
        { id: 'e2', title: '唤醒规则', message: '通知', eventTypes: ['comment'], issueKey: null, spaceId: 's1', enabled: true, deliveryMode: 'wake', targetSessionId: 'fixed-a', prompt: '只读核对新评论' },
      ],
      deliveries: () => [wakeRow],
      summary: () => ({ rules: 2, active: 2, deliveries: 1, delivered: 1, noticePending: 0, noticeUnavailable: 0, wakeAccepted: 1, workPending: 0, workCompleted: 1, workFailed: 0 }),
    },
    store: { listSpaces: () => spaces, getSpace: id => spaces.find(space => space.id === id) ?? null },
    intakeStore: { listTakeovers: () => [] },
    registry: {
      list: () => [{ id: 'ws1', title: 'Alpha WS', sessionIds: ['fixed-a', 'fixed-archived'] }, { id: 'ws-other', title: 'Other', sessionIds: ['other'] }],
      archivedSessionIds: ['fixed-archived'],
    },
  }
  const snap = HiveRemoteService.prototype.reminderRules.call(ctx)
  assert.equal(snap.eventPromptMax, 4000)
  assert.deepEqual(snap.eventSessions, [
    { sessionId: 'fixed-a', workspaceId: 'ws1', workspaceTitle: 'Alpha WS', archived: false, spaceIds: ['s1'] },
    { sessionId: 'fixed-archived', workspaceId: 'ws1', workspaceTitle: 'Alpha WS', archived: true, spaceIds: ['s1'] },
    { sessionId: 'other', workspaceId: 'ws-other', workspaceTitle: 'Other', archived: false, spaceIds: [] },
  ])
  assert.equal(snap.eventRules[0].deliveryMode, 'notice')
  assert.equal(snap.eventRules[0].prompt, null)
  assert.equal(snap.eventRules[1].deliveryMode, 'wake')
  assert.equal(snap.eventRules[1].targetSessionId, 'fixed-a')
  assert.equal(snap.eventDeliveries[0].deliveryMode, 'wake')
  assert.equal(snap.eventDeliveries[0].targetSessionId, 'fixed-a')
  assert.equal(snap.eventDeliveries[0].prompt, '只读核对新评论')
  assert.deepEqual(snap.eventDeliveries[0].notice, { status: 'accepted', deliveredAt: '2026-12-25T10:01:01.000Z', error: null, errorCode: null, note: 'observed' })
  assert.deepEqual(snap.eventDeliveries[0].work, {
    status: 'completed', startedAt: '2026-12-25T10:01:02.000Z', completedAt: '2026-12-25T10:01:05.000Z', checkedAt: '2026-12-25T10:01:06.000Z',
    turn: 1, endSeq: 7, endKind: 'completed', error: null,
  })
})

test('diagnostics messageFlow is a bare-parameter Remote invocable through real Gateway invoke and never writes ledgers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-msgflow-gw-'))
  try {
    const stateDir = path.join(root, 'state')
    fs.mkdirSync(stateDir)
    const noticePath = path.join(stateDir, 'consults.json')
    fs.writeFileSync(noticePath, JSON.stringify({ version: 1, notices: { n1: { noticeId: 'n1', sessionId: 'owner-b', text: '仅入箱', createdAt: '2026-12-25T00:00:00.000Z' } } }))
    const beforeBytes = fs.readFileSync(noticePath, 'utf8')
    const beforeMtime = fs.statSync(noticePath).mtimeMs
    const spaces = [
      { id: 'space-a', name: 'A空间', repo: { workspaceId: 'ws-a', workspacePath: '/tmp/ws-a', owner: { sessionId: 'owner-a' } } },
      { id: 'space-b', name: 'B空间', repo: { workspaceId: 'ws-b', workspacePath: '/tmp/ws-b', owner: { sessionId: 'owner-b' } } },
    ]
    const workspaces = [{ id: 'ws-a', path: '/tmp/ws-a', sessionIds: ['viewer-a', 'owner-a'] }, { id: 'ws-b', path: '/tmp/ws-b', sessionIds: ['viewer-b', 'owner-b'] }]
    let statusReads = 0
    const reminders = { ledger: () => new Map([
      ['r-ok', { id: 'r-ok', spaceId: 'space-a', status: 'delivered', sessionId: 'viewer-a' }],
      ['r-bad', { id: 'r-bad', spaceId: 'space-a', status: 'unavailable', error: '目标会话已消失', sessionId: 'viewer-a' }],
      ['r-pend', { id: 'r-pend', spaceId: 'space-a', status: 'pending', sessionId: 'viewer-a' }],
      ['r-other', { id: 'r-other', spaceId: 'space-b', status: 'unavailable', error: 'B空间私密原因', sessionId: 'owner-b' }],
    ]) }
    const consult = { getStatus: spaceId => { statusReads += 1; return { consults: [], replies: [], spaceId } } }
    const exchange = { getStatus: spaceId => { statusReads += 1; return { exchanges: [], escalations: [], spaceId } } }
    const service = Object.assign(Object.create(HiveDiagnosticsService.prototype), {
      store: { listSpaces: () => spaces }, executionStore: { list: () => [] },
      worktreeStore: { list: () => [] }, workspaceRegistry: { list: () => workspaces },
      reviewStore: { list: () => [] }, conflictStore: { list: () => [] },
      stateDir, reminders, consult, exchange,
    })
    service.typertRemote = bindTypertRemote(service, 'hiveDiagnostics', { namespace: 'hive' })
    const fakeContext = {
      typert: { local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] } },
      reflect: { props: { hiveDiagnostics: { type: 'service' } } },
      get: key => key === 'hiveDiagnostics' ? service : undefined,
      extend: () => ({ get: () => service }),
    }
    const gateway = Object.assign(Object.create(TypertGatewayService.prototype), { ctx: fakeContext })
    const call = (viewerSessionId, extra = {}) => gateway.invoke({
      namespace: 'hive', method: 'messageFlow', args: { viewerSessionId, ...extra },
      peer: { principal: { kind: 'owner' }, signal: new AbortController().signal },
    })

    const viewA = await call('viewer-a')
    assert.equal(viewA.viewerResolved, true)
    assert.deepEqual(viewA.scope.spaces.map(item => item.id), ['space-a'])
    const statuses = new Set(viewA.messages.map(item => item.status))
    assert.deepEqual([...statuses].sort(), ['delivered', 'undelivered', 'unknown'])
    assert.ok(viewA.messages.every(item => item.businessOutcome === 'not-evaluated'))
    assert.equal(JSON.stringify(viewA).includes('B空间私密原因'), false)
    assert.equal(JSON.stringify(viewA).includes('viewer-a'), false)

    const readsBeforeGuessed = statusReads
    const guessed = await call('guessed-session')
    assert.equal(guessed.viewerResolved, false)
    assert.deepEqual(guessed.messages, [])
    assert.equal(statusReads, readsBeforeGuessed)
    await assert.rejects(call('viewer-a', { unexpected: true }), error => error?.code === 'gateway/arguments-invalid')
    assert.equal(fs.readFileSync(noticePath, 'utf8'), beforeBytes)
    assert.equal(fs.statSync(noticePath).mtimeMs, beforeMtime)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
