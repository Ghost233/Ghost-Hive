import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { createHiveCatalog } from '../../plugin/dsh-ghost-hive/lib/tool-catalog.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { executeOwnerArrange, renderOwnerArrangementResult } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-service.js'
import {
  findSameRepoActiveIssues,
  executeOwnerQueryRepoIssues,
  renderSameRepoActiveIssues,
} from '../../plugin/dsh-ghost-hive/lib/owner/repo-issues.js'
import { createUserModuleFixture, makeIssue } from '../fixtures/user-module-coordination.mjs'

test('owner sees login declared scope and uncommitted edits when reset-password joins under a different main issue, plus standalone issues', async t => {
  const f = createUserModuleFixture(t)
  const loginBody = 'PRIVATE_BODY_DO_NOT_LEAK_LOGIN 详细背景和隐私信息'
  // Main A: 登录 (#101)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录体系',
    children: [{ number: 101, title: '实现登录', body: loginBody }],
    sessionId: 'session-manager-a',
  })
  // Main B: 重置密码 (#201) + 绑定邮箱 (#202)
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：账号找回与安全',
    children: [
      { number: 201, title: '实现重置密码' },
      { number: 202, title: '实现绑定邮箱' },
    ],
    sessionId: 'session-manager-a',
  })
  // Standalone issue (#301) in the same repo
  f.takeoverStandalone({ number: 301, title: '独立单：登录态续期修复', body: 'PRIVATE_STANDALONE_BODY' })
  // Closed and cancelled issues must be excluded from active peers
  const closedEntry = makeIssue(f.repo, 401, '已关闭旧单')
  f.intakeStore.takeOver({
    space: f.space,
    ref: closedEntry.ref,
    issue: { ...closedEntry.issue, state: 'CLOSED', closedAt: '2026-12-24T00:00:00.000Z' },
    sessionId: 'session-manager-a',
    startRequested: false,
  })

  // Login has started on a real worktree with real uncommitted edits to shared session.js.
  const loginWt = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: {
      'src/auth/login.js': 'export function login() { return "wip" }\n',
      'src/auth/session.js': 'export function createSession(userId, role) { return { userId, role } }\n',
    },
  })
  f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: loginWt.wtPath,
    branch: 'hive/101-login',
    status: 'active',
  })
  f.savePlan({
    number: 101,
    planInput: {
      goal: '完成账号密码登录与共享会话签发',
      steps: [
        { id: 's1', status: 'in_progress', title: '调整登录与会话逻辑 · 范围：src/auth/login.js, src/auth/session.js · 暂不改：src/auth/bind-email.js', owner: 'login' },
      ],
      note: '登录开发进行中',
    },
  })

  // Record arrangement on Main A
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: `${f.repo.repoKey}#100`,
    rootTitle: '协调主单 A：登录体系',
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    managerSessionId: 'session-manager-a',
    tickets: [{ key: `${f.repo.repoKey}#101`, title: '实现登录', role: 'child' }],
    now: '2026-12-25T01:00:00.000Z',
  }))

  const intakesBefore = fs.readFileSync(path.join(f.stateDir, 'intakes.json'), 'utf8')
  const arrangementsBefore = fs.readFileSync(path.join(f.stateDir, 'owner-arrangements.json'), 'utf8')

  const result = await executeOwnerQueryRepoIssues({
    listSpaces: () => f.hiveStore.listSpaces(),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    arrangementStore: f.arrangementStore,
    executionStore: f.executionStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.ownerAgent(),
    reference: `${f.repo.owner}/${f.repo.repo}#201`,
  })

  assert.equal(result.repoKey, f.repo.repoKey)
  const keys = result.items.map(item => item.issueKey)
  assert.ok(keys.includes(`${f.repo.repoKey}#101`), 'must include login from main A')
  assert.ok(keys.includes(`${f.repo.repoKey}#202`), 'must include bind-email sibling')
  assert.ok(keys.includes(`${f.repo.repoKey}#301`), 'must include standalone issue')
  assert.ok(!keys.includes(`${f.repo.repoKey}#201`), 'must exclude queried self #201')
  assert.ok(!keys.includes(`${f.repo.repoKey}#100`), 'must exclude summary root #100')
  assert.ok(!keys.includes(`${f.repo.repoKey}#200`), 'must exclude summary root #200')
  assert.ok(!keys.includes(`${f.repo.repoKey}#401`), 'must exclude closed issue #401')

  const login = result.items.find(item => item.issueKey === `${f.repo.repoKey}#101`)
  assert.equal(login.ownership.kind, 'iteration-child')
  assert.equal(login.ownership.parentKey, `${f.repo.repoKey}#100`)
  assert.equal(login.goal, '完成账号密码登录与共享会话签发')
  assert.equal(login.scope.state, 'declared')
  assert.deepEqual(login.scope.declared, ['src/auth/login.js', 'src/auth/session.js'])
  assert.deepEqual(login.scope.doNotModify, ['src/auth/bind-email.js'])
  assert.equal(login.branch, 'hive/101-login')
  assert.equal(login.changes.readable, true)
  assert.equal(login.changes.dirty, true)
  const changedPaths = login.changes.uncommitted.map(entry => entry.path).sort()
  assert.deepEqual(changedPaths, ['src/auth/login.js', 'src/auth/session.js'])
  assert.equal(login.plan.state, 'verified')
  assert.equal(login.arrangement.rootKey, `${f.repo.repoKey}#100`)
  assert.equal(login.verification.exclusiveAssumed, false)
  assert.equal(login.verification.conflictAssumed, false)

  const standalone = result.items.find(item => item.issueKey === `${f.repo.repoKey}#301`)
  assert.equal(standalone.ownership.kind, 'standalone')
  assert.equal(standalone.ownership.parentKey, null)

  // Must not leak raw issue body excerpts or executor session internals.
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('PRIVATE_BODY_DO_NOT_LEAK_LOGIN'))
  assert.ok(!serialized.includes('PRIVATE_STANDALONE_BODY'))
  assert.ok(!serialized.includes('session-exec-login'))

  // Read-only guarantee: no store writes.
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'intakes.json'), 'utf8'), intakesBefore)
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'owner-arrangements.json'), 'utf8'), arrangementsBefore)

  const rendered = renderSameRepoActiveIssues(result)
  assert.match(rendered, /#101/)
  assert.match(rendered, /src\/auth\/session\.js/)
  assert.match(rendered, /hive\/101-login/)
  assert.match(rendered, /#301/)
})

