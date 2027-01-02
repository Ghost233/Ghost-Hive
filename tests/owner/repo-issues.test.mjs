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
  readWorktreeSummary,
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

test('multiple execution and worktree records prefer current active binding and newer updatedAt over old failed or reclaimed records', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [
      { number: 101, title: '实现登录' },
      { number: 102, title: '实现退出' },
    ],
    sessionId: 'session-manager-a',
  })

  const currentWt = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login-v2',
    files: { 'src/auth/session.js': 'export function createSession() { return { v: 2 } }\n' },
  })
  const currentWtId = currentWt.wtRecord.record.id

  // Put an old reclaimed worktree FIRST in list(), current ready worktree SECOND.
  const oldReclaimedWt = {
    id: 'wt-101-old-reclaimed',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    path: path.join(f.worktreesDir, 'old-reclaimed-101'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/101-login-old',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'reclaimed',
    initialization: { status: 'done' },
    updatedAt: '2026-12-20T00:00:00.000Z',
    createdAt: '2026-12-19T00:00:00.000Z',
  }
  const currentReadyWt = {
    ...currentWt.wtRecord.record,
    updatedAt: '2026-12-25T10:00:00.000Z',
  }

  // Put an old failed execution FIRST in list(), current active execution SECOND.
  const oldFailedExec = {
    id: 'exec-101-old-failed',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    issueKey: `${f.repo.repoKey}#101`,
    status: 'failed',
    worktreeId: 'wt-101-old-reclaimed',
    worktreePath: oldReclaimedWt.path,
    branch: 'hive/101-login-old',
    sessionId: 'session-old-exec',
    seats: [{ status: 'released' }],
    deliveries: [],
    updatedAt: '2026-12-20T01:00:00.000Z',
    createdAt: '2026-12-19T01:00:00.000Z',
  }
  const activeExec = {
    id: 'exec-101-active',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    issueKey: `${f.repo.repoKey}#101`,
    status: 'active',
    worktreeId: currentWtId,
    worktreePath: currentWt.wtPath,
    branch: 'hive/101-login-v2',
    sessionId: 'session-exec-login',
    seats: [{ status: 'held' }],
    deliveries: [{ id: 'd-101-v2', status: 'accepted', endSeq: null, endKind: null }],
    updatedAt: '2026-12-25T10:05:00.000Z',
    createdAt: '2026-12-25T10:00:00.000Z',
  }

  // Ticket #102: two failed executions where the NEWER one must win by updatedAt.
  const exec102Older = {
    id: 'exec-102-older',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 102,
    issueKey: `${f.repo.repoKey}#102`,
    status: 'failed',
    worktreePath: path.join(f.worktreesDir, 'old-102'),
    branch: 'hive/102-old',
    sessionId: 'session-102-old',
    seats: [{ status: 'released' }],
    deliveries: [],
    updatedAt: '2026-12-21T00:00:00.000Z',
  }
  const exec102Newer = {
    id: 'exec-102-newer',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 102,
    issueKey: `${f.repo.repoKey}#102`,
    status: 'failed',
    worktreePath: path.join(f.worktreesDir, 'new-102'),
    branch: 'hive/102-new',
    sessionId: 'session-102-new',
    seats: [{ status: 'released' }],
    deliveries: [],
    updatedAt: '2026-12-24T00:00:00.000Z',
  }

  const result = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    repoIdentity: f.repoIdentity,
    workspacePath: f.repoPath,
    spaces: [f.space],
    intakeStore: f.intakeStore,
    executionStore: { list: () => [oldFailedExec, activeExec, exec102Newer, exec102Older] },
    worktreeStore: { list: () => [oldReclaimedWt, currentReadyWt] },
  })

  const item101 = result.items.find(item => item.number === 101)
  assert.equal(item101.execution.status, 'active')
  assert.equal(item101.branch, 'hive/101-login-v2')
  assert.equal(item101.changes.readable, true)
  assert.equal(item101.changes.dirty, true)
  assert.deepEqual(item101.changes.uncommitted.map(entry => entry.path), ['src/auth/session.js'])

  const item102 = result.items.find(item => item.number === 102)
  assert.equal(item102.branch, 'hive/102-new')
  assert.equal(item102.changes.state, 'unreadable')
  assert.equal(item102.verification.needsVerification, true)
})

