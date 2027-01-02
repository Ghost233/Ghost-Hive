import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserModuleFixture, makeIssue, makePlanItem } from '../fixtures/user-module-coordination.mjs'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { createManagerHandover } from '../../plugin/dsh-ghost-hive/lib/manager/handover.js'
import { resolveSpaceManagerClaim } from '../../plugin/dsh-ghost-hive/lib/manager/authority.js'
import { resolveSpaceManagerTarget } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { authorizeManagerSession, authorizeMainIssueOrManagerSession } from '../../plugin/dsh-ghost-hive/lib/integration/owner-authority.js'
import { createTaskReturnService } from '../../plugin/dsh-ghost-hive/lib/task-return/index.js'
import { handbackJointEvidence, resolveJointMain } from '../../plugin/dsh-ghost-hive/lib/joint/handback.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { openFinalCandidateStore } from '../../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { createKeyReportingService } from '../../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'
import { buildTaskDetail } from '../../plugin/dsh-ghost-hive/lib/task-detail.js'
import { buildBoardSnapshot } from '../../plugin/dsh-ghost-hive/lib/board.js'
import { registerHiveRemote } from '../../plugin/dsh-ghost-hive/lib/service.js'
import { createHiveCatalog } from '../../plugin/dsh-ghost-hive/lib/tool-catalog.js'
import { executeReadIssueDiscussion } from '../../plugin/dsh-ghost-hive/lib/coordination/issue-discussion.js'
import { executeProgressQuery, executeScopeAdjustment } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import {
  activeCoordinationSessionId,
  isMainIssueRoot,
  isRetiredCoordinationSession,
  resolveCoordinationRecipientForIntake,
  assertMainIssueSessionAuthorized,
} from '../../plugin/dsh-ghost-hive/lib/coordination/main-issue-session.js'

const COMMIT_A = '1'.repeat(40)
const COMMIT_B = '2'.repeat(40)

function makeSessionHost({ workspace, initialSessions = [], createFailures = 0, injectFailures = 0, renameFailures = 0 } = {}) {
  let seq = 1
  let pendingCreateFails = createFailures
  let pendingInjectFails = injectFailures
  let pendingRenameFails = renameFailures
  const sessions = new Map()
  const injected = []
  const renamed = []
  const archived = new Set()
  const states = new Map()

  const ensureSession = (id, { parentSessionId = null, origin = null, cwd = workspace.path, running = false } = {}) => {
    const agent = {
      id,
      status: running ? 'running' : 'idle',
      session: { id, header: { id, cwd, ...(parentSessionId ? { parentSession: parentSessionId } : {}), ...(origin ? { origin } : {}) } },
      model: {
        current: () => ({ provider: 'mock', model: 'mock-1' }),
        select: async () => {},
        clear: async () => {},
      },
      inject(message) {
        if (pendingInjectFails > 0) {
          pendingInjectFails -= 1
          throw new Error('inject-unavailable')
        }
        injected.push({ sessionId: id, message })
        return { accepted: true }
      },
    }
    sessions.set(id, { agent, parentSessionId, origin, cwd })
    states.set(id, { running, pendingInput: null, queue: [] })
    if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
    return agent
  }

  for (const s of initialSessions) {
    ensureSession(typeof s === 'string' ? s : s.id, typeof s === 'string' ? {} : s)
  }

  const sessionController = {
    async create({ workspaceId }) {
      assert.equal(workspaceId, workspace.id)
      if (pendingCreateFails > 0) {
        pendingCreateFails -= 1
        throw new Error('session-create-failed')
      }
      const id = `session-coord-gen-${seq++}`
      ensureSession(id)
      return { sessionId: id }
    },
    async resolveAgent(id) {
      const entry = sessions.get(id)
      return entry ? { agent: entry.agent } : null
    },
    async rename({ sessionId, title }) {
      if (pendingRenameFails > 0) {
        pendingRenameFails -= 1
        throw new Error('rename-failed')
      }
      renamed.push({ sessionId, title })
    },
    async list() {
      return {
        items: [...sessions.entries()].map(([sessionId, entry]) => ({
          sessionId,
          parentSessionId: entry.parentSessionId,
          origin: entry.origin,
          status: 'idle',
        })),
      }
    },
    async state({ sessionId }) {
      if (!states.has(sessionId)) throw new Error('missing-session-state')
      return structuredClone(states.get(sessionId))
    },
  }

  const registry = {
    archivedSessionIds: archived,
    get: id => id === workspace.id ? { ...workspace, sessionIds: [...workspace.sessionIds] } : undefined,
    list: () => [{ ...workspace, sessionIds: [...workspace.sessionIds] }],
  }

  const agents = {
    get: id => sessions.get(id)?.agent ?? null,
    getStatus: id => states.get(id)?.running ? 'running' : 'idle',
  }

  return {
    sessions,
    injected,
    renamed,
    archived,
    states,
    ensureSession,
    sessionController,
    registry,
    agents,
    setPendingInjectFails: n => { pendingInjectFails = n },
    setPendingCreateFails: n => { pendingCreateFails = n },
  }
}

function setupDualMainScene(t, { withInitialManager = true } = {}) {
  const fx = createUserModuleFixture(t)
  if (withInitialManager) {
    fx.hiveStore.setManagerSession({ spaceId: fx.space.id, sessionId: 'session-manager-a' })
  }
  const space = fx.hiveStore.getSpace(fx.space.id)

  // Two main issues in the same repo sharing the single repo owner 'session-owner-1'.
  const main100 = fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户登录主单',
    sessionId: 'session-manager-a',
    children: [
      { number: 101, title: '登录表单与会话创建' },
    ],
  })
  const main200 = fx.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '重置密码与绑定邮箱主单',
    sessionId: 'session-manager-a',
    children: [
      { number: 201, title: '重置密码接口' },
      { number: 202, title: '绑定邮箱接口' },
    ],
  })

  // Running executions for children #101 and #201.
  fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: path.join(fx.worktreesDir, 'issue-101'), branch: 'issue/101-login' })
  fx.registerRunningExecution({ number: 201, sessionId: 'session-exec-reset', worktreePath: path.join(fx.worktreesDir, 'issue-201'), branch: 'issue/201-reset' })

  const host = makeSessionHost({
    workspace: fx.workspace,
    initialSessions: [
      'session-manager-a',
      'session-manager-b',
      'session-owner-1',
      'session-exec-login',
      'session-exec-reset',
      'session-exec-email',
      'session-stranger',
      { id: 'session-subagent-1', parentSessionId: 'session-manager-a', origin: 'subagent' },
    ],
  })

  const handoverStore = openManagerHandoverStore(path.join(fx.stateDir, 'manager-handover.json'))
  const managerHandover = createManagerHandover({
    hiveStore: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    handoverStore,
    workspaceRegistry: host.registry,
    listSessions: () => host.sessionController.list(),
    resolveAgent: id => host.sessionController.resolveAgent(id).then(r => r?.agent ?? null),
    inject: (agent, message) => agent.inject(message),
    permissions: { get: () => 'standard', set: async () => {} },
  })

  const ctx = {
    sessionController: host.sessionController,
    workspaceRegistry: host.registry,
    agents: host.agents,
    get: name => ({ sessionController: host.sessionController, workspaceRegistry: host.registry, agents: host.agents }[name]),
    reflect: { provide: () => {} },
    [Context.services]: { provide: () => {} },
  }
  const remote = registerHiveRemote(ctx, {
    store: fx.hiveStore,
    workspaceRegistry: host.registry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    worktreeStore: fx.worktreeStore,
    managerHandover,
    managerHandoverStore: handoverStore,
  })

  const ref100 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#100`)
  const ref200 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#200`)
  const ref101 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`)
  const ref201 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#201`)

  return { fx, space, main100, main200, host, handoverStore, managerHandover, remote, ref100, ref200, ref101, ref201 }
}

