import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openExclusiveResourceStore, ExclusiveResourceError } from '../../plugin/dsh-ghost-hive/lib/exclusive-resources.js'
import { evaluateResourceRecovery, probeResourceHolder, reconcileExclusiveResourceHolds } from '../../plugin/dsh-ghost-hive/lib/exclusive-resource-recovery.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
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

const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

function tmpDir(prefix = 'dsh-hive-269-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function withFakeGh(t) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-269-gh-'))
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    "if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view') { process.stdout.write(JSON.stringify({ state: 'OPEN', title: 'T', body: '', updatedAt: '2026-12-29T00:00:00Z' })); process.exit(0) }",
    "if (args[0] === 'api') { process.stdout.write(args.includes('user') ? 'alice\n' : '{}'); process.exit(0) }",
    "process.stdout.write('{}')",
  ].join('\n') + '\n', { mode: 0o755 })
  const saved = process.env.PATH
  process.env.PATH = binDir + path.delimiter + saved
  t.after(() => {
    process.env.PATH = saved
    fs.rmSync(binDir, { recursive: true, force: true })
  })
}

function notFoundError(id) {
  const err = new Error('session/not-found: ' + id)
  err.name = 'ApiSessionNotFound'
  err.code = 'session/not-found'
  return err
}

function makeSpaceAndIssue(hive, intakes, executions, { name, ws, repo, num, sessionId }) {
  fs.mkdirSync(ws, { recursive: true })
  const space = hive.createSpace({ name })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-' + repo, title: repo, path: ws },
    repoFacts: {
      gitRoot: ws,
      repoName: repo,
      remote: { name: 'origin', url: 'https://github.com/acme/' + repo + '.git', host: 'github.com', owner: 'acme', repo },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'mgr-' + repo })
  const ref = parseIssueReference('acme/' + repo + '#' + num)
  const intake = intakes.takeOver({
    space: hive.getSpace(space.id),
    ref,
    issue: { url: ref.url, title: repo, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 验证 ' + repo + '\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-' + repo,
    startRequested: true,
    queue: { ready: true, blockers: [] },
  }).record
  const { record } = executions.acquireSeat({
    space: hive.getSpace(space.id),
    intake,
    slot: { slotId: 'slot-' + ref.repoKey + '#' + ref.number, status: 'granted', issueKey: ref.repoKey + '#' + ref.number, spaceId: space.id, resources: [] },
  })
  const exec = executions.update(record.id, draft => {
    draft.sessionId = sessionId
    draft.originalSessionId = sessionId
    draft.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
    draft.worktreePath = ws
    draft.branch = 'feat/' + sessionId
    draft.status = 'active'
    draft.deliveries = [{ id: 'd-' + sessionId, sessionId, status: 'observed', endKind: 'completed', userSeq: 1, endSeq: 2, requestedAt: '2026-12-29T00:00:00Z' }]
  })
  return { space: hive.getSpace(space.id), intake, exec, issueKey: ref.repoKey + '#' + ref.number }
}

function makeNativeStub({ sessions = {}, jobsByOwner = {}, listError = null, jobsError = null, prompts = [] } = {}) {
  const sessionController = {
    async list() {
      if (listError) throw listError
      return {
        items: Object.entries(sessions)
          .filter(([, s]) => s && s.presentInList !== false)
          .map(([sessionId, s]) => ({
            sessionId,
            parentSessionId: s.parentSessionId ?? null,
            running: s.rowRunning ?? s.running ?? false,
            agentAvailable: s.agentAvailable,
            cwd: s.cwd ?? null,
          })),
      }
    },
    async state({ sessionId }) {
      const s = sessions[sessionId]
      if (!s || s.status === 'not-found') throw notFoundError(sessionId)
      if (s.stateError) throw s.stateError
      return {
        running: s.running === undefined ? false : s.running,
        active: s.active ?? true,
        queue: s.queue === undefined ? [] : s.queue,
        pendingInput: s.pendingInput === undefined ? [] : s.pendingInput,
        cwd: s.cwd ?? null,
      }
    },
    async events(request) {
      const sessionId = request?.address?.sessionId ?? request?.sessionId
      const s = sessions[sessionId]
      if (!s || s.status === 'not-found') throw notFoundError(sessionId)
      if (s.eventsError) throw s.eventsError
      const rawEvents = s.events ?? [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'turn/end', reason: 'completed' }]
      return {
        records: rawEvents.map(event => ({ type: 'event', event })),
        hasMore: false,
      }
    },
    async prompt(input) {
      prompts.push(input)
      return { accepted: true, userSeq: prompts.length }
    },
  }
  const agents = {
    get(sessionId) {
      const s = sessions[sessionId]
      if (!s || s.agentPresent === false) return undefined
      return { id: sessionId, status: s.running ? 'running' : 'idle' }
    },
  }
  const jobs = {
    list(ownerId) {
      if (jobsError) throw jobsError
      return jobsByOwner[ownerId] ?? []
    },
  }
  return { sessions, sessionController, agents, jobs, prompts }
}

