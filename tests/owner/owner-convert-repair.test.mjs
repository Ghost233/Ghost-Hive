import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover, executeOwnerConvert } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { parseOwnerConvertCommand } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function makeWorktree(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-repair-git-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n')
  git(dir, 'add', 'base.txt')
  git(dir, 'commit', '-qm', 'base')
  return { dir, base: git(dir, 'rev-parse', 'HEAD') }
}

function agentWith(sessionId, text, { cwd } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return { session: { id: sessionId, header: { id: sessionId, cwd }, readEvents: async () => events }, model: { current: () => ({ provider: 'hive-mock', model: 'mock' }) } }
}

function issueOf(ref, overrides = {}) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, title: 't-' + ref.number, body: '验收。', bodyExcerpt: '验收。', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: [], url: ref.url, author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-25T12:00:00Z',
    parent: null, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [], ...overrides,
  }
}

function repoBinding({ owner, name, workspaceId, workspacePath, sessionId, isCoordination = false }) {
  return {
    workspaceId, workspacePath, repoName: name, displayName: owner + '/' + name,
    remote: { name: 'origin', url: `https://github.com/${owner}/${name}.git`, host: 'github.com', owner, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-' + name, role: 'repo-owner', displayName: 'Owner ' + name, sessionId: isCoordination ? 'session-main-coord' : sessionId },
  }
}

function registryOf(entries) {
  const map = new Map(entries.map(([id, p, sessions]) => [id, { id, path: p, directory: p, sessionIds: sessions }]))
  return { get: id => map.get(id), list: () => [...map.values()] }
}

test('修复1: 多仓协作空间主管在协调工作区可转换业务仓工单；冲突声明与越权 cwd 拒绝', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-hr-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const wtC = makeWorktree(t).dir
  const wtB = makeWorktree(t).dir
  const coordinationRepo = repoBinding({ owner: 'acme', name: 'coord', workspaceId: 'ws-c', workspacePath: wtC, sessionId: 'session-manager-home', isCoordination: true })
  const biz = repoBinding({ owner: 'acme', name: 'alpha', workspaceId: 'ws-b', workspacePath: wtB, sessionId: 'session-owner-alpha' })
  const space = { id: 'sp-hr', name: 'HR', lifecycle: 'active', multiRepoMode: true, coordinationRepo, businessRepos: [biz] }
  const store = openIntakeStore(path.join(tmp, 'intake.json'))
  const ref = parseIssueReference('acme/alpha#20')
  store.takeOver({ space, ref, issue: issueOf(ref), sessionId: 'session-owner-alpha', startRequested: true, claimMainSession: false })
  space.managerSessionId = 'session-manager-home'
  const reg = registryOf([['ws-c', wtC, ['session-manager-home']], ['ws-b', wtB, ['session-owner-alpha']]])

  const ok = await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: reg, intakeStore: store,
    agent: agentWith('session-manager-home', '将 acme/alpha#20 转为汇总单', { cwd: wtC }), reference: 'acme/alpha#20',
  })
  assert.equal(ok.targetKind, 'summary', 'space manager in coordination workspace converts business ticket')

  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [space], workspaceRegistry: reg, intakeStore: store,
      agent: agentWith('session-manager-home', '将 acme/alpha#20 转回执行单', { cwd: wtB }), reference: 'acme/alpha#20',
    }),
    err => err.code === 'WORKSPACE_MISMATCH',
  )

  // Multi-declared mainSessionId conflict must be rejected for main-caller identity.
  const ref21 = parseIssueReference('acme/alpha#21')
  store.takeOver({ space, ref: ref21, issue: issueOf(ref21), sessionId: 'session-main-other', startRequested: true, claimMainSession: true })
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [space], workspaceRegistry: reg, intakeStore: store,
      agent: agentWith('session-manager-home', '将 acme/alpha#20 转回执行单', { cwd: wtC }), reference: 'acme/alpha#20',
    }),
    err => err.code === 'OWNER_CONVERT_MAIN_SESSION_CONFLICT',
  )
})