test('dual main issues open distinct native sessions idempotently while keeping single space manager', async t => {
  const { fx, host, remote, ref100, ref200 } = setupDualMainScene(t)

  // Concurrent calls for the same root must create only one native session.
  const [open1a, open1b] = await Promise.all([
    remote.mainIssueChat(fx.repo.repoKey, 100),
    remote.mainIssueChat(fx.repo.repoKey, 100),
  ])
  assert.equal(open1a.sessionId, open1b.sessionId)
  assert.equal(open1a.rootKey, ref100.key)
  assert.equal(open1a.generation, 1)
  assert.equal(open1a.workspaceId, fx.workspace.id)

  // Repeat call reuses the exact same session.
  const open1c = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(open1c.sessionId, open1a.sessionId)
  assert.equal(open1c.reused, true)
  assert.equal(open1c.created, false)

  // Second main issue gets its own distinct native session.
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)
  assert.notEqual(open2.sessionId, open1a.sessionId)
  assert.equal(open2.rootKey, ref200.key)
  assert.equal(open2.generation, 1)

  // Space manager remains single and conflict-free!
  const spaceNow = fx.hiveStore.getSpace(fx.space.id)
  assert.equal(spaceNow.managerSessionId, 'session-manager-a')
  const claim = resolveSpaceManagerClaim(spaceNow, fx.intakeStore.listTakeovers())
  assert.deepEqual(claim, { claimCount: 1, sessionId: 'session-manager-a' })
  const mgrTarget = resolveSpaceManagerTarget({
    spaceId: fx.space.id,
    intakes: fx.intakeStore.listTakeovers(),
    store: fx.hiveStore,
    workspaceRegistry: host.registry,
  })
  assert.equal(mgrTarget.ok, true)
  assert.equal(mgrTarget.sessionId, 'session-manager-a')

  // Scoped guidance injected into both sessions naming their own root issue only.
  const g1 = host.injected.find(e => e.sessionId === open1a.sessionId)
  const g2 = host.injected.find(e => e.sessionId === open2.sessionId)
  assert.ok(g1, 'main #100 session received scoped guidance')
  assert.ok(g2, 'main #200 session received scoped guidance')
  assert.match(JSON.stringify(g1.message), /#100/)
  assert.match(JSON.stringify(g2.message), /#200/)

  // Child issue cannot open a root main-issue session.
  await assert.rejects(() => remote.mainIssueChat(fx.repo.repoKey, 101))

  // TaskDetail and Board expose coordinationSession read-only projection.
  const detail100 = await remote.taskDetail(fx.repo.repoKey, 100)
  assert.equal(detail100.coordinationSession.sessionId, open1a.sessionId)
  assert.equal(detail100.coordinationSession.generation, 1)
  const detail101 = await remote.taskDetail(fx.repo.repoKey, 101)
  assert.equal(detail101.coordinationSession.sessionId, open1a.sessionId)
  assert.equal(detail101.coordinationSession.rootKey, ref100.key)

  const board = buildBoardSnapshot({
    spaces: [spaceNow],
    intakes: fx.intakeStore.listTakeovers(),
    executions: fx.executionStore.list(),
    nowMs: Date.now(),
  })
  const row100 = board.rows.find(r => r.key === ref100.key)
  const row200 = board.rows.find(r => r.key === ref200.key)
  assert.equal(row100.coordinationSession.sessionId, open1a.sessionId)
  assert.equal(row200.coordinationSession.sessionId, open2.sessionId)
})

test('scoped permissions isolate main issues, keep manager full authority, and reject retired/child/owner sessions', async t => {
  const { fx, host, remote, ref100, ref200, ref101, ref201 } = setupDualMainScene(t)
  const open1 = await remote.mainIssueChat(fx.repo.repoKey, 100)
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)

  const root100 = fx.intakeStore.getTakeover(ref100)
  const root200 = fx.intakeStore.getTakeover(ref200)
  const child101 = fx.intakeStore.getTakeover(ref101)
  const child201 = fx.intakeStore.getTakeover(ref201)
  const spaceNow = fx.hiveStore.getSpace(fx.space.id)

  const agent1 = host.sessions.get(open1.sessionId).agent
  const agent2 = host.sessions.get(open2.sessionId).agent
  const mgrAgent = host.sessions.get('session-manager-a').agent
  const ownerAgent = host.sessions.get('session-owner-1').agent
  const subAgent = host.sessions.get('session-subagent-1').agent

  // Own root & own child allowed on scoped entry.
  assert.equal(authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: root100, agent: agent1,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }).kind, 'main-issue-session')
  assert.equal(authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: child101, agent: agent1,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }).kind, 'main-issue-session')

  // Cross-root access strictly denied!
  assert.throws(() => authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root200, targetIntake: root200, agent: agent1,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_MISMATCH')
  assert.throws(() => authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: child201, agent: agent1,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'MAIN_ISSUE_SCOPE_FORBIDDEN')
  assert.throws(() => authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: root100, agent: agent2,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_MISMATCH')

  // Manager-only final authority still rejects split main-issue sessions!
  assert.throws(() => authorizeManagerSession({
    space: spaceNow, intake: root100, agent: agent1,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), /CALLER_NOT_AUTHORIZED|拒绝/)
  assert.equal(authorizeManagerSession({
    space: spaceNow, intake: root100, agent: mgrAgent,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }).kind, 'manager')

  // Space manager keeps scoped access across BOTH main issues.
  assert.equal(authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: child101, agent: mgrAgent,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }).kind, 'manager')
  assert.equal(authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root200, targetIntake: child201, agent: mgrAgent,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }).kind, 'manager')

  // Owner and subagent cannot impersonate main-issue session.
  assert.throws(() => authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: root100, agent: ownerAgent,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }))
  assert.throws(() => authorizeMainIssueOrManagerSession({
    space: spaceNow, rootIntake: root100, targetIntake: root100, agent: subAgent,
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }))

  // Adjust scope allowed ONLY for own root; never overwrites mainSessionId!
  const item103 = makePlanItem(fx.repo, 100, 103, '登录验证码')
  const issue103 = makeIssue(fx.repo, 103, '登录验证码')
  const adjusted = fx.intakeStore.adjustScope({
    space: spaceNow,
    rootRef: ref100,
    changes: [{ action: 'append', ref: issue103.ref, issue: issue103.issue, item: item103 }],
    sessionId: open1.sessionId,
    claimMainSession: false,
  })
  assert.equal(adjusted.adjustments[0].changed, true)
  assert.equal(fx.intakeStore.getTakeover(ref100).mainSessionId, 'session-manager-a')
  assert.throws(() => fx.intakeStore.adjustScope({
    space: spaceNow,
    rootRef: ref200,
    changes: [{ action: 'append', ref: issue103.ref, issue: issue103.issue, item: makePlanItem(fx.repo, 200, 103, '登录验证码') }],
    sessionId: open1.sessionId,
    claimMainSession: false,
  }))

  // Switch main #100 session -> old session retired and denied!
  await assert.rejects(
    () => remote.newMainIssueChat(fx.repo.repoKey, 100, 'wrong-expected-session'),
    err => err?.code === 'hive/main-issue-session-changed',
  )
  assert.throws(() => fx.intakeStore.setCoordinationSession({
    ref: ref200, spaceId: fx.space.id, sessionId: open1.sessionId, workspaceId: fx.workspace.id, expectedSessionId: open2.sessionId,
  }), err => err?.code === 'COORDINATION_SESSION_CONFLICT')
  const switched = await remote.newMainIssueChat(fx.repo.repoKey, 100, open1.sessionId)
  assert.notEqual(switched.sessionId, open1.sessionId)
  assert.equal(switched.previousSessionId, open1.sessionId)
  assert.equal(switched.generation, 2)
  const root100After = fx.intakeStore.getTakeover(ref100)
  assert.equal(activeCoordinationSessionId(root100After), switched.sessionId)
  assert.equal(isRetiredCoordinationSession(root100After, open1.sessionId), true)
  assert.throws(() => assertMainIssueSessionAuthorized({
    space: spaceNow, rootIntake: root100After, targetIntake: root100After,
    agent: agent1, workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_RETIRED')
})

test('space manager handover keeps both main-issue sessions working and task-return routes without cross-talk or duplicates', async t => {
  const { fx, host, managerHandover, remote, ref100, ref200, ref101, ref201 } = setupDualMainScene(t)
  const open1 = await remote.mainIssueChat(fx.repo.repoKey, 100)
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)

  // Switch space manager from session-manager-a -> session-manager-b.
  const handoverOutcome = await managerHandover.handover(fx.space.id, {
    targetSessionId: 'session-manager-b',
    reason: 'manager-switch-test',
  })
  assert.equal(handoverOutcome.current.sessionId, 'session-manager-b')
  assert.equal(fx.hiveStore.getSpace(fx.space.id).managerSessionId, 'session-manager-b')
  // Both main-issue sessions stay bound to their own native sessions!
  assert.equal(activeCoordinationSessionId(fx.intakeStore.getTakeover(ref100)), open1.sessionId)
  assert.equal(activeCoordinationSessionId(fx.intakeStore.getTakeover(ref200)), open2.sessionId)
  assert.equal(fx.intakeStore.getTakeover(ref100).mainSessionId, 'session-manager-b')
  assert.equal(fx.intakeStore.getTakeover(ref200).mainSessionId, 'session-manager-b')

  // Task-return routes child #101 -> open1, child #201 -> open2, and batch summary -> new manager-b!
  const notices = []
  const consult = {
    async injectStatus({ sessionId, noticeId, text, beforeInject }) {
      beforeInject?.()
      notices.push({ sessionId, noticeId, text })
      return { accepted: true }
    },
  }
  const taskReturn = createTaskReturnService({
    stateDir: fx.stateDir,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    consult,
    ctx: { workspaceRegistry: host.registry },
  })

  const r1 = await taskReturn.returnResult({
    reference: ref101.key,
    sessionId: 'session-exec-login',
    summary: '登录表单完成',
    evidence: ['commit:' + COMMIT_A],
    receiptId: 'rcpt-101-a',
  })
  assert.equal(r1.accepted, true)
  assert.equal(r1.duplicate, false)
  assert.equal(r1.delivery.recipientSessionId, open1.sessionId)
  assert.equal(r1.delivery.route, 'main-issue-session')
  assert.equal(r1.delivery.rootKey, ref100.key)
  assert.equal(r1.delivery.coordinationGeneration, 1)

  const r2 = await taskReturn.returnResult({
    reference: ref201.key,
    sessionId: 'session-exec-reset',
    summary: '重置密码完成',
    evidence: ['commit:' + COMMIT_B],
    receiptId: 'rcpt-201-a',
  })
  assert.equal(r2.accepted, true)
  assert.equal(r2.delivery.recipientSessionId, open2.sessionId)
  assert.equal(r2.delivery.route, 'main-issue-session')
  assert.equal(r2.delivery.rootKey, ref200.key)

  // Space manager-b received cumulative batch summary; old manager-a received nothing!
  const itemNotices1 = notices.filter(n => n.sessionId === open1.sessionId)
  const itemNotices2 = notices.filter(n => n.sessionId === open2.sessionId)
  const mgrBNotices = notices.filter(n => n.sessionId === 'session-manager-b')
  const mgrANotices = notices.filter(n => n.sessionId === 'session-manager-a')
  assert.equal(itemNotices1.length, 1)
  assert.match(itemNotices1[0].text, /#101/)
  assert.doesNotMatch(itemNotices1[0].text, /#201/)
  assert.equal(itemNotices2.length, 1)
  assert.match(itemNotices2[0].text, /#201/)
  assert.doesNotMatch(itemNotices2[0].text, /#101/)
  assert.ok(mgrBNotices.length >= 1, 'new space manager receives batch summary')
  assert.equal(mgrANotices.length, 0, 'retired space manager receives no new notices')

  // Late / duplicate receipt does not re-dispatch or cross-contaminate!
  const countBeforeDup = notices.length
  const dup = await taskReturn.returnResult({
    reference: ref101.key,
    sessionId: 'session-exec-login',
    summary: '登录表单完成',
    evidence: ['commit:' + COMMIT_A],
    receiptId: 'rcpt-101-a',
  })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.counted, false)
  assert.equal(notices.length, countBeforeDup)

  // Cross-issue late receipt using #101's receiptId on #201 is rejected!
  await assert.rejects(() => taskReturn.returnResult({
    reference: ref201.key,
    sessionId: 'session-exec-reset',
    summary: '串单尝试',
    evidence: ['commit:' + COMMIT_B],
    receiptId: 'rcpt-101-a',
  }), /RECEIPT_CONFLICT|其他交办/)

  // Main #100 session cannot submit task-return for child #201 belonging to main #200!
  await assert.rejects(() => taskReturn.returnResult({
    reference: ref201.key,
    sessionId: open1.sessionId,
    summary: '越权回传',
    evidence: ['commit:' + COMMIT_B],
    receiptId: 'rcpt-201-cross-main',
  }), err => err?.code === 'UNAUTHORIZED_SESSION')

  // Late receipt claiming a stale coordination generation is rejected!
  await remote.newMainIssueChat(fx.repo.repoKey, 100, open1.sessionId)
  await assert.rejects(() => taskReturn.returnResult({
    reference: ref101.key,
    sessionId: 'session-exec-login',
    summary: '旧代数迟到回执',
    evidence: ['commit:' + COMMIT_A],
    receiptId: 'rcpt-101-stale-gen',
    expectedCoordinationGeneration: 1,
  }), err => err?.code === 'RECEIPT_CONFLICT')
})

test('joint verification handback and key-reporting route joint-ready per main issue while keeping delivery on space manager', async t => {
  const { fx, host, remote, handoverStore, ref100, ref200 } = setupDualMainScene(t)
  const open1 = await remote.mainIssueChat(fx.repo.repoKey, 100)
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)

  const jointSource = openJointSource({ agreementsFile: path.join(fx.stateDir, 'joint-agreements.json'), evidenceFile: path.join(fx.stateDir, 'joint-evidence.json') })
  const candidateStore = openFinalCandidateStore(path.join(fx.stateDir, 'final-candidates.json'))
  const spaceNow = fx.hiveStore.getSpace(fx.space.id)

  jointSource.registerAgreement({
    spaceId: fx.space.id, mainKey: ref100.repoKey, mainNumber: 100,
    jointId: 'joint-login', repos: [fx.repo.repoKey], summary: '登录联验', phase: 'pre-merge',
  })
  jointSource.registerAgreement({
    spaceId: fx.space.id, mainKey: ref200.repoKey, mainNumber: 200,
    jointId: 'joint-reset', repos: [fx.repo.repoKey], summary: '重置密码联验', phase: 'pre-merge',
  })

  // Shared single repo owner prepares candidates and hands back evidence to each main issue!
  const candidateRecords = [
    {
      id: 'cand-100', spaceId: fx.space.id, mainKey: ref100.repoKey, mainNumber: 100, repoKey: fx.repo.repoKey,
      status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, complete: true,
      headCommit: COMMIT_A, targetBranch: 'dev', headBranch: 'iter/100', createdAt: new Date().toISOString(),
      pr: { number: 1100, url: 'https://github.com/acme-org/user-service/pull/1100' },
      sources: [{ issueKey: fx.repo.repoKey + '#101', changedFiles: ['src/auth/login.js'] }], risks: [], gaps: [], drift: { advancedFiles: [] },
    },
    {
      id: 'cand-200', spaceId: fx.space.id, mainKey: ref200.repoKey, mainNumber: 200, repoKey: fx.repo.repoKey,
      status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, complete: true,
      headCommit: COMMIT_B, targetBranch: 'dev', headBranch: 'iter/200', createdAt: new Date().toISOString(),
      pr: { number: 1200, url: 'https://github.com/acme-org/user-service/pull/1200' },
      sources: [{ issueKey: fx.repo.repoKey + '#201', changedFiles: ['src/auth/reset-password.js'] }], risks: [], gaps: [], drift: { advancedFiles: [] },
    },
  ]
  const candStoreView = { list: () => candidateRecords }

  const hb1 = await handbackJointEvidence({
    space: spaceNow,
    intake: fx.intakeStore.getTakeover(ref100),
    agent: host.sessions.get('session-owner-1').agent,
    workspaceRegistry: host.registry,
    sessionController: host.sessionController,
    intakeStore: fx.intakeStore,
    jointSource,
    candidateStore: candStoreView,
    repoKey: fx.repo.repoKey,
    jointId: 'joint-login',
    command: 'node --test login',
    exitCode: 0,
    commit: COMMIT_A,
  })
  assert.equal(hb1.handback.actor, 'repo-owner')
  assert.equal(hb1.handback.feedbackTarget.sessionId, open1.sessionId)
  assert.equal(hb1.handback.feedbackTarget.route, 'main-issue-session')
  assert.equal(hb1.handback.managerSessionId, 'session-manager-a')

  const hb2 = await handbackJointEvidence({
    space: spaceNow,
    intake: fx.intakeStore.getTakeover(ref200),
    agent: host.sessions.get('session-owner-1').agent,
    workspaceRegistry: host.registry,
    sessionController: host.sessionController,
    intakeStore: fx.intakeStore,
    jointSource,
    candidateStore: candStoreView,
    repoKey: fx.repo.repoKey,
    jointId: 'joint-reset',
    command: 'node --test reset',
    exitCode: 0,
    commit: COMMIT_B,
  })
  assert.equal(hb2.handback.feedbackTarget.sessionId, open2.sessionId)
  assert.equal(hb2.handback.feedbackTarget.route, 'main-issue-session')

  // Scoped main-issue #100 session can handback for #100 but NEVER for #200!
  await assert.rejects(() => handbackJointEvidence({
    space: spaceNow,
    intake: fx.intakeStore.getTakeover(ref200),
    agent: host.sessions.get(open1.sessionId).agent,
    workspaceRegistry: host.registry,
    sessionController: host.sessionController,
    intakeStore: fx.intakeStore,
    jointSource,
    candidateStore: candStoreView,
    repoKey: fx.repo.repoKey,
    jointId: 'joint-reset',
    command: 'node --test reset',
    exitCode: 0,
    commit: COMMIT_B,
  }), /CALLER_NOT_AUTHORIZED|MAIN_ISSUE_SESSION|拒绝/)

  // Key reporting routes joint-ready #100 -> open1, joint-ready #200 -> open2!
  const beforeCount = host.injected.length
  const reporting = createKeyReportingService({
    ctx: {
      workspaceRegistry: host.registry,
      agents: host.agents,
      sessionController: host.sessionController,
      get: name => ({ workspaceRegistry: host.registry, agents: host.agents, sessionController: host.sessionController }[name]),
    },
    stateDir: fx.stateDir,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    jointSource,
    candidateStore: candStoreView,
    mainSettleStore: {
      getSummary: ({ mainNumber }) => mainNumber === 100 ? {
        id: 'settle-100', status: 'settled',
        mainClose: { eventId: 'close-100', at: new Date().toISOString() },
        repos: [{ repoKey: fx.repo.repoKey, status: 'delivered', pr: { number: 1100, url: 'https://github.com/acme-org/user-service/pull/1100' }, deliveredVersion: '1.0.0' }],
        remaining: [],
      } : null,
    },
    managerHandoverStore: handoverStore,
    lifecycle: { canAct: () => true },
    resolvePinned: async ({ mainNumber }) => mainNumber === 100 ? COMMIT_A : COMMIT_B,
  })
  const tick = await reporting.scan()
  assert.equal(tick.delivered.length, 3)
  const fresh = host.injected.slice(beforeCount)
  assert.equal(fresh.filter(e => e.sessionId === open1.sessionId && /joint-login/.test(JSON.stringify(e.message))).length, 1)
  assert.equal(fresh.filter(e => e.sessionId === open2.sessionId && /joint-reset/.test(JSON.stringify(e.message))).length, 1)
  assert.equal(fresh.filter(e => e.sessionId === 'session-manager-a' && /close:close-100/.test(JSON.stringify(e.message))).length, 1, 'final delivery stays routed to single space manager')

  // Re-tick is idempotent (no duplicate dispatch).
  const tick2 = await reporting.scan()
  assert.equal(tick2.delivered.length, 0)
})

test('legacy main issue without coordinationSession stays compatible, and create/inject failures fail cleanly', async t => {
  const { fx, host, remote, ref100, ref101 } = setupDualMainScene(t)
  const spaceNow = fx.hiveStore.getSpace(fx.space.id)

  // Without coordinationSession, child #101 routes to the space manager as before.
  const rec = resolveCoordinationRecipientForIntake({
    space: spaceNow,
    intake: fx.intakeStore.getTakeover(ref101),
    intakes: fx.intakeStore.listTakeovers(),
  })
  assert.equal(rec.route, 'manager')
  assert.equal(rec.sessionId, 'session-manager-a')

  // Failure during session creation leaves no partial binding.
  host.setPendingCreateFails(1)
  await assert.rejects(() => remote.mainIssueChat(fx.repo.repoKey, 100), /session-create-failed/)
  assert.equal(activeCoordinationSessionId(fx.intakeStore.getTakeover(ref100)), null)

  // Guidance inject failure still commits the real native session and marks guidance-pending (no duplicate on retry).
  host.setPendingInjectFails(1)
  const created = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.ok(created.sessionId)
  assert.equal(created.guidancePending, true)
  assert.equal(fx.intakeStore.getTakeover(ref100).coordinationSession.status, 'guidance-pending')

  // Retry reuses the same session instead of creating a second one.
  const reused = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(reused.sessionId, created.sessionId)
  assert.equal(reused.reused, true)

  // Archived main-issue session refuses auto-recreation with hive/main-issue-session-archived.
  host.archived.add(created.sessionId)
  await assert.rejects(
    () => remote.mainIssueChat(fx.repo.repoKey, 100),
    err => err?.code === 'hive/main-issue-session-archived',
  )
})

test('standalone issue is excluded from main-issue sessions, guidancePending recovers idempotently, and real tool routing scopes main-issue-session', async t => {
  const { fx, host, remote, ref100, ref200, ref101 } = setupDualMainScene(t)

  // 1) Standalone issue (default role: root, parentKey: null) must NOT be treated as a coordination main issue.
  fx.takeoverStandalone({ number: 300, title: '普通独立单' })
  const ref300 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#300`)
  const standaloneRec = fx.intakeStore.getTakeover(ref300)
  assert.equal(isMainIssueRoot(standaloneRec), false)
  await assert.rejects(() => remote.mainIssueChat(fx.repo.repoKey, 300), err => err?.code === 'hive/main-issue-required')
  const detail300 = await remote.taskDetail(fx.repo.repoKey, 300)
  assert.equal(detail300.isMainIssueRoot, false)
  assert.equal(detail300.coordinationSession, null)

  // 2) guidancePending safe retry on existing session without creating a duplicate.
  host.setPendingInjectFails(2)
  const open1 = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(open1.created, true)
  assert.equal(open1.guidancePending, true)
  const retryFail = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(retryFail.sessionId, open1.sessionId)
  assert.equal(retryFail.created, false)
  assert.equal(retryFail.reused, true)
  assert.equal(retryFail.guidanceRetried, true)
  assert.equal(retryFail.guidancePending, true)
  const retryOk = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(retryOk.sessionId, open1.sessionId)
  assert.equal(retryOk.created, false)
  assert.equal(retryOk.reused, true)
  assert.equal(retryOk.guidanceRetried, true)
  assert.equal(retryOk.guidancePending, false)
  assert.equal(fx.intakeStore.getTakeover(ref100).coordinationSession.status, 'active')
  const countAfterRecovery = host.injected.filter(e => e.sessionId === open1.sessionId).length
  assert.equal(countAfterRecovery, 1)
  const steady = await remote.mainIssueChat(fx.repo.repoKey, 100)
  assert.equal(steady.guidancePending, false)
  assert.equal(steady.guidanceRetried, undefined)
  assert.equal(host.injected.filter(e => e.sessionId === open1.sessionId).length, 1)

  // 3) Real toolRole + createHiveCatalog routing exposes only scoped coordination tools.
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)
  assert.equal(fx.intakeStore.hasActiveCoordinationSession(open1.sessionId), true)
  const roleFor = id => fx.intakeStore.hasActiveCoordinationSession(id) ? 'main-issue-session' : undefined
  let source = null
  const catalog = createHiveCatalog({ include(s) { source = s } }, roleFor)
  for (const name of ['hive_query_issue_progress', 'hive_read_issue_discussion', 'hive_post_issue_discussion', 'hive_adjust_inflight_scope', 'hive_record_joint_evidence', 'hive_return_task_result', 'hive_approve_main_delivery', 'hive_takeover_issue']) {
    catalog.register({ name, description: name, parameters: {}, async execute() { return {} } })
  }
  catalog.install()
  const visibleNames = source.getAll({ id: open1.sessionId }).map(t => t.name).sort()
  assert.deepEqual(visibleNames, [
    'hive_post_issue_discussion',
    'hive_query_issue_progress',
    'hive_read_issue_discussion',
    'hive_record_joint_evidence',
    'hive_return_task_result',
    'hive_tools',
  ])

  // 4) Real discussion read auth allows own root/child, rejects other root & retired session.
  const readExec = async (_cmd, args) => {
    if (args.includes('api') && args.includes('user')) return { stdout: 'fixture-bot\n', stderr: '' }
    if (args.includes('--paginate')) return { stdout: '[[]]\n', stderr: '' }
    return { stdout: JSON.stringify({ number: 100, title: '主单', body: 'body', state: 'open', html_url: ref100.url, locked: false, comments: 0 }), stderr: '' }
  }
  const ownDisc = await executeReadIssueDiscussion({
    reference: ref100.key, listSpaces: opts => fx.hiveStore.listSpaces(opts),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    exec: readExec, agent: host.sessions.get(open1.sessionId).agent,
  })
  assert.equal(ownDisc.role, 'main-issue-session')
  await assert.rejects(() => executeReadIssueDiscussion({
    reference: ref200.key, listSpaces: opts => fx.hiveStore.listSpaces(opts),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    exec: readExec, agent: host.sessions.get(open1.sessionId).agent,
  }), err => err?.code === 'DISCUSSION_ACCESS_DENIED')

  // 5) Real progress query isolates main-issue-session to its own root and children.
  const ownChildProg = await executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: host.sessions.get(open1.sessionId).agent, reference: ref101.url,
    readIssue: async () => ({ state: 'OPEN', updatedAt: new Date().toISOString() }),
  })
  assert.equal(ownChildProg.found, true)
  await assert.rejects(() => executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: host.sessions.get(open1.sessionId).agent, reference: ref200.url,
    readIssue: async () => ({ state: 'OPEN', updatedAt: new Date().toISOString() }),
  }), err => err?.code === 'MAIN_ISSUE_SCOPE_FORBIDDEN')

  // 6) Retiring main-issue #100 session removes toolRole and blocks discussion access (keeps history flag for timeline isolation).
  await remote.newMainIssueChat(fx.repo.repoKey, 100, open1.sessionId)
  assert.equal(fx.intakeStore.hasActiveCoordinationSession(open1.sessionId), false)
  assert.equal(fx.intakeStore.hasActiveCoordinationSession(open1.sessionId, { includeHistory: true }), true)
  await assert.rejects(() => executeReadIssueDiscussion({
    reference: ref100.key, listSpaces: opts => fx.hiveStore.listSpaces(opts),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    exec: readExec, agent: host.sessions.get(open1.sessionId).agent,
  }), err => err?.code === 'DISCUSSION_SESSION_RETIRED')
  assert.equal(fx.intakeStore.hasActiveCoordinationSession(open2.sessionId), true)
})

