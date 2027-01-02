// #332 Issue discussion & pointer-only coordination reminders (end-to-end integration tests).
// Uses the real #330 user-module temp repo fixture and fake gh REST server;
// never touches daily instances, Home Repo state, or real GitHub remotes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { createHiveCatalog } from '../../plugin/dsh-ghost-hive/lib/tool-catalog.js'
import { createUserModuleFixture, makeIssue } from '../fixtures/user-module-coordination.mjs'
import { resumeManagement } from '../resume-management.mjs'
import { makeGitHub } from '../work-record/helpers.mjs'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openManagedPollStore } from '../../plugin/dsh-ghost-hive/lib/poll/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createManagedPollService } from '../../plugin/dsh-ghost-hive/lib/managed/poll-service.js'
import { prepareIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { executeSyncIssuePlan, renderIssuePlanResult } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { findSameRepoActiveIssues } from '../../plugin/dsh-ghost-hive/lib/owner/repo-issues.js'
import { dispatchIssueExecution, buildDispatchPrompt } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { recoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/recovery.js'
import { createEventNotificationService, EVENT_WAKE_OBSERVATION_PREFIX } from '../../plugin/dsh-ghost-hive/lib/automation/event-rules.js'
import {
  ISSUE_COORDINATION_PREFIX,
  ISSUE_COORDINATION_SOURCE_KIND,
  planDivisionFingerprint,
  hasPlanDivisionContent,
  planDivisionChanged,
  evaluateCommentPlanStatus,
  isSameRepoActiveTicketIn,
  formatDiscussionMarker,
  parseDiscussionMarker,
  formatCommentWriteBlock,
  buildIssueCoordinationBoundaryLines,
  renderIssueDiscussionRead,
  assembleDispatchCoordination,
  executeReadIssueDiscussion,
  executePostIssueDiscussion,
  createIssueCoordinationService,
} from '../../plugin/dsh-ghost-hive/lib/coordination/issue-discussion.js'

const T0 = Date.parse('2026-12-26T10:00:00.000Z')

function setupScene(t, { withActiveExecutor = true, withReset = true, withResetExecutor = false, worktreesMap = null } = {}) {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块迭代',
    children: [
      { number: 101, title: '登录功能', body: '完成登录流程。' },
      ...(withReset ? [{ number: 102, title: '重置密码', body: '完成重置密码流程。' }] : []),
    ],
  })
  const loginWt = fx.createTicketWorktree({
    number: 101,
    branch: 'issue/101-login',
    files: { 'src/auth/login.js': 'export function login() { return "wip" }\n' },
  })
  if (withActiveExecutor) {
    const rec = fx.registerRunningExecution({
      number: 101,
      sessionId: 'session-exec-login',
      worktreePath: loginWt.wtPath,
      branch: 'issue/101-login',
      worktreeId: loginWt.wtRecord.record.id,
    })
    fx.executionStore.update(rec.id, next => {
      if (next.sessions?.length) next.sessions[next.sessions.length - 1].workspaceId = 'ws-wt-101'
    })
  }
  let resetWt = null
  if (withReset && withResetExecutor) {
    resetWt = fx.createTicketWorktree({
      number: 102,
      branch: 'issue/102-reset',
      files: { 'src/auth/reset-password.js': 'export function resetPassword() { return "wip" }\n' },
    })
    fx.registerRunningExecution({
      number: 102,
      sessionId: 'session-exec-reset',
      worktreePath: resetWt.wtPath,
      branch: 'issue/102-reset',
      worktreeId: resetWt.wtRecord.record.id,
    })
  }
  const loginPlanV1 = {
    goal: '登录功能；修改范围：src/auth/login.js, src/auth/session.js',
    note: '暂不改：src/auth/reset-password.js；接续：#102 完成后联调',
    steps: [
      { id: 's1', title: '共享分工：认证（负责：登录 #101）· 范围：认证 · 暂不改：src/auth/reset-password.js · 何时接续：#102 完成后联调', status: 'in_progress', owner: 'executor-login', responsibility: 'self' },
      { id: 's2', title: '共享 session 校验', status: 'pending', owner: 'executor-login', responsibility: 'self' },
    ],
  }
  const planRecord = fx.savePlan({ number: 101, planInput: loginPlanV1 })
  const ref101 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`)
  const ref102 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`)
  const preparedV1 = prepareIssuePlan(ref101, loginPlanV1)

  const injected = new Map()
  const prompts = []
  const sessionIds = new Set(['session-owner-1', 'session-exec-login', 'session-exec-reset', 'session-manager-a'])
  const agentOf = id => {
    if (!sessionIds.has(id)) return undefined
    return {
      status: 'idle',
      session: { id, header: { id, cwd: id === 'session-exec-login' ? loginWt.wtPath : id === 'session-exec-reset' && resetWt ? resetWt.wtPath : fx.repoPath } },
      inject(msg) {
        if (!injected.has(id)) injected.set(id, [])
        injected.get(id).push(msg)
      },
    }
  }
  const wtWorkspace101 = {
    id: 'ws-wt-101',
    path: loginWt.wtPath,
    title: 'issue-101',
    sessionIds: ['session-exec-login'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const extraWorkspaces = new Map()
  const workspaceRegistry = {
    list: () => [{ ...fx.workspace, sessionIds: [...sessionIds].filter(id => id !== 'session-exec-login') }, wtWorkspace101, ...extraWorkspaces.values()],
    get: id => id === fx.workspace.id
      ? { ...fx.workspace, sessionIds: [...sessionIds].filter(id => id !== 'session-exec-login') }
      : (id === wtWorkspace101.id ? wtWorkspace101 : extraWorkspaces.get(id)),
    async create(dir, title) {
      const ws = { id: 'ws-' + (extraWorkspaces.size + 1), path: dir, title, sessionIds: [], async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) } }
      extraWorkspaces.set(ws.id, ws)
      return ws
    },
    archivedSessionIds: [],
  }
  const sessionEvents = new Map()
  const sessionController = {
    async prompt(...args) {
      prompts.push(args)
      const req = args[0]
      const list = sessionEvents.get(req.sessionId) ?? []
      list.push({ seq: list.length + 1, type: 'user/message', time: nowMs, data: { source: { rpcId: req.requestId }, message: { role: 'user', content: req.content } } })
      sessionEvents.set(req.sessionId, list)
      return { accepted: true }
    },
    async events({ sessionId }) { return { records: sessionEvents.get(sessionId) ?? [] } },
    async state({ sessionId }) { return { running: false, queue: [], pendingInput: [] } },
    async list() {
      return {
        items: [...sessionIds].map(sessionId => ({
          sessionId,
          cwd: sessionId === 'session-exec-login' ? loginWt.wtPath : sessionId === 'session-exec-reset' && resetWt ? resetWt.wtPath : fx.repoPath,
        })),
      }
    },
  }
  const ctx = {
    get: name => ({
      agents: { get: agentOf },
      sessionController,
      workspaceRegistry,
      logger: { warn: () => {} },
    })[name],
  }
  const pollStore = openManagedPollStore(path.join(fx.stateDir, 'poll.json'))
  let nowMs = T0
  let ghComments = [
    { commentId: '101', rawId: '101', url: `${ref101.url}#issuecomment-101`, author: 'hive-owner', body: preparedV1.markdown, createdAt: new Date(T0 - 60_000).toISOString() },
  ]
  const issueDoc = {
    ...makeIssue(fx.repo, 101, '登录功能', '完成登录流程。').issue,
    state: 'OPEN',
  }
  const pollService = createManagedPollService({
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    pollStore,
    workRecordStore: fx.workRecordStore,
    executionStore: fx.executionStore,
    exec: async () => ({ stdout: '' }),
    now: () => new Date(nowMs),
    readIssue: async ({ ref }) => {
      const intake = fx.intakeStore.getTakeover(ref)
      return {
        ...makeIssue(fx.repo, ref.number, intake?.baseline?.title ?? intake?.title ?? issueDoc.title, intake?.baseline?.body ?? '完成流程。').issue,
        state: 'OPEN',
        number: ref.number,
        key: ref.key,
        url: ref.url,
      }
    },
    readComments: async ({ ref }) => ({
      viewer: 'fixture-bot',
      comments: ref.number === 101 ? structuredClone(ghComments) : [],
      issueState: 'OPEN',
    }),
  })
  const coordination = createIssueCoordinationService({
    ctx,
    stateDir: fx.stateDir,
    pollStore,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    workRecordStore: fx.workRecordStore,
    logger: { warn: () => {} },
    now: () => nowMs,
    canDeliver: () => true,
  })
  t.after(() => { pollService.dispose(); coordination.dispose() })
  return {
    fx,
    ref101,
    ref102,
    loginWt,
    resetWt,
    loginPlanV1,
    preparedV1,
    planRecord,
    pollStore,
    pollService,
    coordination,
    ctx,
    injected,
    prompts,
    workspaceRegistry,
    sessionController,
    sessionEvents,
    sessionIds,
    getComments: () => ghComments,
    setComments: next => { ghComments = next },
    advanceMs: ms => { nowMs += ms },
    nowMs: () => nowMs,
    agentOf,
  }
}

function makeFakeGhFromRepo(repo, { viewer = 'fixture-bot', commentsByIssue = {} } = {}) {
  const slug = `${repo.owner}/${repo.repo}`
  const gh = makeGitHub({ viewer })
  gh.addRepo(slug)
  const add = (num, title, comments = []) => {
    const ref = parseIssueReference(`${slug}#${num}`)
    gh.addIssue(ref, { title, body: '保持原单范围。', comments })
    return ref
  }
  for (const [num, comments] of Object.entries(commentsByIssue)) {
    add(Number(num), `工单 #${num}`, comments)
  }
  const baseExec = gh.exec
  gh.exec = async (cmd, args = []) => {
    if (cmd === 'gh' && args[0] === 'api' && args.includes('PATCH')) {
      const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')
      const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(endpoint)
      if (!m) throw Object.assign(new Error('unexpected PATCH endpoint: ' + endpoint), { code: 1 })
      const key = `github.com/${m[1]}#` + [...gh.issues.values()].find(i => i.comments.some(c => c.id === Number(m[2])))?.number
      const commentId = Number(m[2])
      const inputFile = args[args.indexOf('--input') + 1]
      const payload = JSON.parse(fs.readFileSync(inputFile, 'utf8'))
      gh.setCommentBody(key, commentId, payload.body)
      const updated = gh.issues.get(key).comments.find(c => c.id === commentId)
      return { stdout: JSON.stringify(gh.restComment(updated)) }
    }
    return baseExec(cmd, args)
  }
  return { gh, slug, add }
}