test('修复2: 原生拆单升级汇总根单（role=root, summary=true, startIntent.requested=true）全部子单取消后可转回执行单并保留开工授权', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-native-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const wtDir = makeWorktree(t).dir
  const repo = repoBinding({ owner: 'acme', name: 'service-alpha', workspaceId: 'ws-a', workspacePath: wtDir, sessionId: 'session-owner-100' })
  const space = { id: 'sp-n', name: 'Native', lifecycle: 'active', repo }
  const store = openIntakeStore(path.join(tmp, 'intake.json'))
  const ref = parseIssueReference('acme/service-alpha#100')
  store.takeOver({ space, ref, issue: issueOf(ref), sessionId: 'session-owner-100', startRequested: true })
  store.refreshPlan({ ref, sessionId: 'session-owner-100', plan: { version: 1, items: [{ key: ref.key, repoKey: ref.repoKey, number: 100, title: 'root', included: true, state: 'OPEN', summary: true, role: 'root', executableScope: 'summary', authorization: { startRequested: true }, readiness: { readyToStart: true }, queue: { ready: true } }, ...[101, 102].map(num => ({ key: 'github.com/acme/service-alpha#' + num, repoKey: ref.repoKey, number: num, parentKey: ref.key, title: 'child-' + num, included: true, state: 'OPEN' }))] } })
  for (const num of [101, 102]) {
    const cr = parseIssueReference(`acme/service-alpha#${num}`)
    store.takeOver({ space, ref: cr, issue: issueOf(cr), sessionId: 'session-owner-100', startRequested: true, parentKey: ref.key, directParentKey: ref.key, role: 'child', claimMainSession: false })
    store.adjustScope({ space, rootRef: ref, changes: [{ action: 'cancel', ref: cr }], sessionId: 'session-owner-100' })
  }
  assert.equal(store.getTakeover(ref).role, 'root')
  assert.equal(store.getTakeover(ref).startIntent.requested, true)

  let checks = 0
  await assert.rejects(executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store,
    agent: agentWith('session-owner-100', '请将 acme/service-alpha#100 转回执行单', { cwd: wtDir }), reference: 'acme/service-alpha#100',
    canAct: () => ++checks === 1,
    readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 0, subIssues: [] }),
  }), { code: 'OWNER_CONVERT_LIFECYCLE_INACTIVE' })
  assert.equal(store.getTakeover(ref).plan.items[0].summary, true)
  const back = await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store,
    agent: agentWith('session-owner-100', '请将 acme/service-alpha#100 转回执行单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
    readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 2, subIssues: [{ number: 101, repoKey: ref.repoKey, key: ref.repoKey + '#101', state: 'CLOSED' }, { number: 102, repoKey: ref.repoKey, key: ref.repoKey + '#102', state: 'CLOSED' }] }),
  })
  assert.equal(back.targetKind, 'execution')
  assert.notEqual(back.record.role, 'summary')
  assert.equal(back.record.startIntent.requested, true, 'original startIntent preserved for native summary root')
  assert.equal(back.redispatch.inReadyQueue, true, 'restored ticket is ready in ready queue')
})

