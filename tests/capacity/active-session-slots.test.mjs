import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_DEVELOPMENT_CAPACITY,
  DEFAULT_REVIEW_CAPACITY,
  heldFromExecutions,
  planCapacity,
} from '../../plugin/dsh-ghost-hive/lib/capacity.js'
import { openReviewPool } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityGate, createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { createDecisionService } from '../../plugin/dsh-ghost-hive/lib/decisions.js'
import { createAnswerContinuation } from '../../plugin/dsh-ghost-hive/lib/inbox/answer-continuation.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { prepareIssuePlan, parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import {
  openParticipationStore,
  assignPlanParticipants,
  reportParticipantResult,
} from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { resumeManagement } from '../resume-management.mjs'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const REPO = 'github.com/acme/example'
const REF = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: REPO, key: `${REPO}#1`, url: 'https://github.com/acme/example/issues/1' }

const PLAN_INPUT = {
  goal: '验证活跃会话执行名额控制',
  steps: [
    { id: 'S1', title: '多端验证', status: 'pending', children: [
      { id: 'S1.1', title: 'Android 验证', status: 'pending' },
      { id: 'S1.2', title: 'iOS 验证', status: 'pending' },
      { id: 'S1.3', title: 'Web 验证', status: 'pending' },
      { id: 'S1.4', title: 'macOS 验证', status: 'pending' },
      { id: 'S1.5', title: '辅助检索', status: 'pending' },
    ] },
  ],
}

function makeExec({ number, issueKey = `${REPO}#${number}`, spaceId = 'space-1', sessionId = `exec-${number}`, status = 'active', seatStatus = 'held', resources = [], safeWait = null, registeredWait = null, pureWaitingInput = undefined, running = undefined, runningWork = undefined, deliveries = [] } = {}) {
  return {
    id: `execution-${number}-${sessionId ?? 'none'}`,
    spaceId,
    repoKey: REPO,
    number,
    issueKey,
    sessionId,
    status,
    safeWait,
    registeredWait,
    ...(pureWaitingInput !== undefined ? { pureWaitingInput } : {}),
    ...(running !== undefined ? { running } : {}),
    ...(runningWork !== undefined ? { runningWork } : {}),
    seats: [{ id: `seat-${number}`, slotId: `slot-${number}`, status: seatStatus, resources }],
    deliveries,
  }
}

function makeGhExec(ghState) {
  const commentsOf = num => (ghState.byIssue?.[num]?.comments ?? ghState.comments)
  const findComment = id => {
    const all = [...(ghState.comments ?? []), ...Object.values(ghState.byIssue ?? {}).flatMap(x => x.comments)]
    return all.find(c => c.id === id)
  }
  return async (_cmd, args) => {
    const methodIdx = args.indexOf('--method')
    const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'
    const target = args.find(a => typeof a === 'string' && (a === 'user' || a.startsWith('repos/')))
    if (method === 'GET' && target === 'user') return { stdout: ghState.viewer + '\n', stderr: '' }
    if (method === 'GET' && target === 'repos/acme/example') return { stdout: JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }), stderr: '' }
    const issueMatch = /^repos\/acme\/example\/issues\/(\d+)$/.exec(target || '')
    if (method === 'GET' && issueMatch) {
      const num = Number(issueMatch[1])
      const list = commentsOf(num)
      return { stdout: JSON.stringify({ number: num, title: '多端验证', state: 'open', locked: false, comments: list.length, html_url: `https://github.com/acme/example/issues/${num}`, body: '原始正文' }), stderr: '' }
    }
    const listMatch = /^repos\/acme\/example\/issues\/(\d+)\/comments/.exec(target || '')
    if (method === 'GET' && listMatch) {
      const num = Number(listMatch[1])
      return { stdout: JSON.stringify([commentsOf(num).map(c => ({ ...c }))]), stderr: '' }
    }
    if (method === 'PATCH' && target?.includes('/issues/comments/')) {
      const id = Number(target.split('/').pop())
      const inIdx = args.indexOf('--input')
      const nextBody = JSON.parse(fs.readFileSync(args[inIdx + 1], 'utf8')).body
      ghState.patches += 1
      const found = findComment(id)
      if (!found) throw new Error('comment not found')
      found.body = nextBody
      return { stdout: JSON.stringify({ id: found.id, html_url: found.html_url, body: found.body, user: found.user }), stderr: '' }
    }
    throw new Error('Unexpected gh call: ' + JSON.stringify(args))
  }
}

function setupWorkspace(root, { holdDevSeat = true, sessionIds = ['exec-1', 'owner-1', 'mgr-1', 'part-1', 'part-2', 'part-3', 'part-4'] } = {}) {
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(wtDir, { recursive: true })
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hive.createSpace({ name: 'Slots' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'example', path: wsDir },
    repoFacts: {
      gitRoot: wsDir, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'mgr-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-main' })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space: hive.getSpace(space.id),
    ref: parseIssueReference('acme/example#1'),
    issue: { url: REF.url, title: '多端验证', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', startRequested: true,
  })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  if (holdDevSeat) {
    const { record } = executionStore.acquireSeat({
      space: { id: space.id, name: space.name },
      intake: { host: 'github.com', owner: 'acme', repo: 'example', repoKey: REPO, number: 1 },
      slot: { slotId: 'slot-dev-1', status: 'granted', issueKey: REF.key, spaceId: space.id, resources: [] },
    })
    executionStore.update(record.id, next => {
      next.sessionId = 'exec-1'
      next.originalSessionId = 'exec-1'
      next.worktreePath = wtDir
      next.branch = 'issue/1-test'
      next.status = 'active'
      next.sessions = [{ sessionId: 'exec-1', replaces: null, openedAt: '2026-12-29T00:00:00Z', reason: 'initial' }]
    })
  }
  const prepared = prepareIssuePlan(REF, structuredClone(PLAN_INPUT))
  const ghState = { viewer: 'alice', patches: 0, comments: [{ id: 101, user: { login: 'alice' }, body: prepared.markdown, html_url: REF.url + '#issuecomment-101', created_at: '2026-12-29T00:00:00Z' }] }
  return { stateDir, wsDir, wtDir, hive, space, intakeStore, executionStore, ghState, sessionIds }
}

