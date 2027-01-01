import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { prepareIssuePlan, parseIssuePlan, computeReadySteps } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { parseWorkReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { classifyHandoffOmission, planHandoffRecall } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { classifyResume, planResume } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { createSupervisionService } from '../../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openParticipationStore } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import {
  evaluateIssuePlanContinuation,
  isPlanWaitConditionChanged,
  planStepDeliveryId,
  PLAN_WAIT_KIND,
} from '../../plugin/dsh-ghost-hive/lib/supervision/plan-continuation.js'

const REPO = 'github.com/acme-org/service-alpha'
const ISSUE_KEY = REPO + '#253'
const REF = parseWorkReference(ISSUE_KEY)
const BASE = 'a'.repeat(40)
const BODY = ['## 验收标准', '', '- [x] S1 已完成', '- [ ] 独立步骤继续', '- [ ] 阻塞项完成后推进'].join('\n')

function tempDir(t, prefix = 'dsh-hive-plan-cont-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function buildPlanSnapshot(steps, { explicitOrder = [], note = '', status = 'unique', url = 'https://github.com/acme-org/service-alpha/issues/253#issuecomment-100', rawMarkdown = null, issueState = 'OPEN' } = {}) {
  const prepared = prepareIssuePlan(REF, { goal: '按步骤推进', steps, explicitOrder, note })
  const markdown = rawMarkdown ?? prepared.markdown
  const parsed = parseIssuePlan(markdown, REF.key)
  return {
    ref: REF,
    viewer: 'bot-user',
    issueUrl: 'https://github.com/acme-org/service-alpha/issues/253',
    issueState,
    locked: false,
    status,
    comment: status === 'unique' ? { rawId: 100, url, author: 'bot-user', digest: parsed.digest } : null,
    candidates: [],
    reason: null,
    plan: status === 'unique' ? { ...parsed, redacted: false } : null,
  }
}

function makeIntake(overrides = {}) {
  const at = '2026-12-29T04:00:00.000Z'
  return {
    id: 'intake-253', spaceId: 'space-a', spaceName: '工作', repoKey: REPO,
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', repoName: 'service-alpha', number: 253,
    title: '按可执行步骤接续或等待', url: 'https://' + REPO + '/issues/253',
    bodyExcerpt: BODY, bodyTruncated: false, issueState: 'OPEN', createdAt: at,
    startIntent: { requested: true, at },
    takeover: { state: 'taken-over', takenOverAt: at, sessionId: 'session-main', model: null },
    queue: { ready: true, readyAt: at },
    plan: { items: [{ key: ISSUE_KEY, title: '按可执行步骤接续或等待', included: true, executableScope: 'ready', replanBlocked: null, dependencies: [], dependencyDetails: [], iterationKey: 'iter-1', requirementRevision: 1, queue: { ready: true, readyAt: at, resume: false } }] },
    scope: { state: 'active' }, hold: { active: false },
    ...overrides,
  }
}

function makeRecord(overrides = {}) {
  return {
    id: 'exec-253', issueKey: ISSUE_KEY, repoKey: REPO, number: 253, spaceId: 'space-a',
    dispatchId: 'dispatch-253',
    sessionId: 'sess-current', originalSessionId: 'sess-current',
    sessions: [{ sessionId: 'sess-current', reason: 'initial', replaces: null }],
    worktreePath: '/tmp/hive-plan-wt-253', branch: 'issue/253', baseCommit: BASE, resume: null,
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', deliveryId: 'd1', acquiredAt: '2026-12-29T04:00:00.000Z', releasedAt: '2026-12-29T04:01:00.000Z', releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
    deliveries: [{ id: 'd1', sessionId: 'sess-current', requestedAt: '2026-12-29T04:00:10.000Z', acceptedAt: '2026-12-29T04:00:11.000Z', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null }],
    compaction: { count: 0 },
    manualGate: null, autoResendBlocked: false, status: 'settled',
    ...overrides,
  }
}

function quietEvidence(overrides = {}) {
  return {
    headCommit: BASE, commitProgress: 'same', events: [], eventsReadable: true,
    pendingInput: [], nativeRunning: false, queueLength: 0, issueState: 'OPEN', body: BODY,
    ...overrides,
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function initRepo(dir) {
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'dev'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'init'])
  const head = git(repo, ['rev-parse', 'HEAD'])
  const wt = path.join(repo, '.worktree', 'issue-253')
  git(repo, ['worktree', 'add', '-b', 'issue/253', wt, head])
  return { repo: fs.realpathSync(repo), wt: fs.realpathSync(wt), head }
}

