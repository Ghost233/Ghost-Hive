import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { prepareIssuePlan, parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import {
  openParticipationStore,
  assignPlanParticipants,
  reportParticipantResult,
  inspectPlanParticipation,
  ParticipationError,
  PARTICIPATION_MARKER,
} from '../../plugin/dsh-ghost-hive/lib/participation.js'

const REF = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#1', url: 'https://github.com/acme/example/issues/1' }

function makeHarness(initialPlanInput) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-part-unit-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const otherWsDir = path.join(root, 'other-repo')
  const wtDir = path.join(root, 'wt-1')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(otherWsDir, { recursive: true })
  fs.mkdirSync(wtDir, { recursive: true })
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hive.createSpace({ name: '测试空间' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: {
      gitRoot: wsDir, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-1' })
  const freshSpace = hive.getSpace(space.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakes.takeOver({
    space: freshSpace, ref: parseIssueReference('acme/example#1'),
    issue: { url: REF.url, title: '多端验证', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'main-1', startRequested: true,
  })
  const workspaces = [
    { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1', 'part-android', 'part-ios', 'part-a', 'reviewer-1', 'arbiter-1'] },
    { id: 'ws-other', title: 'other', path: otherWsDir, sessionIds: ['other-space-sess'] },
  ]
  const workspaceRegistry = {
    get(id) { return workspaces.find(w => w.id === id) },
    list() { return workspaces.map(w => ({ ...w, sessionIds: [...w.sessionIds] })) },
  }
  const inboxEvents = new Map()
  const sessionMap = new Map([
    ['part-android', { id: 'part-android', header: { cwd: wsDir } }],
    ['part-ios', { id: 'part-ios', header: { cwd: wsDir } }],
    ['part-a', { id: 'part-a', header: { cwd: wsDir } }],
    ['reviewer-1', { id: 'reviewer-1', header: { cwd: wsDir } }],
    ['arbiter-1', { id: 'arbiter-1', header: { cwd: wsDir } }],
    ['other-space-sess', { id: 'other-space-sess', header: { cwd: otherWsDir } }],
    ['sub-sess', { id: 'sub-sess', header: { cwd: wsDir, origin: 'subagent' } }],
    ['archived-sess', { id: 'archived-sess', archived: true, header: { cwd: wsDir } }],
    ['no-ws-sess', { id: 'no-ws-sess', header: { cwd: wsDir } }],
  ])
  const sessions = {
    get(id) {
      const s = sessionMap.get(id)
      if (!s) return undefined
      return { ...s, snapshotEvents: () => inboxEvents.get(id) ?? [] }
    },
  }
  const promptCalls = []
  let promptBehavior = null
  const sessionController = {
    async prompt(req) {
      promptCalls.push(req)
      if (promptBehavior) return promptBehavior(req, inboxEvents)
      const list = inboxEvents.get(req.sessionId) ?? []
      list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
      inboxEvents.set(req.sessionId, list)
      return { accepted: true, userSeq: list.length }
    },
    async readState() { return { ok: false } },
    async readEvents() { return { ok: false } },
  }
  const execRecord = { id: 'exec-1', spaceId: space.id, repoKey: REF.repoKey, number: 1, issueKey: REF.key, sessionId: 'exec-1', status: 'active', manualGate: null, deliveries: [], worktreePath: wtDir, seats: [{ id: 'seat-1', status: 'held' }] }
  const executionStore = {
    list() { return [structuredClone(execRecord)] },
    getById(id) { return id === 'exec-1' ? structuredClone(execRecord) : undefined },
    getByIssue(repoKey, n) { return repoKey === REF.repoKey && n === 1 ? structuredClone(execRecord) : undefined },
    getBySession(sid) { return sid === 'exec-1' ? structuredClone(execRecord) : undefined },
    hasSession(sid) { return sid === 'exec-1' },
  }
  const reviewStore = { hasSession: sid => sid === 'reviewer-1' }
  const adjudicateStore = { hasSession: sid => sid === 'arbiter-1' }
  const workingDirectory = { get(session) { return session?.id === 'exec-1' ? wtDir : null } }
  const participationStore = openParticipationStore(path.join(stateDir, 'participations.json'))

  const ghState = { viewer: 'alice', nextId: 200, posts: 0, patches: 0, comments: [] }
  if (initialPlanInput) {
    const prepared = prepareIssuePlan(REF, initialPlanInput)
    ghState.comments.push({ id: 101, user: { login: 'alice' }, body: prepared.markdown, html_url: REF.url + '#issuecomment-101', created_at: '2026-12-29T00:00:00Z' })
  }
  const exec = async (_cmd, args) => {
    const methodIdx = args.indexOf('--method')
    const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'
    const target = args.find(a => typeof a === 'string' && (a === 'user' || a.startsWith('repos/')))
    if (method === 'GET' && target === 'user') return { stdout: ghState.viewer + '\n', stderr: '' }
    if (method === 'GET' && target === 'repos/acme/example') return { stdout: JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }), stderr: '' }
    if (method === 'GET' && target === 'repos/acme/example/issues/1') return { stdout: JSON.stringify({ number: 1, title: '多端验证', state: 'open', locked: false, comments: ghState.comments.length, html_url: REF.url, body: '原始正文' }), stderr: '' }
    if (method === 'GET' && target?.includes('/comments')) return { stdout: JSON.stringify([ghState.comments.map(c => ({ ...c }))]), stderr: '' }
    if (method === 'PATCH' && target?.includes('/issues/comments/')) {
      const id = Number(target.split('/').pop())
      const inIdx = args.indexOf('--input')
      const nextBody = JSON.parse(fs.readFileSync(args[inIdx + 1], 'utf8')).body
      ghState.patches += 1
      const found = ghState.comments.find(c => c.id === id)
      if (!found) throw new Error('comment not found')
      found.body = nextBody
      return { stdout: JSON.stringify({ id: found.id, html_url: found.html_url, body: found.body, user: found.user }), stderr: '' }
    }
    throw new Error('Unexpected gh call: ' + JSON.stringify(args))
  }

  const deps = {
    listSpaces: () => hive.listSpaces({ includeArchived: true }),
    workspaceRegistry,
    sessions,
    sessionController,
    canActInSpace: () => true,
    intakeStore: intakes,
    executionStore,
    reviewStore,
    adjudicateStore,
    participationStore,
    workingDirectory,
    exec,
    env: {},
  }
  const agent = (sessionId, cwd, extra = {}) => ({ session: { id: sessionId, header: { cwd, ...extra } } })
  const basePlan = () => parseIssuePlan(ghState.comments[0].body, REF.key)
  const setPromptBehavior = fn => { promptBehavior = fn }
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  return { deps, ghState, wtDir, wsDir, execRecord, promptCalls, inboxEvents, setPromptBehavior, agent, basePlan, cleanup, spaceId: space.id }
}

const PLAN_INPUT = {
  goal: '完成多端验证',
  steps: [
    {
      id: 'S1', title: '平台验证', status: 'in_progress', owner: '主执行者',
      children: [
        { id: 'S1.1', title: 'Android 验证', status: 'pending' },
        { id: 'S1.2', title: 'iOS 验证', status: 'pending' },
        { id: 'S1.3', title: '临时日志核对', status: 'pending' },
      ],
    },
    { id: 'S2', title: '外部独立步骤', status: 'pending', owner: '主执行者' },
  ],
}

test('真实校验并原生投递指定步骤，双参与者并发回报后合并到同一计划且主责未转交', async t => {
  const h = makeHarness(PLAN_INPUT)
  t.after(h.cleanup)

  const assigned = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('exec-1', h.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-ios', label: 'iOS验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { label: '临时日志核对', kind: 'temporary_helper', stepIds: ['S1.3'], apps: ['web'] },
    ],
  })
  assert.equal(assigned.status, 'assigned')
  assert.equal(assigned.delivered, true)
  assert.equal(assigned.primaryExecutor.sessionId, 'exec-1')
  assert.equal(assigned.primaryExecutor.transferred, false)
  assert.equal(h.promptCalls.length, 2)
  const androidMsg = JSON.parse(h.promptCalls.find(c => c.sessionId === 'part-android').content[0].text.slice(PARTICIPATION_MARKER.length + 1))
  assert.deepEqual(androidMsg.stepIds, ['S1.1'])
  assert.deepEqual(androidMsg.apps, ['android'])
  assert.equal(androidMsg.reportTool, 'hive_report_participant_result')
  assert.equal(h.inboxEvents.get('part-android').length, 1)
  assert.equal(h.inboxEvents.get('part-ios').length, 1)

  const androidAssign = assigned.assignments.find(a => a.label === 'Android验证员')
  const iosAssign = assigned.assignments.find(a => a.label === 'iOS验证员')
  const helperAssign = assigned.assignments.find(a => a.kind === 'temporary_helper')
  assert.equal(androidAssign.delivery.status, 'delivered')
  assert.equal(helperAssign.sessionId, null)
  assert.equal(helperAssign.summaryOwnerSessionId, 'exec-1')

  const [r1, r2] = await Promise.all([
    reportParticipantResult({ ...h.deps, agent: h.agent('part-android', null), reference: 'acme/example#1', assignmentId: androidAssign.assignmentId, receiptId: 'rcpt-a-1', summary: 'Android 通过', steps: [{ id: 'S1.1', status: 'completed' }] }),
    reportParticipantResult({ ...h.deps, agent: h.agent('part-ios', null), reference: 'acme/example#1', assignmentId: iosAssign.assignmentId, receiptId: 'rcpt-i-1', summary: 'iOS 通过', steps: [{ id: 'S1.2', status: 'completed' }] }),
  ])
  assert.equal(r1.status, 'reported')
  assert.equal(r2.status, 'reported')
  assert.equal(h.ghState.comments.length, 1)

  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('part-android', null), reference: 'acme/example#1', assignmentId: helperAssign.assignmentId, steps: [{ id: 'S1.3', status: 'completed' }] }),
    err => err instanceof ParticipationError && err.code === 'TEMPORARY_HELPER_SUMMARY_BY_LEAD_ONLY',
  )
  const r3 = await reportParticipantResult({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', assignmentId: helperAssign.assignmentId, receiptId: 'rcpt-h-1', summary: '已汇总临时核对', steps: [{ id: 'S1.3', status: 'completed' }] })
  assert.equal(r3.status, 'reported')
  assert.equal(r3.assignment.lastReport.reportedByKind, 'lead_summary')

  const dup = await reportParticipantResult({ ...h.deps, agent: h.agent('part-android', null), reference: 'acme/example#1', assignmentId: androidAssign.assignmentId, receiptId: 'rcpt-a-1', summary: 'Android 通过', steps: [{ id: 'S1.1', status: 'completed' }] })
  assert.equal(dup.status, 'unchanged')
  assert.equal(dup.duplicate, true)
  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('part-android', null), reference: 'acme/example#1', assignmentId: androidAssign.assignmentId, receiptId: 'rcpt-a-1', summary: '改了内容', steps: [{ id: 'S1.1', status: 'failed' }] }),
    err => err instanceof ParticipationError && err.code === 'RECEIPT_CONFLICT',
  )

  const inspected = await inspectPlanParticipation({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1' })
  assert.equal(inspected.allAssignedStepsReported, true)
  assert.equal(inspected.allAssignedStepsCompleted, true)
  assert.equal(inspected.primaryExecutor.transferred, false)
  assert.equal(h.basePlan().steps[0].status, 'completed')
  assert.equal(h.basePlan().steps[1].status, 'pending')
})