test('missing plan and unreadable worktree report unknown and require verification without assuming exclusivity or no conflict', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [{ number: 101, title: '实现登录（缺少计划且工作树损坏）' }],
    sessionId: 'session-manager-a',
  })
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：重置密码',
    children: [{ number: 201, title: '实现重置密码（计划未写范围）' }],
    sessionId: 'session-manager-a',
  })

  // Login has a deleted/unreadable worktree and NO plan comment.
  const missingWtPath = path.join(f.worktreesDir, 'deleted-101')
  f.worktreeStore.register({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    path: missingWtPath,
    repoIdentity: f.repoIdentity,
    branch: 'hive/101-login',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  })
  f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: missingWtPath,
    branch: 'hive/101-login',
    status: 'active',
  })

  // Reset password has a verified plan that omits declared scope.
  f.savePlan({
    number: 201,
    planInput: {
      goal: '支持邮箱验证码重置密码',
      steps: [{ id: 's1', status: 'pending', title: '编写接口' }],
    },
  })

  const result = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    repoIdentity: f.repoIdentity,
    workspacePath: f.repoPath,
    intakeStore: f.intakeStore,
    arrangementStore: f.arrangementStore,
    executionStore: f.executionStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
  })

  const login = result.items.find(item => item.issueKey === `${f.repo.repoKey}#101`)
  assert.equal(login.plan.state, 'missing')
  assert.equal(login.scope.state, 'unknown')
  assert.equal(login.scope.declared, null)
  assert.equal(login.changes.readable, false)
  assert.equal(login.changes.state, 'unreadable')
  assert.equal(login.changes.uncommitted, null)
  assert.equal(login.changes.dirty, null)
  assert.equal(login.verification.status, 'unknown')
  assert.equal(login.verification.needsVerification, true)
  assert.equal(login.verification.exclusiveAssumed, false)
  assert.equal(login.verification.conflictAssumed, false)
  assert.ok(login.verification.reasons.some(r => /计划/.test(r)))
  assert.ok(login.verification.reasons.some(r => /工作树/.test(r)))

  const reset = result.items.find(item => item.issueKey === `${f.repo.repoKey}#201`)
  assert.equal(reset.plan.state, 'verified')
  assert.equal(reset.scope.state, 'unknown')
  assert.equal(reset.verification.status, 'unknown')
  assert.equal(reset.verification.needsVerification, true)
  assert.equal(reset.verification.exclusiveAssumed, false)
  assert.equal(reset.verification.conflictAssumed, false)

  assert.equal(result.summary.missingPlanCount, 1)
  assert.equal(result.summary.unreadableWorktreeCount, 1)
  assert.equal(result.summary.needsVerification, true)

  const rendered = renderSameRepoActiveIssues(result)
  assert.match(rendered, /未知/)
  assert.match(rendered, /核实/)
})

test('same physical repository is matched by canonical repoIdentity even when remote casing or key alias differs', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A',
    children: [{ number: 101, title: '登录（旧别名）' }],
    sessionId: 'session-manager-a',
  })
  const wt = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: { 'src/auth/session.js': 'export const changed = true\n' },
  })
  f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt.wtPath,
    branch: 'hive/101-login',
    status: 'active',
  })

  // Simulate an intake under a second space bound to the same local repo with workspace: alias.
  const space2 = f.hiveStore.createSpace({ name: 'UserServiceLocalAlias', multiRepoMode: false })
  const aliasRef = parseIssueReference('acme-org/user-service#501')
  f.intakeStore.takeOver({
    space: f.hiveStore.getSpace(space2.id),
    ref: { ...aliasRef, repoKey: 'workspace:ws-alias', key: 'workspace:ws-alias#501' },
    issue: makeIssue(f.repo, 501, '本地别名空间工单').issue,
    sessionId: 'session-manager-b',
    startRequested: true,
  })
  f.worktreeStore.register({
    spaceId: space2.id,
    repoKey: 'workspace:ws-alias',
    number: 501,
    path: path.join(f.worktreesDir, 'issue-501'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/501-alias',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  })

  const result = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    repoIdentity: f.repoIdentity,
    intakeStore: f.intakeStore,
    worktreeStore: f.worktreeStore,
    executionStore: f.executionStore,
  })
  const keys = result.items.map(item => item.issueKey)
  assert.ok(keys.includes(`${f.repo.repoKey}#101`))
  assert.ok(keys.includes('workspace:ws-alias#501'))
})