test('planDivisionFingerprint supports #331 step formats and ignores status-only changes', () => {
  const ownerV1 = {
    goal: '登录功能',
    steps: [{
      id: 's1',
      title: '共享分工：认证（负责：#101）· 范围：认证 · 暂不改：src/auth/reset-password.js · 何时接续：#102 完成后联调',
      status: 'pending',
      owner: 'executor-login',
      responsibility: 'self',
    }],
  }
  const statusOnly = {
    ...ownerV1,
    steps: [{ ...ownerV1.steps[0], status: 'completed' }],
  }
  const ownerScopeChanged = {
    ...ownerV1,
    steps: [{
      ...ownerV1.steps[0],
      title: '共享分工：认证（负责：#101）· 范围：认证、会话 · 暂不改：src/auth/bind-email.js · 何时接续：#103 完成后联调',
    }],
  }
  const refV1 = {
    goal: '重置密码',
    steps: [{
      id: 'r1',
      title: '引用共享分工：认证（负责：#101）· 下一步：等待 #101 结论 · 暂不改：src/auth/session.js · 何时接续：#101 合入后',
      status: 'blocked',
      owner: 'executor-reset',
      responsibility: 'delegated',
    }],
  }
  const refNextChanged = {
    ...refV1,
    steps: [{
      ...refV1.steps[0],
      title: '引用共享分工：认证（负责：#101）· 下一步：引用 #101 提交联调 · 暂不改：src/auth/session.js · 何时接续：#101 合入后',
    }],
  }
  assert.equal(planDivisionFingerprint(ownerV1), planDivisionFingerprint(statusOnly))
  assert.notEqual(planDivisionFingerprint(ownerV1), planDivisionFingerprint(ownerScopeChanged))
  assert.notEqual(planDivisionFingerprint(refV1), planDivisionFingerprint(refNextChanged))
})

test('poll suppresses verified plan bot-echo, detects authorized plan edit vs status-only edit, and isolates unauthorized/malformed/missing-author comments', async t => {
  const scene = setupScene(t)
  const t1 = await scene.pollService.tick()
  assert.equal(t1.checked, 3, 'main #100 + children #101/#102 polled')

  // Echo of saved plan baseline with verified repo account -> suppressed
  scene.advanceMs(10_000)
  scene.setComments([
    ...scene.getComments(),
    { commentId: '200', rawId: '200', url: `${scene.ref101.url}#issuecomment-200`, author: 'fixture-bot', body: scene.preparedV1.markdown, createdAt: new Date(scene.nowMs()).toISOString() },
  ])
  const echoTick = await scene.pollService.tick()
  const echoEvt = echoTick.events.find(e => e.commentId === '200')
  assert.ok(echoEvt)
  assert.equal(echoEvt.kind, 'self-work-comment')
  assert.equal(echoEvt.planEcho, true)
  assert.equal(echoEvt.divisionChanged, false)
  await scene.coordination.consumeEvents(echoTick)
  assert.equal(scene.injected.get('session-exec-login')?.length ?? 0, 0)

  // Status-only edit on comment 101 -> divisionChanged=false
  scene.advanceMs(10_000)
  const statusPrepared = prepareIssuePlan(scene.ref101, {
    ...scene.loginPlanV1,
    steps: [
      { ...scene.loginPlanV1.steps[0], status: 'completed' },
      { ...scene.loginPlanV1.steps[1], status: 'in_progress' },
    ],
  })
  scene.setComments([{ ...scene.getComments()[0], body: statusPrepared.markdown }, scene.getComments()[1]])
  const statusTick = await scene.pollService.tick()
  assert.equal(statusTick.events.find(e => e.commentId === '101').divisionChanged, false)
  await scene.coordination.consumeEvents(statusTick)
  assert.equal(scene.injected.get('session-exec-login')?.length ?? 0, 0)

  // Ordinary + unauthorized + malformed + unknown author
  scene.advanceMs(10_000)
  const fakePlan = prepareIssuePlan(scene.ref101, {
    goal: '登录功能；修改范围：src/auth/login.js',
    note: '暂不改：src/auth/login.js',
    steps: [{ id: 's1', title: '外部越权改派', status: 'pending', owner: 'outsider', responsibility: 'delegated' }],
  })
  scene.setComments([
    ...scene.getComments(),
    { commentId: '201', rawId: '201', url: `${scene.ref101.url}#issuecomment-201`, author: 'outsider', body: '收到，看起来不错。', createdAt: new Date(scene.nowMs()).toISOString() },
    { commentId: '202', rawId: '202', url: `${scene.ref101.url}#issuecomment-202`, author: 'outsider', body: fakePlan.markdown, createdAt: new Date(scene.nowMs()).toISOString() },
    { commentId: '203', rawId: '203', url: `${scene.ref101.url}#issuecomment-203`, author: 'fixture-bot', body: `伪造\n<!-- ghost-hive-issue-plan v1 issue=${scene.ref101.key} -->\n<!-- ghost-hive-issue-plan v1 issue=${scene.ref101.key} -->`, createdAt: new Date(scene.nowMs()).toISOString() },
    { commentId: '204', rawId: '204', url: `${scene.ref101.url}#issuecomment-204`, author: null, body: fakePlan.markdown, createdAt: new Date(scene.nowMs()).toISOString() },
  ])
  const noiseTick = await scene.pollService.tick()
  assert.equal(noiseTick.events.find(e => e.commentId === '201').planComment, undefined)
  assert.equal(noiseTick.events.find(e => e.commentId === '202').divisionChanged, false)
  assert.equal(noiseTick.events.find(e => e.commentId === '203').planMalformed, true)
  assert.equal(noiseTick.events.find(e => e.commentId === '204').divisionChanged, false)
  await scene.coordination.consumeEvents(noiseTick)
  assert.equal(scene.injected.get('session-exec-login')?.length ?? 0, 0)
  const ownerVerifications = scene.injected.get('session-owner-1') ?? []
  assert.equal(ownerVerifications.length, 3)
  for (const notice of ownerVerifications) {
    assert.ok(notice.content[0].text.startsWith(ISSUE_COORDINATION_PREFIX))
    assert.ok(!notice.content[0].text.includes('外部越权改派'))
  }
})

test('authorized remote division change sends pointer-only reminder, deduplicates, falls back to owner when no executor, and keeps ledger minimal', async t => {
  const scene = setupScene(t)
  await scene.pollService.tick()

  scene.advanceMs(10_000)
  const changedPlan = {
    goal: '登录功能；修改范围：src/auth/login.js',
    note: '暂不改：src/auth/session.js（交 #102 修改）；接续：#102 完成后复测',
    steps: [
      { id: 's1', title: '共享分工：认证（负责：#102）· 范围：session · 暂不改：src/auth/login.js · 何时接续：#102 完成后复测', status: 'blocked', owner: 'executor-reset', responsibility: 'delegated', link: `${scene.fx.repo.owner}/${scene.fx.repo.repo}#102` },
    ],
  }
  const changedPrepared = prepareIssuePlan(scene.ref101, changedPlan)
  scene.setComments([{ ...scene.getComments()[0], author: 'fixture-bot', body: changedPrepared.markdown }])
  const tick = await scene.pollService.tick()
  await scene.coordination.consumeEvents(tick)

  const execMsgs = scene.injected.get('session-exec-login') ?? []
  assert.equal(execMsgs.length, 1)
  assert.equal(execMsgs[0].source.kind, ISSUE_COORDINATION_SOURCE_KIND)
  const raw = execMsgs[0].content[0].text
  const payload = JSON.parse(raw.slice(ISSUE_COORDINATION_PREFIX.length))
  assert.equal(payload.commentUrl, `${scene.ref101.url}#issuecomment-101`)
  assert.equal(payload.planDigest, changedPrepared.digest)
  assert.equal(payload.yieldsWriteOwnership, false)
  assert.ok(!raw.includes('引用共享分工'))

  // Replay does not re-wake
  await scene.coordination.consumeEvents(tick)
  assert.equal(scene.injected.get('session-exec-login').length, 1)

  // Check simplified ledger schema on disk
  const disk = JSON.parse(fs.readFileSync(path.join(scene.fx.stateDir, 'issue-coordination.json'), 'utf8'))
  const storedRow = Object.values(disk.deliveries)[0]
  assert.equal('issueUrl' in storedRow, false, 'redundant issueUrl omitted from ledger')
  assert.equal('planComment' in storedRow, false, 'redundant planComment omitted from ledger')
  assert.equal('dedupeKey' in storedRow, false, 'redundant dedupeKey omitted from ledger')
  const storedLatest = Object.values(disk.latestPlan)[0]
  assert.equal('spaceId' in storedLatest, false, 'redundant spaceId omitted from latestPlan entry')
  assert.equal('issueKey' in storedLatest, false, 'redundant issueKey omitted from latestPlan entry')

  // No active executor falls back to owner
  const noExec = setupScene(t, { withActiveExecutor: false })
  await noExec.pollService.tick()
  noExec.advanceMs(10_000)
  noExec.setComments([{ ...noExec.getComments()[0], author: 'fixture-bot', body: changedPrepared.markdown }])
  const tick2 = await noExec.pollService.tick()
  await noExec.coordination.consumeEvents(tick2)
  assert.equal(noExec.injected.get('session-exec-login')?.length ?? 0, 0)
  const ownerPayload = JSON.parse(noExec.injected.get('session-owner-1')[0].content[0].text.slice(ISSUE_COORDINATION_PREFIX.length))
  assert.equal(ownerPayload.targetRole, 'owner')
  assert.equal(ownerPayload.fallbackFrom, 'executor-missing')
})