test('manual-hold blocks direct release by holder and manager, survives long elapsed time, and requires holder unhold', () => {
  const dir = tmpDir()
  let clock = '2026-12-29T00:00:00.000Z'
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'), { now: () => clock })

  const held = store.request({
    resourceId: 'android:QR-01',
    spaceId: 'space-a',
    issueKey: 'acme/a#1',
    sessionId: 'exec-a',
    reason: '真机登录测试',
  })
  assert.equal(held.status, 'held')

  const protectedRes = store.hold({
    requestId: held.requestId,
    spaceId: 'space-a',
    issueKey: 'acme/a#1',
    sessionId: 'exec-a',
    reason: '等待用户扫码登录',
  })
  assert.equal(protectedRes.holdState, 'manual-hold')
  assert.equal(protectedRes.holdReason, '等待用户扫码登录')
  assert.equal(protectedRes.holdSince, clock)
  assert.equal(protectedRes.preserveData, true)

  // Idempotent repeat hold preserves original holdSince
  clock = '2026-12-29T00:05:00.000Z'
  const repeatHold = store.hold({
    requestId: held.requestId,
    spaceId: 'space-a',
    issueKey: 'acme/a#1',
    sessionId: 'exec-a',
    reason: '等待用户扫码登录',
  })
  assert.equal(repeatHold.duplicate, true)
  assert.equal(repeatHold.holdSince, '2026-12-29T00:00:00.000Z')

  // Waiting request from another space cannot preempt
  const wait = store.request({
    resourceId: 'android:QR-01',
    spaceId: 'space-b',
    issueKey: 'acme/b#2',
    sessionId: 'exec-b',
    priority: 100,
  })
  assert.equal(wait.status, 'waiting')

  // Waiter cannot put resource into manual-hold
  assert.throws(
    () => store.hold({ requestId: wait.requestId, spaceId: 'space-b', issueKey: 'acme/b#2', sessionId: 'exec-b' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_INVALID',
  )

  // Direct release by holder or space manager is rejected
  assert.throws(
    () => store.release({ requestId: held.requestId, spaceId: 'space-a', sessionId: 'exec-a', issueKey: 'acme/a#1' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_PROTECTED',
  )
  assert.throws(
    () => store.release({ requestId: held.requestId, spaceId: 'space-a', sessionId: 'mgr-a', allowSpaceManager: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_PROTECTED',
  )

  // Manager or another space cannot unhold
  assert.throws(
    () => store.unhold({ requestId: held.requestId, spaceId: 'space-a', sessionId: 'mgr-a', allowSpaceManager: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_FORBIDDEN',
  )
  assert.throws(
    () => store.unhold({ requestId: held.requestId, spaceId: 'space-b', sessionId: 'exec-b' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_FORBIDDEN',
  )

  // Advancing clock by 30 days does not trigger timeout preemption during backfill
  clock = '2027-01-28T00:00:00.000Z'
  const bf = store.backfill()
  assert.equal(bf.granted.length, 0)
  assert.equal(store.getRequest(held.requestId).status, 'held')
  assert.equal(store.getRequest(held.requestId).holdState, 'manual-hold')

  // Only holder can unhold, then release preserving data
  const unheld = store.unhold({ requestId: held.requestId, spaceId: 'space-a', sessionId: 'exec-a', issueKey: 'acme/a#1' })
  assert.equal(unheld.unheld, true)
  assert.equal(unheld.holdState, 'active')
  assert.equal(unheld.preserveData, true)

  const released = store.release({ requestId: held.requestId, spaceId: 'space-a', sessionId: 'exec-a', issueKey: 'acme/a#1' })
  assert.equal(released.released, true)
  assert.equal(released.preserveData, true)
  assert.equal(released.appDataAction, 'preserve')
})

test('evaluateResourceRecovery protects manual-hold, blocks unknown evidence, and reclaims only confirmed-dead/dormant preserving data', async () => {
  const manualEntry = { requestId: 'r1', resourceIds: ['android:A'], status: 'held', holdState: 'manual-hold', holdReason: '扫码中', sessionId: 's1' }
  const activeEntry = { requestId: 'r2', resourceIds: ['android:A'], status: 'held', holdState: 'active', sessionId: 's1' }

  // 1) manual-hold survives even when agent is dormant and idle after restart
  const dormantProbe = await probeResourceHolder(manualEntry, makeNativeStub({
    sessions: { s1: { agentAvailable: false, agentPresent: false, running: false, queue: [], pendingInput: [] } },
  }))
  const manualDormant = evaluateResourceRecovery(manualEntry, dormantProbe)
  assert.equal(manualDormant.action, 'keep')
  assert.equal(manualDormant.state, 'protected')
  assert.equal(manualDormant.code, 'manual-hold')

  // 2) normal active hold with confirmed dormant agent, no jobs, no subtree, closed turn => reclaim
  const activeDormant = evaluateResourceRecovery(activeEntry, dormantProbe)
  assert.equal(activeDormant.action, 'reclaim')
  assert.equal(activeDormant.code, 'controller-dormant')
  assert.equal(activeDormant.releaseReason, 'recovery-controller-dormant')

  // 3) unreadable jobs service fails closed => keep & blocked
  const noJobsProbe = await probeResourceHolder(activeEntry, {
    sessionController: makeNativeStub({ sessions: {} }).sessionController,
    agents: { get: () => undefined },
    jobs: null,
  })
  const noJobsDecision = evaluateResourceRecovery(activeEntry, noJobsProbe)
  assert.equal(noJobsDecision.action, 'keep')
  assert.equal(noJobsDecision.state, 'blocked')
  assert.equal(noJobsDecision.code, 'jobs-unreadable')

  // 4) jobs throws => keep & blocked
  const errJobsProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: {},
    jobsError: new Error('jobs offline'),
  }))
  assert.equal(evaluateResourceRecovery(activeEntry, errJobsProbe).code, 'jobs-unreadable')

  // 5) active background job => keep & do not reclaim even if session is not-found
  const activeJobProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: {},
    jobsByOwner: { s1: [{ id: 'job-9', owner: 's1', kind: 'shell', status: 'running' }] },
  }))
  const activeJobDecision = evaluateResourceRecovery(activeEntry, activeJobProbe)
  assert.equal(activeJobDecision.action, 'keep')
  assert.equal(activeJobDecision.code, 'active-jobs')

  // 6) list unreadable => keep & blocked
  const listErrProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: {},
    listError: new Error('list unavailable'),
  }))
  const listErrDecision = evaluateResourceRecovery(activeEntry, listErrProbe)
  assert.equal(listErrDecision.action, 'keep')
  assert.equal(listErrDecision.state, 'blocked')
  assert.equal(listErrDecision.code, 'list-unreadable')

  // 7) running child session in subtree => keep
  const subtreeProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: {
      s1: { agentAvailable: false, agentPresent: false, running: false },
      c1: { parentSessionId: 's1', agentAvailable: true, agentPresent: true, running: true },
    },
  }))
  assert.equal(evaluateResourceRecovery(activeEntry, subtreeProbe).code, 'subtree-running')

  // 8) open turn after crash => keep & blocked
  const openTurnProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: {
      s1: {
        agentAvailable: false,
        agentPresent: false,
        running: false,
        events: [{ seq: 1, type: 'turn/start' }],
      },
    },
  }))
  const openTurnDecision = evaluateResourceRecovery(activeEntry, openTurnProbe)
  assert.equal(openTurnDecision.action, 'keep')
  assert.equal(openTurnDecision.state, 'blocked')
  assert.equal(openTurnDecision.code, 'open-turn')

  // 9) unreadable controller state => keep & blocked
  const stateErrProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: { s1: { stateError: new Error('rpc timeout') } },
  }))
  const stateErrDecision = evaluateResourceRecovery(activeEntry, stateErrProbe)
  assert.equal(stateErrDecision.action, 'keep')
  assert.equal(stateErrDecision.state, 'blocked')
  assert.equal(stateErrDecision.code, 'controller-unreadable')

  // 10) contradiction: list still has row while state/events say not-found => keep & blocked
  const contradictionProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: { s1: { status: 'not-found', presentInList: true } },
  }))
  const contradictionDecision = evaluateResourceRecovery(activeEntry, contradictionProbe)
  assert.equal(contradictionDecision.action, 'keep')
  assert.equal(contradictionDecision.state, 'blocked')
  assert.equal(contradictionDecision.code, 'controller-unreadable')

  // 11) incomplete state (queue null) => keep & blocked
  const incompleteProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: { s1: { agentAvailable: false, agentPresent: false, running: false, queue: null } },
  }))
  const incompleteDecision = evaluateResourceRecovery(activeEntry, incompleteProbe)
  assert.equal(incompleteDecision.action, 'keep')
  assert.equal(incompleteDecision.state, 'blocked')
  assert.equal(incompleteDecision.code, 'controller-unreadable')

  // 12) unknown agentAvailable => keep & blocked
  const unknownAgentProbe = await probeResourceHolder(activeEntry, makeNativeStub({
    sessions: { s1: { agentAvailable: undefined, agentPresent: false, running: false } },
  }))
  const unknownAgentDecision = evaluateResourceRecovery(activeEntry, unknownAgentProbe)
  assert.equal(unknownAgentDecision.action, 'keep')
  assert.equal(unknownAgentDecision.state, 'blocked')
  assert.equal(unknownAgentDecision.code, 'agent-unknown')

  // 13) manual-hold with not-found controller MUST stay blocked without manual-ended confirmation
  const goneProbe = await probeResourceHolder(manualEntry, makeNativeStub({ sessions: {} }))
  const manualGoneDecision = evaluateResourceRecovery(manualEntry, goneProbe)
  assert.equal(manualGoneDecision.action, 'keep')
  assert.equal(manualGoneDecision.state, 'blocked')
  assert.equal(manualGoneDecision.code, 'manual-hold-unverified')

  // 14) manual-hold with not-found controller + authorized manualOperationEnded confirmation => reclaim preserving data
  const manualConfirmedDecision = evaluateResourceRecovery(manualEntry, goneProbe, { manualOperationEnded: true, confirmedBy: 'mgr-a' })
  assert.equal(manualConfirmedDecision.action, 'reclaim')
  assert.equal(manualConfirmedDecision.code, 'manual-hold-confirmed-ended')
  assert.equal(manualConfirmedDecision.releaseReason, 'recovery-manual-hold-confirmed-ended')
  assert.equal(manualConfirmedDecision.evidence.manualOperationEndedConfirmed, true)
  assert.equal(manualConfirmedDecision.evidence.confirmedBy, 'mgr-a')

  // 15) manualOperationEnded confirmation MUST NOT bypass readable manual-hold or active/unreadable evidence
  const manualReadableConfirmed = evaluateResourceRecovery(manualEntry, dormantProbe, { manualOperationEnded: true, confirmedBy: 'mgr-a' })
  assert.equal(manualReadableConfirmed.action, 'keep')
  assert.equal(manualReadableConfirmed.code, 'manual-hold')
  const manualJobConfirmed = evaluateResourceRecovery(manualEntry, activeJobProbe, { manualOperationEnded: true, confirmedBy: 'mgr-a' })
  assert.equal(manualJobConfirmed.action, 'keep')
  assert.equal(manualJobConfirmed.code, 'active-jobs')

  // 16) active (non-manual) hold with provably not-found controller + empty jobs + empty subtree => reclaim
  const activeGoneDecision = evaluateResourceRecovery(activeEntry, goneProbe)
  assert.equal(activeGoneDecision.action, 'reclaim')
  assert.equal(activeGoneDecision.code, 'owner-not-found')
  assert.equal(activeGoneDecision.releaseReason, 'recovery-owner-not-found')
})

test('reconcileExclusiveResourceHolds re-verifies snapshot, jobs, agents, and canCommit synchronously before reclaim or recording', async () => {
  const dir = tmpDir('dsh-hive-269-race-')
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  // A) Exact TOCTOU repro: hold() transitions active -> manual-hold while async probe is in flight
  const heldA = store.request({ resourceId: 'android:RACE-1', spaceId: 'space-a', issueKey: 'acme/a#1', sessionId: 's-race' })
  let releaseProbeA
  const gateA = new Promise(resolve => { releaseProbeA = resolve })
  const baseNativeA = makeNativeStub({
    sessions: { 's-race': { agentAvailable: false, agentPresent: false, running: false, queue: [], pendingInput: [] } },
  })
  const delayedNativeA = {
    ...baseNativeA,
    sessionController: {
      ...baseNativeA.sessionController,
      async state(args) { await gateA; return baseNativeA.sessionController.state(args) },
    },
  }
  const pendingA = reconcileExclusiveResourceHolds({ store, native: delayedNativeA, requestId: heldA.requestId })
  store.hold({ requestId: heldA.requestId, spaceId: 'space-a', issueKey: 'acme/a#1', sessionId: 's-race', reason: '扫码' })
  releaseProbeA()
  const reportA = await pendingA
  assert.equal(reportA.reclaimed.length, 0)
  assert.equal(store.getRequest(heldA.requestId).status, 'held')
  assert.equal(store.getRequest(heldA.requestId).holdState, 'manual-hold')
  assert.equal(store.getRequest(heldA.requestId).holdReason, '扫码')
  assert.equal(store.getRequest(heldA.requestId).recovery, null)
  assert.equal(reportA.kept[0]?.code, 'state-changed')

  // B) Stale recordRecovery must NOT overwrite after entry switches to manual-hold mid-probe
  const heldB = store.request({ resourceId: 'android:RACE-2', spaceId: 'space-a', issueKey: 'acme/a#2', sessionId: 's-err' })
  let releaseProbeB
  const gateB = new Promise(resolve => { releaseProbeB = resolve })
  const baseNativeB = makeNativeStub({ sessions: { 's-err': { stateError: new Error('timeout') } } })
  const delayedNativeB = {
    ...baseNativeB,
    sessionController: {
      ...baseNativeB.sessionController,
      async state(args) { await gateB; return baseNativeB.sessionController.state(args) },
    },
  }
  const pendingB = reconcileExclusiveResourceHolds({ store, native: delayedNativeB, requestId: heldB.requestId })
  store.hold({ requestId: heldB.requestId, spaceId: 'space-a', issueKey: 'acme/a#2', sessionId: 's-err', reason: '人工确认' })
  releaseProbeB()
  const reportB = await pendingB
  assert.equal(reportB.reclaimed.length, 0)
  assert.equal(reportB.blocked.length, 0)
  assert.equal(store.getRequest(heldB.requestId).holdState, 'manual-hold')
  assert.equal(store.getRequest(heldB.requestId).recovery, null)
  assert.equal(reportB.kept[0]?.code, 'state-changed')

  // C) Background job starts AFTER async probe read jobs, BEFORE reclaim commit
  const heldC = store.request({ resourceId: 'android:RACE-3', spaceId: 'space-a', issueKey: 'acme/a#3', sessionId: 's-job' })
  const jobsMapC = {}
  const baseNativeC = makeNativeStub({ sessions: {}, jobsByOwner: jobsMapC })
  const racingJobsNativeC = {
    ...baseNativeC,
    sessionController: {
      ...baseNativeC.sessionController,
      async events(args) {
        jobsMapC['s-job'] = [{ id: 'late-job', owner: 's-job', kind: 'shell', status: 'running' }]
        return baseNativeC.sessionController.events(args)
      },
    },
  }
  const reportC = await reconcileExclusiveResourceHolds({ store, native: racingJobsNativeC, requestId: heldC.requestId })
  assert.equal(reportC.reclaimed.length, 0)
  assert.equal(store.getRequest(heldC.requestId).status, 'held')
  assert.equal(reportC.blocked[0]?.code, 'active-jobs')
  assert.equal(store.getRequest(heldC.requestId).recovery?.code, 'active-jobs')

  // D) Agent wakes up AFTER async probe read state/events, BEFORE dormant reclaim commit
  const heldD = store.request({ resourceId: 'android:RACE-4', spaceId: 'space-a', issueKey: 'acme/a#4', sessionId: 's-wake' })
  const sessionsD = { 's-wake': { agentAvailable: false, agentPresent: false, running: false, queue: [], pendingInput: [] } }
  const baseNativeD = makeNativeStub({ sessions: sessionsD })
  const racingAgentNativeD = {
    ...baseNativeD,
    sessionController: {
      ...baseNativeD.sessionController,
      async events(args) {
        const out = await baseNativeD.sessionController.events(args)
        sessionsD['s-wake'].agentPresent = true
        return out
      },
    },
  }
  const reportD = await reconcileExclusiveResourceHolds({ store, native: racingAgentNativeD, requestId: heldD.requestId })
  assert.equal(reportD.reclaimed.length, 0)
  assert.equal(store.getRequest(heldD.requestId).status, 'held')
  assert.equal(reportD.kept[0]?.code, 'controller-active')

  // E) Paused / disposed during async probe blocks reclaim commit via canCommit()
  const heldE = store.request({ resourceId: 'android:RACE-5', spaceId: 'space-a', issueKey: 'acme/a#5', sessionId: 's-pause' })
  let canCommit = true
  const baseNativeE = makeNativeStub({ sessions: {} })
  const pauseDuringProbeNativeE = {
    ...baseNativeE,
    sessionController: {
      ...baseNativeE.sessionController,
      async state(args) {
        canCommit = false
        return baseNativeE.sessionController.state(args)
      },
    },
  }
  const reportE = await reconcileExclusiveResourceHolds({ store, native: pauseDuringProbeNativeE, requestId: heldE.requestId, canCommit: () => canCommit })
  assert.equal(reportE.reclaimed.length, 0)
  assert.equal(store.getRequest(heldE.requestId).status, 'held')
  assert.equal(store.getRequest(heldE.requestId).recovery, null)
  assert.equal(reportE.kept[0]?.code, 'commit-cancelled')
})