test('修复3: 跨仓同号子单按完整 key 匹配；GitHub 子单截断时拒绝转回', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-subs-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const wtDir = makeWorktree(t).dir
  const repo = repoBinding({ owner: 'acme', name: 'alpha', workspaceId: 'ws-a', workspacePath: wtDir, sessionId: 'session-owner-alpha' })
  const space = { id: 'sp-sub', name: 'Subs', lifecycle: 'active', repo }
  const store = openIntakeStore(path.join(tmp, 'intake.json'))
  const ref = parseIssueReference('acme/alpha#1')
  store.takeOver({ space, ref, issue: issueOf(ref), sessionId: 'session-owner-alpha', startRequested: true })
  const cancelledBeta = parseIssueReference('acme/beta#12')
  store.refreshPlan({ ref, sessionId: 'session-owner-alpha', plan: { version: 1, items: [{ key: ref.key, repoKey: ref.repoKey, number: 1, title: 'root', included: true }, { key: cancelledBeta.key, repoKey: cancelledBeta.repoKey, number: 12, parentKey: ref.key, title: 'beta12', included: true }] } })
  store.takeOver({ space, ref: cancelledBeta, issue: issueOf(cancelledBeta), sessionId: 'session-owner-beta', startRequested: true, parentKey: ref.key, directParentKey: ref.key, role: 'child', claimMainSession: false })
  store.adjustScope({ space, rootRef: ref, changes: [{ action: 'cancel', ref: cancelledBeta }], sessionId: 'session-owner-alpha' })
  await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-alpha']]]), intakeStore: store,
    agent: agentWith('session-owner-alpha', '把 acme/alpha#1 转为汇总单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
  })

  // Case A: alpha#12 still OPEN on GitHub (only beta#12 cancelled locally). Must NOT treat alpha#12 as cancelled.
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-alpha']]]), intakeStore: store,
      agent: agentWith('session-owner-alpha', '把 acme/alpha#1 转回执行单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
      readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 1, subIssues: [{ number: 12, repoKey: 'github.com/acme/alpha', key: 'github.com/acme/alpha#12', state: 'OPEN' }] }),
    }),
    err => err.code === 'OWNER_CONVERT_CHILDREN_NOT_CANCELLED',
  )

  // Case B: subIssuesTruncated === true or total > returned length -> OWNER_CONVERT_GITHUB_UNVERIFIED.
  for (const gh of [
    { state: 'OPEN', subIssuesTruncated: true, subIssuesTotal: 30, subIssues: [{ number: 12, repoKey: 'github.com/acme/beta', key: 'github.com/acme/beta#12', state: 'CLOSED' }] },
    { state: 'OPEN', subIssuesTotal: 2, subIssues: [{ number: 12, repoKey: 'github.com/acme/beta', key: 'github.com/acme/beta#12', state: 'CLOSED' }] },
  ]) {
    await assert.rejects(
      () => executeOwnerConvert({
        listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-alpha']]]), intakeStore: store,
        agent: agentWith('session-owner-alpha', '把 acme/alpha#1 转回执行单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
        readIssue: async () => gh,
      }),
      err => err.code === 'OWNER_CONVERT_GITHUB_UNVERIFIED',
    )
  }
  assert.equal(store.getTakeover(ref).role, 'summary', 'failed closed leaves summary untouched')
})

test('修复4: parseOwnerConvertCommand 严格锚定 host/owner/repo#N，拒绝异域 host 伪装', () => {
  const ref = parseIssueReference('acme/alpha#20')
  assert.notEqual(parseOwnerConvertCommand('把 evil.com/acme/alpha#20 转为汇总单', ref).kind, 'convert')
  assert.notEqual(parseOwnerConvertCommand('把 https://evil.com/acme/alpha/issues/20 转为汇总单', ref).kind, 'convert')
  assert.notEqual(parseOwnerConvertCommand('把 notgithub.com.evil.com/acme/alpha#20 转为汇总单', ref).kind, 'convert')
  assert.equal(parseOwnerConvertCommand('把 acme/alpha#20 转为汇总单', ref).kind, 'convert')
  assert.equal(parseOwnerConvertCommand('把 github.com/acme/alpha#20 转为汇总单', ref).kind, 'convert')
  assert.equal(parseOwnerConvertCommand('把 https://github.com/acme/alpha/issues/20 转为汇总单', ref).kind, 'convert')
})

test('修复5: hive_owner_convert 使用 svc(workspaceRegistry) 且 lifecycle.canAct()=false 时零写入拒绝', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-lc-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const wtDir = path.join(stateDir, 'repo')
  fs.mkdirSync(wtDir, { recursive: true })
  git(wtDir, 'init', '-b', 'dev')
  git(wtDir, 'config', 'user.email', 't@example.com')
  git(wtDir, 'config', 'user.name', 'Tester')
  fs.writeFileSync(path.join(wtDir, 'a.txt'), 'base\n')
  git(wtDir, 'add', '.')
  git(wtDir, 'commit', '-m', 'base')

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: wtDir, title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] }
  const registry = { get: id => id === 'ws-alpha' ? { ...workspace } : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: { remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, repoName: 'service-alpha', gitRoot: wtDir },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  const space = hiveStore.getSpace(created.id)
  const ref = parseIssueReference('acme-org/service-alpha#60')
  const issue = issueOf(ref)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  await executeTakeover({ listSpaces: () => [space], workspaceRegistry: registry, intakeStore, agent: agentWith('session-main-1', '接管 acme-org/service-alpha#60 并开工', { cwd: wtDir }), reference: 'acme-org/service-alpha#60', readIssue: async () => issue })

  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: d => captured.push(d) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: registry, sessionController: { state: async () => ({ running: false, queue: [] }) },
    sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  // Note: ctx.workspaceRegistry intentionally undefined so only svc('workspaceRegistry') resolves registry.
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, inject: (deps, cb) => { if (Array.isArray(deps) && deps.includes('subagents')) return; cb(ctx) } }
  apply(ctx, { stateDir })
  await resumeManagement(captured.find(d => d.name === 'hive_lifecycle'), 'session-main-1', wtDir)
  const tool = captured.find(d => d.name === 'hive_owner_convert')
  assert.ok(tool)

  const converted = await tool.execute({ reference: 'acme-org/service-alpha#60' }, { agent: agentWith('session-owner-1', '把 acme-org/service-alpha#60 转为汇总单', { cwd: wtDir }) })
  assert.equal(converted.targetKind, 'summary', 'tool resolves workspaceRegistry via svc()')

  const gate = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
  gate.beginDisable({ reason: 'repair-test', inFlight: [] })
  assert.equal(openLifecycleGate(path.join(stateDir, 'lifecycle.json')).canAct(), false)
  const before = fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')
  await assert.rejects(
    () => tool.execute({ reference: 'acme-org/service-alpha#60' }, { agent: agentWith('session-owner-1', '把 acme-org/service-alpha#60 转回执行单', { cwd: wtDir }) }),
    err => err?.code === 'OWNER_CONVERT_LIFECYCLE_INACTIVE',
  )
  assert.equal(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'), before, 'zero intake writes while lifecycle disabled')
})