test('real executeSyncIssuePlan local division change notifies ONCE and subsequent poll echo never duplicates; permission denial uses formatCommentWriteBlock', async t => {
  const scene = setupScene(t, { withResetExecutor: true })
  const { gh, slug, add } = makeFakeGhFromRepo(scene.fx.repo, { viewer: 'fixture-bot' })
  // Seed remote issue #101 with v1 plan comment matching local baseline
  const ghRef101 = add(101, '登录功能')
  const seeded = gh.addComment(ghRef101.key, { author: 'fixture-bot', body: scene.preparedV1.markdown, createdAt: new Date(T0 - 60_000).toISOString() })
  scene.fx.savePlan({
    number: 101,
    planInput: scene.loginPlanV1,
  })
  // Align local baseline rawId/url with fake gh comment id 1000
  const planKey = scene.planRecord.workKey
  const savedRec = scene.fx.workRecordStore.get(scene.ref101.key, planKey)
  savedRec.baseline.comment = { rawId: String(seeded.id), url: seeded.url, author: 'fixture-bot', digest: scene.preparedV1.digest }
  scene.fx.workRecordStore.save(savedRec)

  // Baseline poll sees seeded comment
  scene.setComments([{ commentId: String(seeded.id), rawId: String(seeded.id), url: seeded.url, author: 'fixture-bot', body: scene.preparedV1.markdown, createdAt: seeded.createdAt }])
  await scene.pollService.tick()

  // Local write updates division to v2 through real executeSyncIssuePlan
  const v2Plan = {
    goal: '登录功能；修改范围：src/auth/login.js',
    note: '暂不改：src/auth/session.js（交 #102 修改）；接续：#102 完成后复测',
    steps: [
      { id: 's1', title: '共享分工：认证（负责：#102）· 范围：session · 暂不改：src/auth/login.js · 何时接续：#102 完成后复测', status: 'in_progress', owner: 'executor-reset', responsibility: 'delegated', link: `${slug}#102` },
    ],
  }
  const syncRes = await executeSyncIssuePlan({
    reference: scene.ref101.key,
    action: 'update',
    expectedCommentDigest: scene.preparedV1.digest,
    plan: v2Plan,
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    workStore: scene.fx.workRecordStore,
    issueCoordination: scene.coordination,
    exec: gh.exec,
    agent: scene.fx.agent('session-owner-1', scene.fx.repoPath),
  })
  assert.equal(syncRes.verified, true)
  assert.equal(syncRes.wrote, true)
  assert.equal(syncRes.coordinationChange?.divisionChanged, true)
  assert.equal(scene.injected.get('session-exec-login')?.length ?? 0, 1, 'local plan write notified active executor immediately once')

  // Subsequent poll sees the exact same v2 comment as bot echo -> ZERO duplicate notification
  scene.advanceMs(10_000)
  const v2Body = gh.commentBody(ghRef101.key, seeded.id)
  scene.setComments([{ commentId: String(seeded.id), rawId: String(seeded.id), url: seeded.url, author: 'fixture-bot', body: v2Body, createdAt: seeded.createdAt }])
  const echoTick = await scene.pollService.tick()
  const echoEvt = echoTick.events.find(e => e.commentId === String(seeded.id))
  assert.equal(echoEvt.kind, 'self-work-comment')
  assert.equal(echoEvt.planEcho, true)
  await scene.coordination.consumeEvents(echoTick)
  assert.equal(scene.injected.get('session-exec-login').length, 1, 'poll echo does NOT double-notify after local plan write')

  // Permission-denied write on executeSyncIssuePlan uses formatCommentWriteBlock
  gh.setRepo(slug, { permissions: { pull: false, push: false, admin: false } })
  const denied = await executeSyncIssuePlan({
    reference: scene.ref101.key,
    action: 'update',
    expectedCommentDigest: syncRes.comment.digest,
    plan: { ...v2Plan, note: '暂不改：src/auth/bind-email.js' },
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    workStore: scene.fx.workRecordStore,
    exec: gh.exec,
    agent: scene.fx.agent('session-owner-1', scene.fx.repoPath),
  })
  assert.equal(denied.status, 'needs-decision')
  assert.equal(denied.gap.code, 'REPO_PERMISSION_DENIED')
  assert.equal(denied.gap.blocked, true)
  assert.equal(denied.gap.effective, false)
  assert.match(renderIssuePlanResult(denied), /未写入的口头结论不生效/)
})

test('real cross-issue discussion: B asks on A, A replies on A, B reminded by link and re-reads; poll does not duplicate; unauthorized/ordinary/cross-repo rejected', async t => {
  const scene = setupScene(t, { withResetExecutor: true })
  const { gh, slug, add } = makeFakeGhFromRepo(scene.fx.repo, { viewer: 'fixture-bot' })
  add(101, '登录功能')
  add(102, '重置密码')

  await scene.pollService.tick()
  scene.setComments([])

  // 1. B (#102) asks a question directly on A (#101)
  const askRes = await executePostIssueDiscussion({
    reference: scene.ref101.key,
    kind: 'question',
    toTicket: scene.ref101.key,
    body: '共享 session.js 预计哪个提交可联调？请附提交哈希。',
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    issueCoordination: scene.coordination,
    exec: gh.exec,
    agent: scene.fx.agent('session-exec-reset', scene.resetWt.wtPath),
  })
  assert.equal(askRes.status, 'posted')
  assert.equal(askRes.verified, true)
  assert.equal(askRes.comment.fromTicket, scene.ref102.key)
  assert.equal(askRes.comment.toTicket, scene.ref101.key)

  // A received pointer-only reminder pointing to A's comment URL without body text
  const aMsgs = scene.injected.get('session-exec-login') ?? []
  assert.equal(aMsgs.length, 1)
  const aRaw = aMsgs[0].content[0].text
  const aPayload = JSON.parse(aRaw.slice(ISSUE_COORDINATION_PREFIX.length))
  assert.equal(aPayload.reason, 'discussion-question')
  assert.equal(aPayload.issueKey, scene.ref101.key)
  assert.equal(aPayload.targetIssueKey, scene.ref101.key)
  assert.equal(aPayload.fromTicket, scene.ref102.key)
  assert.equal(aPayload.commentUrl, askRes.comment.url)
  assert.ok(!aRaw.includes('session.js 预计哪个提交'), 'pointer reminder never copies question text')

  // 2. A reads A's thread and replies on A citing B (#102)
  const aRead = await executeReadIssueDiscussion({
    reference: scene.ref101.key,
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    exec: gh.exec,
    agent: scene.fx.agent('session-exec-login', scene.loginWt.wtPath),
  })
  assert.equal(aRead.comments.length, 1)
  assert.equal(aRead.comments[0].discussion.valid, true)

  const replyRes = await executePostIssueDiscussion({
    reference: scene.ref101.key,
    kind: 'reply',
    toTicket: scene.ref102.key,
    replyTo: askRes.comment.commentId,
    body: '已在提交 1234abcd 完成 session 校验，请按此版本复核。',
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    issueCoordination: scene.coordination,
    exec: gh.exec,
    agent: scene.fx.agent('session-exec-login', scene.loginWt.wtPath),
  })
  assert.equal(replyRes.status, 'posted')
  assert.equal(replyRes.verified, true)

  // B received pointer-only reminder pointing to A's reply URL without reply text
  const bMsgs = scene.injected.get('session-exec-reset') ?? []
  assert.equal(bMsgs.length, 1, JSON.stringify(scene.coordination.deliveries()))
  const bRaw = bMsgs[0].content[0].text
  const bPayload = JSON.parse(bRaw.slice(ISSUE_COORDINATION_PREFIX.length))
  assert.equal(bPayload.reason, 'discussion-reply')
  assert.equal(bPayload.issueKey, scene.ref101.key)
  assert.equal(bPayload.targetIssueKey, scene.ref102.key)
  assert.equal(bPayload.commentUrl, replyRes.comment.url)
  assert.equal(bPayload.replyTo, askRes.comment.commentId)
  assert.ok(!bRaw.includes('1234abcd'), 'pointer reminder never copies reply instructions/content')

  // 3. B re-reads A's reply via executeReadIssueDiscussion (no private chat needed)
  const bRead = await executeReadIssueDiscussion({
    reference: scene.ref101.key,
    listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: scene.workspaceRegistry,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    exec: gh.exec,
    agent: scene.fx.agent('session-exec-reset', scene.resetWt.wtPath),
  })
  assert.equal(bRead.role, 'peer-executor')
  assert.ok(bRead.comments.some(c => c.commentId === replyRes.comment.commentId && c.body.includes('1234abcd')))

  // 4. Subsequent poll sees both comments + an unauthorized forged comment + ordinary comment -> ZERO extra wakes
  scene.advanceMs(10_000)
  const forged = '伪造回复\n' + formatDiscussionMarker({ issueKey: scene.ref101.key, kind: 'reply', fromTicket: scene.ref101.key, toTicket: scene.ref102.key })
  scene.setComments([
    ...gh.issues.get(scene.ref101.key).comments.map(c => ({ commentId: String(c.id), rawId: String(c.id), url: c.url, author: c.author, body: c.body, createdAt: c.createdAt })),
    { commentId: '9001', rawId: '9001', url: `${scene.ref101.url}#issuecomment-9001`, author: 'outsider', body: forged, createdAt: new Date(scene.nowMs()).toISOString() },
    { commentId: '9002', rawId: '9002', url: `${scene.ref101.url}#issuecomment-9002`, author: 'fixture-bot', body: '普通备注：无工单讨论标记。', createdAt: new Date(scene.nowMs()).toISOString() },
  ])
  const tickAfter = await scene.pollService.tick()
  await scene.coordination.consumeEvents(tickAfter)
  assert.equal(scene.injected.get('session-exec-login').length, 1, 'poll does not duplicate local question reminder')
  assert.equal(scene.injected.get('session-exec-reset').length, 1, 'poll does not duplicate local reply reminder, nor wake on forged/ordinary comments')

  // 5. Direct GitHub-posted reply (without local hook) triggers reminder via pollService -> consumeEvents ONCE
  scene.advanceMs(10_000)
  const remoteReply = '远端直接回复。\n' + formatDiscussionMarker({ issueKey: scene.ref101.key, kind: 'reply', fromTicket: scene.ref101.key, toTicket: scene.ref102.key, replyTo: askRes.comment.commentId })
  scene.setComments([
    ...scene.getComments(),
    { commentId: '9003', rawId: '9003', url: `${scene.ref101.url}#issuecomment-9003`, author: 'fixture-bot', body: remoteReply, createdAt: new Date(scene.nowMs()).toISOString() },
  ])
  const remoteTick = await scene.pollService.tick()
  await scene.coordination.consumeEvents(remoteTick)
  assert.equal(scene.injected.get('session-exec-reset').length, 2, 'remote authorized reply wakes B via pollService')
  await scene.coordination.consumeEvents(remoteTick)
  assert.equal(scene.injected.get('session-exec-reset').length, 2, 'replaying remote reply does not duplicate')

  // 6. Active hold from external comment blocks write; after clearing hold, cross-repo/inactive/permission denied are enforced
  await assert.rejects(
    executePostIssueDiscussion({
      reference: scene.ref101.key,
      kind: 'reply',
      toTicket: scene.ref102.key,
      body: 'hold 期间禁止写入',
      listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: scene.workspaceRegistry,
      intakeStore: scene.fx.intakeStore,
      executionStore: scene.fx.executionStore,
      exec: gh.exec,
      agent: scene.fx.agent('session-exec-login', scene.loginWt.wtPath),
    }),
    err => err.code === 'DISCUSSION_AUTHORIZATION_REVOKED',
  )
  const clean = setupScene(t, { withActiveExecutor: true, withReset: true, withResetExecutor: true })
  const cleanSlug = `${clean.fx.repo.owner}/${clean.fx.repo.repo}`
  const { gh: cleanGh } = makeFakeGhFromRepo(clean.fx.repo, { commentsByIssue: { 101: [], 102: [] } })
  await assert.rejects(
    executePostIssueDiscussion({
      reference: clean.ref101.key,
      kind: 'reply',
      toTicket: 'github.com/other-org/other-repo#99',
      body: '跨仓回复',
      listSpaces: () => clean.fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: clean.workspaceRegistry,
      intakeStore: clean.fx.intakeStore,
      executionStore: clean.fx.executionStore,
      exec: cleanGh.exec,
      agent: clean.fx.agent('session-exec-login', clean.loginWt.wtPath),
    }),
    err => err.code === 'DISCUSSION_CROSS_REPO_FORBIDDEN',
  )
  await assert.rejects(
    executePostIssueDiscussion({
      reference: clean.ref101.key,
      kind: 'reply',
      toTicket: `${cleanSlug}#999`,
      body: '非在办目标',
      listSpaces: () => clean.fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: clean.workspaceRegistry,
      intakeStore: clean.fx.intakeStore,
      executionStore: clean.fx.executionStore,
      exec: cleanGh.exec,
      agent: clean.fx.agent('session-exec-login', clean.loginWt.wtPath),
    }),
    err => err.code === 'DISCUSSION_TARGET_INACTIVE',
  )
  cleanGh.setRepo(cleanSlug, { permissions: { pull: false, push: false, admin: false } })
  const blocked = await executePostIssueDiscussion({
    reference: clean.ref101.key,
    kind: 'reply',
    toTicket: clean.ref102.key,
    body: '无权限评论',
    listSpaces: () => clean.fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: clean.workspaceRegistry,
    intakeStore: clean.fx.intakeStore,
    executionStore: clean.fx.executionStore,
    exec: cleanGh.exec,
    agent: clean.fx.agent('session-exec-login', clean.loginWt.wtPath),
  })
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.effective, false)
  assert.equal(blocked.gap.code, 'REPO_PERMISSION_DENIED')
  assert.match(blocked.gap.message, /未写入的口头结论不生效/)

  assert.equal(parseDiscussionMarker(`bad\n${formatDiscussionMarker({ issueKey: scene.ref101.key, kind: 'reply', fromTicket: scene.ref101.key, toTicket: scene.ref102.key })}`, scene.ref102.key).valid, false)
})