test('automatic capacityService recoverOnStartup aborts reclaim if paused mid-probe', async () => {
  const dir = tmpDir('dsh-hive-269-pause-race-')
  const hive = openHiveStore(path.join(dir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(dir, 'intakes.json'))
  const executions = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'A', ws: path.join(dir, 'ws-a'), repo: 'app-a', num: 1, sessionId: 'exec-a' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'B', ws: path.join(dir, 'ws-b'), repo: 'app-b', num: 2, sessionId: 'exec-b' })
  executions.releaseSeat(b.exec.id, { reason: 'waiting-resource' })
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 4 })
  settings.setPaused(false)
  let svcRef = null
  const baseNative = makeNativeStub({ sessions: {} })
  const pauseNative = {
    ...baseNative,
    sessionController: {
      ...baseNative.sessionController,
      async state(args) {
        svcRef.pause()
        return baseNative.sessionController.state(args)
      },
    },
  }
  const dispatches = []
  const { capacityService: svc } = createCapacityService(
    { get: () => null },
    { store: hive, intakeStore: intakes, executionStore: executions, exclusiveResourceStore, nativeServices: () => pauseNative },
    {
      capacity: 4,
      capacitySettings: settings,
      capacityDispatchOverride: async (entry) => { dispatches.push(entry); return { ok: true, status: 'dispatched' } },
      capacityResumeOverride: () => ({ state: 'resumable', reason: 'resource-ready', acceptance: { items: [], checked: [], remaining: [] } }),
      capacityAdmissionOverride: () => ({ allowed: true }),
    },
  )
  svcRef = svc
  const reqA = svc.resources.request({ resourceId: 'android:MID-PAUSE', spaceId: a.space.id, issueKey: a.issueKey, sessionId: 'exec-a' })
  const reqB = svc.resources.request({ resourceId: 'android:MID-PAUSE', spaceId: b.space.id, issueKey: b.issueKey, sessionId: 'exec-b' })
  assert.equal(reqA.status, 'held')
  assert.equal(reqB.status, 'waiting')

  await svc.recoverOnStartup()
  assert.equal(exclusiveResourceStore.getRequest(reqA.requestId).status, 'held')
  assert.equal(exclusiveResourceStore.getRequest(reqB.requestId).status, 'waiting')
  assert.equal(dispatches.length, 0)
})

test('capacityService restart recovery reclaims confirmed-dead holder preserving data and backfills; paused never dispatches', async () => {
  const dir = tmpDir()
  const hive = openHiveStore(path.join(dir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(dir, 'intakes.json'))
  const executions = openExecutionStore(path.join(dir, 'executions.json'))
  const exclusiveResourceStore = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))

  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'A', ws: path.join(dir, 'ws-a'), repo: 'app-a', num: 1, sessionId: 'exec-a' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'B', ws: path.join(dir, 'ws-b'), repo: 'app-b', num: 2, sessionId: 'exec-b' })
  executions.releaseSeat(b.exec.id, { reason: 'waiting-resource' })

  const native = makeNativeStub({
    sessions: {
      'exec-a': { agentAvailable: true, agentPresent: true, running: false },
      'exec-b': { agentAvailable: true, agentPresent: true, running: false },
    },
  })
  const dispatches = []
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 4 })
  settings.setPaused(false)
  const { capacityService: svc } = createCapacityService(
    { get: () => null },
    {
      store: hive,
      intakeStore: intakes,
      executionStore: executions,
      exclusiveResourceStore,
      nativeServices: () => native,
    },
    {
      capacity: 4,
      capacitySettings: settings,
      capacityDispatchOverride: async (entry) => { dispatches.push(entry); return { ok: true, status: 'dispatched' } },
      capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
      capacityAdmissionOverride: () => ({ allowed: true }),
    },
  )

  // A acquires device with preserveData: false originally — recovery MUST still force preserveData: true
  const reqA = svc.resources.request({
    resourceId: 'android:pixel-9',
    spaceId: a.space.id,
    issueKey: a.issueKey,
    sessionId: 'exec-a',
    preserveData: false,
  })
  assert.equal(reqA.status, 'held')
  const reqB = svc.resources.request({
    resourceId: 'android:pixel-9',
    spaceId: b.space.id,
    issueKey: b.issueKey,
    sessionId: 'exec-b',
  })
  assert.equal(reqB.status, 'waiting')

  // Disconnect while paused: automatic recoverOnStartup must NOT reclaim or dispatch
  delete native.sessions['exec-a']
  svc.pause()
  const pausedStartup = await svc.recoverOnStartup()
  assert.ok(pausedStartup)
  assert.equal(exclusiveResourceStore.getRequest(reqA.requestId).status, 'held')
  assert.equal(exclusiveResourceStore.getRequest(reqB.requestId).status, 'waiting')
  assert.equal(dispatches.length, 0)

  // Explicit reconcile while paused: may reclaim dead controller (preserveData=true), MUST NOT backfill or dispatch
  const pausedReconcile = await svc.resources.reconcile({ resourceId: 'android:pixel-9' })
  assert.equal(pausedReconcile.reclaimed.length, 1)
  assert.equal(pausedReconcile.reclaimed[0].preserveData, true)
  assert.equal(pausedReconcile.reclaimed[0].appDataAction, 'preserve')
  assert.equal(pausedReconcile.backfilled.length, 0)
  assert.equal(exclusiveResourceStore.getRequest(reqB.requestId).status, 'waiting')
  assert.equal(dispatches.length, 0)

  // Unpause & resume => B gets backfilled immediately
  await svc.resume()
  assert.equal(exclusiveResourceStore.getRequest(reqB.requestId).status, 'held')
})