function jsonSnapshot(dir) {
  return fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort().map(n => {
    const p = path.join(dir, n)
    return { n, content: fs.readFileSync(p, 'utf8') }
  })
}

function createCapacityHarness(t, { initialPlan, livePlans, pauseOnStart = false, discoverViaSupervision = false } = {}) {
  const dir = tempDir(t, 'dsh-hive-plan-e2e-')
  const { repo, wt, head } = initRepo(dir)
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })

  const rec = makeRecord({ worktreePath: wt, baseCommit: head })
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify({ version: 1, executions: [rec] }, null, 2))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const settings = openCapacitySettings({ filePath: path.join(stateDir, 'capacity.json'), capacity: 2 })
  if (pauseOnStart) settings.setPaused(true)
  const lifecycle = openLifecycleGate(path.join(stateDir, 'lifecycle.json'), { startup: false })

  const space = {
    id: 'space-a', name: '工作', multiRepoMode: false, lifecycle: { state: 'active' },
    repo: {
      repoKey: REPO, workspaceId: 'ws-1', workspaceTitle: 'repo', workspacePath: repo,
      repoName: 'service-alpha', displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'bot-user', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
    },
  }
  let currentIntake = makeIntake()
  const intakeStore = {
    listTakeovers: () => [structuredClone(currentIntake)],
    getByIssue: () => structuredClone(currentIntake),
    setIntake(next) { currentIntake = next },
  }
  worktreeStore.register({
    spaceId: 'space-a', repoKey: REPO, number: 253, path: wt,
    repoIdentity: path.join(repo, '.git'), branch: 'issue/253', baseRef: 'refs/heads/dev', baseCommit: head,
    status: 'ready', creation: { completed: true },
    initialization: { status: 'skipped', attempts: 0, hook: null, lastExitCode: null, lastOutput: null },
  })

  const dispatched = []
  let currentPlan = initialPlan
  let nativeState = { cursor: 9, active: true, running: false, queue: [], pendingInput: [] }
  let nativeEvents = [
    { seq: 5, type: 'user/message', time: '2026-12-29T04:00:11.000Z', data: { kind: 'user', source: { kind: 'user', rpcId: 'd1' }, content: [{ type: 'text', text: 'start' }] } },
    { seq: 9, type: 'turn/end', time: '2026-12-29T04:00:59.000Z', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const planReads = []

  const sessionController = {
    async state() { return structuredClone(nativeState) },
    async events() { return { records: nativeEvents.map(e => structuredClone(e)), hasMore: false } },
    async prompt(request) {
      const id = request.requestId ?? request.rpcId
      const text = typeof request.content === 'string' ? request.content : (request.content?.[0]?.text ?? '')
      dispatched.push({ sessionId: request.sessionId, deliveryId: id, text })
      const userSeq = nativeEvents.length ? nativeEvents.at(-1).seq + 1 : 10
      const endSeq = userSeq + 1
      nativeEvents.push(
        { seq: userSeq, type: 'turn/start', time: new Date().toISOString(), data: { turn: 2 } },
        { seq: userSeq + 1, type: 'user/message', time: new Date().toISOString(), data: { source: { kind: 'user', rpcId: id }, content: request.content } },
        { seq: endSeq + 1, type: 'turn/end', time: new Date().toISOString(), data: { turn: 2, reason: { kind: 'completed' } } },
      )
      nativeState.cursor = endSeq + 1
      return { accepted: true }
    },
    async list() {
      return { items: [{ sessionId: 'sess-current', cwd: wt, running: nativeState.running, agentAvailable: true, blank: false }] }
    },
  }
  const workspaces = [{ id: 'ws-1', path: repo, title: 'repo', sessionIds: ['sess-current'], attachSession: async id => workspaces[0].sessionIds.push(id) }]
  const workspaceRegistry = {
    resolve() { return workspaces[0] },
    list() { return [...workspaces] },
    get(id) { return workspaces.find(w => w.id === id) },
    hasSession() { return true },
    async create(workspacePath, title) {
      const ws = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => ws.sessionIds.push(id) }
      workspaces.push(ws)
      return ws
    },
  }
  const workingDirectory = { get: session => session.id === 'sess-current' ? wt : session.header.cwd }
  const agents = { get: id => ({ id, session: { id, header: { cwd: repo } }, status: nativeState.running ? 'running' : 'idle', async whenIdle() {} }) }
  const subagents = { list: () => [], hasActiveChildren: () => false, async waitForTreeWork() { return false } }
  const jobs = { list: () => [] }
  const store = {
    getSpace: id => (id === space.id ? space : null),
    listSpaces: () => [space],
  }
  const multiRepo = {
    allSpaceRepos: s => [s.repo],
    repositoryKey: r => r.repoKey ?? ('github.com/' + r.owner + '/' + r.repo),
  }
  const ctx = {
    workspaceRegistry,
    get: name => ({ workingDirectory, sessionController, workspaceRegistry, agents, subagents, jobs }[name] ?? undefined),
    on() {},
  }
  let dispose = null
  ctx.effect = fn => { dispose = fn }
  t.after(() => { try { dispose?.() } catch {} })
  const readIssuePlan = async () => {
    const next = livePlans?.shift() ?? currentPlan
    planReads.push(next?.comment?.digest ?? next?.status ?? 'none')
    if (next instanceof Error) throw next
    return next
  }
  const { capacityBackfill, capacityService } = createCapacityService(ctx, {
    multiRepo, store, intakeStore, executionStore, worktreeStore, iterationStore,
    nativeServices: () => ({ sessionController, workspaceRegistry, agents, subagents, jobs }),
    ...(discoverViaSupervision ? { readIssuePlan } : {}),
  }, {
    capacity: 2,
    lifecycleGate: lifecycle,
    capacitySettings: settings,
    capacityExecutionStore: executionStore,
    capacityResolveSpace: () => space,
    ...(discoverViaSupervision ? {} : { capacityReadIssuePlan: readIssuePlan }),
    capacityResumeScreenEvidence: () => ({ headCommit: head }),
    capacityResumeEvidence: async () => ({
      headCommit: head, commitProgress: 'same', events: [...nativeEvents], eventsReadable: true,
      pendingInput: nativeState.pendingInput, nativeRunning: nativeState.running, queueLength: nativeState.queue.length,
      issueState: 'OPEN', body: BODY,
    }),
  })

  return {
    stateDir, repo, head, space, intakeStore, executionStore, settings, lifecycle,
    capacityBackfill, capacityService, dispatched, planReads,
    setPlan(p) { currentPlan = p },
  }
}