test('ambiguous or mismatched execution/worktree bindings never splice a wrong branch', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [
      { number: 101, title: '分支不一致' },
      { number: 102, title: '绑定工作树ID缺失但存在旧回收记录' },
      { number: 103, title: '多个同等优先级活跃工作树' },
    ],
    sessionId: 'session-manager-a',
  })

  const wt101 = {
    id: 'wt-101',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    path: path.join(f.worktreesDir, 'issue-101'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/101-wt-branch',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
    updatedAt: '2026-12-25T00:00:00.000Z',
  }
  const exec101 = {
    id: 'exec-101',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 101,
    issueKey: `${f.repo.repoKey}#101`,
    status: 'active',
    worktreeId: 'wt-101',
    worktreePath: wt101.path,
    branch: 'hive/101-exec-branch',
    sessionId: 'session-exec-101',
    seats: [{ status: 'held' }],
    deliveries: [],
    updatedAt: '2026-12-25T00:00:00.000Z',
  }

  const oldReclaimed102 = {
    id: 'wt-102-old',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 102,
    path: path.join(f.worktreesDir, 'old-102'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/102-old-reclaimed',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'reclaimed',
    initialization: { status: 'done' },
    updatedAt: '2026-12-20T00:00:00.000Z',
  }
  const exec102 = {
    id: 'exec-102',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 102,
    issueKey: `${f.repo.repoKey}#102`,
    status: 'active',
    worktreeId: 'wt-102-missing',
    worktreePath: path.join(f.worktreesDir, 'missing-102'),
    branch: 'hive/102-current',
    sessionId: 'session-exec-102',
    seats: [{ status: 'held' }],
    deliveries: [],
    updatedAt: '2026-12-25T00:00:00.000Z',
  }

  const wt103a = {
    id: 'wt-103-a',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 103,
    path: path.join(f.worktreesDir, 'issue-103-a'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/103-a',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  }
  const wt103b = {
    id: 'wt-103-b',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 103,
    path: path.join(f.worktreesDir, 'issue-103-b'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/103-b',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  }

  const result = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    repoIdentity: f.repoIdentity,
    workspacePath: f.repoPath,
    spaces: [f.space],
    intakeStore: f.intakeStore,
    executionStore: { list: () => [exec101, exec102] },
    worktreeStore: { list: () => [wt101, oldReclaimed102, wt103a, wt103b] },
  })

  for (const n of [101, 102, 103]) {
    const item = result.items.find(entry => entry.number === n)
    assert.equal(item.branch, null, `#${n} must not splice a guessed or mismatched branch`)
    assert.equal(item.changes.state, 'ambiguous')
    assert.equal(item.changes.readable, false)
    assert.equal(item.verification.status, 'unknown')
    assert.equal(item.verification.needsVerification, true)
  }

  const rendered = renderSameRepoActiveIssues(result)
  assert.match(rendered, /绑定不明|不一致|未找到/)
  assert.ok(!rendered.includes('hive/101-wt-branch'))
  assert.ok(!rendered.includes('hive/101-exec-branch'))
  assert.ok(!rendered.includes('hive/102-old-reclaimed'))
  assert.ok(!rendered.includes('hive/103-a'))
  assert.ok(!rendered.includes('hive/103-b'))
})

test('executeOwnerQueryRepoIssues forwards reviewStore, exposes current candidate changes, and blocks stale candidates from impersonating current', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录与找回',
    children: [
      { number: 101, title: '当前候选匹配' },
      { number: 102, title: '第二轮重提未审（旧轮次不得冒充当前）' },
      { number: 103, title: '工作树已前进（候选过期）' },
      { number: 104, title: '查询目标本身' },
    ],
    sessionId: 'session-manager-a',
  })

  const wt101 = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    commitFiles: { 'src/auth/login.js': 'export function login() { return "r1" }\n' },
  })
  const head101 = f.git(wt101.wtPath, ['rev-parse', 'HEAD'])
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.record.id,
  })

  const wt102 = f.createTicketWorktree({
    number: 102,
    branch: 'hive/102-reset',
    commitFiles: { 'src/auth/reset-password.js': 'export function resetPassword() { return "r2" }\n' },
  })
  const head102 = f.git(wt102.wtPath, ['rev-parse', 'HEAD'])
  const exec102 = f.registerRunningExecution({
    number: 102,
    sessionId: 'session-exec-reset',
    worktreePath: wt102.wtPath,
    branch: 'hive/102-reset',
    worktreeId: wt102.wtRecord.record.id,
  })

  const wt103 = f.createTicketWorktree({
    number: 103,
    branch: 'hive/103-email',
    commitFiles: { 'src/auth/bind-email.js': 'export function bindEmail() { return "v1" }\n' },
  })
  const oldHead103 = f.git(wt103.wtPath, ['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(wt103.wtPath, 'src/auth/session.js'), 'export function createSession() { return { moved: true } }\n')
  f.git(wt103.wtPath, ['add', '.'])
  f.git(wt103.wtPath, ['commit', '-m', 'advance past reviewed candidate'])
  const exec103 = f.registerRunningExecution({
    number: 103,
    sessionId: 'session-exec-email',
    worktreePath: wt103.wtPath,
    branch: 'hive/103-email',
    worktreeId: wt103.wtRecord.record.id,
  })

  const reviews = new Map([
    [exec101.id, {
      id: 'rev-101',
      spaceId: f.space.id,
      issueKey: `${f.repo.repoKey}#101`,
      executionId: exec101.id,
      worktreePath: wt101.wtPath,
      branch: 'hive/101-login',
      status: 'passed',
      reverification: null,
      currentCandidate: { commit: head101, round: 1 },
      rounds: [{ round: 1, candidateCommit: head101, changedFiles: ['src/auth/login.js'] }],
    }],
    [exec102.id, {
      id: 'rev-102',
      spaceId: f.space.id,
      issueKey: `${f.repo.repoKey}#102`,
      executionId: exec102.id,
      worktreePath: wt102.wtPath,
      branch: 'hive/102-reset',
      status: 'in-review',
      reverification: null,
      currentCandidate: { commit: head102, round: 2 },
      rounds: [{ round: 1, candidateCommit: '1'.repeat(40), changedFiles: ['src/auth/old-round-file.js'] }],
    }],
    [exec103.id, {
      id: 'rev-103',
      spaceId: f.space.id,
      issueKey: `${f.repo.repoKey}#103`,
      executionId: exec103.id,
      worktreePath: wt103.wtPath,
      branch: 'hive/103-email',
      status: 'passed',
      reverification: null,
      currentCandidate: { commit: oldHead103, round: 1 },
      rounds: [{ round: 1, candidateCommit: oldHead103, changedFiles: ['src/auth/stale-candidate-file.js'] }],
    }],
  ])
  const reviewStore = { getByExecution: id => reviews.get(id) ?? undefined }

  const result = await executeOwnerQueryRepoIssues({
    listSpaces: () => f.hiveStore.listSpaces(),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    arrangementStore: f.arrangementStore,
    executionStore: f.executionStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    reviewStore,
    agent: f.ownerAgent(),
    reference: `${f.repo.owner}/${f.repo.repo}#104`,
  })

  const item101 = result.items.find(item => item.number === 101)
  assert.deepEqual(item101.changes.candidateFiles, ['src/auth/login.js'])
  assert.equal(item101.candidate.state, 'current')
  assert.equal(item101.candidate.commit, head101)

  const item102 = result.items.find(item => item.number === 102)
  assert.deepEqual(item102.changes.candidateFiles, [], 'old round changedFiles must not impersonate round 2 candidate')
  assert.equal(item102.candidate.state, 'unverified')
  assert.equal(item102.candidate.stale, true)
  assert.equal(item102.verification.needsVerification, true)

  const item103 = result.items.find(item => item.number === 103)
  assert.deepEqual(item103.changes.candidateFiles, [], 'candidate older than worktree HEAD must not impersonate current')
  assert.equal(item103.candidate.state, 'stale')
  assert.equal(item103.candidate.stale, true)
  assert.equal(item103.verification.needsVerification, true)

  const rendered = renderSameRepoActiveIssues(result)
  assert.match(rendered, /候选改动.*src\/auth\/login\.js/)
  assert.ok(!rendered.includes('src/auth/old-round-file.js'))
  assert.ok(!rendered.includes('src/auth/stale-candidate-file.js'))

  // Ensure no session internals or local worktree paths leak.
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('session-exec-login'))
  assert.ok(!serialized.includes(wt101.wtPath))
})