test('executeOwnerArrange attaches sameRepoActive when a new ticket enters or plan expands, and rejects strangers', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [{ number: 101, title: '实现登录' }],
    sessionId: 'session-manager-a',
  })
  const wt = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: { 'src/auth/session.js': 'export function createSession() { return { v: 2 } }\n' },
  })
  f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt.wtPath,
    branch: 'hive/101-login',
    status: 'active',
  })
  f.savePlan({
    number: 101,
    planInput: {
      goal: '登录与共享会话',
      steps: [{ id: 's1', status: 'in_progress', title: '修改共享逻辑 · 范围：src/auth/session.js' }],
    },
  })

  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：重置密码',
    children: [
      { number: 201, title: '实现重置密码' },
      { number: 202, title: '实现绑定邮箱' },
    ],
    sessionId: 'session-manager-a',
  })

  await assert.rejects(
    () => executeOwnerQueryRepoIssues({
      listSpaces: () => f.hiveStore.listSpaces(),
      workspaceRegistry: f.workspaceRegistry,
      intakeStore: f.intakeStore,
      arrangementStore: f.arrangementStore,
      executionStore: f.executionStore,
      worktreeStore: f.worktreeStore,
      workRecordStore: f.workRecordStore,
      agent: f.strangerAgent(),
      reference: `${f.repo.owner}/${f.repo.repo}#201`,
    }),
    error => error.code === 'OWNER_SESSION_REQUIRED',
  )

  const arranged = await executeOwnerArrange({
    listSpaces: () => f.hiveStore.listSpaces(),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.ownerAgent(),
    reference: `${f.repo.owner}/${f.repo.repo}#200`,
    tickets: [{ reference: `${f.repo.owner}/${f.repo.repo}#201` }],
  })
  assert.ok(arranged.sameRepoActive)
  const peer = arranged.sameRepoActive.items.find(item => item.issueKey === `${f.repo.repoKey}#101`)
  assert.ok(peer, 'arranging #200 must surface active #101 from main A')
  assert.deepEqual(peer.scope.declared, ['src/auth/session.js'])
  assert.equal(peer.changes.dirty, true)
  const rendered = renderOwnerArrangementResult(arranged)
  assert.match(rendered, /同仓其他在办单/)
  assert.match(rendered, /#101/)

  // Expanding arrangement to #202 also carries sameRepoActive.
  const expanded = await executeOwnerArrange({
    listSpaces: () => f.hiveStore.listSpaces(),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.ownerAgent(),
    reference: `${f.repo.owner}/${f.repo.repo}#200`,
    tickets: [{ reference: `${f.repo.owner}/${f.repo.repo}#202` }],
  })
  assert.ok(expanded.sameRepoActive.items.some(item => item.issueKey === `${f.repo.repoKey}#101`))
})

test('plugin registers hive_list_repo_active_issues in owner catalog and executes against persisted stores', async t => {
  const prevProfileDir = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevProfileDir
  })
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-repo-tool-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const captured = []
  let catalogSource = null
  const noop = () => {}
  const stubs = {
    tools: { include: s => { catalogSource = s }, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: () => undefined, list: () => [] },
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
    [Context.services]: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const allTools = catalogSource ? catalogSource.getAll() : captured
  const tool = allTools.find(item => item.name === 'hive_list_repo_active_issues')
  assert.ok(tool, 'hive_list_repo_active_issues must be registered by apply()')
  let source
  const catalog = createHiveCatalog({ include(s) { source = s } }, () => 'owner')
  allTools.filter(item => item.name !== 'hive_tools').forEach(catalog.register)
  catalog.install()
  const ownerAgent = { id: 'owner-check' }
  const ownerTools = source.getAll(ownerAgent).map(item => item.name)
  assert.equal(ownerTools.length, 6)
  const picker = source.get('hive_tools', ownerAgent)
  assert.match(picker.description, /discussion/)
  const loaded = await picker.execute({ group: 'discussion' }, { agent: ownerAgent })
  assert.ok(loaded.tools.includes('hive_list_repo_active_issues'), 'discussion group must expose hive_list_repo_active_issues')
  const rendered = tool.output.render({}, { repoKey: 'github.com/acme-org/user-service', items: [], summary: { total: 0, unknownCount: 0, dirtyCount: 0, missingPlanCount: 0, unreadableWorktreeCount: 0, needsVerification: false } })
  assert.match(rendered[0].text, /无其他在办单/)
})