test('fix334: retired, archived, and departed sessions are rejected across progress, scope adjustment, handback, and scoped batch summary', async t => {
  const { fx, host, remote, ref100, ref200, ref101, ref201 } = setupDualMainScene(t)
  fx.takeoverStandalone({ number: 300, title: '普通独立单' })
  const open1 = await remote.mainIssueChat(fx.repo.repoKey, 100)
  const open2 = await remote.mainIssueChat(fx.repo.repoKey, 200)
  const ref102 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`)
  const ref202 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#202`)
  const ref300 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#300`)

  // Add cancelled children under #100 and #200 so cancelledCount scoping is verified too.
  const spaceNow = fx.hiveStore.getSpace(fx.space.id)
  const issue102 = makeIssue(fx.repo, 102, '已取消子单102')
  const issue203 = makeIssue(fx.repo, 203, '已取消子单203')
  fx.intakeStore.adjustScope({
    space: spaceNow, rootRef: ref100, sessionId: 'session-manager-a',
    changes: [{ action: 'append', ref: issue102.ref, issue: issue102.issue, item: makePlanItem(fx.repo, 100, 102, '已取消子单102') }],
  })
  fx.intakeStore.adjustScope({
    space: spaceNow, rootRef: ref100, sessionId: 'session-manager-a',
    changes: [{ action: 'cancel', ref: issue102.ref }],
  })
  fx.intakeStore.adjustScope({
    space: spaceNow, rootRef: ref200, sessionId: 'session-manager-a',
    changes: [{ action: 'append', ref: issue203.ref, issue: issue203.issue, item: makePlanItem(fx.repo, 200, 203, '已取消子单203') }],
  })
  fx.intakeStore.adjustScope({
    space: spaceNow, rootRef: ref200, sessionId: 'session-manager-a',
    changes: [{ action: 'cancel', ref: issue203.ref }],
  })
  const root100 = fx.intakeStore.getTakeover(ref100)
  const agent1 = host.sessions.get(open1.sessionId).agent
  const agent2 = host.sessions.get(open2.sessionId).agent
  const mgrAgent = host.sessions.get('session-manager-a').agent
  const ownerAgent = host.sessions.get('session-owner-1').agent

  // Helper for scope adjustment agent whose open user turn requests appending #103.
  const makeScopeAgent = (baseAgent, text) => ({
    ...baseAgent,
    session: {
      ...baseAgent.session,
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
  })
  const stubReadIssue = async ({ ref }) => ({
    url: ref.url, number: ref.number, title: `工单 ${ref.number}`, state: 'OPEN',
    body: '测试正文', bodyExcerpt: '测试正文', bodyTruncated: false, labels: [],
    author: 'fixture', updatedAt: new Date().toISOString(), blockedBy: [],
  })

  // --- Part A: task-return getBatchSummary scoping & rejection ---
  const notices = []
  const taskReturn = createTaskReturnService({
    stateDir: fx.stateDir,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    consult: { async injectStatus(n) { n.beforeInject?.(); notices.push(n); return { accepted: true } } },
    ctx: { workspaceRegistry: host.registry },
  })
  await taskReturn.returnResult({ reference: ref101.key, sessionId: 'session-exec-login', summary: '登录私有结果101', evidence: ['commit:' + COMMIT_A], receiptId: 'fix334-r101' })
  await taskReturn.returnResult({ reference: ref201.key, sessionId: 'session-exec-reset', summary: '重置私有结果201', evidence: ['commit:' + COMMIT_B], receiptId: 'fix334-r201' })

  // Active main-issue #100 sees ONLY #100, #101 (and its own cancelled #102 count = 1).
  const batch100 = await taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent1 })
  assert.deepEqual(batch100.items.map(i => i.issueKey).sort(), [ref100.key, ref101.key].sort())
  assert.equal(batch100.totalManaged, 2)
  assert.equal(batch100.returnedCount, 1)
  assert.equal(batch100.pendingCount, 1)
  assert.equal(batch100.cancelledCount, 1)
  assert.doesNotMatch(JSON.stringify(batch100), /重置私有结果201|#200|#201|#202|#203|#300/)

  // Active main-issue #200 sees ONLY #200, #201, #202 (and its own cancelled #203 count = 1).
  const batch200 = await taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent2 })
  assert.deepEqual(batch200.items.map(i => i.issueKey).sort(), [ref200.key, ref201.key, ref202.key].sort())
  assert.equal(batch200.totalManaged, 3)
  assert.equal(batch200.returnedCount, 1)
  assert.equal(batch200.pendingCount, 2)
  assert.equal(batch200.cancelledCount, 1)
  assert.doesNotMatch(JSON.stringify(batch200), /登录私有结果101|#100|#101|#102|#300/)

  // Manager & repo owner keep full-space visibility.
  const batchMgr = await taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: mgrAgent })
  assert.equal(batchMgr.totalManaged, 6)
  assert.equal(batchMgr.returnedCount, 2)
  assert.equal(batchMgr.cancelledCount, 2)
  const batchOwner = await taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: ownerAgent })
  assert.equal(batchOwner.totalManaged, 6)

  // Ordinary non-coordination workspace member preserves existing behavior.
  const batchMember = await taskReturn.getBatchSummary({ spaceId: fx.space.id, sessionId: 'session-stranger' })
  assert.equal(batchMember.totalManaged, 6)

  // Cancelled-only active coordination session cannot fall back to workspace member.
  fx.takeoverMainPlan({ mainNumber: 400, mainTitle: '已取消主单400', sessionId: 'session-manager-a', children: [] })
  const ref400 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#400`)
  fx.intakeStore.setCoordinationSession({
    ref: ref400, spaceId: fx.space.id, sessionId: 'session-cancelled-coord', workspaceId: fx.workspace.id, reason: 'opened',
  })
  fx.workspace.sessionIds.push('session-cancelled-coord')
  const intakePath = path.join(fx.stateDir, 'intakes.json')
  const diskDoc = JSON.parse(fs.readFileSync(intakePath, 'utf8'))
  const rec400 = diskDoc.intakes.find(i => i.number === 400)
  rec400.scope = { state: 'cancelled', cancelledAt: new Date().toISOString(), reason: 'cancelled-for-test' }
  rec400.cancelled = true
  fs.writeFileSync(intakePath, JSON.stringify(diskDoc, null, 2))
  const taskReturnCancelled = createTaskReturnService({
    stateDir: fx.stateDir,
    store: fx.hiveStore,
    intakeStore: openIntakeStore(intakePath),
    executionStore: fx.executionStore,
    consult: { async injectStatus(n) { n.beforeInject?.(); notices.push(n); return { accepted: true } } },
    ctx: { workspaceRegistry: host.registry },
  })
  await assert.rejects(
    () => taskReturnCancelled.getBatchSummary({ spaceId: fx.space.id, sessionId: 'session-cancelled-coord' }),
    err => err?.code === 'UNAUTHORIZED_SESSION',
  )

  // --- Part B: archived & left-workspace enforcement ---
  const jointSource = openJointSource({ agreementsFile: path.join(fx.stateDir, 'fix334-joint-agreements.json'), evidenceFile: path.join(fx.stateDir, 'fix334-joint-evidence.json') })
  jointSource.registerAgreement({
    spaceId: fx.space.id, mainKey: ref100.repoKey, mainNumber: 100,
    jointId: 'joint-fix334', repos: [fx.repo.repoKey], summary: 'fix334 联验', phase: 'pre-merge',
  })
  const candStoreView = {
    list: () => [{
      id: 'cand-100', spaceId: fx.space.id, mainKey: ref100.repoKey, mainNumber: 100, repoKey: fx.repo.repoKey,
      status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, complete: true,
      headCommit: COMMIT_A, targetBranch: 'dev', headBranch: 'iter/100', createdAt: new Date().toISOString(),
      pr: { number: 1100, url: 'https://github.com/acme-org/user-service/pull/1100' },
      sources: [{ issueKey: ref101.key, changedFiles: ['src/auth/login.js'] }], risks: [], gaps: [], drift: { advancedFiles: [] },
    }],
  }

  // Positive baseline: active open1 can handback, adjust scope, and query progress.
  const hbOk = await handbackJointEvidence({
    space: spaceNow, intake: fx.intakeStore.getTakeover(ref100), agent: agent1,
    workspaceRegistry: host.registry, sessionController: host.sessionController, intakeStore: fx.intakeStore,
    jointSource, candidateStore: candStoreView, repoKey: fx.repo.repoKey,
    jointId: 'joint-fix334', command: 'node --test ok', exitCode: 0, commit: COMMIT_A,
  })
  assert.equal(hbOk.handback.actor, 'main-issue-session')
  const shortRepo = `${fx.repo.owner}/${fx.repo.repo}`
  const adjOk = await executeScopeAdjustment({
    listSpaces: () => fx.hiveStore.listSpaces(), workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
    agent: makeScopeAgent(agent1, `${shortRepo}#100 追加 ${shortRepo}#103`),
    reference: ref100.url, readIssue: stubReadIssue,
  })
  assert.equal(adjOk.adjustments.length, 1)
  assert.equal(fx.intakeStore.getTakeover(ref100).mainSessionId, 'session-manager-a')

  // Archive open1 (remains in workspace.sessionIds): ALL 4 paths must reject with zero writes.
  const actBeforeArchive = fx.intakeStore.getTakeover(ref100).activity.length
  host.archived.add(open1.sessionId)
  assert.throws(() => assertMainIssueSessionAuthorized({
    space: spaceNow, rootIntake: fx.intakeStore.getTakeover(ref100), targetIntake: fx.intakeStore.getTakeover(ref100),
    agent: agent1, workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: agent1, reference: ref100.url, readIssue: stubReadIssue,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => executeScopeAdjustment({
    listSpaces: () => fx.hiveStore.listSpaces(), workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
    agent: makeScopeAgent(agent1, `${shortRepo}#100 追加 ${shortRepo}#104`),
    reference: ref100.url, readIssue: stubReadIssue,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => handbackJointEvidence({
    space: spaceNow, intake: fx.intakeStore.getTakeover(ref100), agent: agent1,
    workspaceRegistry: host.registry, sessionController: host.sessionController, intakeStore: fx.intakeStore,
    jointSource, candidateStore: candStoreView, repoKey: fx.repo.repoKey,
    jointId: 'joint-fix334', command: 'node --test archived', exitCode: 0, commit: COMMIT_A,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent1 }), err => err?.code === 'UNAUTHORIZED_SESSION')
  assert.equal(fx.intakeStore.getTakeover(ref100).activity.length, actBeforeArchive)
  host.archived.delete(open1.sessionId)

  // Archive manager & repo owner: progress/scope/handback/batch must also reject.
  host.archived.add('session-manager-a')
  await assert.rejects(() => executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: mgrAgent, reference: ref100.url, readIssue: stubReadIssue,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => executeScopeAdjustment({
    listSpaces: () => fx.hiveStore.listSpaces(), workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
    agent: makeScopeAgent(mgrAgent, `${shortRepo}#100 追加 ${shortRepo}#104`),
    reference: ref100.url, readIssue: stubReadIssue,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => handbackJointEvidence({
    space: spaceNow, intake: fx.intakeStore.getTakeover(ref100), agent: mgrAgent,
    workspaceRegistry: host.registry, sessionController: host.sessionController, intakeStore: fx.intakeStore,
    jointSource, candidateStore: candStoreView, repoKey: fx.repo.repoKey,
    jointId: 'joint-fix334', command: 'node --test archived-mgr', exitCode: 0, commit: COMMIT_A,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: mgrAgent }), err => err?.code === 'UNAUTHORIZED_SESSION')
  host.archived.delete('session-manager-a')

  host.archived.add('session-owner-1')
  await assert.rejects(() => handbackJointEvidence({
    space: spaceNow, intake: fx.intakeStore.getTakeover(ref100), agent: ownerAgent,
    workspaceRegistry: host.registry, sessionController: host.sessionController, intakeStore: fx.intakeStore,
    jointSource, candidateStore: candStoreView, repoKey: fx.repo.repoKey,
    jointId: 'joint-fix334', command: 'node --test archived-owner', exitCode: 0, commit: COMMIT_A,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_ARCHIVED')
  await assert.rejects(() => taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: ownerAgent }), err => err?.code === 'UNAUTHORIZED_SESSION')
  host.archived.delete('session-owner-1')

  // Remove open2 from coordination workspace: ALL 4 paths must reject with zero writes.
  const wsIdx = fx.workspace.sessionIds.indexOf(open2.sessionId)
  assert.ok(wsIdx >= 0)
  fx.workspace.sessionIds.splice(wsIdx, 1)
  const act200Before = fx.intakeStore.getTakeover(ref200).activity.length
  assert.throws(() => assertMainIssueSessionAuthorized({
    space: spaceNow, rootIntake: fx.intakeStore.getTakeover(ref200), targetIntake: fx.intakeStore.getTakeover(ref200),
    agent: agent2, workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
  }), err => err?.code === 'WORKSPACE_MISMATCH')
  await assert.rejects(() => executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: agent2, reference: ref200.url, readIssue: stubReadIssue,
  }), err => err?.code === 'SPACE_ACCESS_DENIED' || err?.code === 'WORKSPACE_MISMATCH')
  await assert.rejects(() => executeScopeAdjustment({
    listSpaces: () => fx.hiveStore.listSpaces(), workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
    agent: makeScopeAgent(agent2, `${shortRepo}#200 追加 ${shortRepo}#204`),
    reference: ref200.url, readIssue: stubReadIssue,
  }), err => err?.code === 'SPACE_ACCESS_DENIED' || err?.code === 'WORKSPACE_MISMATCH')
  await assert.rejects(() => handbackJointEvidence({
    space: spaceNow, intake: fx.intakeStore.getTakeover(ref200), agent: agent2,
    workspaceRegistry: host.registry, sessionController: host.sessionController, intakeStore: fx.intakeStore,
    jointSource, candidateStore: candStoreView, repoKey: fx.repo.repoKey,
    jointId: 'joint-fix334', command: 'node --test departed', exitCode: 0, commit: COMMIT_A,
  }), err => err?.code === 'WORKSPACE_MISMATCH')
  await assert.rejects(() => taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent2 }), err => err?.code === 'SPACE_ACCESS_DENIED')
  assert.equal(fx.intakeStore.getTakeover(ref200).activity.length, act200Before)
  fx.workspace.sessionIds.push(open2.sessionId)

  // --- Part C: retired main-issue session MUST NOT fall back to workspace member ---
  await remote.newMainIssueChat(fx.repo.repoKey, 100, open1.sessionId)
  assert.ok(fx.workspace.sessionIds.includes(open1.sessionId), 'retired session remains in workspace to test non-fallback')
  const act100Before = fx.intakeStore.getTakeover(ref100).activity.length
  const act101Before = fx.intakeStore.getTakeover(ref101).activity.length
  const act200BeforeRet = fx.intakeStore.getTakeover(ref200).activity.length
  for (const targetRef of [ref100, ref101, ref200]) {
    await assert.rejects(() => executeProgressQuery({
      workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
      workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
      agent: agent1, reference: targetRef.url, readIssue: stubReadIssue,
    }), err => err?.code === 'MAIN_ISSUE_SESSION_RETIRED')
  }
  // Standalone #300 also remains closed to retired main-issue session.
  await assert.rejects(() => executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: agent1, reference: ref300.url, readIssue: stubReadIssue,
  }))
  assert.equal(fx.intakeStore.getTakeover(ref100).activity.length, act100Before)
  assert.equal(fx.intakeStore.getTakeover(ref101).activity.length, act101Before)
  assert.equal(fx.intakeStore.getTakeover(ref200).activity.length, act200BeforeRet)
  await assert.rejects(() => executeScopeAdjustment({
    listSpaces: () => fx.hiveStore.listSpaces(), workspaceRegistry: host.registry, intakeStore: fx.intakeStore,
    agent: makeScopeAgent(agent1, `${shortRepo}#100 追加 ${shortRepo}#104`),
    reference: ref100.url, readIssue: stubReadIssue,
  }), err => err?.code === 'MAIN_ISSUE_SESSION_RETIRED')
  await assert.rejects(() => taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent1 }), err => err?.code === 'UNAUTHORIZED_SESSION')

  // Current manager & active #200 remain healthy after open1 retires.
  const mgrProg = await executeProgressQuery({
    workingDirectory: fx.repoPath, listSpaces: () => fx.hiveStore.listSpaces(),
    workspaceRegistry: host.registry, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    agent: mgrAgent, reference: ref100.url, readIssue: stubReadIssue,
  })
  assert.equal(mgrProg.found, true)
  const batch200After = await taskReturn.getBatchSummary({ spaceId: fx.space.id, agent: agent2 })
  assert.deepEqual(batch200After.items.map(i => i.issueKey).sort(), [ref200.key, ref201.key, ref202.key].sort())
  void root100; void ref102
})