test('real dispatchIssueExecution injects assembled coordination boundary, blocks stale expectedPlanDigest, and real workRecordStore.get(issueKey, workKey) works in recheckBeforeAction & recovery', async t => {
  const scene = setupScene(t, { withActiveExecutor: false })
  scene.fx.takeoverStandalone({
    number: 103,
    title: '绑定邮箱',
    body: 'SECRET_STANDALONE_BODY_SHOULD_NOT_LEAK',
  })

  // Real dispatchIssueExecution with workRecordStore + issueCoordination + listSpaces
  const intake101 = scene.fx.intakeStore.getTakeover(scene.ref101)
  const slot101 = { status: 'granted', slotId: 'slot-101-real', spaceId: scene.fx.space.id, issueKey: scene.ref101.key }
  const dispatched = await dispatchIssueExecution({
    space: scene.fx.space,
    intake: intake101,
    slot: slot101,
    intakeStore: scene.fx.intakeStore,
    worktreeStore: scene.fx.worktreeStore,
    executionStore: scene.fx.executionStore,
    sessionController: scene.sessionController,
    workspaceRegistry: scene.workspaceRegistry,
    agents: { get: scene.agentOf },
    subagents: null,
    originalSessionId: null,
    prepareWorktree: async () => ({ record: scene.fx.worktreeStore.list().find(w => w.number === 101) }),
    workRecordStore: scene.fx.workRecordStore,
    issueCoordination: scene.coordination,
    listSpaces: opts => scene.fx.hiveStore.listSpaces(opts),
    deliveryId: 'dlv-real-101',
    instruction: '开始实现。',
    openNewSession: null,
  }).catch(err => ({ __err: err }))

  // Note: session creation may be unavailable in minimal mock if no createSession; verify directly via existing active session path
  if (dispatched?.__err) {
    // Seed an active execution with rejected prior delivery so redispatch uses the real session
    const execRec = scene.fx.registerRunningExecution({
      number: 101,
      sessionId: 'session-exec-login',
      worktreePath: scene.loginWt.wtPath,
      branch: 'issue/101-login',
      worktreeId: scene.loginWt.wtRecord.record.id,
      status: 'failed',
    })
    scene.fx.executionStore.update(execRec.id, next => {
      next.deliveries = [{ id: 'old-dlv', sessionId: 'session-exec-login', requestedAt: new Date(T0 - 5000).toISOString(), status: 'rejected', endKind: 'error', endSeq: null }]
      if (next.seats?.length) next.seats[next.seats.length - 1].deliveryId = 'old-dlv'
      if (next.sessions?.length) next.sessions[next.sessions.length - 1].workspaceId = 'ws-wt-101'
      next.worktreePath = scene.loginWt.wtPath
      next.worktreeId = scene.loginWt.wtRecord.record.id
      next.branch = 'issue/101-login'
    })
    scene.fx.executionStore.releaseSeat(execRec.id, { reason: 'rejected' })

    // Real dispatchIssueExecution with originalSessionId passes coordination to sessionController.prompt!
    const realRec = await dispatchIssueExecution({
      space: scene.fx.space,
      intake: intake101,
      slot: slot101,
      intakeStore: scene.fx.intakeStore,
      worktreeStore: scene.fx.worktreeStore,
      executionStore: scene.fx.executionStore,
      sessionController: scene.sessionController,
      workspaceRegistry: scene.workspaceRegistry,
      agents: { get: scene.agentOf },
      subagents: null,
      originalSessionId: 'session-exec-login',
      prepareWorktree: async () => ({ record: scene.loginWt.wtRecord.record }),
      workRecordStore: scene.fx.workRecordStore,
      issueCoordination: scene.coordination,
      listSpaces: opts => scene.fx.hiveStore.listSpaces(opts),
      deliveryId: 'dlv-real-101-b',
      instruction: '开始实现。',
    })
    assert.equal(realRec.status, 'dispatched')
    assert.equal(scene.prompts.length, 1)
    const sentPrompt = scene.prompts[0][0].content[0].text
    assert.ok(sentPrompt.includes('本单分工与边界'), 'real dispatch prompt includes assembled coordination boundary')
    assert.ok(sentPrompt.includes('src/auth/login.js'), 'real dispatch prompt includes own declared scope')
    assert.ok(sentPrompt.includes('src/auth/reset-password.js'), 'real dispatch prompt includes #331 doNotModify')
    assert.ok(sentPrompt.includes('#102 完成后联调'), 'real dispatch prompt includes #331 何时接续')
    assert.ok(sentPrompt.includes('acme-org/user-service#103'), 'real dispatch prompt includes #330 same-repo active issue')
    assert.ok(!sentPrompt.includes('SECRET_STANDALONE_BODY_SHOULD_NOT_LEAK'), 'real dispatch prompt never leaks private standalone body')

    // Real workRecordStore.get(issueKey, workKey) 2-arg check in recheckBeforeAction!
    const directCheck = scene.coordination.recheckBeforeAction({
      spaceId: scene.fx.space.id,
      issueKey: scene.ref101.key,
      expectedPlanDigest: 'f'.repeat(64),
    })
    assert.equal(directCheck.latestPlanDigest, scene.preparedV1.digest, 'reads real 2-arg workRecordStore.get(issueKey, workKey)')
    assert.equal(directCheck.stale, true)
    assert.equal(directCheck.needsReread, true)

    // Real recoverIssueExecution inspect attaches coordinationRecheck and redispatch rejects stale plan
    scene.fx.executionStore.update(realRec.id, next => {
      next.planContinuation = { planDigest: 'f'.repeat(64) }
      next.deliveries = [{ id: 'old-dlv-2', sessionId: 'session-exec-login', requestedAt: new Date(T0 - 5000).toISOString(), status: 'rejected', endKind: 'error', endSeq: null }]
      next.status = 'failed'
    })
    const inspected = await recoverIssueExecution({
      repoKey: scene.fx.repo.repoKey,
      number: 101,
      action: 'inspect',
      executionStore: scene.fx.executionStore,
      intakeStore: scene.fx.intakeStore,
      sessionController: scene.sessionController,
      agents: { get: scene.agentOf },
      workspaceRegistry: scene.workspaceRegistry,
      worktreeStore: scene.fx.worktreeStore,
      workRecordStore: scene.fx.workRecordStore,
      issueCoordination: scene.coordination,
      listSpaces: opts => scene.fx.hiveStore.listSpaces(opts),
      resolveSpace: () => scene.fx.space,
    })
    assert.equal(inspected.coordinationRecheck.stale, true)
    assert.equal(inspected.coordinationRecheck.latestPlanDigest, scene.preparedV1.digest)

    await assert.rejects(
      recoverIssueExecution({
        repoKey: scene.fx.repo.repoKey,
        number: 101,
        action: 'redispatch',
        executionStore: scene.fx.executionStore,
        intakeStore: scene.fx.intakeStore,
        sessionController: scene.sessionController,
        agents: { get: scene.agentOf },
        workspaceRegistry: scene.workspaceRegistry,
        worktreeStore: scene.fx.worktreeStore,
        workRecordStore: scene.fx.workRecordStore,
        issueCoordination: scene.coordination,
        listSpaces: opts => scene.fx.hiveStore.listSpaces(opts),
        resolveSpace: () => scene.fx.space,
      }),
      err => err.code === 'RECOVERY_PLAN_STALE',
    )

    // Real dispatchIssueExecution with stale expectedPlanDigest fails closed with COORDINATION_PLAN_STALE
    scene.fx.executionStore.releaseSeat(realRec.id, { reason: 'reset-for-stale-test' })
    await assert.rejects(
      dispatchIssueExecution({
        space: scene.fx.space,
        intake: intake101,
        slot: slot101,
        intakeStore: scene.fx.intakeStore,
        worktreeStore: scene.fx.worktreeStore,
        executionStore: scene.fx.executionStore,
        sessionController: scene.sessionController,
        workspaceRegistry: scene.workspaceRegistry,
        agents: { get: scene.agentOf },
        subagents: null,
        originalSessionId: 'session-exec-login',
        prepareWorktree: async () => ({ record: scene.loginWt.wtRecord.record }),
        workRecordStore: scene.fx.workRecordStore,
        issueCoordination: scene.coordination,
        listSpaces: opts => scene.fx.hiveStore.listSpaces(opts),
        expectedPlanDigest: 'f'.repeat(64),
        deliveryId: 'dlv-stale-101',
      }),
      err => err.code === 'COORDINATION_PLAN_STALE',
    )
  } else {
    assert.ok(scene.prompts.length >= 1)
  }
})