test('hive_exclusive_resource tool exposes hold, unhold, and reconcile end-to-end with protection, blocker reporting, and timely reclaim', async (t) => {
  withFakeGh(t)
  const dir = tmpDir('dsh-hive-269-plugin-')
  const stateDir = path.join(dir, 'state')
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))

  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'Space A', ws: path.join(dir, 'ws-a'), repo: 'app-a', num: 1, sessionId: 'exec-a' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'Space B', ws: path.join(dir, 'ws-b'), repo: 'app-b', num: 2, sessionId: 'exec-b' })
  const c = makeSpaceAndIssue(hive, intakes, executions, { name: 'Space C', ws: path.join(dir, 'ws-c'), repo: 'app-c', num: 3, sessionId: 'exec-c' })
  const native = makeNativeStub({
    sessions: {
      'exec-a': { agentAvailable: true, agentPresent: true, running: false, cwd: a.exec.worktreePath },
      'exec-b': { agentAvailable: true, agentPresent: true, running: false, cwd: b.exec.worktreePath },
      'exec-c': { agentAvailable: true, agentPresent: true, running: false, cwd: c.exec.worktreePath },
    },
  })

  const noop = () => {}
  let source = null
  const disposers = []
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      list: () => [
        { id: 'ws-app-a', path: a.exec.worktreePath, sessionIds: ['mgr-app-a', 'exec-a'] },
        { id: 'ws-app-b', path: b.exec.worktreePath, sessionIds: ['mgr-app-b', 'exec-b'] },
        { id: 'ws-app-c', path: c.exec.worktreePath, sessionIds: ['mgr-app-c', 'exec-c'] },
      ],
      get: id => ({
        'ws-app-a': { id: 'ws-app-a', path: a.exec.worktreePath, sessionIds: ['mgr-app-a', 'exec-a'] },
        'ws-app-b': { id: 'ws-app-b', path: b.exec.worktreePath, sessionIds: ['mgr-app-b', 'exec-b'] },
        'ws-app-c': { id: 'ws-app-c', path: c.exec.worktreePath, sessionIds: ['mgr-app-c', 'exec-c'] },
      }[id] ?? null),
    },
    workingDirectory: { get: agent => agent?.cwd ?? null },
    sessions: { get: () => null },
    sessionController: native.sessionController,
    agents: native.agents,
    jobs: native.jobs,
    commands: { register: noop },
    llm: { listProviders: () => [] },
    events: { on: () => noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop,
    emit: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, fn) => fn(ctx),
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 4,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  t.after(() => { while (disposers.length) { try { disposers.pop()() } catch {} } })

  const agentA = { id: 'exec-a', cwd: a.exec.worktreePath, session: { id: 'exec-a', header: { cwd: a.exec.worktreePath } } }
  const mgrA = { id: 'mgr-app-a', cwd: a.exec.worktreePath, session: { id: 'mgr-app-a', header: { cwd: a.exec.worktreePath } } }
  const agentB = { id: 'exec-b', cwd: b.exec.worktreePath, session: { id: 'exec-b', header: { cwd: b.exec.worktreePath } } }
  const agentC = { id: 'exec-c', cwd: c.exec.worktreePath, session: { id: 'exec-c', header: { cwd: c.exec.worktreePath } } }

  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-app-a', a.exec.worktreePath)
  for (const agent of [agentA, mgrA, agentB, agentC]) {
    await source.get('hive_tools', agent).execute({ group: 'resources' }, { agent })
  }
  const resTool = source.get('hive_exclusive_resource', agentA)
  assert.ok(resTool)

  const execA = { agent: agentA }
  const mgrCtxA = { agent: mgrA }
  const execB = { agent: agentB }
  const execC = { agent: agentC }

  const rA = await resTool.execute({ action: 'request', resourceId: 'android:QR-PHONE', reason: '扫码登录测试' }, execA)
  assert.equal(rA.status, 'held')
  const hA = await resTool.execute({ action: 'hold', requestId: rA.requestId, reason: '等待人工扫码' }, execA)
  assert.equal(hA.holdState, 'manual-hold')

  // Space B queues without preempting
  const rB = await resTool.execute({ action: 'request', resourceId: 'android:QR-PHONE' }, execB)
  assert.equal(rB.status, 'waiting')

  // Space C (unrelated to android:QR-PHONE) cannot reconcile Space A's device
  const unrelated = await resTool.execute({ action: 'reconcile', resourceId: 'android:QR-PHONE' }, execC)
  assert.equal(unrelated.checked, 0)
  assert.equal(unrelated.reclaimed.length, 0)

  // Space A manager cannot release or unhold during manual-hold
  await assert.rejects(() => resTool.execute({ action: 'release', requestId: rA.requestId }, mgrCtxA), /受保护暂留/)
  await assert.rejects(() => resTool.execute({ action: 'unhold', requestId: rA.requestId }, mgrCtxA), /人工暂留只能由当前持有会话/)

  // Unreadable controller during disconnect => reconcile keeps held and persists blocker explanation
  native.sessions['exec-a'].stateError = new Error('bridge disconnected')
  const blocked = await resTool.execute({ action: 'reconcile', resourceId: 'android:QR-PHONE' }, mgrCtxA)
  assert.equal(blocked.blocked.length, 1)
  assert.equal(blocked.reclaimed.length, 0)
  const qBlocked = await resTool.execute({ action: 'query', resourceId: 'android:QR-PHONE' }, mgrCtxA)
  assert.equal(qBlocked.resources[0].holder.recovery.state, 'blocked')
  assert.equal(qBlocked.resources[0].holder.recovery.code, 'controller-unreadable')

  // Controller reconnects & human completes scan => reconcile keeps manual-hold protected
  delete native.sessions['exec-a'].stateError
  const kept = await resTool.execute({ action: 'reconcile', resourceId: 'android:QR-PHONE' }, mgrCtxA)
  assert.equal(kept.reclaimed.length, 0)
  assert.equal(kept.kept[0].code, 'manual-hold')

  // Holder unholds & releases preserving data => Space B is backfilled
  const unheld = await resTool.execute({ action: 'unhold', requestId: rA.requestId }, execA)
  assert.equal(unheld.holdState, 'active')
  const released = await resTool.execute({ action: 'release', requestId: rA.requestId }, execA)
  assert.equal(released.released, true)
  assert.equal(released.preserveData, true)
  assert.equal(released.backfilled.length, 1)
  assert.equal(released.backfilled[0].redacted, true)
  assert.equal(released.backfilled[0].status, 'held')
  assert.deepEqual(released.backfilled[0].resourceIds, ['android:QR-PHONE'])
  assert.equal(released.backfilled[0].requestId, undefined)
  const releasedJson = JSON.stringify(released)
  const releasedText = resTool.output.render({}, released)[0].text
  for (const secret of [rB.requestId, b.space.id, b.issueKey, 'exec-b']) {
    assert.equal(releasedJson.includes(secret), false, 'leaked in release json: ' + secret)
    assert.equal(releasedText.includes(secret), false, 'leaked in release render: ' + secret)
  }
  const qBackfilledB = await resTool.execute({ action: 'query', resourceId: 'android:QR-PHONE' }, execB)
  assert.equal(qBackfilledB.resources[0].holder.requestId, rB.requestId)
  assert.equal(qBackfilledB.resources[0].holder.status, 'held')
  assert.equal(qBackfilledB.resources[0].holder.sessionId, 'exec-b')
  assert.equal(qBackfilledB.resources[0].queue.length, 0)

  // Space B enters manual-hold, then its controller disappears (not-found):
  // unconfirmed reconcile MUST keep held as manual-hold-unverified;
  // non-manager cannot confirm manual-ended; holding space manager can confirm and reclaim preserving data.
  await resTool.execute({ action: 'hold', requestId: rB.requestId, reason: '等待扫码确认' }, execB)
  const mgrB = { id: 'mgr-app-b', cwd: b.exec.worktreePath, session: { id: 'mgr-app-b', header: { cwd: b.exec.worktreePath } } }
  await source.get('hive_tools', mgrB).execute({ group: 'resources' }, { agent: mgrB })
  delete native.sessions['exec-b']

  const unverifiedB = await resTool.execute({ action: 'reconcile', resourceId: 'android:QR-PHONE' }, execB)
  assert.equal(unverifiedB.reclaimed.length, 0)
  assert.equal(unverifiedB.blocked.length, 1)
  assert.equal(unverifiedB.blocked[0].code, 'manual-hold-unverified')
  assert.ok(unverifiedB.blocked[0].reason.includes(rB.requestId))

  await assert.rejects(
    () => resTool.execute({ action: 'reconcile', requestId: rB.requestId, confirmManualEnded: true }, execC),
    /只能由持有空间的管理者执行/,
  )

  // Public tool entry MUST reject confirmManualEnded when requestId/resourceId are both empty or only resourceId is given
  await assert.rejects(
    () => resTool.execute({ action: 'reconcile', confirmManualEnded: true }, { agent: mgrB }),
    /requestId/,
  )
  await assert.rejects(
    () => resTool.execute({ action: 'reconcile', resourceId: 'android:QR-PHONE', confirmManualEnded: true }, { agent: mgrB }),
    /requestId/,
  )
  // Manager of Space A cannot confirm Space B's requestId
  await assert.rejects(
    () => resTool.execute({ action: 'reconcile', requestId: rB.requestId, confirmManualEnded: true }, mgrCtxA),
    /不属于当前空间/,
  )
  // Space B's lease stays held after all rejected attempts
  const qStillHeld = await resTool.execute({ action: 'query', resourceId: 'android:QR-PHONE' }, { agent: mgrB })
  assert.equal(qStillHeld.resources[0].holder.requestId, rB.requestId)
  assert.equal(qStillHeld.resources[0].holder.status, 'held')

  // Waiter from Space A MUST NOT be backfilled by rejected attempts; confirm with exact requestId reclaims B and backfills waiter
  const waitA2 = await resTool.execute({ action: 'request', resourceId: 'android:QR-PHONE' }, execA)
  assert.equal(waitA2.status, 'waiting')

  await assert.rejects(
    () => resTool.execute({ action: 'reconcile', confirmManualEnded: true }, { agent: mgrB }),
    /requestId/,
  )
  const qWaitA2 = await resTool.execute({ action: 'query', resourceId: 'android:QR-PHONE' }, execA)
  assert.equal(qWaitA2.resources[0].queue.length, 1)

  const reclaimedB = await resTool.execute({ action: 'reconcile', requestId: rB.requestId, resourceId: 'android:QR-PHONE', confirmManualEnded: true }, { agent: mgrB })
  assert.equal(reclaimedB.reclaimed.length, 1)
  assert.equal(reclaimedB.reclaimed[0].requestId, rB.requestId)
  assert.equal(reclaimedB.reclaimed[0].releaseReason, 'recovery-manual-hold-confirmed-ended')
  assert.equal(reclaimedB.reclaimed[0].preserveData, true)
  assert.equal(reclaimedB.reclaimed[0].appDataAction, 'preserve')
  assert.equal(reclaimedB.reclaimed[0].recovery.evidence.manualOperationEndedConfirmed, true)
  assert.equal(reclaimedB.reclaimed[0].recovery.evidence.confirmedBy, 'mgr-app-b')
  assert.equal(reclaimedB.backfilled.length, 1)
  assert.equal(reclaimedB.backfilled[0].redacted, true)
  assert.equal(reclaimedB.backfilled[0].status, 'held')
  assert.deepEqual(reclaimedB.backfilled[0].resourceIds, ['android:QR-PHONE'])
  assert.equal(reclaimedB.backfilled[0].requestId, undefined)
  const reclaimedBJson = JSON.stringify(reclaimedB)
  const reclaimedBText = resTool.output.render({}, reclaimedB)[0].text
  for (const secret of [waitA2.requestId, a.space.id, a.issueKey, 'exec-a']) {
    assert.equal(reclaimedBJson.includes(secret), false, 'leaked in reconcile json: ' + secret)
    assert.equal(reclaimedBText.includes(secret), false, 'leaked in reconcile render: ' + secret)
  }
  const qBackfilledA2 = await resTool.execute({ action: 'query', resourceId: 'android:QR-PHONE' }, execA)
  assert.equal(qBackfilledA2.resources[0].holder.requestId, waitA2.requestId)
  assert.equal(qBackfilledA2.resources[0].holder.status, 'held')
  assert.equal(qBackfilledA2.resources[0].holder.sessionId, 'exec-a')
  assert.equal(qBackfilledA2.resources[0].queue.length, 0)
})