function makePartHarness({ holdDevSeat = true, capacity = 4, reviewSessionIds = [], adjudicateSessionIds = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h249-266-'))
  const base = setupWorkspace(root, { holdDevSeat })
  const participationStore = openParticipationStore(path.join(base.stateDir, 'participations.json'))
  const settings = openCapacitySettings({ filePath: path.join(base.stateDir, 'capacity.json'), capacity })
  const inboxEvents = new Map()
  const liveSessions = new Map(base.sessionIds.map(id => [id, { id, header: { id, cwd: id === 'exec-1' ? base.wtDir : base.wsDir }, archived: false, closed: false }]))
  const sessions = { get: id => { const s = liveSessions.get(id); return s ? { ...s, snapshotEvents: () => inboxEvents.get(id) ?? [] } : null } }
  const workspaces = [{ id: 'ws-main', title: 'example', path: base.wsDir, sessionIds: [...base.sessionIds] }]
  const workspaceRegistry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null }
  const workingDirectory = { get: s => s?.id === 'exec-1' ? base.wtDir : base.wsDir }
  const promptCalls = []
  let promptBehavior = null
  const sessionController = {
    prompt: async req => {
      promptCalls.push(req)
      if (promptBehavior) return promptBehavior(req, inboxEvents)
      const list = inboxEvents.get(req.sessionId) ?? []
      list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
      inboxEvents.set(req.sessionId, list)
      return { accepted: true, userSeq: list.length }
    },
    readState: async () => ({ ok: false }),
    readEvents: async () => ({ ok: false }),
    state: async () => ({ active: true, running: false, pendingInput: [], queue: [] }),
    list: async () => ({ items: [] }),
  }
  const reviewStore = { hasSession: id => reviewSessionIds.includes(id), list: () => [], getLatestByIssue: () => null }
  const adjudicateStore = { hasSession: id => adjudicateSessionIds.includes(id) }
  const ctx = { get: () => null, on: () => {}, effect: () => {} }
  const { capacityService } = createCapacityService(ctx, {
    store: base.hive,
    intakeStore: base.intakeStore,
    executionStore: base.executionStore,
    participationStore,
    reviewStore,
    adjudicationStore: adjudicateStore,
    sessions,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => `${r.remote.host}/${r.remote.owner}/${r.remote.repo}` },
    nativeServices: () => ({ sessionController, agents: null, subagents: null, jobs: null }),
  }, {
    capacity,
    capacitySettings: settings,
    capacityDispatchOverride: async () => ({ sessionId: 'other', deliveries: [], seats: [] }),
  })
  const deps = {
    workingDirectory,
    listSpaces: () => base.hive.listSpaces({ includeArchived: true }),
    workspaceRegistry,
    sessions,
    sessionController,
    canActInSpace: () => true,
    intakeStore: base.intakeStore,
    executionStore: base.executionStore,
    reviewStore,
    adjudicateStore,
    participationStore,
    capacityCheck: input => capacityService.checkSessionSlot(input),
    onSlotReleased: () => capacityService.notifyParticipationMutation(),
    exec: makeGhExec(base.ghState),
    env: {},
  }
  const agent = (id, cwd = null) => ({ session: { id, header: { id, cwd } } })
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  return {
    ...base, root, participationStore, settings, capacityService, liveSessions, sessions,
    promptCalls, inboxEvents, setPromptBehavior: fn => { promptBehavior = fn }, deps, agent, cleanup,
    parsePlan: () => parseIssuePlan(base.ghState.comments[0].body),
  }
}

test('1 dev + 3 active formal participants on one issue occupy 4 execution slots; 5th distinct session is blocked', () => {
  const executions = [makeExec({ number: 1, sessionId: 'exec-1' })]
  const participations = [{
    issueKey: REF.key,
    spaceId: 'space-1',
    assignments: [
      { assignmentId: 'pa-0000000000000001', kind: 'participant', sessionId: 'part-1', status: 'assigned', stepIds: ['S1.1'] },
      { assignmentId: 'pa-0000000000000002', kind: 'participant', sessionId: 'part-2', status: 'assigned', stepIds: ['S1.2'] },
      { assignmentId: 'pa-0000000000000003', kind: 'participant', sessionId: 'part-3', status: 'assigned', stepIds: ['S1.3'] },
    ],
  }]
  const held = heldFromExecutions(executions, { participations })
  assert.equal(held.length, 4)
  const plan = planCapacity({
    capacity: DEFAULT_DEVELOPMENT_CAPACITY,
    held,
    candidates: [{ key: `${REPO}#2`, issueKey: `${REPO}#2`, spaceId: 'space-1', sessionId: 'exec-2', ready: true, dispatchable: true }],
  })
  assert.equal(plan.occupied, 4)
  assert.equal(plan.free, 0)
  assert.equal(plan.granted.length, 0)
  assert.equal(plan.skipped[0].reason, 'capacity')
})