function installMockGhBinary(t, { owner, repo, viewer = 'fixture-bot', initialComments = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-mock-gh-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const statePath = path.join(dir, 'gh-state.json')
  const callsPath = path.join(dir, 'gh-calls.ndjson')
  const state = {
    nextId: 500,
    viewer,
    owner: owner.toLowerCase(),
    repo: repo.toLowerCase(),
    commentsByIssue: structuredClone(initialComments),
    permissions: { pull: true, push: true, admin: true },
  }
  fs.writeFileSync(statePath, JSON.stringify(state))
  fs.writeFileSync(callsPath, '')
  const ghBin = path.join(dir, 'gh')
  const ghBody = function mockGhMain(sp, cp) {
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    fs.appendFileSync(cp, JSON.stringify(args) + String.fromCharCode(10))
    const state = JSON.parse(fs.readFileSync(sp, 'utf8'))
    const save = () => { const tmp = sp + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, sp) }
    if (args[0] === 'auth' && args[1] === 'status') { process.exit(0) }
    if (args[0] === 'api') {
      const target = (args.find(a => a === 'user' || a.startsWith('repos/')) || '').split('?')[0]
      if (target === 'user') { process.stdout.write(args.includes('--jq') ? state.viewer + String.fromCharCode(10) : JSON.stringify({ login: state.viewer })); process.exit(0) }
      const parts = target.split('/')
      if (parts[0] === 'repos' && parts.length === 3) { process.stdout.write(JSON.stringify({ full_name: parts[1] + '/' + parts[2], name: parts[2], owner: { login: parts[1] }, archived: false, has_issues: true, default_branch: 'dev', permissions: state.permissions })); process.exit(0) }
      if (parts[0] === 'repos' && parts.length === 6 && parts[3] === 'issues' && parts[5] === 'comments') { const list = state.commentsByIssue[parts[4]] || []; process.stdout.write(JSON.stringify(args.includes('--slurp') ? [list] : list)); process.exit(0) }
      if (parts[0] === 'repos' && parts.length === 5 && parts[3] === 'issues') { const title = Number(parts[4]) === 101 ? '登录功能' : (Number(parts[4]) === 102 ? '重置密码' : '工单 #' + parts[4]); process.stdout.write(JSON.stringify({ number: Number(parts[4]), title, body: '保持原单范围。', state: 'open', locked: false, comments: (state.commentsByIssue[parts[4]] || []).length, html_url: 'https://github.com/' + parts[1] + '/' + parts[2] + '/issues/' + parts[4], user: { login: state.viewer }, created_at: '2026-12-26T09:00:00Z', updated_at: '2026-12-26T09:00:00Z' })); process.exit(0) }
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      const num = Number(args[2])
      const title = num === 101 ? '登录功能' : (num === 102 ? '重置密码' : '工单 #' + num)
      process.stdout.write(JSON.stringify({ number: num, title, body: '保持原单范围。', state: 'OPEN', stateReason: null, labels: [], url: 'https://github.com/' + state.owner + '/' + state.repo + '/issues/' + num, author: { login: state.viewer }, createdAt: '2026-12-26T09:00:00Z', updatedAt: '2026-12-26T09:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [], closedByPullRequestsReferences: [] }))
      process.exit(0)
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      const num = String(args[2])
      const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
      const id = state.nextId++
      const url = 'https://github.com/' + state.owner + '/' + state.repo + '/issues/' + num + '#issuecomment-' + id
      if (!state.commentsByIssue[num]) state.commentsByIssue[num] = []
      state.commentsByIssue[num].push({ id, html_url: url, url, user: { login: state.viewer }, body, created_at: new Date().toISOString() })
      save()
      process.stdout.write(url + String.fromCharCode(10))
      process.exit(0)
    }
    process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + String.fromCharCode(10))
    process.exit(1)
  }
  const script = '#!/usr/bin/env node' + String.fromCharCode(10) + '(' + ghBody.toString() + ')(' + JSON.stringify(statePath) + ',' + JSON.stringify(callsPath) + ')' + String.fromCharCode(10)
  fs.writeFileSync(ghBin, script, { mode: 0o755 })
  const prevPath = process.env.PATH
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM
  process.env.PATH = dir + path.delimiter + (prevPath ?? '')
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    process.env.PATH = prevPath
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys
  })
  const readCalls = () => fs.readFileSync(callsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  return {
    readState: () => ({ ...JSON.parse(fs.readFileSync(statePath, 'utf8')), calls: readCalls() }),
    postCalls: () => readCalls().filter(a => a[0] === 'issue' && a[1] === 'comment'),
  }
}

function bootHiveForDiscussion(t, { fx, loginWt, resetWt, workRecordPolicy = undefined }) {
  const prevProfileDir = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevProfileDir
  })
  const injected = new Map()
  const sessionIds = new Set(['session-owner-1', 'session-exec-login', 'session-exec-reset', 'session-manager-a', 'session-stranger'])
  const agentOf = id => {
    if (!sessionIds.has(id)) return undefined
    const cwd = id === 'session-exec-login' ? loginWt.wtPath : (id === 'session-exec-reset' ? resetWt.wtPath : fx.repoPath)
    return {
      status: 'idle',
      session: { id, header: { id, cwd } },
      inject(msg) {
        if (!injected.has(id)) injected.set(id, [])
        injected.get(id).push(msg)
      },
    }
  }
  const captured = []
  let catalogSource = null
  const noop = () => {}
  const stubs = {
    tools: { include: s => { catalogSource = s }, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: id => id === fx.workspace.id ? { ...fx.workspace, sessionIds: [...sessionIds] } : undefined, list: () => [{ ...fx.workspace, sessionIds: [...sessionIds] }], archivedSessionIds: [] },
    sessionController: { async events() { return { records: [] } }, async state() { return { running: false, queue: [], pendingInput: [] } }, async list() { return { items: [] } } },
    sessions: {},
    agents: { get: agentOf },
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const disposers = []
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: fn => { if (typeof fn === 'function') { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    reflect: { provide: noop },
    [Context.services]: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  t.after(() => { for (const d of disposers) { try { d() } catch {} } })
  apply(ctx, { stateDir: fx.stateDir, ...(workRecordPolicy !== undefined ? { workRecordPolicy } : {}) })
  const allTools = catalogSource ? catalogSource.getAll() : captured
  const tool = name => allTools.find(item => item.name === name)
  return { allTools, tool, injected, agentOf, ctx }
}

test('real apply() registers hive_read/post_issue_discussion in execution & records catalogs and runs B-asks-A-replies-reads with poll dedupe and policy/auth gates', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块总单',
    children: [
      { number: 101, title: '登录功能' },
      { number: 102, title: '重置密码' },
    ],
  })
  const loginWt = fx.createTicketWorktree({ number: 101, branch: 'issue/101-login', files: { 'src/auth/login.js': 'export const login = () => 1\n' } })
  const resetWt = fx.createTicketWorktree({ number: 102, branch: 'issue/102-reset', files: { 'src/auth/reset-password.js': 'export const reset = () => 1\n' } })
  const exec101 = fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: loginWt.wtPath, branch: 'issue/101-login', worktreeId: loginWt.wtRecord.record.id })
  const exec102 = fx.registerRunningExecution({ number: 102, sessionId: 'session-exec-reset', worktreePath: resetWt.wtPath, branch: 'issue/102-reset', worktreeId: resetWt.wtRecord.record.id })
  const ref101 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`)
  const ref102 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`)
  const mockGh = installMockGhBinary(t, { owner: fx.repo.owner, repo: fx.repo.repo })

  const host = bootHiveForDiscussion(t, { fx, loginWt, resetWt })
  await resumeManagement(host.tool('hive_lifecycle'), 'session-manager-a', fx.repoPath)
  const readTool = host.tool('hive_read_issue_discussion')
  const postTool = host.tool('hive_post_issue_discussion')
  assert.ok(readTool, 'apply() must register hive_read_issue_discussion')
  assert.ok(postTool, 'apply() must register hive_post_issue_discussion')

  // Verify catalog visibility: execution sees both immediately; records includes both <=12; owner unchanged at 7.
  const checkRole = role => {
    let source
    const catalog = createHiveCatalog({ include(s) { source = s } }, () => role)
    host.allTools.filter(item => item.name !== 'hive_tools').forEach(catalog.register)
    catalog.install()
    return { source, names: source.getAll({ id: role + '-check' }).map(item => item.name) }
  }
  const execCat = checkRole('execution')
  assert.equal(execCat.names.length, 6, 'execution default catalog remains 6 tools')
  const execPicker = execCat.source.get('hive_tools', { id: 'exec-check' })
  assert.match(execPicker.description, /discussion/)
  const execDisc = await execPicker.execute({ group: 'discussion' }, { agent: { id: 'exec-check' } })
  assert.ok(execDisc.tools.includes('hive_list_repo_active_issues'))
  assert.ok(execDisc.tools.includes('hive_read_issue_discussion'))
  assert.ok(execDisc.tools.includes('hive_post_issue_discussion'))
  assert.ok(execDisc.tools.length <= 12)
  const ownerCat = checkRole('owner')
  assert.equal(ownerCat.names.length, 6, 'owner default catalog remains 6 tools')
  const ownerDisc = await ownerCat.source.get('hive_tools', { id: 'owner-check' }).execute({ group: 'discussion' }, { agent: { id: 'owner-check' } })
  assert.ok(ownerDisc.tools.includes('hive_list_repo_active_issues'))
  assert.ok(ownerDisc.tools.includes('hive_read_issue_discussion'))
  assert.ok(ownerDisc.tools.includes('hive_post_issue_discussion'))
  assert.ok(ownerDisc.tools.length <= 12)
  const recordsLoaded = await checkRole('manager').source.get('hive_tools', { id: 'manager-check' }).execute({ group: 'records' }, { agent: { id: 'manager-check' } })
  assert.ok(recordsLoaded.tools.length <= 12, 'manager/records remains <= 12 tools')

  // 1. B asks on A via real apply()-registered tool
  const askRes = await postTool.execute({
    reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
    kind: 'question',
    toTicket: `${fx.repo.owner}/${fx.repo.repo}#101`,
    body: '请问 session token 字段名是否定稿 SECRET_ASK_BODY_991？',
  }, { agent: host.agentOf('session-exec-reset') })
  assert.equal(askRes.status, 'posted', JSON.stringify(askRes))
  assert.equal(askRes.verified, true)
  assert.match(postTool.output.render({}, askRes)[0].text, /已写入并读回核实/)
  assert.equal(host.injected.get('session-exec-login')?.length, 1, 'A receives pointer-only reminder immediately')
  const aRaw = host.injected.get('session-exec-login')[0].content[0].text
  assert.ok(!aRaw.includes('SECRET_ASK_BODY_991'), 'reminder never leaks question body')

  // 2. A reads A via real apply()-registered tool
  const aRead = await readTool.execute({ reference: ref101.key }, { agent: host.agentOf('session-exec-login') })
  assert.equal(aRead.comments.length, 1)
  assert.ok(aRead.comments[0].body.includes('SECRET_ASK_BODY_991'))
  assert.deepEqual(aRead.effects, { grantsPermission: false, changesRequirements: false, yieldsWriteOwnership: false })
  assert.match(readTool.output.render({}, aRead)[0].text, /不授予权限/)

  // 3. A replies on A to B via real apply()-registered tool
  const replyRes = await postTool.execute({
    reference: ref101.key,
    kind: 'reply',
    toTicket: ref102.key,
    replyTo: askRes.comment.commentId,
    body: '字段名定稿为 sid SECRET_REPLY_BODY_882。',
  }, { agent: host.agentOf('session-exec-login') })
  assert.equal(replyRes.status, 'posted')
  assert.equal(replyRes.verified, true)
  assert.equal(host.injected.get('session-exec-reset')?.length, 1, 'B receives pointer-only reminder immediately')
  const bRaw = host.injected.get('session-exec-reset')[0].content[0].text
  assert.ok(!bRaw.includes('SECRET_REPLY_BODY_882'), 'reminder never leaks reply body')

  // 4. B reads A's reply via real apply()-registered tool
  const bRead = await readTool.execute({ reference: ref101.key }, { agent: host.agentOf('session-exec-reset') })
  assert.equal(bRead.comments.length, 2)
  assert.ok(bRead.comments[1].body.includes('SECRET_REPLY_BODY_882'))

  // 5. Polling those exact remote comments against the persisted stateDir coordination ledger NEVER duplicates reminders!
  const ghComments = mockGh.readState().commentsByIssue['101'].map(c => ({
    commentId: String(c.id),
    rawId: String(c.id),
    url: c.html_url,
    author: c.user.login,
    body: c.body,
    createdAt: c.created_at,
  }))
  const pollStore = openManagedPollStore(path.join(fx.stateDir, 'poll-dedupe.json'))
  const pollSvc = createManagedPollService({
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    pollStore,
    workRecordStore: fx.workRecordStore,
    executionStore: fx.executionStore,
    exec: async () => ({ stdout: '' }),
    now: () => new Date(T0 + 60_000),
    readIssue: async ({ ref }) => { const tk = fx.intakeStore.getTakeover(ref); return { ...makeIssue(fx.repo, ref.number, tk?.baseline?.title ?? (ref.number === 101 ? '登录功能' : '重置密码'), tk?.baseline?.body ?? '保持原单范围。').issue, state: 'OPEN', number: ref.number, key: ref.key, url: ref.url } },
    readComments: async ({ ref }) => ({ viewer: 'fixture-bot', comments: ref.number === 101 ? ghComments : [], issueState: 'OPEN' }),
  })
  const coord2 = createIssueCoordinationService({
    ctx: host.ctx,
    stateDir: fx.stateDir,
    pollStore,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    workRecordStore: fx.workRecordStore,
    logger: { warn: () => {} },
    now: () => T0 + 60_000,
    canDeliver: () => true,
  })
  t.after(() => { pollSvc.dispose(); coord2.dispose() })
  const dedupeTick = await pollSvc.tick()
  await coord2.consumeEvents(dedupeTick)
  assert.equal(host.injected.get('session-exec-login').length, 1, 'poll does not re-remind A for local B question')
  assert.equal(host.injected.get('session-exec-reset').length, 1, 'poll does not re-remind B for local A reply')

  // 6. Unauthorized callers rejected (stranger, subagent, cross-repo)
  const postsBeforeRejects = mockGh.postCalls().length
  await assert.rejects(
    readTool.execute({ reference: ref101.key }, { agent: host.agentOf('session-stranger') }),
    err => err.code === 'DISCUSSION_ACCESS_DENIED',
  )
  await assert.rejects(
    postTool.execute({ reference: ref101.key, kind: 'question', toTicket: ref101.key, body: '越权' }, { agent: host.agentOf('session-stranger') }),
    err => err.code === 'DISCUSSION_ACCESS_DENIED',
  )
  await assert.rejects(
    postTool.execute({ reference: ref101.key, kind: 'question', toTicket: ref101.key, body: '子代理越权' }, { agent: { session: { id: 'sub-1', header: { id: 'sub-1', origin: 'subagent', parentSession: 'session-exec-login', cwd: loginWt.wtPath } } } }),
    err => err.code === 'DISCUSSION_SESSION_REQUIRED',
  )
  await assert.rejects(
    postTool.execute({ reference: ref101.key, kind: 'reply', toTicket: 'github.com/other-org/other-repo#99', body: '跨仓' }, { agent: host.agentOf('session-exec-login') }),
    err => err.code === 'DISCUSSION_CROSS_REPO_FORBIDDEN',
  )
  assert.equal(mockGh.postCalls().length, postsBeforeRejects, 'rejected calls never write to GitHub')

  // 7. Manual gate / workRecordPolicy prohibition / paused space all block writes with zero GitHub POST
  const freshExecStore = openExecutionStore(path.join(fx.stateDir, 'executions.json'))
  freshExecStore.update(exec101.id, next => { next.manualGate = { active: true } })
  const gateHost = bootHiveForDiscussion(t, { fx, loginWt, resetWt })
  await assert.rejects(
    gateHost.tool('hive_post_issue_discussion').execute({ reference: ref101.key, kind: 'reply', toTicket: ref102.key, body: '门闩期间' }, { agent: gateHost.agentOf('session-exec-login') }),
    err => err.code === 'DISCUSSION_EXECUTION_STOPPED',
  )
  freshExecStore.update(exec101.id, next => { next.manualGate = null })
  assert.ok(exec102.id)

  const policyHost = bootHiveForDiscussion(t, {
    fx,
    loginWt,
    resetWt,
    workRecordPolicy: { prohibitions: [{ scope: 'issue', target: `${fx.repo.owner}/${fx.repo.repo}#101`, action: 'comment', reason: '宿主禁止讨论写入' }] },
  })
  const policyBlocked = await policyHost.tool('hive_post_issue_discussion').execute({
    reference: ref101.key,
    kind: 'reply',
    toTicket: ref102.key,
    body: '被策略禁止的回复',
  }, { agent: policyHost.agentOf('session-exec-login') })
  assert.equal(policyBlocked.status, 'blocked')
  assert.equal(policyBlocked.blocked, true)
  assert.equal(policyBlocked.effective, false)
  assert.equal(policyBlocked.gap.code, 'explicit-prohibition')
  assert.match(policyBlocked.gap.message, /未写入的口头结论不生效/)
  assert.equal(mockGh.postCalls().length, postsBeforeRejects, 'policy-blocked call never writes to GitHub')

  fx.hiveStore.setSpaceLifecycle({ spaceId: fx.space.id, state: 'paused' })
  const pausedHost = bootHiveForDiscussion(t, { fx, loginWt, resetWt })
  await assert.rejects(
    pausedHost.tool('hive_post_issue_discussion').execute({ reference: ref101.key, kind: 'reply', toTicket: ref102.key, body: '暂停空间' }, { agent: pausedHost.agentOf('session-exec-login') }),
    err => err.code === 'SPACE_PAUSED',
  )
})