test('confirmManualEnded requires exact unique manual-hold requestId, rejects empty/ambiguous/stale/cross-space/mismatch targets with zero release/backfill', async () => {
  const dir = tmpDir('dsh-hive-269-confirm-target-')
  const store = openExclusiveResourceStore(path.join(dir, 'exclusive-resources.json'))
  const deadNative = makeNativeStub({ sessions: {} })

  // Two independent lost manual-hold requests in the same space
  const rA = store.request({ resourceId: 'android:QR-A', spaceId: 'space-s', issueKey: 'acme/s#1', sessionId: 'gone-a' })
  const rB = store.request({ resourceId: 'android:QR-B', spaceId: 'space-s', issueKey: 'acme/s#2', sessionId: 'gone-b' })
  store.hold({ requestId: rA.requestId, spaceId: 'space-s', issueKey: 'acme/s#1', sessionId: 'gone-a', reason: '扫码 A' })
  store.hold({ requestId: rB.requestId, spaceId: 'space-s', issueKey: 'acme/s#2', sessionId: 'gone-b', reason: '扫码 B' })

  // Another space holds QR-C
  const rC = store.request({ resourceId: 'android:QR-C', spaceId: 'space-other', issueKey: 'acme/o#1', sessionId: 'gone-c' })
  store.hold({ requestId: rC.requestId, spaceId: 'space-other', issueKey: 'acme/o#1', sessionId: 'gone-c', reason: '扫码 C' })

  // 1) Exact bug repro: no requestId/resourceId with confirmManualEnded=true MUST reject and leave both held
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_REQUIRED',
  )
  assert.equal(store.getRequest(rA.requestId).status, 'held')
  assert.equal(store.getRequest(rB.requestId).status, 'held')
  assert.equal(store.getRequest(rC.requestId).status, 'held')

  // 2) Only resourceId without requestId MUST reject (cannot bind confirmation to unknown/new holder)
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', resourceId: 'android:QR-A', confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_REQUIRED',
  )
  assert.equal(store.getRequest(rA.requestId).status, 'held')

  // 3) Cross-space requestId MUST reject
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', requestId: rC.requestId, confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_FORBIDDEN',
  )
  assert.equal(store.getRequest(rC.requestId).status, 'held')

  // 4) Mismatched resourceId + requestId MUST reject
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', requestId: rA.requestId, resourceId: 'android:QR-B', confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_MISMATCH',
  )
  assert.equal(store.getRequest(rA.requestId).status, 'held')
  assert.equal(store.getRequest(rB.requestId).status, 'held')

  // 5) Non-manual-hold active lease MUST reject confirmManualEnded
  const rActive = store.request({ resourceId: 'android:ACTIVE-1', spaceId: 'space-s', issueKey: 'acme/s#3', sessionId: 'gone-d' })
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', requestId: rActive.requestId, confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_NOT_MANUAL_HOLD',
  )
  assert.equal(store.getRequest(rActive.requestId).status, 'held')

  // 6) Ordinary reconcile (without confirmManualEnded) keeps both manual-holds blocked with exact requestId guidance,
  //    while still safely reclaiming the non-manual dead lease.
  const ordinary = await reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s' })
  assert.equal(ordinary.reclaimed.length, 1)
  assert.equal(ordinary.reclaimed[0].requestId, rActive.requestId)
  assert.equal(ordinary.blocked.length, 2)
  assert.equal(store.getRequest(rA.requestId).status, 'held')
  assert.equal(store.getRequest(rB.requestId).status, 'held')
  const blockedA = ordinary.blocked.find(item => item.requestId === rA.requestId)
  assert.ok(blockedA.reason.includes(rA.requestId))

  // 7) Confirming rA ONLY reclaims rA (with resourceId case-insensitive scheme match), leaving rB untouched
  const confirmA = await reconcileExclusiveResourceHolds({
    store,
    native: deadNative,
    spaceId: 'space-s',
    requestId: rA.requestId,
    resourceId: 'Android:QR-A',
    confirmedBy: 'manager',
    confirmManualEnded: true,
  })
  assert.equal(confirmA.reclaimed.length, 1)
  assert.equal(confirmA.reclaimed[0].requestId, rA.requestId)
  assert.equal(confirmA.reclaimed[0].preserveData, true)
  assert.equal(store.getRequest(rA.requestId).status, 'released')
  assert.equal(store.getRequest(rB.requestId).status, 'held')

  // 8) Reusing stale requestId rA after a new holder takes android:QR-A MUST reject and MUST NOT touch the new holder
  const rANew = store.request({ resourceId: 'android:QR-A', spaceId: 'space-s', issueKey: 'acme/s#9', sessionId: 'gone-new' })
  store.hold({ requestId: rANew.requestId, spaceId: 'space-s', issueKey: 'acme/s#9', sessionId: 'gone-new', reason: '新扫码' })
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store, native: deadNative, spaceId: 'space-s', requestId: rA.requestId, confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_STALE',
  )
  assert.equal(store.getRequest(rANew.requestId).status, 'held')

  // 9) Ownership/holdState change mid-probe MUST NOT apply confirmManualEnded to the changed lease
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const delayedNative = {
    ...deadNative,
    sessionController: {
      ...deadNative.sessionController,
      async state(args) { await gate; return deadNative.sessionController.state(args) },
    },
  }
  const pendingConfirmB = reconcileExclusiveResourceHolds({
    store,
    native: delayedNative,
    spaceId: 'space-s',
    requestId: rB.requestId,
    confirmedBy: 'manager',
    confirmManualEnded: true,
  })
  store.unhold({ requestId: rB.requestId, spaceId: 'space-s', issueKey: 'acme/s#2', sessionId: 'gone-b' })
  store.hold({ requestId: rB.requestId, spaceId: 'space-s', issueKey: 'acme/s#2', sessionId: 'gone-b', reason: '新一轮扫码' })
  releaseGate()
  const changedB = await pendingConfirmB
  assert.equal(changedB.reclaimed.length, 0)
  assert.equal(changedB.kept[0]?.code, 'state-changed')
  assert.equal(store.getRequest(rB.requestId).status, 'held')
  assert.equal(store.getRequest(rB.requestId).holdReason, '新一轮扫码')

  // 10) Ambiguous store lookup when confirmManualEnded=true (defensive) rejects without reclaiming
  const dupStore = {
    getRequest: () => store.getRequest(rB.requestId),
    listActive: () => [store.getRequest(rB.requestId), { ...store.getRequest(rB.requestId) }],
  }
  await assert.rejects(
    () => reconcileExclusiveResourceHolds({ store: dupStore, native: deadNative, spaceId: 'space-s', requestId: rB.requestId, confirmedBy: 'manager', confirmManualEnded: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_AMBIGUOUS',
  )
  assert.equal(store.getRequest(rB.requestId).status, 'held')
})