test('same session holding multiple issues serially/shared counts as exactly 1 slot', () => {
  const executions = [
    makeExec({ number: 1, sessionId: 'exec-shared', resources: ['db:a'] }),
    makeExec({ number: 2, sessionId: 'exec-shared', resources: ['db:b'] }),
  ]
  const held = heldFromExecutions(executions)
  const plan = planCapacity({
    capacity: 2,
    held,
    candidates: [
      { key: `${REPO}#3`, issueKey: `${REPO}#3`, spaceId: 'space-1', sessionId: 'exec-3', ready: true, dispatchable: true },
      { key: `${REPO}#4`, issueKey: `${REPO}#4`, spaceId: 'space-1', sessionId: 'exec-4', ready: true, dispatchable: true },
    ],
  })
  assert.equal(plan.occupied, 1)
  assert.equal(plan.free, 1)
  assert.deepEqual(plan.granted.map(item => item.issueKey), [`${REPO}#3`])
  assert.equal(plan.skipped[0].reason, 'capacity')
})

test('sleeping and pure waiting executions/participants release execution slots, while waiting-input and waiting-verification stay held', () => {
  const executions = [
    makeExec({ number: 1, sessionId: 'exec-active', status: 'active' }),
    makeExec({ number: 2, sessionId: 'exec-safe-wait', status: 'active', safeWait: { active: true } }),
    makeExec({ number: 3, sessionId: 'exec-reg-wait', status: 'active', registeredWait: { active: true } }),
    makeExec({ number: 4, sessionId: 'exec-sleep', status: 'sleeping' }),
    makeExec({ number: 5, sessionId: 'exec-dormant', status: 'dormant' }),
    makeExec({ number: 6, sessionId: 'exec-wait-input-label-only', status: 'waiting-input' }),
    makeExec({ number: 7, sessionId: 'exec-wait-verify', status: 'waiting-verification' }),
    makeExec({ number: 8, sessionId: 'exec-pure-wait-input', status: 'waiting-input', pureWaitingInput: true }),
    makeExec({ number: 9, sessionId: 'exec-wait-input-running', status: 'waiting-input', pureWaitingInput: true, running: true }),
    makeExec({ number: 10, sessionId: 'exec-wait-input-unknown-delivery', status: 'waiting-input', pureWaitingInput: true, deliveries: [{ id: 'd-u', status: 'unknown' }] }),
  ]
  const participations = [{
    issueKey: REF.key,
    spaceId: 'space-1',
    assignments: [
      { assignmentId: 'pa-0000000000000011', kind: 'participant', sessionId: 'part-active', status: 'assigned', stepIds: ['S1.1'] },
      { assignmentId: 'pa-0000000000000012', kind: 'participant', sessionId: 'part-reported', status: 'reported', stepIds: ['S1.2'] },
      { assignmentId: 'pa-0000000000000013', kind: 'participant', sessionId: 'part-wait', status: 'assigned', waitState: 'waiting', stepIds: ['S1.3'] },
      { assignmentId: 'pa-0000000000000014', kind: 'participant', sessionId: 'part-sleep', status: 'assigned', waitState: 'sleeping', stepIds: ['S1.4'] },
      { assignmentId: 'pa-0000000000000015', kind: 'participant', sessionId: 'part-archived', status: 'assigned', stepIds: ['S1.5'] },
      { assignmentId: 'pa-0000000000000016', kind: 'participant', sessionId: 'part-unknown', status: 'dispatch-unknown', waitState: 'waiting', stepIds: ['S1.6'] },
    ],
  }]
  const held = heldFromExecutions(executions, {
    participations,
    isSessionWaiting: id => id === 'part-archived' || id === 'part-unknown',
  })
  assert.deepEqual(
    held.map(h => h.sessionId).sort(),
    ['exec-active', 'exec-wait-input-label-only', 'exec-wait-input-running', 'exec-wait-input-unknown-delivery', 'exec-wait-verify', 'part-active', 'part-unknown'],
  )
})

test('review and adjudication sessions are excluded from development occupancy and stay separate in reviewPool', async () => {
  const executions = [
    makeExec({ number: 1, sessionId: 'exec-1' }),
    makeExec({ number: 2, sessionId: 'rev-1' }),
    makeExec({ number: 3, sessionId: 'adj-1' }),
  ]
  const participations = [{
    issueKey: REF.key,
    spaceId: 'space-1',
    assignments: [
      { assignmentId: 'pa-0000000000000021', kind: 'participant', sessionId: 'rev-1', status: 'assigned', stepIds: ['S1.1'] },
      { assignmentId: 'pa-0000000000000022', kind: 'participant', sessionId: 'adj-1', status: 'assigned', stepIds: ['S1.2'] },
    ],
  }]
  const held = heldFromExecutions(executions, {
    participations,
    isExcludedSession: id => id === 'rev-1' || id === 'adj-1',
  })
  assert.deepEqual(held.map(h => h.sessionId), ['exec-1'])
  const pool = openReviewPool({ capacity: DEFAULT_REVIEW_CAPACITY })
  await pool.submit({ workKey: 'rev-a', kind: 'initial-review' })
  await pool.submit({ workKey: 'adj-a', kind: 'adjudication' })
  assert.equal(pool.snapshot().occupancy, 2)
  const devPlan = planCapacity({ capacity: DEFAULT_DEVELOPMENT_CAPACITY, held, candidates: [] })
  assert.equal(devPlan.occupied, 1)
})