test('fix332: division fingerprint detects interface contract, free-text baseline SHA, and waiting/blocked step changes while ignoring pure status progression', () => {
  const base = {
    goal: '登录功能',
    steps: [
      { id: 's1', title: '共享分工：认证（#101）· 接口约定：POST /auth/login v1 · 基线 a1b2c3d', status: 'pending', owner: 'executor-login', responsibility: 'self' },
      { id: 's2', title: '联调校验', status: 'pending', owner: 'executor-login', responsibility: 'self' },
    ],
  }
  const pureStatus = structuredClone(base)
  pureStatus.steps[0].status = 'in_progress'
  pureStatus.steps[1].status = 'completed'
  assert.equal(planDivisionFingerprint(pureStatus), planDivisionFingerprint(base), 'pure pending->in_progress->completed does not wake')

  const ifaceChanged = structuredClone(base)
  ifaceChanged.steps[0].title = '共享分工：认证（#101）· 接口约定：POST /auth/login v2 · 基线 a1b2c3d'
  assert.notEqual(planDivisionFingerprint(ifaceChanged), planDivisionFingerprint(base), 'interface contract change wakes')

  const shaChanged = structuredClone(base)
  shaChanged.steps[0].title = '共享分工：认证（#101）· 接口约定：POST /auth/login v1 · 基线 e4f5a6b'
  assert.notEqual(planDivisionFingerprint(shaChanged), planDivisionFingerprint(base), 'free-text baseline SHA change wakes')

  const waitingChanged = structuredClone(base)
  waitingChanged.steps[1].status = 'blocked'
  waitingChanged.steps[1].blocker = '等待 #102'
  assert.notEqual(planDivisionFingerprint(waitingChanged), planDivisionFingerprint(base), 'entering waiting/blocked wakes')

  const skeleton = { goal: '调查', steps: [{ id: 's1', title: '阅读源码', status: 'pending', responsibility: 'self' }] }
  assert.equal(hasPlanDivisionContent(skeleton), false, 'plain skeleton has no division content')
  assert.equal(planDivisionChanged(null, skeleton), false, 'first plain skeleton does not wake')
  assert.equal(hasPlanDivisionContent(base), true, 'first plan with division content is detected')
  assert.equal(planDivisionChanged(null, base), true, 'first plan with division content wakes')
})