test('修复6: 已取消子单原生 session 未停稳时拒绝转回执行单', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-cs-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const wtDir = makeWorktree(t).dir
  const repo = repoBinding({ owner: 'acme', name: 'service-alpha', workspaceId: 'ws-a', workspacePath: wtDir, sessionId: 'session-owner-100' })
  const space = { id: 'sp-cs', name: 'CS', lifecycle: 'active', repo }
  const store = openIntakeStore(path.join(tmp, 'intake.json'))
  const executionStore = openExecutionStore(path.join(tmp, 'executions.json'))
  const ref = parseIssueReference('acme/service-alpha#100')
  store.takeOver({ space, ref, issue: issueOf(ref), sessionId: 'session-owner-100', startRequested: true })
  const cr = parseIssueReference('acme/service-alpha#101')
  store.refreshPlan({ ref, sessionId: 'session-owner-100', plan: { version: 1, items: [{ key: ref.key, repoKey: ref.repoKey, number: 100, title: 'root', included: true }, { key: cr.key, repoKey: cr.repoKey, number: 101, parentKey: ref.key, title: 'child101', included: true }] } })
  store.takeOver({ space, ref: cr, issue: issueOf(cr), sessionId: 'session-owner-100', startRequested: true, parentKey: ref.key, directParentKey: ref.key, role: 'child', claimMainSession: false })
  const childIntake = store.getTakeover(cr)
  const acq = executionStore.acquireSeat({ space, intake: childIntake, slot: { slotId: 'slot-c101', status: 'granted', spaceId: space.id, issueKey: cr.key, resources: [] } })
  executionStore.releaseSeat(acq.record.id, { reason: 'child-settled' })
  executionStore.update(acq.record.id, next => { next.originalSessionId = 'child-session-101'; next.sessionId = 'child-session-101'; next.sessions = [{ sessionId: 'child-session-101', replaces: null, reason: 'initial' }]; next.status = 'settled' })
  store.adjustScope({ space, rootRef: ref, changes: [{ action: 'cancel', ref: cr }], sessionId: 'session-owner-100' })
  await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
    agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转为汇总单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
  })

  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
      sessionController: { state: async ({ sessionId }) => sessionId === 'child-session-101' ? { running: true, queue: ['pending-task'] } : { running: false, queue: [] } },
      agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转回执行单', { cwd: wtDir }), reference: `${ref.owner}/${ref.repo}#${ref.number}`,
      readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 1, subIssues: [{ number: 101, repoKey: cr.repoKey, key: cr.key, state: 'CLOSED' }] }),
    }),
    err => err.code === 'OWNER_CONVERT_CHILDREN_NOT_SETTLED',
  )
  assert.equal(store.getTakeover(ref).role, 'summary', 'child native session running blocks reverse conversion with zero writes')
})