test('独立步骤在阻塞步骤存在时继续执行，跳过阻塞与他方步骤且遵守显式顺序', () => {
  const issuePlan = buildPlanSnapshot([
    { id: 'S1', title: '真机验收', status: 'blocked', blocker: '真机占用，释放后恢复' },
    { id: 'S2', title: '独立单测', status: 'pending' },
    { id: 'S3', title: '依赖真机的集成', status: 'pending', dependsOn: ['S1'] },
    { id: 'S4', title: '由其他会话执行的适配', status: 'pending', owner: 'sess-other' },
    { id: 'S5', title: '正在执行的文档', status: 'in_progress', owner: 'sess-b' },
    { id: 'S6', title: '优先独立项', status: 'pending' },
  ], { explicitOrder: ['S6', 'S2'] })

  assert.deepEqual(computeReadySteps(issuePlan.plan).map(s => s.id), ['S6', 'S2', 'S4'])
  const evaluation = evaluateIssuePlanContinuation({
    issuePlan,
    record: makeRecord(),
    intake: makeIntake(),
    evidence: quietEvidence(),
  })

  assert.equal(evaluation.handled, true)
  assert.equal(evaluation.action, 'resume')
  assert.equal(evaluation.state, 'plan-step-ready')
  assert.deepEqual(evaluation.runnableSteps.map(s => s.id), ['S6', 'S2'])
  assert.deepEqual(evaluation.ownedByOtherSteps.map(s => s.id), ['S4'])
  assert.deepEqual(evaluation.blockedSteps.map(s => s.id), ['S1'])
  assert.deepEqual(evaluation.waitingSteps.map(s => s.id), ['S3'])
  assert.deepEqual(evaluation.inProgressSteps.map(s => s.id), ['S5'])
  assert.equal(evaluation.deliveryId, planStepDeliveryId({
    issueNumber: 253, sessionId: 'sess-current', planDigest: issuePlan.plan.digest, stepIds: ['S6', 'S2'],
  }))
  assert.match(evaluation.instruction, /S6/)
  assert.match(evaluation.instruction, /S2/)
  assert.match(evaluation.instruction, /S4/)
  assert.match(evaluation.instruction, /S1/)
})