test('fix332: first in-flight plan with division content notifies once locally and via poll without echo', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({ mainNumber: 100, mainTitle: '用户模块总单', children: [{ number: 101, title: '登录功能' }] })
  const wt = fx.createTicketWorktree({ number: 101, branch: 'issue/101-login' })
  fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt.wtPath, branch: 'issue/101-login', worktreeId: wt.wtRecord.record.id })
  const ref101 = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`)
  const firstDivisionPlan = {
    goal: '登录功能',
    steps: [{ id: 's1', title: '共享分工：认证（#101）· 接口约定：POST /auth/login v1 · 基线 dead1234', status: 'in_progress', owner: 'executor-login', responsibility: 'self' }],
  }
  const preparedFirst = prepareIssuePlan(ref101, firstDivisionPlan)
  const evalFirst = evaluateCommentPlanStatus({
    comment: { commentId: '701', author: 'fixture-bot', body: preparedFirst.markdown },
    ref: ref101,
    planRecord: null,
    priorSeen: null,
    expectedLogin: 'fixture-bot',
    accountVerified: true,
  })
  assert.equal(evalFirst.divisionChanged, true, 'first remote plan with division notifies')

  const injected = []
  const ctx = {
    get: name => ({
      agents: { get: id => id === 'session-exec-login' ? { status: 'idle', inject: m => injected.push(m) } : undefined },
      sessionController: { async events() { return { records: [] } } },
      workspaceRegistry: {
        get: id => id === fx.workspace.id ? { ...fx.workspace, sessionIds: ['session-owner-1', 'session-exec-login'] } : undefined,
        list: () => [{ ...fx.workspace, sessionIds: ['session-owner-1', 'session-exec-login'] }],
        archivedSessionIds: [],
      },
    })[name],
  }
  const coord = createIssueCoordinationService({ ctx, stateDir: fx.stateDir, store: fx.hiveStore, intakeStore: fx.intakeStore, executionStore: fx.executionStore, workRecordStore: fx.workRecordStore, canDeliver: () => true })
  t.after(() => coord.dispose())
  const { gh } = makeFakeGhFromRepo(fx.repo, { commentsByIssue: { 101: [] } })
  const synced = await executeSyncIssuePlan({
    reference: ref101.key,
    action: 'create',
    plan: firstDivisionPlan,
    listSpaces: () => fx.hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry: ctx.get('workspaceRegistry'),
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    workStore: fx.workRecordStore,
    issueCoordination: coord,
    exec: gh.exec,
    agent: fx.agent('session-owner-1', fx.repoPath),
  })
  assert.equal(synced.verified, true)
  assert.equal(synced.coordinationChange.divisionChanged, true, 'first local plan with division emits divisionChanged')
  assert.equal(injected.length, 1, 'executor receives first division reminder once')

  await coord.consumeEvents({
    events: [{
      id: `${ref101.key}/comment/${synced.comment.rawId}/echo`,
      issueKey: ref101.key,
      spaceId: fx.space.id,
      kind: 'comment',
      commentId: String(synced.comment.rawId),
      url: synced.comment.url,
      planComment: true,
      planAuthorized: true,
      planEcho: false,
      divisionChanged: true,
      planDigest: synced.comment.digest,
      divisionFingerprint: synced.coordinationChange.divisionFingerprint,
      at: new Date().toISOString(),
    }],
  })
  assert.equal(injected.length, 1, 'subsequent poll event with same (commentId, planDigest) never duplicates')
})

test('fix332: stripHtmlComments handles multiline, repeated, and unclosed comments; missing/empty space fails closed', async t => {
  const rendered = renderIssueDiscussionRead({
    issue: { reference: 'acme-org/user-service#101', url: 'https://github.com/acme-org/user-service/issues/101' },
    comments: [{
      commentId: '1',
      author: 'fixture-bot',
      url: 'https://github.com/acme-org/user-service/issues/101#issuecomment-1',
      body: '可见正文<!-- hidden\nmultiline -->中间<!-- ghost-hive-discussion v1 issue=github.com/acme-org/user-service#101 kind=reply from=a to=b -->尾<!-- unclosed secret',
    }],
  })
  assert.ok(rendered.includes('可见正文'))
  assert.ok(rendered.includes('中间'))
  assert.ok(!rendered.includes('hidden'))
  assert.ok(!rendered.includes('ghost-hive-discussion'))
  assert.ok(!rendered.includes('unclosed secret'))

  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({ mainNumber: 100, mainTitle: '用户模块总单', children: [{ number: 101, title: '登录功能' }, { number: 102, title: '重置密码' }] })
  const injected = []
  const ctx = {
    get: name => ({
      agents: { get: () => ({ status: 'idle', inject: m => injected.push(m) }) },
      sessionController: { async events() { return { records: [] } } },
      workspaceRegistry: { list: () => [{ ...fx.workspace, sessionIds: ['session-owner-1'] }], archivedSessionIds: [] },
    })[name],
  }
  const coord = createIssueCoordinationService({ ctx, stateDir: fx.stateDir, store: fx.hiveStore, intakeStore: fx.intakeStore, executionStore: fx.executionStore, canDeliver: () => true })
  t.after(() => coord.dispose())
  await coord.notifyLocalPlanChange({ spaceId: 'space-missing', issueKey: 'github.com/acme-org/user-service#101', commentId: '1', planDigest: 'a'.repeat(64), divisionChanged: true })
  await coord.notifyLocalDiscussionChange({ spaceId: '', issueKey: 'github.com/acme-org/user-service#101', toTicket: 'github.com/acme-org/user-service#102', kind: 'reply', commentId: '2', digest: 'b'.repeat(64) })
  await coord.consumeEvents({ events: [{ id: 'ev-missing-space', spaceId: 'space-missing', issueKey: 'github.com/acme-org/user-service#101', planComment: true, planAuthorized: true, divisionChanged: true, planDigest: 'c'.repeat(64), commentId: '3', at: new Date().toISOString() }] })
  assert.equal(coord.deliveries().length, 0, 'missing/empty space fails closed across all entrypoints')
  assert.equal(injected.length, 0)
})

test('fix332: restart reconciles stuck sending rows against durable session events/queue without duplicating or ignoring', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({ mainNumber: 100, mainTitle: '用户模块总单', children: [{ number: 101, title: '登录功能' }] })
  const wt = fx.createTicketWorktree({ number: 101, branch: 'issue/101-login' })
  fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt.wtPath, branch: 'issue/101-login', worktreeId: wt.wtRecord.record.id })
  const ledgerPath = path.join(fx.stateDir, 'issue-coordination.json')
  const nowIso = new Date().toISOString()
  const seed = {
    version: 1,
    deliveries: {
      'coord:landed': { id: 'coord:landed', spaceId: fx.space.id, issueKey: 'github.com/acme-org/user-service#101', targetIssueKey: 'github.com/acme-org/user-service#101', commentId: '1', reason: 'discussion-question', preferRole: 'executor', targetSessionId: 'session-exec-login', noticeStatus: 'sending', noticeAttempts: 1, noticeError: null, noticeDeliveredAt: null, updatedAt: nowIso },
      'coord:queued': { id: 'coord:queued', spaceId: fx.space.id, issueKey: 'github.com/acme-org/user-service#101', targetIssueKey: 'github.com/acme-org/user-service#101', commentId: '2', reason: 'discussion-question', preferRole: 'executor', targetSessionId: 'session-exec-login', noticeStatus: 'sending', noticeAttempts: 1, noticeError: null, noticeDeliveredAt: null, updatedAt: nowIso },
      'coord:missing': { id: 'coord:missing', spaceId: fx.space.id, issueKey: 'github.com/acme-org/user-service#101', targetIssueKey: 'github.com/acme-org/user-service#101', commentId: '3', reason: 'discussion-question', preferRole: 'executor', targetSessionId: 'session-exec-login', noticeStatus: 'sending', noticeAttempts: 1, noticeError: null, noticeDeliveredAt: null, updatedAt: nowIso },
    },
    latestPlan: {},
  }
  fs.writeFileSync(ledgerPath, JSON.stringify(seed, null, 2))

  const injected = []
  const eventsCalls = []
  const stateCalls = []
  let mode = 'unknown'
  const noticeMsg = deliveryId => ({
    source: { kind: ISSUE_COORDINATION_SOURCE_KIND, form: 'notice' },
    content: [{ type: 'text', text: ISSUE_COORDINATION_PREFIX + JSON.stringify({ deliveryId }) }],
  })
  const ctx = {
    get: name => ({
      agents: { get: id => id === 'session-exec-login' ? { status: 'idle', inject: m => injected.push(m.content[0].text) } : undefined },
      sessionController: {
        async events(req, signal) {
          eventsCalls.push({ req, isSignal: signal instanceof AbortSignal })
          assert.deepEqual(req?.address, { kind: 'session', sessionId: 'session-exec-login' })
          assert.equal(req?.maxMessages, 500)
          assert.ok(signal instanceof AbortSignal, 'events must pass AbortSignal')
          if (mode === 'unknown') return { unexpected: true }
          if (mode === 'empty') return { records: [], hasMore: false }
          if (mode === 'missing-hasmore') return { records: [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [noticeMsg('coord:landed')] } } }] }
          if (mode === 'truncated') return { truncated: true, hasMore: true, records: [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [noticeMsg('coord:landed')] } } }] }
          return {
            truncated: false,
            hasMore: false,
            records: [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [noticeMsg('coord:landed')] } } }],
          }
        },
        async state(req, signal) {
          stateCalls.push({ req, isSignal: signal instanceof AbortSignal })
          assert.deepEqual(req, { sessionId: 'session-exec-login' })
          assert.ok(signal instanceof AbortSignal, 'state must pass AbortSignal')
          return {
            queue: [noticeMsg('coord:queued')],
            pendingInput: [],
          }
        },
      },
      workspaceRegistry: { list: () => [{ ...fx.workspace, sessionIds: ['session-owner-1', 'session-exec-login'] }], archivedSessionIds: [] },
    })[name],
  }
  const coord = createIssueCoordinationService({ ctx, stateDir: fx.stateDir, store: fx.hiveStore, intakeStore: fx.intakeStore, executionStore: fx.executionStore, canDeliver: () => true })
  t.after(() => coord.dispose())

  // 1) Unknown response shape: keep all sending, never resend
  await coord.retry()
  let rows = Object.fromEntries(coord.deliveries().map(r => [r.id, r]))
  assert.equal(rows['coord:landed'].noticeStatus, 'sending')
  assert.equal(rows['coord:landed'].noticeError, 'event-log-unknown-shape')
  assert.equal(injected.length, 0)

  // 2) Missing hasMore=false: still proves landed match, leaves others unverified (never blindly re-sent)
  mode = 'missing-hasmore'
  await coord.retry()
  rows = Object.fromEntries(coord.deliveries().map(r => [r.id, r]))
  assert.equal(rows['coord:landed'].noticeStatus, 'delivered')
  assert.equal(rows['coord:queued'].noticeStatus, 'sending')
  assert.equal(rows['coord:queued'].noticeError, 'event-log-completeness-unknown')
  assert.equal(injected.length, 0)

  // 3) Truncated log: leaves remaining as sending (counted in missedCount, never blindly re-sent)
  mode = 'truncated'
  await coord.retry()
  rows = Object.fromEntries(coord.deliveries().map(r => [r.id, r]))
  assert.equal(rows['coord:missing'].noticeStatus, 'sending')
  assert.equal(rows['coord:missing'].noticeError, 'event-log-truncated')
  assert.equal(injected.length, 0)
  assert.equal(coord.recheckBeforeAction({ spaceId: fx.space.id, issueKey: 'github.com/acme-org/user-service#101' }).missedCount, 2)

  // 4) Empty records array with empty/unmatched state: still does not blindly re-send
  mode = 'empty'
  await coord.retry()
  rows = Object.fromEntries(coord.deliveries().map(r => [r.id, r]))
  assert.equal(rows['coord:queued'].noticeStatus, 'delivered')
  assert.equal(rows['coord:missing'].noticeStatus, 'sending')
  assert.equal(rows['coord:missing'].noticeError, 'event-log-empty')
  assert.equal(injected.length, 0)

  // 5) Complete non-empty log + complete state with no match -> resets to pending and delivers once
  mode = 'complete'
  await coord.retry()
  rows = Object.fromEntries(coord.deliveries().map(r => [r.id, r]))
  assert.equal(rows['coord:missing'].noticeStatus, 'delivered')
  assert.equal(injected.length, 1, 'only coord:missing was re-sent')
  assert.ok(injected[0].includes('coord:missing'))
  assert.ok(eventsCalls.length > 0 && stateCalls.length > 0)
})

test('fix332: peer write checks source ticket authorization, case-folds repoKey, unifies summary exclusion, and re-checks before POST (TOCTOU)', async t => {
  const scene = setupScene(t, { withActiveExecutor: true, withReset: true, withResetExecutor: true })
  const { gh } = makeFakeGhFromRepo(scene.fx.repo, { commentsByIssue: { 101: [], 102: [] } })
  const mainKey = `${scene.fx.repo.repoKey}#100`
  assert.equal(isSameRepoActiveTicketIn({ space: scene.fx.space, targetIssueKey: mainKey, threadRepoKey: 'GitHub.COM/Acme-Org/User-Service', intakeStore: scene.fx.intakeStore, executionStore: scene.fx.executionStore }), false, 'summary intake is never active discussion target')
  assert.equal(isSameRepoActiveTicketIn({ space: scene.fx.space, targetIssueKey: scene.ref101.key, threadRepoKey: 'GitHub.COM/Acme-Org/User-Service', intakeStore: scene.fx.intakeStore, executionStore: scene.fx.executionStore }), true, 'case-folded repoKey matches active ticket')

  // Source ticket B (102) has manualGate -> peer write rejected with DISCUSSION_EXECUTION_STOPPED
  const exec102 = scene.fx.executionStore.list().find(e => e.number === 102)
  scene.fx.executionStore.update(exec102.id, next => { next.manualGate = { active: true } })
  await assert.rejects(
    executePostIssueDiscussion({
      reference: scene.ref101.key,
      kind: 'question',
      toTicket: scene.ref101.key,
      body: '来源停止',
      listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: scene.workspaceRegistry,
      intakeStore: scene.fx.intakeStore,
      executionStore: scene.fx.executionStore,
      exec: gh.exec,
      agent: scene.fx.agent('session-exec-reset', scene.resetWt.wtPath),
    }),
    err => err.code === 'DISCUSSION_EXECUTION_STOPPED',
  )
  scene.fx.executionStore.update(exec102.id, next => { next.manualGate = null })

  // TOCTOU: space pauses DURING preflight readGitHubForRecord -> POST is aborted before writing
  let postCount = 0
  const baseExec = gh.exec
  const toctouExec = async (cmd, args = [], opts) => {
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'comment') postCount += 1
    if (cmd === 'gh' && args[0] === 'api' && String(args.find(a => a.startsWith('repos/')) ?? '').includes('/issues/101/comments')) {
      scene.fx.hiveStore.setSpaceLifecycle({ spaceId: scene.fx.space.id, state: 'paused' })
    }
    return baseExec(cmd, args, opts)
  }
  await assert.rejects(
    executePostIssueDiscussion({
      reference: scene.ref101.key,
      kind: 'question',
      toTicket: scene.ref101.key,
      body: '竞态暂停',
      listSpaces: () => scene.fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: scene.workspaceRegistry,
      intakeStore: scene.fx.intakeStore,
      executionStore: scene.fx.executionStore,
      exec: toctouExec,
      agent: scene.fx.agent('session-exec-reset', scene.resetWt.wtPath),
    }),
    err => err.code === 'SPACE_PAUSED',
  )
  assert.equal(postCount, 0, 'pre-send recheck stops POST when space pauses mid-preflight')
})