test('拒绝虚构、归档、子代理、错误工作区、跨空间以及审查/仲裁/主管/负责人/主执行者冲突会话', async t => {
  const h = makeHarness(PLAN_INPUT)
  t.after(h.cleanup)
  const cases = [
    ['ghost-sess', 'PARTICIPANT_SESSION_INVALID'],
    ['archived-sess', 'PARTICIPANT_SESSION_UNAVAILABLE'],
    ['sub-sess', 'PARTICIPATION_SESSION_REQUIRED'],
    ['no-ws-sess', 'PARTICIPANT_WORKSPACE_MISMATCH'],
    ['other-space-sess', 'PARTICIPANT_SPACE_MISMATCH'],
    ['reviewer-1', 'PARTICIPANT_ROLE_CONFLICT'],
    ['arbiter-1', 'PARTICIPANT_ROLE_CONFLICT'],
    ['main-1', 'PARTICIPANT_ROLE_CONFLICT'],
    ['owner-1', 'PARTICIPANT_ROLE_CONFLICT'],
    ['exec-1', 'PARTICIPANT_IS_PRIMARY_EXECUTOR'],
  ]
  for (const [sid, code] of cases) {
    await assert.rejects(
      () => assignPlanParticipants({
        ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
        participants: [{ sessionId: sid, label: 'Test-' + sid, kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
      }),
      err => err instanceof ParticipationError && err.code === code,
      `expected ${sid} -> ${code}`,
    )
  }
  assert.equal(h.promptCalls.length, 0)
  assert.equal(h.ghState.patches, 0)
})

test('投递被拒或回执未知不得报已交办、不重复投递，收件核实后才晋级；暂停不自动派', async t => {
  const h = makeHarness(PLAN_INPUT)
  t.after(h.cleanup)

  // 1. 暂停不自动派
  const paused = await assignPlanParticipants({
    ...h.deps, canActInSpace: () => false, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.delivered, false)
  assert.equal(h.promptCalls.length, 0)
  assert.equal(h.ghState.patches, 0)

  // 2. 投递明确被拒
  h.setPromptBehavior(async () => ({ accepted: false }))
  const rejected = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(rejected.status, 'dispatch-failed')
  assert.equal(rejected.delivered, false)
  assert.equal(rejected.verified, false)
  const retryRejected = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(retryRejected.status, 'dispatch-failed')
  assert.equal(retryRejected.duplicate, true)
  assert.equal(h.promptCalls.length, 1)
  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('part-android', null), reference: 'acme/example#1', assignmentId: rejected.assignments[0].assignmentId, steps: [{ id: 'S1.1', status: 'completed' }] }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_DISPATCH_FAILED',
  )

  // 3. 回执未知 -> 重试不重复投递 -> 收件事件出现后晋级且仍不重复投递
  let savedReq = null
  h.setPromptBehavior(async req => { savedReq = req; throw new Error('transport timeout') })
  const unknown = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  })
  assert.equal(unknown.status, 'dispatch-unknown')
  assert.equal(unknown.delivered, false)
  assert.equal(unknown.verified, false)
  const callsBefore = h.promptCalls.length
  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('part-ios', null), reference: 'acme/example#1', assignmentId: unknown.assignments[0].assignmentId, steps: [{ id: 'S1.2', status: 'completed' }] }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  const retryUnknown = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  })
  assert.equal(retryUnknown.status, 'dispatch-unknown')
  assert.equal(retryUnknown.duplicate, true)
  assert.equal(h.promptCalls.length, callsBefore)

  // 模拟原生收件日志后来落盘
  h.inboxEvents.set('part-ios', [{ type: 'user/message', seq: 7, data: { source: { rpcId: savedReq.requestId } } }])
  const reconciled = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  })
  assert.equal(reconciled.status, 'assigned')
  assert.equal(reconciled.duplicate, true)
  assert.equal(reconciled.delivered, true)
  assert.equal(h.promptCalls.length, callsBefore)
})