test('join268269: group manual-hold, mid-probe hold race, restart, pause, strict confirmManualEnded, and zero split', async () => {
  const dir = tmpDir('dsh-hive-join268269-group-')
  const ledgerPath = path.join(dir, 'exclusive-resources.json')
  const hive = openHiveStore(path.join(dir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(dir, 'intakes.json'))
  const executions = openExecutionStore(path.join(dir, 'executions.json'))
  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'Group A', ws: path.join(dir, 'ws-a'), repo: 'grp-a', num: 1, sessionId: 'exec-a' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'Group B', ws: path.join(dir, 'ws-b'), repo: 'grp-b', num: 2, sessionId: 'exec-b' })
  executions.releaseSeat(b.exec.id, { reason: 'waiting-resource' })

  const store1 = openExclusiveResourceStore(ledgerPath)
  const gA = store1.request({ resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id, issueKey: a.issueKey, sessionId: 'exec-a' })
  assert.equal(gA.status, 'held')
  assert.deepEqual(gA.resourceIds, ['android:G1', 'android:G2'])

  // Subset hold / dual input must be rejected without splitting
  assert.throws(
    () => store1.hold({ resourceIds: ['android:G1'], spaceId: a.space.id, issueKey: a.issueKey, sessionId: 'exec-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_NOT_FOUND',
  )
  assert.throws(
    () => store1.hold({ resourceId: 'android:G1', resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id, issueKey: a.issueKey, sessionId: 'exec-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID',
  )

  // Competing waiter on G1+G2 stays waiting
  const gB = store1.request({ resourceIds: ['android:G2', 'android:G1'], spaceId: b.space.id, issueKey: b.issueKey, sessionId: 'exec-b' })
  assert.equal(gB.status, 'waiting')

  // Mid-probe manual-hold added while reconciling an active group MUST abort reclaim and keep whole group held
  const deadNative = makeNativeStub({ sessions: {} })
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const delayedNative = {
    ...deadNative,
    sessionController: {
      ...deadNative.sessionController,
      async state(args) { await gate; return deadNative.sessionController.state(args) },
    },
  }
  const midProbePromise = reconcileExclusiveResourceHolds({ store: store1, native: delayedNative, resourceIds: ['android:G1', 'android:G2'] })
  const heldWhole = store1.hold({ resourceIds: ['android:G2', 'android:G1'], spaceId: a.space.id, issueKey: a.issueKey, sessionId: 'exec-a', reason: '扫码中不可回收' })
  assert.equal(heldWhole.holdState, 'manual-hold')
  assert.deepEqual(heldWhole.resourceIds, ['android:G1', 'android:G2'])
  releaseGate()
  const midProbeResult = await midProbePromise
  assert.equal(midProbeResult.reclaimed.length, 0)
  assert.equal(midProbeResult.kept[0]?.code, 'state-changed')
  assert.equal(store1.getRequest(gA.requestId).status, 'held')
  assert.equal(store1.getRequest(gA.requestId).holdState, 'manual-hold')
  assert.equal(store1.getRequest(gB.requestId).status, 'waiting')

  // Direct release of held group is blocked by manual-hold (holder and manager)
  assert.throws(
    () => store1.release({ requestId: gA.requestId, spaceId: a.space.id, sessionId: 'exec-a', issueKey: a.issueKey }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_PROTECTED',
  )
  assert.throws(
    () => store1.release({ requestId: gA.requestId, spaceId: a.space.id, sessionId: 'mgr-grp-a', allowSpaceManager: true }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_HOLD_PROTECTED',
  )

  // Simulated restart: reopen ledger & capacity service while paused
  const store2 = openExclusiveResourceStore(ledgerPath)
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json'), capacity: 4 })
  settings.setPaused(true)
  const dispatches = []
  const restartNative = makeNativeStub({
    sessions: { 'exec-b': { agentAvailable: true, agentPresent: true, running: false } },
  })
  const { capacityService: svc } = createCapacityService(
    { get: () => null },
    { store: hive, intakeStore: intakes, executionStore: executions, exclusiveResourceStore: store2, nativeServices: () => restartNative },
    {
      capacity: 4,
      capacitySettings: settings,
      capacityDispatchOverride: async (entry) => { dispatches.push(entry); return { ok: true, status: 'dispatched' } },
      capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
      capacityAdmissionOverride: () => ({ allowed: true }),
    },
  )
  // Link the already queued group to the executor's wait through the service.
  const wait = svc.resources.request({ resourceIds: gB.resourceIds, spaceId: b.space.id, issueKey: b.issueKey, sessionId: 'exec-b' })
  assert.equal(wait.requestId, gB.requestId)
  assert.equal(wait.status, 'waiting')
  await svc.recoverOnStartup()
  assert.equal(store2.getRequest(gA.requestId).status, 'held')
  assert.equal(store2.getRequest(gA.requestId).holdState, 'manual-hold')
  assert.equal(store2.getRequest(gB.requestId).status, 'waiting')

  // Unconfirmed reconcile keeps whole group blocked with exact requestId
  const unverified = await svc.resources.reconcile({ resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id })
  assert.equal(unverified.reclaimed.length, 0)
  assert.equal(unverified.blocked.length, 1)
  assert.equal(unverified.blocked[0].code, 'manual-hold-unverified')
  assert.ok(unverified.blocked[0].reason.includes(gA.requestId))

  // Reject empty, cross-space, subset group, single-member-of-group, and dual-input confirmations
  await assert.rejects(
    () => svc.resources.reconcile({ resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_REQUIRED',
  )
  await assert.rejects(
    () => svc.resources.reconcile({ requestId: gA.requestId, spaceId: b.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-b' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_FORBIDDEN',
  )
  await assert.rejects(
    () => svc.resources.reconcile({ requestId: gA.requestId, resourceIds: ['android:G1'], spaceId: a.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_MISMATCH',
  )
  await assert.rejects(
    () => svc.resources.reconcile({ requestId: gA.requestId, resourceId: 'android:G1', spaceId: a.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_MISMATCH',
  )
  await assert.rejects(
    () => svc.resources.reconcile({ requestId: gA.requestId, resourceId: 'android:G1', resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_ID_INVALID',
  )
  assert.equal(store2.getRequest(gA.requestId).status, 'held')
  assert.equal(store2.getRequest(gB.requestId).status, 'waiting')

  // Exact group confirm while paused: reclaims whole group atomically preserving data, NO backfill/dispatch
  const confirmed = await svc.resources.reconcile({
    requestId: gA.requestId,
    resourceIds: ['android:G2', 'android:G1'],
    spaceId: a.space.id,
    confirmManualEnded: true,
    confirmedBy: 'mgr-grp-a',
  })
  assert.equal(confirmed.reclaimed.length, 1)
  assert.deepEqual(confirmed.reclaimed[0].resourceIds, ['android:G1', 'android:G2'])
  assert.equal(confirmed.reclaimed[0].preserveData, true)
  assert.equal(confirmed.reclaimed[0].appDataAction, 'preserve')
  assert.equal(confirmed.backfilled.length, 0)
  assert.equal(store2.getRequest(gA.requestId).status, 'released')
  assert.equal(store2.getRequest(gB.requestId).status, 'waiting')
  assert.equal(dispatches.length, 0)

  // Resume => waiting group B is backfilled atomically
  await svc.resume()
  assert.equal(store2.getRequest(gB.requestId).status, 'held')
  assert.deepEqual(store2.getRequest(gB.requestId).resourceIds, ['android:G1', 'android:G2'])

  // Reusing expired requestId gA MUST reject stale and leave gB untouched
  await assert.rejects(
    () => svc.resources.reconcile({ requestId: gA.requestId, resourceIds: ['android:G1', 'android:G2'], spaceId: a.space.id, confirmManualEnded: true, confirmedBy: 'mgr-grp-a' }),
    err => err instanceof ExclusiveResourceError && err.code === 'RESOURCE_CONFIRM_TARGET_STALE',
  )
  assert.equal(store2.getRequest(gB.requestId).status, 'held')
})

test('join268269: public hive_exclusive_resource reconcile redacts cross-space details and reclaims dead group atomically', async (t) => {
  withFakeGh(t)
  const dir = tmpDir('dsh-hive-join268269-plugin-')
  const stateDir = path.join(dir, 'state')
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))

  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'Alpha', ws: path.join(dir, 'ws-a'), repo: 'alpha-app', num: 1, sessionId: 'exec-alpha' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'Beta', ws: path.join(dir, 'ws-b'), repo: 'beta-app', num: 2, sessionId: 'exec-beta' })
  const c = makeSpaceAndIssue(hive, intakes, executions, { name: 'Gamma', ws: path.join(dir, 'ws-c'), repo: 'gamma-app', num: 3, sessionId: 'exec-gamma' })
  const jobsByOwner = {
    'exec-alpha': [{ id: 'secret-job-alpha-777', owner: 'exec-alpha', kind: 'shell', status: 'running' }],
  }
  const native = makeNativeStub({
    sessions: {
      'exec-alpha': { agentAvailable: true, agentPresent: true, running: false, cwd: a.exec.worktreePath },
      'exec-beta': { agentAvailable: true, agentPresent: true, running: false, cwd: b.exec.worktreePath },
      'exec-gamma': { agentAvailable: true, agentPresent: true, running: false, cwd: c.exec.worktreePath },
    },
    jobsByOwner,
  })

  const noop = () => {}
  let source = null
  const disposers = []
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      list: () => [
        { id: 'ws-alpha-app', path: a.exec.worktreePath, sessionIds: ['mgr-alpha-app', 'exec-alpha'] },
        { id: 'ws-beta-app', path: b.exec.worktreePath, sessionIds: ['mgr-beta-app', 'exec-beta'] },
        { id: 'ws-gamma-app', path: c.exec.worktreePath, sessionIds: ['mgr-gamma-app', 'exec-gamma'] },
      ],
      get: id => ({
        'ws-alpha-app': { id: 'ws-alpha-app', path: a.exec.worktreePath, sessionIds: ['mgr-alpha-app', 'exec-alpha'] },
        'ws-beta-app': { id: 'ws-beta-app', path: b.exec.worktreePath, sessionIds: ['mgr-beta-app', 'exec-beta'] },
        'ws-gamma-app': { id: 'ws-gamma-app', path: c.exec.worktreePath, sessionIds: ['mgr-gamma-app', 'exec-gamma'] },
      }[id] ?? null),
    },
    workingDirectory: { get: agent => agent?.cwd ?? null },
    sessions: { get: () => null },
    sessionController: native.sessionController,
    agents: native.agents,
    jobs: native.jobs,
    commands: { register: noop },
    llm: { listProviders: () => [] },
    events: { on: () => noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop,
    emit: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, fn) => fn(ctx),
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 4,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  t.after(() => { while (disposers.length) { try { disposers.pop()() } catch {} } })

  const agentA = { id: 'exec-alpha', cwd: a.exec.worktreePath, session: { id: 'exec-alpha', header: { cwd: a.exec.worktreePath } } }
  const mgrA = { id: 'mgr-alpha-app', cwd: a.exec.worktreePath, session: { id: 'mgr-alpha-app', header: { cwd: a.exec.worktreePath } } }
  const agentB = { id: 'exec-beta', cwd: b.exec.worktreePath, session: { id: 'exec-beta', header: { cwd: b.exec.worktreePath } } }
  const agentC = { id: 'exec-gamma', cwd: c.exec.worktreePath, session: { id: 'exec-gamma', header: { cwd: c.exec.worktreePath } } }

  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-alpha-app', a.exec.worktreePath)
  for (const agent of [agentA, mgrA, agentB, agentC]) {
    await source.get('hive_tools', agent).execute({ group: 'resources' }, { agent })
  }
  const resTool = source.get('hive_exclusive_resource', agentA)

  // Alpha acquires group [P1, SECRET-P2] and puts it into manual-hold
  const rA = await resTool.execute({ action: 'request', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: agentA })
  assert.equal(rA.status, 'held')
  const hA = await resTool.execute({ action: 'hold', resourceIds: ['android:SECRET-P2', 'android:P1'], reason: 'SECRET-QR-REASON' }, { agent: agentA })
  assert.equal(hA.holdState, 'manual-hold')
  const heldRender = resTool.output.render({}, hA)[0].text
  assert.ok(heldRender.includes('android:P1, android:SECRET-P2'))

  // Beta waits ONLY on android:P1
  const rB = await resTool.execute({ action: 'request', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(rB.status, 'waiting')

  // Gamma (unrelated) gets zero checked entries
  const recC = await resTool.execute({ action: 'reconcile', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: agentC })
  assert.equal(recC.checked, 0)
  assert.equal(recC.reclaimed.length, 0)

  // Beta trying to probe Alpha's requestId explicitly gets zero checked entries
  const probeReqB = await resTool.execute({ action: 'reconcile', resourceId: 'android:P1', requestId: rA.requestId }, { agent: agentB })
  assert.equal(probeReqB.checked, 0)
  assert.equal(probeReqB.blocked.length, 0)
  assert.equal(probeReqB.kept.length, 0)

  // Beta reconciling android:P1 while Alpha has active job MUST NOT disclose Alpha's identity, job ID, holdReason, requestId, or SECRET-P2
  const recBBlocked = await resTool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(recBBlocked.kept.length, 1)
  assert.equal(recBBlocked.blocked.length, 0)
  const redactedBlocked = recBBlocked.kept[0]
  assert.equal(redactedBlocked.redacted, true)
  assert.equal(redactedBlocked.code, 'active-jobs')
  assert.deepEqual(redactedBlocked.resourceIds, ['android:P1'])
  assert.equal(redactedBlocked.requestId, undefined)
  assert.equal(redactedBlocked.spaceId, undefined)
  assert.equal(redactedBlocked.issueKey, undefined)
  assert.equal(redactedBlocked.sessionId, undefined)
  assert.equal(redactedBlocked.evidence, undefined)
  const jsonBlocked = JSON.stringify(recBBlocked)
  const textBlocked = resTool.output.render({}, recBBlocked)[0].text
  for (const secret of [rA.requestId, a.space.id, a.issueKey, 'exec-alpha', 'SECRET-QR-REASON', 'secret-job-alpha-777', 'SECRET-P2']) {
    assert.equal(jsonBlocked.includes(secret), false, 'leaked in structured reconcile: ' + secret)
    assert.equal(textBlocked.includes(secret), false, 'leaked in rendered reconcile: ' + secret)
  }

  // Beta passing both P1 and SECRET-P2 still MUST NOT leak SECRET-P2
  const recBGroup = await resTool.execute({ action: 'reconcile', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: agentB })
  assert.equal(recBGroup.kept.length, 1)
  assert.deepEqual(recBGroup.kept[0].resourceIds, ['android:P1'])
  assert.equal(JSON.stringify(recBGroup).includes('SECRET-P2'), false)

  // Alpha manager sees full unredacted details for its own space
  const recA = await resTool.execute({ action: 'reconcile', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: mgrA })
  assert.equal(recA.kept.length, 1)
  assert.equal(recA.kept[0].requestId, rA.requestId)
  assert.deepEqual(recA.kept[0].resourceIds, ['android:P1', 'android:SECRET-P2'])
  assert.ok(recA.kept[0].reason.includes('secret-job-alpha-777'))

  // Alpha clears manual-hold, job ends, Alpha dies (not-found) => wait: first verify cross-space redaction of blocked manual-hold-unverified
  jobsByOwner['exec-alpha'] = []
  const savedAlpha = native.sessions['exec-alpha']
  delete native.sessions['exec-alpha']
  const recBUnverified = await resTool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(recBUnverified.blocked.length, 1)
  assert.equal(recBUnverified.blocked[0].redacted, true)
  assert.equal(recBUnverified.blocked[0].code, 'manual-hold-unverified')
  assert.deepEqual(recBUnverified.blocked[0].resourceIds, ['android:P1'])
  const jsonUnverified = JSON.stringify(recBUnverified)
  const textUnverified = resTool.output.render({}, recBUnverified)[0].text
  for (const secret of [rA.requestId, a.space.id, a.issueKey, 'exec-alpha', 'SECRET-QR-REASON', 'SECRET-P2']) {
    assert.equal(jsonUnverified.includes(secret), false, 'leaked in structured blocked reconcile: ' + secret)
    assert.equal(textUnverified.includes(secret), false, 'leaked in rendered blocked reconcile: ' + secret)
  }
  native.sessions['exec-alpha'] = savedAlpha

  // Alpha clears manual-hold, job ends, Alpha dies (dormant/not-found) => Beta reconcile reclaims whole group atomically (redacted) and backfills Beta
  await resTool.execute({ action: 'unhold', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: agentA })
  delete native.sessions['exec-alpha']
  const recBReclaim = await resTool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(recBReclaim.reclaimed.length, 1)
  assert.equal(recBReclaim.reclaimed[0].redacted, true)
  assert.deepEqual(recBReclaim.reclaimed[0].resourceIds, ['android:P1'])
  assert.equal(recBReclaim.reclaimed[0].preserveData, true)
  assert.equal(recBReclaim.reclaimed[0].code, 'owner-not-found')
  for (const secret of [rA.requestId, a.space.id, a.issueKey, 'exec-alpha', 'SECRET-P2']) {
    assert.equal(JSON.stringify(recBReclaim.reclaimed[0]).includes(secret), false, 'leaked in reclaimed item: ' + secret)
  }
  assert.equal(recBReclaim.backfilled.length, 1)
  assert.equal(recBReclaim.backfilled[0].requestId, rB.requestId)

  // Confirm SECRET-P2 was also released atomically (zero partial split)
  const qP2 = await resTool.execute({ action: 'query', resourceId: 'android:SECRET-P2' }, { agent: mgrA })
  assert.equal(qP2.resources[0].holder, null)
})

test('joinresources: unified cross-space minimization covers all reconcile/release/query fields, single backfill on reclaim, unknown wake receipt, and manual-hold protection via real apply', async (t) => {
  withFakeGh(t)
  const { openParticipationStore } = await import('../../plugin/dsh-ghost-hive/lib/participation.js')
  const { redactExclusiveResourceResult } = await import('../../plugin/dsh-ghost-hive/lib/exclusive-resources.js')

  // Unit-level verification covering all 7 fields in a single reconcile report
  const synthetic = {
    checked: 2,
    kept: [{ requestId: 'req-a-kept', resourceId: 'android:P1', resourceIds: ['android:P1', 'android:SECRET-A'], spaceId: 'sp-a', issueKey: 'a#1', sessionId: 'sess-a', holdState: 'manual-hold', state: 'protected', code: 'active-jobs', reason: 'SECRET-JOB-A', evidence: { jobIds: ['SECRET-JOB-A'] } }],
    blocked: [{ requestId: 'req-a-blk', resourceId: 'android:P1', resourceIds: ['android:P1', 'android:SECRET-A'], spaceId: 'sp-a', issueKey: 'a#1', sessionId: 'sess-a', holdState: 'manual-hold', state: 'blocked', code: 'manual-hold-unverified', reason: 'SECRET-HOLD-REASON', evidence: { holdReason: 'SECRET-HOLD-REASON' } }],
    reclaimed: [{ reclaimed: true, requestId: 'req-a-rec', resourceId: 'android:P1', resourceIds: ['android:P1', 'android:SECRET-A'], spaceId: 'sp-a', issueKey: 'a#1', sessionId: 'sess-a', releaseReason: 'recovery-owner-not-found', preserveData: true, appDataAction: 'preserve', recovery: { code: 'owner-not-found', reason: 'SECRET-REC-REASON', evidence: { confirmedBy: 'mgr-a' } } }],
    backfilled: [
      { requestId: 'req-b-bf', resourceId: 'android:P1', resourceIds: ['android:P1'], status: 'held', spaceId: 'sp-b', issueKey: 'b#2', sessionId: 'sess-b' },
      { requestId: 'req-c-bf', resourceId: 'android:P1', resourceIds: ['android:P1', 'android:SECRET-C'], status: 'held', spaceId: 'sp-c', issueKey: 'c#3', sessionId: 'sess-c' },
      { requestId: 'req-d-bf', resourceId: 'ios:UNRELATED-D', resourceIds: ['ios:UNRELATED-D'], status: 'held', spaceId: 'sp-d', issueKey: 'd#4', sessionId: 'sess-d' },
    ],
    skipped: [
      { reason: 'paused' },
      { requestId: 'req-b-skip', resourceIds: ['android:P1'], spaceId: 'sp-b', issueKey: 'b#2', sessionId: 'sess-b', reason: 'own-skip-reason', blocking: true },
      { requestId: 'req-c-skip', resourceIds: ['android:P1', 'android:SECRET-C'], spaceId: 'sp-c', issueKey: 'c#3', sessionId: 'sess-c', reason: 'SECRET-SKIP-C', blocking: true },
      { requestId: 'req-d-skip', resourceIds: ['ios:UNRELATED-D'], spaceId: 'sp-d', issueKey: 'd#4', sessionId: 'sess-d', reason: 'SECRET-SKIP-D', blocking: false },
    ],
    participantWakes: [
      { ok: true, status: 'delivered', requestId: 'hive-resource-req-b-bf', sessionId: 'part-b', spaceId: 'sp-b' },
      { ok: false, status: 'unknown', requestId: 'hive-resource-req-c-bf', sessionId: 'part-c', spaceId: 'sp-c' },
    ],
    wake: { granted: [{ issueKey: 'c#3' }], results: [{ sessionId: 'SECRET-WAKE-C' }] },
  }
  const redactedForB = redactExclusiveResourceResult(synthetic, { spaceId: 'sp-b', visibleResourceIds: ['android:P1'] })
  assert.equal(redactedForB.kept[0].redacted, true)
  assert.equal(redactedForB.blocked[0].redacted, true)
  assert.equal(redactedForB.reclaimed[0].redacted, true)
  assert.equal(redactedForB.backfilled.length, 2)
  assert.equal(redactedForB.backfilled[0].requestId, 'req-b-bf')
  assert.equal(redactedForB.backfilled[1].redacted, true)
  assert.deepEqual(redactedForB.backfilled[1].resourceIds, ['android:P1'])
  assert.equal(redactedForB.skipped.length, 3)
  assert.equal(redactedForB.skipped[0].reason, 'paused')
  assert.equal(redactedForB.skipped[1].reason, 'own-skip-reason')
  assert.equal(redactedForB.skipped[2].redacted, true)
  assert.equal(redactedForB.skipped[2].reason, undefined)
  assert.deepEqual(redactedForB.skipped[2].resourceIds, ['android:P1'])
  assert.equal(redactedForB.skipped[2].blocking, true)
  assert.deepEqual(redactedForB.participantWakes, [{ ok: true, status: 'delivered', requestId: 'hive-resource-req-b-bf', sessionId: 'part-b' }])
  assert.deepEqual(redactedForB.wake, { triggered: true })
  const synJson = JSON.stringify(redactedForB)
  for (const secret of ['req-a-kept', 'req-a-blk', 'req-a-rec', 'req-c-bf', 'req-d-bf', 'req-c-skip', 'req-d-skip', 'SECRET-A', 'SECRET-C', 'UNRELATED-D', 'SECRET-JOB-A', 'SECRET-HOLD-REASON', 'SECRET-REC-REASON', 'SECRET-SKIP-C', 'SECRET-SKIP-D', 'SECRET-WAKE-C', 'part-c', 'sess-a', 'sess-c', 'sess-d']) {
    assert.equal(synJson.includes(secret), false, 'leaked in unified redact: ' + secret)
  }
  // Original internal report MUST remain untouched
  assert.equal(synthetic.reclaimed[0].recovery.evidence.confirmedBy, 'mgr-a')
  assert.equal(synthetic.participantWakes.length, 2)
  assert.equal(synthetic.wake.results[0].sessionId, 'SECRET-WAKE-C')

  // Real apply() end-to-end verification: reclaim -> single backfill -> unknown receipt -> manual-hold -> render
  const dir = tmpDir('dsh-hive-joinresources-')
  const stateDir = path.join(dir, 'state')
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const participations = openParticipationStore(path.join(stateDir, 'participations.json'))

  const a = makeSpaceAndIssue(hive, intakes, executions, { name: 'Alpha', ws: path.join(dir, 'ws-a'), repo: 'alpha-app', num: 1, sessionId: 'exec-alpha' })
  const b = makeSpaceAndIssue(hive, intakes, executions, { name: 'Beta', ws: path.join(dir, 'ws-b'), repo: 'beta-app', num: 2, sessionId: 'exec-beta' })
  const c = makeSpaceAndIssue(hive, intakes, executions, { name: 'Gamma', ws: path.join(dir, 'ws-c'), repo: 'gamma-app', num: 3, sessionId: 'exec-gamma' })
  // Release Gamma's primary seat so participant part-c can be granted within capacity=4
  executions.update(c.exec.id, draft => {
    draft.seats[0].status = 'released'
    draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
    draft.seats[0].releaseReason = 'settled'
    draft.seats[0].releaseCount = 1
    draft.deliveries[0].endKind = 'completed'
  })
  participations.saveIssue({
    issueKey: c.issueKey, repoKey: c.exec.repoKey, number: 3, spaceId: c.space.id,
    primaryExecutorSessionId: 'exec-gamma',
    assignments: [{
      assignmentId: 'pa-00000000000000c1', sessionId: 'part-c', workspaceId: 'ws-gamma-app', summaryOwnerSessionId: null,
      label: 'Gamma双端联测员', kind: 'participant', stepIds: ['S1.1'], apps: ['android', 'ios'],
      contextMode: 'isolated', continuityReason: null, assignedBySessionId: 'exec-gamma', assignedByRole: 'execution',
      assignedAt: '2026-12-29T00:00:10Z', status: 'assigned',
      delivery: { requestId: 'hive-part-c1', status: 'delivered', deliveredAt: '2026-12-29T00:00:10Z', confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
      receipts: {}, lastReport: null,
    }],
    updatedAt: '2026-12-29T00:00:10Z',
  })

  const promptCalls = []
  const native = makeNativeStub({
    sessions: {
      'exec-alpha': { agentAvailable: true, agentPresent: true, running: false, cwd: a.exec.worktreePath },
      'exec-beta': { agentAvailable: true, agentPresent: true, running: false, cwd: b.exec.worktreePath },
      'exec-gamma': { agentAvailable: true, agentPresent: true, running: false, cwd: c.exec.worktreePath },
      'part-c': { agentAvailable: true, agentPresent: true, running: false, cwd: c.exec.worktreePath },
    },
  })
  const origPrompt = native.sessionController.prompt
  native.sessionController.prompt = async args => {
    promptCalls.push(args)
    throw new Error('simulated transport drop')
  }
  const noop = () => {}
  let source = null
  const disposers = []
  const wsList = [
    { id: 'ws-alpha-app', path: a.exec.worktreePath, sessionIds: ['mgr-alpha-app', 'exec-alpha'] },
    { id: 'ws-beta-app', path: b.exec.worktreePath, sessionIds: ['mgr-beta-app', 'exec-beta'] },
    { id: 'ws-gamma-app', path: c.exec.worktreePath, sessionIds: ['mgr-gamma-app', 'exec-gamma', 'part-c'] },
  ]
  const liveSessions = new Map([
    ['part-c', { id: 'part-c', header: { cwd: c.exec.worktreePath }, snapshotEvents: () => [] }],
  ])
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => wsList, get: id => wsList.find(w => w.id === id) ?? null },
    workingDirectory: { get: agent => agent?.cwd ?? null },
    sessions: { get: id => liveSessions.get(id) ?? null },
    sessionController: native.sessionController,
    agents: native.agents,
    jobs: native.jobs,
    commands: { register: noop },
    llm: { listProviders: () => [] },
    events: { on: () => noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop, emit: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, fn) => fn(ctx),
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 4,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  t.after(() => {
    native.sessionController.prompt = origPrompt
    while (disposers.length) { try { disposers.pop()() } catch {} }
  })

  const mk = (id, cwd) => ({ id, cwd, session: { id, header: { cwd } } })
  const mgrA = mk('mgr-alpha-app', a.exec.worktreePath)
  const agentA = mk('exec-alpha', a.exec.worktreePath)
  const agentB = mk('exec-beta', b.exec.worktreePath)
  const partC = mk('part-c', c.exec.worktreePath)
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-alpha-app', a.exec.worktreePath)
  for (const ag of [agentA, mgrA, agentB, partC]) await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  const tool = source.get('hive_exclusive_resource', agentA)

  // Alpha holds [P1, SECRET-P2] in manual-hold; Gamma participant waits with higher priority on [P1, SECRET-C]; Beta waits on P1
  const rA = await tool.execute({ action: 'request', resourceIds: ['android:P1', 'android:SECRET-P2'] }, { agent: agentA })
  assert.equal(rA.status, 'held')
  await tool.execute({ action: 'hold', requestId: rA.requestId, reason: 'SECRET-QR-LOGIN' }, { agent: agentA })
  const rC = await tool.execute({ action: 'request', resourceIds: ['android:P1', 'android:SECRET-C'], priority: 10 }, { agent: partC })
  assert.equal(rC.status, 'waiting')
  const rB = await tool.execute({ action: 'request', resourceId: 'android:P1', priority: 1 }, { agent: agentB })
  assert.equal(rB.status, 'waiting')

  // Waiter B query MUST NOT leak Alpha's manual-hold/holdReason/SECRET-P2 or Gamma's SECRET-C/part-c
  const qB = await tool.execute({ action: 'query', resourceId: 'android:P1' }, { agent: agentB })
  const qBText = tool.output.render({}, qB)[0].text
  for (const secret of [rA.requestId, rC.requestId, 'SECRET-QR-LOGIN', 'SECRET-P2', 'SECRET-C', 'exec-alpha', 'part-c', a.space.id, c.space.id]) {
    assert.equal(JSON.stringify(qB).includes(secret), false, 'query leaked to waiter: ' + secret)
    assert.equal(qBText.includes(secret), false, 'rendered query leaked to waiter: ' + secret)
  }
  // Holder A query MUST show own manual-hold tag and MUST NOT leak waiters B/C raw fields
  const qA = await tool.execute({ action: 'query', resourceId: 'android:P1' }, { agent: agentA })
  const qAText = tool.output.render({}, qA)[0].text
  assert.match(qAText, /人工暂留：SECRET-QR-LOGIN/)
  for (const secret of [rB.requestId, rC.requestId, 'SECRET-C', 'exec-beta', 'part-c', b.space.id, c.space.id]) {
    assert.equal(JSON.stringify(qA).includes(secret), false, 'query leaked to holder: ' + secret)
    assert.equal(qAText.includes(secret), false, 'rendered query leaked to holder: ' + secret)
  }

  // Ordinary reconcile while Alpha is in manual-hold and disappears MUST NOT reclaim or backfill
  delete native.sessions['exec-alpha']
  const blockedRec = await tool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(blockedRec.reclaimed.length, 0)
  assert.equal(blockedRec.blocked.length, 1)
  assert.equal(blockedRec.blocked[0].code, 'manual-hold-unverified')
  assert.equal(blockedRec.backfilled.length, 0)
  assert.equal(promptCalls.length, 0)

  // Restore Alpha temporarily to unhold, then remove Alpha so reconcile reclaims group atomically and backfills Gamma ONCE
  native.sessions['exec-alpha'] = { agentAvailable: true, agentPresent: true, running: false, cwd: a.exec.worktreePath }
  await tool.execute({ action: 'unhold', requestId: rA.requestId }, { agent: agentA })
  delete native.sessions['exec-alpha']

  const recB = await tool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  assert.equal(recB.reclaimed.length, 1)
  assert.equal(recB.reclaimed[0].redacted, true)
  assert.equal(recB.reclaimed[0].preserveData, true)
  assert.equal(recB.backfilled.length, 1)
  assert.equal(recB.backfilled[0].redacted, true)
  assert.equal(recB.backfilled[0].status, 'held')
  assert.deepEqual(recB.backfilled[0].resourceIds, ['android:P1'])
  assert.equal(recB.participantWakes, undefined)
  assert.deepEqual(recB.wake, { triggered: true })
  const recBJson = JSON.stringify(recB)
  const recBText = tool.output.render({}, recB)[0].text
  for (const secret of [rA.requestId, rC.requestId, 'SECRET-QR-LOGIN', 'SECRET-P2', 'SECRET-C', 'exec-alpha', 'part-c', a.space.id, c.space.id, a.issueKey, c.issueKey]) {
    assert.equal(recBJson.includes(secret), false, 'reconcile json leaked: ' + secret)
    assert.equal(recBText.includes(secret), false, 'reconcile render leaked: ' + secret)
  }
  assert.match(recBText, /补位 1 项：其他空间/)
  assert.match(recBText, /已触发调度/)
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].sessionId, 'part-c')
  assert.equal(promptCalls[0].requestId, 'hive-resource-' + rC.requestId)

  // Authorized Gamma side sees its own real held group; internal evidence stays intact on disk
  const qC = await tool.execute({ action: 'query', requestId: rC.requestId }, { agent: partC })
  assert.equal(qC.mine.length, 1)
  assert.equal(qC.mine[0].requestId, rC.requestId)
  assert.equal(qC.mine[0].status, 'held')
  assert.deepEqual(qC.mine[0].resourceIds, ['android:P1', 'android:SECRET-C'])
  const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'exclusive-resources.json'), 'utf8'))
  const savedA = ledger.entries.find(e => e.requestId === rA.requestId)
  assert.equal(savedA.status, 'released')
  assert.equal(savedA.preserveData, true)
  assert.equal(savedA.recovery.code, 'owner-not-found')
  assert.ok(savedA.recovery.evidence)
  const partDoc = JSON.parse(fs.readFileSync(path.join(stateDir, 'participations.json'), 'utf8'))
  const partAssign = partDoc.issues[c.issueKey].assignments.find(item => item.sessionId === 'part-c')
  assert.equal(partAssign.resourceWakeReceipts['hive-resource-' + rC.requestId].status, 'unknown')

  // Follow-up reconcile and independent release MUST NOT double-backfill or re-send the unknown wake receipt
  await tool.execute({ action: 'reconcile', resourceId: 'android:P1' }, { agent: agentB })
  const relB = await tool.execute({ action: 'request', resourceId: 'ios:TRIG' }, { agent: agentB })
  await tool.execute({ action: 'release', requestId: relB.requestId }, { agent: agentB })
  assert.equal(promptCalls.length, 1, 'unknown wake receipt must not be re-dispatched after reclaim')
})