test('fix332 M2: assembleDispatchCoordination tolerates space:null by resolving from listSpaces without throwing', async () => {
  const result = await assembleDispatchCoordination({
    space: null,
    record: { spaceId: 's', issueKey: 'github.com/org/repo#7' },
    intakeStore: {},
    listSpaces: () => [{ id: 's', multiRepoMode: true, businessRepos: [] }],
  })
  assert.ok(result && typeof result === 'object')
  assert.equal(result.planRecord, null)
  assert.equal(result.sameRepoActive?.repoKey, 'github.com/org/repo')
  assert.deepEqual(result.sameRepoActive?.items, [])
  assert.equal(result.recheck, null)

  const missingSpace = await assembleDispatchCoordination({
    space: null,
    record: { spaceId: 's-missing', issueKey: 'github.com/org/repo#7' },
    intakeStore: {},
    listSpaces: () => [],
  })
  assert.ok(missingSpace && typeof missingSpace === 'object')
  assert.equal(missingSpace.sameRepoActive, null)
})



test('missed reminder recovery skips superseded old division and recheckBeforeAction detects stale digest after Session switch', async t => {
  const scene = setupScene(t)
  await scene.pollService.tick()

  let deliverOpen = false
  const coord = createIssueCoordinationService({
    ctx: scene.ctx,
    stateDir: path.join(scene.fx.stateDir, 'coord-offline'),
    pollStore: scene.pollStore,
    store: scene.fx.hiveStore,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    workRecordStore: scene.fx.workRecordStore,
    now: scene.nowMs,
    canDeliver: () => deliverOpen,
  })
  t.after(() => coord.dispose())

  const v2 = prepareIssuePlan(scene.ref101, {
    goal: '登录功能；修改范围：src/auth/login.js',
    note: '暂不改：src/auth/reset-password.js',
    steps: [{ id: 's1', title: 'v2 分工', status: 'in_progress', owner: 'executor-reset', responsibility: 'delegated' }],
  })
  scene.advanceMs(10_000)
  scene.setComments([{ ...scene.getComments()[0], author: 'fixture-bot', body: v2.markdown }])
  await scene.pollService.tick()

  const v3 = prepareIssuePlan(scene.ref101, {
    goal: '登录功能；修改范围：src/auth/login.js, src/auth/session.js',
    note: '暂不改：src/auth/bind-email.js；何时接续：#102 后复核',
    steps: [{ id: 's1', title: 'v3 分工', status: 'in_progress', owner: 'executor-login', responsibility: 'self' }],
  })
  scene.advanceMs(10_000)
  scene.setComments([{ ...scene.getComments()[0], author: 'fixture-bot', body: v3.markdown }])
  await scene.pollService.tick()

  deliverOpen = true
  await coord.retry()
  const execMsgs = scene.injected.get('session-exec-login') ?? []
  assert.equal(execMsgs.length, 1)
  const payload = JSON.parse(execMsgs[0].content[0].text.slice(ISSUE_COORDINATION_PREFIX.length))
  assert.equal(payload.planDigest, v3.digest)
  assert.ok(coord.deliveries().some(r => r.planDigest === v2.digest && r.noticeStatus === 'superseded'))

  const staleCheck = coord.recheckBeforeAction({ spaceId: scene.fx.space.id, issueKey: scene.ref101.key, expectedPlanDigest: v2.digest })
  assert.equal(staleCheck.stale, true)
  assert.equal(staleCheck.latestPlanDigest, v3.digest)

  const freshCheck = coord.recheckBeforeAction({ spaceId: scene.fx.space.id, issueKey: scene.ref101.key, expectedPlanDigest: v3.digest })
  assert.equal(freshCheck.upToDate, true)
  assert.equal(freshCheck.needsReread, false)
})

test('event-rules wake observation preserves comment URL and plan metadata without copying instructions', async t => {
  const scene = setupScene(t)
  const svc = createEventNotificationService({
    ctx: scene.ctx,
    stateDir: path.join(scene.fx.stateDir, 'evt-rules'),
    pollStore: null,
    store: scene.fx.hiveStore,
    intakeStore: scene.fx.intakeStore,
    executionStore: scene.fx.executionStore,
    now: scene.nowMs,
    canDeliver: () => true,
  })
  t.after(() => svc.dispose())
  svc.saveRule({
    title: '登录计划变化提醒',
    deliveryMode: 'wake',
    spaceId: scene.fx.space.id,
    targetKind: 'executor',
    targetTicket: scene.ref101.key,
    eventTypes: ['comment'],
    prompt: '请只读核对最新计划评论。',
  })
  await svc.consumeEvents({
    events: [{
      id: scene.ref101.key + '/comment/101/rev/abc123',
      issueKey: scene.ref101.key,
      spaceId: scene.fx.space.id,
      kind: 'comment',
      commentId: '101',
      url: `${scene.ref101.url}#issuecomment-101`,
      edited: true,
      planComment: true,
      planDigest: 'a'.repeat(64),
      divisionChanged: true,
      at: new Date(scene.nowMs()).toISOString(),
      summary: '计划评论已更新',
    }],
  })
  assert.equal(scene.prompts.length, 1)
  const obsText = scene.prompts[0][0].content[1].text
  assert.ok(obsText.startsWith(EVENT_WAKE_OBSERVATION_PREFIX))
  const parsed = JSON.parse(obsText.slice(obsText.indexOf('{')))
  assert.equal(parsed.url, `${scene.ref101.url}#issuecomment-101`)
  assert.equal(parsed.commentId, '101')
  assert.equal(parsed.edited, true)
  assert.equal(parsed.planComment, true)
  assert.equal(parsed.divisionChanged, true)
})