test('multi-participant dispatch gates at capacity, re-checks before each prompt, and never re-sends unconfirmed receipts', async t => {
  const h = makePartHarness({ holdDevSeat: true, capacity: 3 })
  t.after(h.cleanup)

  const partial = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('exec-1', h.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { sessionId: 'part-3', label: 'Web', kind: 'participant', stepIds: ['S1.3'], apps: ['web'] },
    ],
  })
  assert.equal(partial.status, 'partial')
  assert.equal(partial.delivered, false)
  assert.equal(h.promptCalls.length, 2)
  assert.deepEqual(h.promptCalls.map(r => r.sessionId), ['part-1', 'part-2'])
  assert.equal(h.capacityService.settings().occupied, 3)
  const planAfterPartial = h.parsePlan()
  assert.ok(planAfterPartial.steps[0].children.find(s => s.id === 'S1.1').owner)
  assert.ok(planAfterPartial.steps[0].children.find(s => s.id === 'S1.2').owner)
  assert.equal(planAfterPartial.steps[0].children.find(s => s.id === 'S1.3').owner ?? null, null)

  const p1 = partial.assignments.find(a => a.sessionId === 'part-1')
  await reportParticipantResult({
    ...h.deps,
    agent: h.agent('part-1', h.wsDir),
    reference: 'acme/example#1',
    assignmentId: p1.assignmentId,
    steps: [{ id: 'S1.1', status: 'completed' }],
  })
  assert.equal(h.capacityService.settings().occupied, 2)

  const retried = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('exec-1', h.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { sessionId: 'part-3', label: 'Web', kind: 'participant', stepIds: ['S1.3'], apps: ['web'] },
    ],
  })
  assert.equal(retried.status, 'assigned')
  assert.equal(retried.delivered, true)
  assert.equal(h.promptCalls.length, 3)
  assert.equal(h.promptCalls[2].sessionId, 'part-3')
  assert.equal(h.capacityService.settings().occupied, 3)
})