test('已投递/未知/被拒回执与同计划未勾选步骤均不重派；新增独立步骤仅派新增项', () => {
  const planV1 = buildPlanSnapshot([
    { id: 'S1', title: '阻塞步骤', status: 'blocked', blocker: '等设备' },
    { id: 'S2', title: '已派发的独立步骤', status: 'pending' },
  ], { note: 'v1' })
  const dId = planStepDeliveryId({
    issueNumber: 253, sessionId: 'sess-current', planDigest: planV1.plan.digest, stepIds: ['S2'],
  })

  // 1) Same digest + settled observed receipt for S2 -> do NOT redispatch
  const settledRecord = makeRecord({
    deliveries: [
      ...makeRecord().deliveries,
      { id: dId, sessionId: 'sess-current', requestedAt: '2026-12-29T04:02:00.000Z', acceptedAt: '2026-12-29T04:02:01.000Z', userSeq: 10, turn: 2, endSeq: 12, endKind: 'completed', status: 'observed', error: null, planDigest: planV1.plan.digest, planStepIds: ['S2'] },
    ],
    planContinuation: {
      planDigest: planV1.plan.digest, commentUrl: planV1.comment.url, stepIds: ['S2'],
      deliveryId: dId, status: 'delivered', attempts: 1, sessionId: 'sess-current',
      at: '2026-12-29T04:02:01.000Z',
      dispatchedSteps: { S2: { deliveryId: dId, planDigest: planV1.plan.digest, sessionId: 'sess-current', status: 'delivered', at: '2026-12-29T04:02:01.000Z' } },
    },
  })
  const repeat = evaluateIssuePlanContinuation({ issuePlan: planV1, record: settledRecord, intake: makeIntake(), evidence: quietEvidence() })
  assert.equal(repeat.action, 'skip')
  assert.equal(repeat.state, 'plan-already-dispatched')

  // 2) Plan v2 adds S4 while S2 is still unchecked -> ONLY S4 is runnable
  const planV2 = buildPlanSnapshot([
    { id: 'S1', title: '阻塞步骤', status: 'blocked', blocker: '等设备' },
    { id: 'S2', title: '已派发的独立步骤', status: 'pending' },
    { id: 'S4', title: '新增独立步骤', status: 'pending' },
  ], { note: 'v2' })
  const partial = evaluateIssuePlanContinuation({ issuePlan: planV2, record: settledRecord, intake: makeIntake(), evidence: quietEvidence() })
  assert.equal(partial.action, 'resume')
  assert.deepEqual(partial.runnableSteps.map(s => s.id), ['S4'])
  assert.deepEqual(partial.alreadyDispatchedSteps.map(s => s.id), ['S2'])

  // 3) Unknown delivery receipt blocks redispatch
  const unknownRecord = makeRecord({
    deliveries: [
      { id: dId, sessionId: 'sess-current', requestedAt: '2026-12-29T04:02:00.000Z', status: 'unknown', error: 'timeout' },
    ],
  })
  const unknownEval = evaluateIssuePlanContinuation({ issuePlan: planV1, record: unknownRecord, intake: makeIntake(), evidence: quietEvidence() })
  assert.equal(unknownEval.action, 'skip')
  assert.equal(unknownEval.state, 'waiting-verification')

  // 4) Rejected delivery receipt blocks redispatch
  const rejectedRecord = makeRecord({
    deliveries: [
      { id: dId, sessionId: 'sess-current', requestedAt: '2026-12-29T04:02:00.000Z', status: 'rejected', error: 'denied' },
    ],
  })
  const rejectedEval = evaluateIssuePlanContinuation({ issuePlan: planV1, record: rejectedRecord, intake: makeIntake(), evidence: quietEvidence() })
  assert.equal(rejectedEval.action, 'skip')
  assert.equal(rejectedEval.state, 'blocked')
})