async function setupCancelledChildFixture(t, prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const wtDir = makeWorktree(t).dir
  const repo = repoBinding({ owner: 'acme', name: 'service-alpha', workspaceId: 'ws-a', workspacePath: wtDir, sessionId: 'session-owner-100' })
  const space = { id: 'sp-' + prefix.replace(/[^a-z0-9]/g, ''), name: 'R2', lifecycle: 'active', repo }
  const store = openIntakeStore(path.join(tmp, 'intake.json'))
  const executionStore = openExecutionStore(path.join(tmp, 'executions.json'))
  const ref = parseIssueReference('acme/service-alpha#100')
  const cr = parseIssueReference('acme/service-alpha#101')
  store.takeOver({ space, ref, issue: issueOf(ref), sessionId: 'session-owner-100', startRequested: true })
  store.refreshPlan({ ref, sessionId: 'session-owner-100', plan: { version: 1, items: [
    { key: ref.key, repoKey: ref.repoKey, number: 100, title: 'root', included: true },
    { key: cr.key, repoKey: cr.repoKey, number: 101, parentKey: ref.key, title: 'child101', included: true },
  ] } })
  store.takeOver({ space, ref: cr, issue: issueOf(cr), sessionId: 'session-owner-100', startRequested: true, parentKey: ref.key, directParentKey: ref.key, role: 'child', claimMainSession: false })
  return { tmp, wtDir, space, store, executionStore, ref, cr }
}

test('R2-1a: 未执行过的已取消子单不因当前主管/负责人元数据会话 running 被误拒', async t => {
  const fx = await setupCancelledChildFixture(t, 'hive-213-r2a-')
  const { wtDir, space, store, executionStore, ref, cr } = fx
  store.adjustScope({ space, rootRef: ref, changes: [{ action: 'cancel', ref: cr }], sessionId: 'session-owner-100' })
  assert.equal(executionStore.getByIssue(cr.repoKey, cr.number) ?? null, null, 'child never executed')
  await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
    agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转为汇总单', { cwd: wtDir }), reference: 'acme/service-alpha#100',
  })
  const restored = await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
    sessionController: { state: async () => ({ running: true, queue: [] }) },
    agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转回执行单', { cwd: wtDir }), reference: 'acme/service-alpha#100',
    readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 0, subIssues: [] }),
  })
  assert.equal(restored.targetKind, 'execution')
  assert.notEqual(store.getTakeover(ref).role, 'summary')
})

test('R2-1b: 已执行已取消子单核对真实执行会话及 sessions 谱系，历史会话仍在运行则拒绝', async t => {
  const fx = await setupCancelledChildFixture(t, 'hive-213-r2b-')
  const { wtDir, space, store, executionStore, ref, cr } = fx
  const childIntake = store.getTakeover(cr)
  const acq = executionStore.acquireSeat({ space, intake: childIntake, slot: { slotId: 'slot-c101', status: 'granted', spaceId: space.id, issueKey: cr.key, resources: [] } })
  executionStore.releaseSeat(acq.record.id, { reason: 'child-settled' })
  executionStore.update(acq.record.id, next => {
    next.originalSessionId = 'child-session-101-old'
    next.sessionId = 'child-session-101-new'
    next.sessions = [{ sessionId: 'child-session-101-old', replaces: null, reason: 'initial' }, { sessionId: 'child-session-101-new', replaces: 'child-session-101-old', reason: 'user-requested' }]
    next.status = 'settled'
  })
  store.adjustScope({ space, rootRef: ref, changes: [{ action: 'cancel', ref: cr }], sessionId: 'session-owner-100' })
  await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
    agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转为汇总单', { cwd: wtDir }), reference: 'acme/service-alpha#100',
  })
  const queried = []
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [space], workspaceRegistry: registryOf([['ws-a', wtDir, ['session-owner-100']]]), intakeStore: store, executionStore,
      sessionController: { state: async ({ sessionId }) => { queried.push(sessionId); return sessionId === 'child-session-101-old' ? { running: true, queue: [] } : { running: false, queue: [] } } },
      agent: agentWith('session-owner-100', '把 acme/service-alpha#100 转回执行单', { cwd: wtDir }), reference: 'acme/service-alpha#100',
      readIssue: async () => ({ state: 'OPEN', subIssuesTruncated: false, subIssuesTotal: 0, subIssues: [] }),
    }),
    err => err.code === 'OWNER_CONVERT_CHILDREN_NOT_SETTLED',
  )
  assert.ok(queried.includes('child-session-101-old'), 'lineage session must be checked; queried=' + JSON.stringify(queried))
  assert.equal(store.getTakeover(ref).role, 'summary')
})