test('per-participant delivery re-checks pause and capacity shrink mid-batch, and dispatch-unknown holds slot without re-send', async t => {
  const h1 = makePartHarness({ holdDevSeat: true, capacity: 4 })
  t.after(h1.cleanup)
  h1.setPromptBehavior(async req => {
    if (req.sessionId === 'part-1') h1.capacityService.pause()
    return { accepted: true, userSeq: 1 }
  })
  const resPause = await assignPlanParticipants({
    ...h1.deps,
    agent: h1.agent('exec-1', h1.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  })
  assert.equal(h1.promptCalls.length, 1)
  assert.equal(resPause.assignments.find(a => a.sessionId === 'part-2').status, 'paused')

  const h2 = makePartHarness({ holdDevSeat: true, capacity: 3 })
  t.after(h2.cleanup)
  h2.setPromptBehavior(async req => {
    if (req.sessionId === 'part-1') {
      await h2.capacityService.setOverrideCapacity(2)
      throw new Error('receipt timeout')
    }
    return { accepted: true, userSeq: 2 }
  })
  const resShrink = await assignPlanParticipants({
    ...h2.deps,
    agent: h2.agent('exec-1', h2.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  })
  assert.equal(h2.promptCalls.length, 1)
  assert.equal(resShrink.status, 'dispatch-unknown')
  assert.equal(resShrink.assignments.find(a => a.sessionId === 'part-1').status, 'dispatch-unknown')
  assert.equal(resShrink.assignments.find(a => a.sessionId === 'part-2').status, 'waiting-capacity')
  assert.equal(h2.capacityService.settings().occupied, 2)

  await h2.capacityService.setOverrideCapacity(3)
  h2.setPromptBehavior(async () => ({ accepted: true, userSeq: 3 }))
  const retry = await assignPlanParticipants({
    ...h2.deps,
    agent: h2.agent('exec-1', h2.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  })
  assert.equal(h2.promptCalls.length, 2)
  assert.equal(h2.promptCalls[1].sessionId, 'part-2')
  assert.equal(retry.status, 'dispatch-unknown')
})

test('temporary_helper shares an active parent seat but cannot bypass capacity limit or pause without one', async t => {
  const h1 = makePartHarness({ holdDevSeat: true, capacity: 1 })
  t.after(h1.cleanup)
  const shared = await assignPlanParticipants({
    ...h1.deps,
    agent: h1.agent('exec-1', h1.wtDir),
    reference: 'acme/example#1',
    participants: [{ label: '检索协助', kind: 'temporary_helper', stepIds: ['S1.5'] }],
  })
  assert.equal(shared.status, 'assigned')
  assert.equal(h1.capacityService.settings().occupied, 1)

  const h2 = makePartHarness({ holdDevSeat: true, capacity: 1 })
  t.after(h2.cleanup)
  const blocked = await assignPlanParticipants({
    ...h2.deps,
    agent: h2.agent('owner-1', h2.wsDir),
    reference: 'acme/example#1',
    participants: [{ label: '越限临时代理', kind: 'temporary_helper', stepIds: ['S1.5'] }],
  })
  assert.equal(blocked.status, 'waiting-capacity')
  assert.equal(blocked.wrote, false)
  assert.equal(blocked.delivered, false)
  assert.equal(h2.ghState.patches, 0)

  // Even with free slots available, temporary_helper cannot pass if its owner has NO real held active seat.
  const hFree = makePartHarness({ holdDevSeat: false, capacity: 4 })
  t.after(hFree.cleanup)
  assert.equal(hFree.capacityService.settings().occupied, 0)
  assert.equal(hFree.capacityService.settings().free, 4)
  const noOwnerSeat = await assignPlanParticipants({
    ...hFree.deps,
    agent: hFree.agent('owner-1', hFree.wsDir),
    reference: 'acme/example#1',
    participants: [{ label: '无主责席位协助', kind: 'temporary_helper', stepIds: ['S1.5'] }],
  })
  assert.equal(noOwnerSeat.status, 'waiting-capacity')
  assert.equal(noOwnerSeat.wrote, false)
  assert.equal(noOwnerSeat.delivered, false)
  assert.equal(hFree.ghState.patches, 0)

  // A bare reservation without a real held seat also cannot authorize temporary_helper.
  const directCheck = hFree.capacityService.checkSessionSlot({
    kind: 'temporary_helper',
    leadSessionId: 'owner-1',
    summaryOwnerSessionId: 'owner-1',
  })
  assert.equal(directCheck.allowed, false)
  assert.equal(directCheck.reason, 'waiting-capacity')

  h1.capacityService.pause()
  const paused = await assignPlanParticipants({
    ...h1.deps,
    agent: h1.agent('exec-1', h1.wtDir),
    reference: 'acme/example#1',
    participants: [{ label: '暂停期协助', kind: 'temporary_helper', stepIds: ['S1.4'] }],
  })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.wrote, false)
})

test('two issues competing for the last slot deliver only one participant and queue the other', async t => {
  const h = makePartHarness({ holdDevSeat: false, capacity: 1 })
  t.after(h.cleanup)
  const ref2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: REPO, key: `${REPO}#2`, url: 'https://github.com/acme/example/issues/2' }
  h.intakeStore.takeOver({
    space: h.hive.getSpace(h.space.id),
    ref: parseIssueReference('acme/example#2'),
    issue: { url: ref2.url, title: '多端验证2', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', startRequested: true,
  })
  const plan2 = prepareIssuePlan(ref2, structuredClone(PLAN_INPUT))
  h.ghState.byIssue = {
    1: { comments: h.ghState.comments },
    2: { comments: [{ id: 202, user: { login: 'alice' }, body: plan2.markdown, html_url: ref2.url + '#issuecomment-202', created_at: '2026-12-29T00:00:00Z' }] },
  }

  const [r1, r2] = await Promise.all([
    assignPlanParticipants({
      ...h.deps,
      agent: h.agent('owner-1', h.wsDir),
      reference: 'acme/example#1',
      participants: [{ sessionId: 'part-1', label: 'Android-1', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    }),
    assignPlanParticipants({
      ...h.deps,
      agent: h.agent('owner-1', h.wsDir),
      reference: 'acme/example#2',
      participants: [{ sessionId: 'part-2', label: 'Android-2', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    }),
  ])

  const results = [r1, r2]
  const winner = results.find(r => r.status === 'assigned')
  const loser = results.find(r => r.status === 'waiting-capacity')
  assert.ok(winner, 'one issue should win the last slot')
  assert.ok(loser, 'the other issue should wait for capacity')
  assert.equal(h.promptCalls.length, 1)
  assert.equal(h.capacityService.settings().occupied, 1)
  assert.equal(h.capacityService.settings().free, 0)

  // After the winner reports, the waiting issue can retry and acquire the freed slot.
  const winAssignment = winner.assignments[0]
  await reportParticipantResult({
    ...h.deps,
    agent: h.agent(winAssignment.sessionId, h.wsDir),
    reference: `acme/example#${winner.ref.number}`,
    assignmentId: winAssignment.assignmentId,
    steps: [{ id: 'S1.1', status: 'completed' }],
  })
  assert.equal(h.capacityService.settings().occupied, 0)
  const retried = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('owner-1', h.wsDir),
    reference: `acme/example#${loser.ref.number}`,
    participants: [{ sessionId: loser.assignments[0].sessionId, label: loser.assignments[0].label, kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(retried.status, 'assigned')
  assert.equal(h.promptCalls.length, 2)
  assert.equal(h.capacityService.settings().occupied, 1)
})

test('mixed batch does not double-count already-seated shared participants while keeping same-batch dedup and gating extras', async t => {
  const h = makePartHarness({ holdDevSeat: true, capacity: 3 })
  t.after(h.cleanup)
  const ref2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: REPO, key: `${REPO}#2`, url: 'https://github.com/acme/example/issues/2' }
  h.intakeStore.takeOver({
    space: h.hive.getSpace(h.space.id),
    ref: parseIssueReference('acme/example#2'),
    issue: { url: ref2.url, title: '已持席工单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', startRequested: true,
  })
  const plan2 = prepareIssuePlan(ref2, structuredClone(PLAN_INPUT))
  h.ghState.byIssue = {
    1: { comments: h.ghState.comments },
    2: { comments: [{ id: 202, user: { login: 'alice' }, body: plan2.markdown, html_url: ref2.url + '#issuecomment-202', created_at: '2026-12-29T00:00:00Z' }] },
  }

  // Occupy 2/3 slots: exec-1 (issue #1) + part-1 (active participant on issue #2).
  const seatExisting = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('owner-1', h.wsDir),
    reference: 'acme/example#2',
    participants: [{ sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(seatExisting.status, 'assigned')
  assert.equal(h.capacityService.settings().occupied, 2)
  assert.equal(h.capacityService.settings().free, 1)

  // Mixed batch on issue #1:
  // - part-1 already holds a seat (shared: true), must NOT inflate plannedSessions.
  // - part-2 appears twice on disjoint steps (same-batch dedup), consumes the last remaining slot (3/3).
  // - part-3 is an extra distinct new session, must remain waiting-capacity.
  const mixed = await assignPlanParticipants({
    ...h.deps,
    agent: h.agent('exec-1', h.wtDir),
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS-A', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { sessionId: 'part-2', label: 'iOS-B', kind: 'participant', stepIds: ['S1.4'], apps: ['ios'] },
      { sessionId: 'part-3', label: 'Web', kind: 'participant', stepIds: ['S1.3'], apps: ['web'] },
    ],
  })
  assert.equal(mixed.status, 'partial')
  assert.equal(mixed.delivered, false)
  const byStep = Object.fromEntries(mixed.assignments.map(a => [a.stepIds[0], a]))
  assert.equal(byStep['S1.1'].status, 'assigned')
  assert.equal(byStep['S1.2'].status, 'assigned')
  assert.equal(byStep['S1.4'].status, 'assigned')
  assert.equal(byStep['S1.3'].status, 'waiting-capacity')
  assert.deepEqual(
    h.promptCalls.slice(1).map(req => req.sessionId),
    ['part-1', 'part-2', 'part-2'],
  )
  assert.equal(h.capacityService.settings().occupied, 3)
  assert.equal(h.capacityService.settings().free, 0)
  const plan1 = h.parsePlan()
  assert.ok(plan1.steps[0].children.find(s => s.id === 'S1.1').owner)
  assert.ok(plan1.steps[0].children.find(s => s.id === 'S1.2').owner)
  assert.ok(plan1.steps[0].children.find(s => s.id === 'S1.4').owner)
  assert.equal(plan1.steps[0].children.find(s => s.id === 'S1.3').owner ?? null, null)
})

test('syncExecution distinguishes pure waiting-input from running work and unknown delivery receipts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h249-266-sync-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const { record } = executionStore.acquireSeat({
    space: { id: 'space-1', name: 'Slots' },
    intake: { host: 'github.com', owner: 'acme', repo: 'example', repoKey: REPO, number: 1 },
    slot: { slotId: 'slot-sync-1', status: 'granted', issueKey: REF.key, spaceId: 'space-1', resources: [] },
  })
  executionStore.update(record.id, next => {
    next.sessionId = 'exec-sync'
    next.originalSessionId = 'exec-sync'
    next.sessions = [{ sessionId: 'exec-sync', replaces: null, openedAt: '2026-12-29T00:00:00Z', reason: 'initial' }]
    next.status = 'active'
    next.deliveries = [{ id: 'd-1', sessionId: 'exec-sync', status: 'accepted', requestedAt: '2026-12-29T00:00:00Z', acceptedAt: '2026-12-29T00:00:00Z', userSeq: 1, turn: 1, endSeq: null, endKind: null, error: null, iteration: null }]
    next.seats.at(-1).deliveryId = 'd-1'
  })

  let state = { active: true, running: false, pendingInput: ['q1'], queue: [] }
  let childRows = []
  let eventRecords = [{ type: 'event', event: { seq: 1, type: 'user/message', data: { source: { rpcId: 'd-1' } } } }]
  const sessionController = {
    events: async () => ({ records: eventRecords, hasMore: false }),
    list: async () => ({ items: [{ sessionId: 'exec-sync', running: state.running, agentAvailable: true, blank: false }, ...childRows] }),
    state: async () => state,
  }
  const agents = { get: () => ({ id: 'exec-sync', status: 'idle' }) }

  const pureWait = await syncExecution({ executionStore, executionId: record.id, sessionController, agents, subagents: null, jobs: null })
  assert.equal(pureWait.status, 'waiting-input')
  assert.equal(pureWait.pureWaitingInput, true)
  assert.equal(heldFromExecutions([pureWait]).length, 0)

  // With running=true, waiting-input must stay held.
  state = { active: true, running: true, pendingInput: ['q1'], queue: [] }
  const runningWait = await syncExecution({ executionStore, executionId: record.id, sessionController, agents, subagents: null, jobs: null })
  assert.equal(runningWait.status, 'waiting-input')
  assert.equal(runningWait.pureWaitingInput, false)
  assert.equal(heldFromExecutions([runningWait]).length, 1)

  // With a running child subagent, waiting-input must stay held.
  state = { active: true, running: false, pendingInput: ['q1'], queue: [] }
  childRows = [{ sessionId: 'child-1', parentSessionId: 'exec-sync', running: true, agentAvailable: true, blank: false }]
  const childWait = await syncExecution({ executionStore, executionId: record.id, sessionController, agents, subagents: null, jobs: null })
  assert.equal(childWait.status, 'waiting-input')
  assert.equal(childWait.pureWaitingInput, false)
  assert.equal(heldFromExecutions([childWait]).length, 1)

  // With unconfirmed unknown delivery receipt (not in native log), must stay waiting-verification and held.
  childRows = []
  eventRecords = []
  executionStore.update(record.id, next => { next.deliveries[0].status = 'unknown' })
  const unknownWait = await syncExecution({ executionStore, executionId: record.id, sessionController, agents, subagents: null, jobs: null })
  assert.equal(unknownWait.status, 'waiting-verification')
  assert.equal(unknownWait.pureWaitingInput, false)
  assert.equal(heldFromExecutions([unknownWait]).length, 1)
})

test('resuming a pure waiting-input execution verifies capacity before resuming', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h249-266-resume-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = setupWorkspace(root, { holdDevSeat: true, sessionIds: ['exec-1', 'exec-2', 'owner-1', 'mgr-1'] })
  const ref2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: REPO, key: `${REPO}#2`, url: 'https://github.com/acme/example/issues/2' }
  base.intakeStore.takeOver({
    space: base.hive.getSpace(base.space.id),
    ref: parseIssueReference('acme/example#2'),
    issue: { url: ref2.url, title: '占席任务', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', startRequested: true,
  })
  const exec1 = base.executionStore.getByIssue(REPO, 1)
  base.executionStore.update(exec1.id, next => {
    next.status = 'waiting-input'
    next.pureWaitingInput = true
    next.deliveries = [{ id: 'd-1', sessionId: 'exec-1', status: 'accepted', requestedAt: '2026-12-29T00:00:00Z', acceptedAt: '2026-12-29T00:00:00Z', userSeq: 1, turn: 1, endSeq: null, endKind: null, error: null, iteration: null }]
    next.seats.at(-1).deliveryId = 'd-1'
  })
  const { record: exec2 } = base.executionStore.acquireSeat({
    space: { id: base.space.id, name: base.space.name },
    intake: { host: 'github.com', owner: 'acme', repo: 'example', repoKey: REPO, number: 2 },
    slot: { slotId: 'slot-dev-2', status: 'granted', issueKey: ref2.key, spaceId: base.space.id, resources: [] },
  })
  base.executionStore.update(exec2.id, next => {
    next.sessionId = 'exec-2'
    next.originalSessionId = 'exec-2'
    next.status = 'active'
    next.sessions = [{ sessionId: 'exec-2', replaces: null, openedAt: '2026-12-29T00:00:00Z', reason: 'initial' }]
  })

  const settings = openCapacitySettings({ filePath: path.join(base.stateDir, 'capacity.json'), capacity: 1 })
  // createCapacityGate must reject resuming uncounted pure-waiting exec-1 while exec-2 holds 1/1.
  const gate = createCapacityGate({ settings, executionStore: base.executionStore })
  const gateVerdict = await gate(base.executionStore.getById(exec1.id))
  assert.equal(gateVerdict.proceed, false)
  assert.equal(gateVerdict.reason, 'capacity-reduced-after-reserve')

  // Answer continuation must queue exec-1 instead of resuming while capacity is 1/1.
  const decisions = createDecisionService({ stateDir: base.stateDir })
  const promptCalls = []
  const sessionController = {
    prompt: async req => { promptCalls.push(req); return { accepted: true, userSeq: 2 } },
    state: async () => ({ active: true, running: false, pendingInput: [], queue: [] }),
    events: async () => ({ records: [], hasMore: false }),
    list: async () => ({ items: [] }),
  }
  let capServiceRef = null
  const answerContinuation = createAnswerContinuation({
    decisions,
    executionStore: base.executionStore,
    intakeStore: base.intakeStore,
    store: base.hive,
    getNativeServices: () => ({ sessionController, agents: null, subagents: null, jobs: null }),
    getCapacityService: () => capServiceRef,
  })
  const native = { sessionController, agents: {}, subagents: {} }
  const ctx = { get: n => native[n] ?? null, on: () => {}, effect: () => {} }
  const { capacityService } = createCapacityService(ctx, {
    store: base.hive,
    intakeStore: base.intakeStore,
    executionStore: base.executionStore,
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: r => `${r.remote.host}/${r.remote.owner}/${r.remote.repo}` },
    nativeServices: () => ({ sessionController, agents: null, subagents: null, jobs: null }),
  }, {
    capacity: 1,
    capacitySettings: settings,
    answerContinuation,
  })
  capServiceRef = capacityService

  const event = { id: 'dec-1', issueKey: REF.key, repoKey: REPO, number: 1, spaceId: base.space.id, title: '确认方案' }
  const { decision } = decisions.decide(event, { kind: 'agree', note: '按方案继续' })
  const item = { id: 'dec-1', issueKey: REF.key, repoKey: REPO, number: 1, spaceId: base.space.id, sessionId: 'exec-1', source: { kind: 'hive-pending', sessionId: 'exec-1' } }
  const blocked = await answerContinuation.continueAfterAnswer({ item, event, decision })
  assert.equal(blocked.delivery.status, 'queued')
  assert.equal(promptCalls.length, 0)
  assert.equal(base.executionStore.getById(exec1.id).pureWaitingInput, true)

  // Once exec-2 releases its seat, continuing the answer verifies capacity, clears pureWaitingInput, and resumes.
  base.executionStore.releaseSeat(exec2.id, { reason: 'settled', evidence: {} })
  const resumed = await capacityService.continueAnswer('dec-1')
  assert.deepEqual(resumed.granted, [REF.key])
  assert.equal(promptCalls.length, 1)
  assert.equal(base.executionStore.getById(exec1.id).pureWaitingInput, false)
  assert.equal(capacityService.settings().occupied, 1)
})

test('real apply wires participation occupancy and capacity gate end-to-end', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h249-266-apply-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = setupWorkspace(root, { holdDevSeat: true })
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const ghStatePath = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStatePath, JSON.stringify(base.ghState))
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const mi = args.indexOf('--method');
const method = mi >= 0 ? args[mi + 1] : 'GET';
const target = args.find(a => a === 'user' || a.startsWith('repos/'));
const st = JSON.parse(fs.readFileSync(${JSON.stringify(ghStatePath)}, 'utf8'));
if (method === 'GET' && target === 'user') { console.log(st.viewer); process.exit(0); }
if (method === 'GET' && target === 'repos/acme/example') { console.log(JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } })); process.exit(0); }
if (method === 'GET' && target === 'repos/acme/example/issues/1') { console.log(JSON.stringify({ number: 1, title: '多端验证', state: 'open', locked: false, comments: st.comments.length, html_url: 'https://github.com/acme/example/issues/1', body: '原始正文' })); process.exit(0); }
if (method === 'GET' && target && target.includes('/comments')) { console.log(JSON.stringify([st.comments])); process.exit(0); }
if (method === 'PATCH' && target && target.includes('/issues/comments/')) {
  const id = Number(target.split('/').pop());
  const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')).body;
  const found = st.comments.find(c => c.id === id);
  found.body = body;
  fs.writeFileSync(${JSON.stringify(ghStatePath)}, JSON.stringify(st));
  console.log(JSON.stringify({ id: found.id, html_url: found.html_url, body: found.body, user: found.user }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 })
  const savedEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = binDir + ':' + savedEnv.PATH
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

  const promptCalls = []
  const noop = () => {}
  let source = null
  const disposers = []
  const inboxEvents = new Map()
  const workspaces = [{ id: 'ws-main', title: 'example', path: base.wsDir, sessionIds: [...base.sessionIds] }]
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null },
    sessions: { get: id => base.sessionIds.includes(id) ? { id, header: { id, cwd: id === 'exec-1' ? base.wtDir : base.wsDir }, snapshotEvents: () => inboxEvents.get(id) ?? [] } : null },
    sessionController: {
      prompt: async req => {
        promptCalls.push(req)
        const list = inboxEvents.get(req.sessionId) ?? []
        list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
        inboxEvents.set(req.sessionId, list)
        return { accepted: true, userSeq: list.length }
      },
      events: async ({ sessionId }) => ({ items: inboxEvents.get(sessionId) ?? [] }),
      state: async () => ({ active: true, running: false, pendingInput: [], queue: [] }),
      list: async () => ({ items: [] }),
    },
    agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop },
    workingDirectory: { get: s => s?.id === 'exec-1' ? base.wtDir : base.wsDir },
  }
  const ctx = { ...stubs, get: n => stubs[n], on: noop, emit: noop, effect: fn => disposers.push(fn()), reflect: { provide: noop }, inject: (_deps, cb) => cb(ctx) }
  const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
  const service = apply(ctx, { stateDir: base.stateDir, pollEnabled: false, capacity: 4, capacitySettingsPath: path.join(base.stateDir, 'capacity.json') })
  t.after(() => disposers.forEach(d => { if (typeof d === 'function') d() }))
  const mgrAgent = { session: { id: 'mgr-1', header: { id: 'mgr-1', cwd: base.wsDir } } }
  await source.get('hive_tools', mgrAgent).execute({ group: 'lifecycle' }, { agent: mgrAgent })
  await resumeManagement(source.get('hive_lifecycle', mgrAgent), 'mgr-1', base.wsDir)
  const execAgent = { session: { id: 'exec-1', header: { id: 'exec-1', cwd: base.wtDir } } }
  await source.get('hive_tools', execAgent).execute({ group: 'participation' }, { agent: execAgent })
  const assignTool = source.get('hive_assign_plan_participants', execAgent)
  const res = await assignTool.execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { sessionId: 'part-3', label: 'Web', kind: 'participant', stepIds: ['S1.3'], apps: ['web'] },
      { sessionId: 'part-4', label: 'macOS', kind: 'participant', stepIds: ['S1.4'], apps: ['macos'] },
    ],
  }, { agent: execAgent })
  assert.equal(res.status, 'partial')
  assert.equal(promptCalls.length, 3)
  assert.equal(service.capacityService.settings().occupied, 4)
  assert.equal(service.capacityService.settings().free, 0)
  const part1 = res.assignments.find(a => a.sessionId === 'part-1')
  const p1Agent = { session: { id: 'part-1', header: { id: 'part-1', cwd: base.wsDir } } }
  const reportTool = source.get('hive_report_participant_result', p1Agent)
  await reportTool.execute({ reference: 'acme/example#1', assignmentId: part1.assignmentId, steps: [{ id: 'S1.1', status: 'completed' }] }, { agent: p1Agent })
  assert.equal(service.capacityService.settings().occupied, 3)
  assert.equal(service.capacityService.settings().free, 1)
})