test('未勾选本身不触发唤醒：仅有阻塞/取消/已拆分/误勾/歧义计划时监督与续做均不唤醒', async t => {
  const blockedOnly = buildPlanSnapshot([
    { id: 'S1', title: '已完成项', status: 'completed' },
    { id: 'S2', title: '真机验证', status: 'blocked', blocker: '设备被占用' },
    { id: 'S3', title: '等待真机后收尾', status: 'pending', dependsOn: ['S2'] },
    { id: 'S4', title: '旧兼容层', status: 'cancelled', reason: '规格明确不做' },
    { id: 'S5', title: '子工单', status: 'split', link: 'acme-org/service-alpha#999' },
  ])
  const mismatched = buildPlanSnapshot([
    { id: 'S1', title: '误勾项', status: 'blocked', blocker: '等设备' },
  ], {
    rawMarkdown: [
      '### 执行计划',
      '**工单**：acme-org/service-alpha#253',
      '- [x] `S1` [阻塞] 误勾项 · 阻塞：等设备',
      '<!-- ghost-hive-issue-plan v1 issue=github.com/acme-org/service-alpha#253 -->',
    ].join('\n'),
  })
  const ambiguous = { ...blockedOnly, status: 'ambiguous', comment: null, plan: null, reason: '多条计划评论' }
  const unreadable = { status: 'unreadable', comment: null, plan: null, reason: 'gh unavailable' }

  for (const [label, snap] of [['blockedOnly', blockedOnly], ['mismatched', mismatched], ['ambiguous', ambiguous], ['unreadable', unreadable]]) {
    const cls = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), evidence: quietEvidence({ issuePlan: snap }) })
    assert.equal(cls.action, 'skip' === cls.action ? 'skip' : 'wait', label + ' must not trigger recall')
    assert.notEqual(cls.category, 'omission', label + ' must not classify as omission')
    const res = classifyResume({ record: makeRecord(), intake: makeIntake(), evidence: quietEvidence({ issuePlan: snap }) })
    assert.notEqual(res.state, 'resumable', label + ' must not be resumable')
  }

  // Real supervision-service scan with blockedOnly plan must NOT request recall
  const dir = tempDir(t, 'dsh-hive-sup-plan-')
  let recallCalls = 0
  fs.writeFileSync(path.join(dir, 'executions.json'), JSON.stringify({ version: 1, executions: [makeRecord()] }, null, 2))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const sup = createSupervisionService({
    stateDir: dir,
    executionStore,
    readIssuePlan: async () => blockedOnly,
    requestHandoffRecall: async () => { recallCalls += 1 },
    config: { enabled: false },
    nativeServices: () => ({ sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) } }),
  })
  t.after(() => sup.dispose())
  const scan = await sup.scan('manual', {
    tasks: [{ role: 'executor', record: makeRecord(), intake: makeIntake(), events: [], eventsReadable: true }],
  })
  assert.equal(recallCalls, 0)
  assert.equal(scan.recalls.some(r => r.action === 'requested' || r.action === 'queued'), false)
})