test('hive_list_repo_active_issues entry forwards persisted reviewStore to owner query', async t => {
  const prevProfileDir = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevProfileDir
  })
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
    ],
    sessionId: 'session-manager-a',
  })
  const wt101 = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    commitFiles: { 'src/auth/login.js': 'export function login(u) { return Boolean(u) }\n' },
  })
  const head101 = f.git(wt101.wtPath, ['rev-parse', 'HEAD'])
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.record.id,
  })
  // Persist a real review record into reviews.json inside f.stateDir.
  const { openReviewStore } = await import('../../plugin/dsh-ghost-hive/lib/review-store.js')
  const reviewStore = openReviewStore(path.join(f.stateDir, 'reviews.json'))
  const rev = reviewStore.start({
    space: f.space,
    intake: f.intakeStore.getTakeover(parseIssueReference(`${f.repo.owner}/${f.repo.repo}#101`)),
    executionId: exec101.id,
    executorSessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    baseCommit: f.baseCommit,
    requirements: { source: 'issue', title: '登录', body: '登录' },
    reviewer: { sessionId: 'session-reviewer-1' },
    candidateCommit: head101,
    getAdjudicationByReview: () => null,
  })
  reviewStore.submitRound(rev.id, {
    reviewerSessionId: 'session-reviewer-1',
    axes: {
      requirements: { checked: true, evidence: 'ok' },
      scope: { checked: true, evidence: 'ok' },
      'acceptance-evidence': { checked: true, evidence: 'ok' },
      standards: { checked: true, evidence: 'ok' },
      'duplicate-implementation': { checked: true, evidence: 'ok' },
      regression: { checked: true, evidence: 'ok' },
    },
    findings: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: 'session-exec-login', seq: 1, head: head101, cwd: wt101.wtPath } }],
    changedFiles: ['src/auth/login.js'],
  })

  const captured = []
  let catalogSource = null
  const noop = () => {}
  const stubs = {
    tools: { include: s => { catalogSource = s }, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: f.workspaceRegistry,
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
  apply(ctx, { stateDir: f.stateDir })
  const allTools = catalogSource ? catalogSource.getAll() : captured
  const tool = allTools.find(item => item.name === 'hive_list_repo_active_issues')
  const out = await tool.execute(
    { reference: `${f.repo.owner}/${f.repo.repo}#102` },
    { agent: f.ownerAgent() },
  )
  const item101 = out.items.find(item => item.number === 101)
  assert.deepEqual(item101.changes.candidateFiles, ['src/auth/login.js'])
  assert.equal(item101.candidate?.state, 'current')
})