test('不同应用默认分开上下文；跨应用连续流程需显式声明原因；步骤重叠和越权被拒绝', async t => {
  const h = makeHarness(PLAN_INPUT)
  t.after(h.cleanup)
  await assert.rejects(
    () => assignPlanParticipants({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', participants: [{ sessionId: 'part-a', label: '联测', kind: 'participant', stepIds: ['S1.1'], apps: ['android', 'web'] }] }),
    err => err instanceof ParticipationError && err.code === 'CONTEXT_SEPARATION_REQUIRED',
  )
  await assignPlanParticipants({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', participants: [{ sessionId: 'part-a', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }] })
  await assert.rejects(
    () => assignPlanParticipants({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', participants: [{ sessionId: 'part-a', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }] }),
    err => err instanceof ParticipationError && err.code === 'CONTEXT_SEPARATION_REQUIRED',
  )
  await assert.rejects(
    () => assignPlanParticipants({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', participants: [{ sessionId: 'part-ios', label: '父级', kind: 'participant', stepIds: ['S1'], apps: ['ios'] }] }),
    err => err instanceof ParticipationError && err.code === 'STEP_SCOPE_OVERLAP',
  )
  const cross = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-a', label: '跨端登录流', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'], contextMode: 'continuous_cross_app', continuityReason: '同一登录态连续衔接 Android 与 iOS' }],
  })
  assert.equal(cross.status, 'assigned')
  const inspected = await inspectPlanParticipation({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1' })
  assert.equal(inspected.hasContinuousCrossApp, true)
  const first = inspected.assignments.find(a => a.stepIds.includes('S1.1'))
  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('part-a', null), reference: 'acme/example#1', assignmentId: first.assignmentId, steps: [{ id: 'S2', status: 'completed' }] }),
    err => err instanceof ParticipationError && err.code === 'STEP_OUT_OF_SCOPE',
  )
  await assert.rejects(
    () => reportParticipantResult({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', assignmentId: first.assignmentId, steps: [{ id: 'S1.1', status: 'completed' }] }),
    err => err instanceof ParticipationError && err.code === 'PARTICIPANT_SELF_REPORT_REQUIRED',
  )
})