test('仅余阻塞时休眠且释放席位；文案变更不唤醒；条件变化后重核授权与现场才继续', async t => {
  const blockedV1 = buildPlanSnapshot([
    { id: 'S1', title: '初始调查', status: 'completed' },
    { id: 'S2', title: '真机阻塞', status: 'blocked', blocker: '等设备' },
    { id: 'S3', title: '收尾验证', status: 'pending', dependsOn: ['S2'] },
  ], { note: 'blocked-v1' })
  const blockedV2 = buildPlanSnapshot([
    { id: 'S1', title: '初始调查', status: 'completed' },
    { id: 'S2', title: '真机阻塞', status: 'blocked', blocker: '等设备（备注更新）' },
    { id: 'S3', title: '收尾验证', status: 'pending', dependsOn: ['S2'] },
  ], { note: 'wording-only' })
  const unblockedV3 = buildPlanSnapshot([
    { id: 'S1', title: '初始调查', status: 'completed' },
    { id: 'S2', title: '真机阻塞', status: 'completed' },
    { id: 'S3', title: '收尾验证', status: 'pending', dependsOn: ['S2'] },
  ], { note: 'device-released' })

  const h = createCapacityHarness(t, { initialPlan: blockedV1 })

  // 1) Initial tick hibernates into safeWait(kind=plan), 0 dispatches, 0 occupied seats
  const tick1 = await h.capacityService.tick()
  assert.equal(tick1.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
  const recAfter1 = h.executionStore.getById('exec-253')
  assert.equal(recAfter1.safeWait?.kind, PLAN_WAIT_KIND)
  assert.equal(recAfter1.safeWait?.active, true)
  assert.equal(recAfter1.seats.at(-1)?.status, 'released')

  // 2) Wording-only change with no runnable steps stays hibernating
  h.setPlan(blockedV2)
  const tick2 = await h.capacityService.tick()
  assert.equal(tick2.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.executionStore.getById('exec-253').safeWait?.active, true)
  assert.equal(isPlanWaitConditionChanged(recAfter1.safeWait, evaluateIssuePlanContinuation({ issuePlan: blockedV2, record: recAfter1, intake: makeIntake(), evidence: quietEvidence() })), false)

  // 3) Condition changes (S2 completed -> S3 ready), authorized -> wakes S3 once, consumes wait, records receipt
  h.setPlan(unblockedV3)
  const tick3 = await h.capacityService.tick()
  assert.equal(tick3.granted.length, 1)
  assert.equal(h.dispatched.length, 1, JSON.stringify(tick3.results))
  assert.match(h.dispatched[0].text, /S3/)
  const expectedId = planStepDeliveryId({ issueNumber: 253, sessionId: 'sess-current', planDigest: unblockedV3.plan.digest, stepIds: ['S3'] })
  assert.equal(h.dispatched[0].deliveryId, expectedId)
  const recAfter3 = h.executionStore.getById('exec-253')
  assert.equal(recAfter3.planContinuation?.deliveryId, expectedId)
  assert.deepEqual(recAfter3.planContinuation?.stepIds, ['S3'])
  assert.equal(recAfter3.safeWait?.consumedDeliveryId, expectedId)

  // 4) Follow-up tick on same unblockedV3 does NOT double-dispatch
  const tick4 = await h.capacityService.tick()
  assert.equal(tick4.granted.length, 0)
  assert.equal(h.dispatched.length, 1)
})

test('授权暂缓期间拒绝唤醒并清除未消费等待；恢复授权后重新核验现场才推进', async t => {
  const blockedV1 = buildPlanSnapshot([
    { id: 'S1', title: '初始调查', status: 'completed' },
    { id: 'S2', title: '真机阻塞', status: 'blocked', blocker: '等设备' },
    { id: 'S3', title: '收尾验证', status: 'pending', dependsOn: ['S2'] },
  ], { note: 'blocked-v1' })
  const unblockedV2 = buildPlanSnapshot([
    { id: 'S1', title: '初始调查', status: 'completed' },
    { id: 'S2', title: '真机阻塞', status: 'completed' },
    { id: 'S3', title: '收尾验证', status: 'pending', dependsOn: ['S2'] },
  ], { note: 'device-released' })

  const h = createCapacityHarness(t, { initialPlan: blockedV1 })
  await h.capacityService.tick()
  assert.equal(h.executionStore.getById('exec-253').safeWait?.kind, PLAN_WAIT_KIND)

  // Hold intervenes when condition changes: MUST NOT dispatch, clears unconsumed wait per #199
  h.setPlan(unblockedV2)
  h.intakeStore.setIntake(makeIntake({ hold: { active: true, reason: 'user held' } }))
  const tickHeld = await h.capacityService.tick()
  assert.equal(tickHeld.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.executionStore.getById('exec-253').safeWait, null)

  // Hold lifted + fresh live site still ready -> wakes S3 once with receipt
  h.intakeStore.setIntake(makeIntake({ hold: { active: false } }))
  const tickAfterLift = await h.capacityService.tick()
  assert.equal(tickAfterLift.granted.length, 1)
  assert.equal(h.dispatched.length, 1, JSON.stringify(tickAfterLift.results))
  const expectedId = planStepDeliveryId({ issueNumber: 253, sessionId: 'sess-current', planDigest: unblockedV2.plan.digest, stepIds: ['S3'] })
  assert.equal(h.dispatched[0].deliveryId, expectedId)
  assert.equal(h.executionStore.getById('exec-253').planContinuation?.deliveryId, expectedId)
})

test('遵守 #232 暂停及恢复边界：暂停期间零写入零轮询零唤醒，人工停止门优先于恢复', async t => {
  const readyPlan = buildPlanSnapshot([
    { id: 'S1', title: '阻塞解除后的步骤', status: 'pending' },
  ], { note: 'ready-after-pause' })

  const h = createCapacityHarness(t, { initialPlan: readyPlan, pauseOnStart: true })
  const beforePaused = jsonSnapshot(h.stateDir)

  // While capacity settings paused: zero writes, zero plan reads, zero dispatches
  const pausedTick = await h.capacityService.tick()
  assert.equal(pausedTick.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.planReads.length, 0)
  assert.deepEqual(jsonSnapshot(h.stateDir), beforePaused)

  // While lifecycleGate closed: zero execution writes, zero plan reads, zero dispatches
  h.settings.setPaused(false)
  h.lifecycle.beginDisable({ reason: 'manual-pause' })
  const execBeforeGate = fs.readFileSync(path.join(h.stateDir, 'executions.json'), 'utf8')
  const gatedTick = await h.capacityService.tick()
  assert.equal(gatedTick.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.planReads.length, 0)
  assert.equal(fs.readFileSync(path.join(h.stateDir, 'executions.json'), 'utf8'), execBeforeGate)

  // Manual gate active even after Hive resumes -> stays stopped
  h.executionStore.update('exec-253', next => {
    next.manualGate = { active: true, reason: 'stopped', untilSeq: 9, updatedAt: '2026-12-29T04:05:00.000Z' }
  })
  h.lifecycle.recordReconciliation({ report: { entries: [] } })
  h.lifecycle.manualResume({ note: 'resume' })
  const manualStopTick = await h.capacityService.tick()
  assert.equal(manualStopTick.granted.length, 0)
  assert.equal(h.dispatched.length, 0)
})

test('监督发现新计划后进入调度，投递前计划消失则不发送', async t => {
  const ready = buildPlanSnapshot([{ id: 'S1', title: '执行独立验证', status: 'pending' }])
  const h = createCapacityHarness(t, {
    initialPlan: ready,
    discoverViaSupervision: true,
    livePlans: [ready, ready, { status: 'none' }],
  })
  const observed = await h.capacityService.refreshIssuePlan(REPO, 253)
  assert.equal(observed.status, 'unique')
  const changed = await h.capacityService.tick()
  assert.equal(changed.granted.length, 1)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.planReads.at(-1), 'none')

  const stable = await h.capacityService.tick()
  assert.equal(h.dispatched.length, 1, JSON.stringify(stable.results))
  assert.equal(h.dispatched[0].sessionId, 'sess-current')
})