test('reverification pending, review binding mismatch, tied active executions, and no-worktree executions fail closed without splicing stale data', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A',
    children: [
      { number: 101, title: '待复验审查' },
      { number: 102, title: '审查绑定不一致' },
      { number: 103, title: '同等优先级冲突执行记录' },
      { number: 104, title: '无工作树执行不拼接旧分支' },
    ],
    sessionId: 'session-manager-a',
  })

  const wt101 = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-reverify',
    commitFiles: { 'src/auth/login.js': 'export function login() { return "rv" }\n' },
  })
  const head101 = f.git(wt101.wtPath, ['rev-parse', 'HEAD'])
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-reverify',
    worktreeId: wt101.wtRecord.record.id,
  })

  const wt102 = f.createTicketWorktree({
    number: 102,
    branch: 'hive/102-mismatch',
    commitFiles: { 'src/auth/reset-password.js': 'export function resetPassword() { return "mm" }\n' },
  })
  const head102 = f.git(wt102.wtPath, ['rev-parse', 'HEAD'])
  const exec102 = f.registerRunningExecution({
    number: 102,
    sessionId: 'session-exec-reset',
    worktreePath: wt102.wtPath,
    branch: 'hive/102-mismatch',
    worktreeId: wt102.wtRecord.record.id,
  })

  const exec103a = {
    id: 'exec-103-a',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 103,
    issueKey: `${f.repo.repoKey}#103`,
    status: 'active',
    worktreePath: path.join(f.worktreesDir, 'wt-103-a'),
    branch: 'hive/103-a',
    sessionId: 'session-103-a',
    seats: [{ status: 'held' }],
    deliveries: [],
    updatedAt: '2026-12-25T12:00:00.000Z',
  }
  const exec103b = {
    ...exec103a,
    id: 'exec-103-b',
    worktreePath: path.join(f.worktreesDir, 'wt-103-b'),
    branch: 'hive/103-b',
    sessionId: 'session-103-b',
  }

  const exec104 = {
    id: 'exec-104',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 104,
    issueKey: `${f.repo.repoKey}#104`,
    status: 'active',
    worktreeMode: 'no-worktree',
    worktreePath: null,
    branch: null,
    sessionId: 'session-104',
    seats: [{ status: 'held' }],
    deliveries: [],
    updatedAt: '2026-12-25T12:00:00.000Z',
  }
  const staleWt104 = {
    id: 'wt-104-stale',
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    number: 104,
    path: path.join(f.worktreesDir, 'stale-104'),
    repoIdentity: f.repoIdentity,
    branch: 'hive/104-stale-wt',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  }

  const reviews = new Map([
    [exec101.id, {
      id: 'rev-101',
      spaceId: f.space.id,
      issueKey: `${f.repo.repoKey}#101`,
      executionId: exec101.id,
      worktreePath: wt101.wtPath,
      branch: 'hive/101-reverify',
      status: 'passed',
      reverification: { at: '2026-12-25T12:00:00.000Z', manualChangeId: 'mc-1', kind: 'committed', scope: null, note: 'manual edit' },
      currentCandidate: { commit: head101, round: 1 },
      rounds: [{ round: 1, candidateCommit: head101, changedFiles: ['src/auth/login.js'] }],
    }],
    [exec102.id, {
      id: 'rev-102',
      spaceId: f.space.id,
      issueKey: `${f.repo.repoKey}#102`,
      executionId: exec102.id,
      worktreePath: path.join(f.worktreesDir, 'other-worktree-102'),
      branch: 'hive/102-other-branch',
      status: 'passed',
      reverification: null,
      currentCandidate: { commit: head102, round: 1 },
      rounds: [{ round: 1, candidateCommit: head102, changedFiles: ['src/auth/reset-password.js'] }],
    }],
  ])

  const result = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    repoIdentity: f.repoIdentity,
    workspacePath: f.repoPath,
    spaces: [f.space],
    intakeStore: f.intakeStore,
    executionStore: { list: () => [...f.executionStore.list(), exec103a, exec103b, exec104] },
    worktreeStore: { list: () => [...f.worktreeStore.list(), staleWt104] },
    reviewStore: { getByExecution: id => reviews.get(id) ?? undefined },
  })

  const item101 = result.items.find(item => item.number === 101)
  assert.deepEqual(item101.changes.candidateFiles, [])
  assert.equal(item101.candidate.state, 'stale')
  assert.equal(item101.verification.needsVerification, true)

  const item102 = result.items.find(item => item.number === 102)
  assert.deepEqual(item102.changes.candidateFiles, [])
  assert.equal(item102.candidate.state, 'mismatch')
  assert.equal(item102.verification.needsVerification, true)

  const item103 = result.items.find(item => item.number === 103)
  assert.equal(item103.execution.status, 'ambiguous')
  assert.equal(item103.branch, null)
  assert.equal(item103.changes.state, 'ambiguous')
  assert.equal(item103.verification.needsVerification, true)

  const item104 = result.items.find(item => item.number === 104)
  assert.equal(item104.changes.state, 'no-worktree')
  assert.equal(item104.branch, null)
  assert.equal(item104.verification.needsVerification, true)

  // Direct readWorktreeSummary caller guard.
  const direct = await readWorktreeSummary({
    execution: { worktreeId: 'wt-a', worktreePath: '/tmp/a', branch: 'hive/a' },
    worktree: { id: 'wt-a', path: '/tmp/a', branch: 'hive/b', status: 'ready' },
  })
  assert.equal(direct.state, 'ambiguous')
  assert.equal(direct.branch, null)
  assert.equal(direct.needsVerification, true)
})