test('参与者 owner 与 participationStore 联动：待领取、已交办及缺少 owner 的活跃分配均不重派', async t => {
  const planWithOwners = buildPlanSnapshot([
    { id: 'S1', title: 'iOS 真机验证', status: 'pending', owner: 'iOS验证员（参与）' },
    { id: 'S2', title: '临时协助整理日志', status: 'pending', owner: '日志助手（临时协助·主责汇总）' },
    { id: 'S3', title: '待领取联调项', status: 'pending', owner: '待领取' },
    { id: 'S4', title: '独立单测', status: 'pending' },
  ])
  const partial = evaluateIssuePlanContinuation({
    issuePlan: planWithOwners,
    record: makeRecord(),
    intake: makeIntake(),
    evidence: quietEvidence(),
  })
  assert.equal(partial.action, 'resume')
  assert.deepEqual(partial.runnableSteps.map(s => s.id), ['S4'])
  assert.deepEqual(partial.ownedByOtherSteps.map(s => s.id), ['S1', 'S2', 'S3'])
  assert.match(partial.instruction, /S1 \[已有负责：iOS验证员（参与）\]/)
  assert.match(partial.instruction, /S2 \[已有负责：日志助手（临时协助·主责汇总）\]/)
  assert.match(partial.instruction, /S3 \[已有负责：待领取\]/)

  // 计划评论丢失 owner（或被覆盖成主执行会话）时，活跃参与台账仍阻止重派；cancelled 分配不阻止
  const planMissingOwner = buildPlanSnapshot([
    { id: 'S1', title: '已交办且评论缺失 owner', status: 'pending' },
    { id: 'S2', title: '回执未知参与步骤', status: 'pending', owner: 'sess-current' },
    { id: 'S3', title: '已失败待核查参与步骤', status: 'pending' },
    { id: 'S4', title: '已取消分配可恢复', status: 'pending' },
  ])
  const dir = tempDir(t, 'dsh-hive-join-253258-')
  const participationStore = openParticipationStore(path.join(dir, 'participations.json'))
  participationStore.saveIssue({
    issueKey: REPO + '#253',
    repoKey: REPO,
    number: 253,
    spaceId: 'space-1',
    primaryExecutorSessionId: 'sess-current',
    updatedAt: '2026-12-29T04:10:00.000Z',
    assignments: [
      { assignmentId: 'pa-0000000000000001', kind: 'participant', contextMode: 'isolated', sessionId: 'sess-ios', label: 'iOS验证员', stepIds: ['S1'], status: 'assigned' },
      { assignmentId: 'pa-0000000000000002', kind: 'participant', contextMode: 'isolated', sessionId: 'sess-web', label: 'Web验证员', stepIds: ['S2'], status: 'dispatch-unknown' },
      { assignmentId: 'pa-0000000000000003', kind: 'temporary_helper', contextMode: 'isolated', sessionId: null, label: '日志助手', stepIds: ['S3'], status: 'dispatch-failed' },
      { assignmentId: 'pa-0000000000000004', kind: 'participant', contextMode: 'isolated', sessionId: 'sess-old', label: '旧参与者', stepIds: ['S4'], status: 'cancelled' },
    ],
  })
  const linked = evaluateIssuePlanContinuation({
    issuePlan: planMissingOwner,
    record: makeRecord(),
    intake: makeIntake(),
    evidence: quietEvidence({ participation: participationStore.getIssue(REPO + '#253') }),
  })
  assert.equal(linked.action, 'resume')
  assert.deepEqual(linked.runnableSteps.map(s => s.id), ['S4'])
  assert.deepEqual(linked.ownedByOtherSteps.map(s => s.id), ['S1', 'S2', 'S3'])

  // 全部就绪步骤均由参与台账承接时，即便工单正文无勾选且评论缺失 owner，监督仍判定 in-progress-other 且不唤醒
  const onlyAssigned = buildPlanSnapshot([
    { id: 'S1', title: '仅剩已交办参与步骤', status: 'pending' },
  ])
  const recallRecord = makeRecord({
    handoffRecall: {
      kind: 'handoff-omission', status: 'requested', deliveryId: 'hive-recall-253-1',
      fingerprint: 'fp-253-1',
      targetSessionId: 'sess-current', requestedAt: '2026-12-29T04:05:00.000Z', attempts: 1,
    },
  })
  fs.writeFileSync(path.join(dir, 'executions.json'), JSON.stringify({ version: 1, executions: [recallRecord] }, null, 2))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  let recallCalls = 0
  const sup = createSupervisionService({
    stateDir: dir,
    executionStore,
    participationStore,
    readIssuePlan: async () => onlyAssigned,
    requestHandoffRecall: async () => { recallCalls += 1 },
    config: { enabled: false },
    nativeServices: () => ({ sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) } }),
  })
  t.after(() => sup.dispose())
  const scan = await sup.scan('manual', {
    tasks: [{ role: 'executor', record: recallRecord, intake: makeIntake({ bodyExcerpt: '无勾选正文' }), events: [], eventsReadable: true }],
  })
  assert.equal(recallCalls, 0)
  assert.equal(scan.recalls[0]?.action, 'resolved')
  assert.equal(scan.recalls[0]?.state, 'in-progress-other')
  const handoffDecision = planHandoffRecall({
    record: makeRecord(),
    intake: makeIntake(),
    evidence: quietEvidence({ issuePlan: onlyAssigned, participation: participationStore.getIssue(REPO + '#253') }),
  })
  assert.equal(handoffDecision.state, 'in-progress-other')
  assert.equal(handoffDecision.action, 'skip')
  const resumeDecision = classifyResume({
    record: makeRecord(),
    intake: makeIntake(),
    evidence: quietEvidence({ issuePlan: onlyAssigned, participation: participationStore.getIssue(REPO + '#253') }),
  })
  assert.equal(resumeDecision.state, 'in-progress-other')
})
