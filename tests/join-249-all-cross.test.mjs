import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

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

const { evaluateStageReadiness } = await import('../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js')
const { evaluateCompleteHandover } = await import('../plugin/dsh-ghost-hive/lib/owner/convert.js')
const { createCapacityService } = await import('../plugin/dsh-ghost-hive/lib/capacity-service.js')
const { openCapacitySettings } = await import('../plugin/dsh-ghost-hive/lib/capacity-settings.js')
const { openExclusiveResourceStore } = await import('../plugin/dsh-ghost-hive/lib/exclusive-resources.js')
const { openParticipationStore } = await import('../plugin/dsh-ghost-hive/lib/participation.js')
const { planSessionArchives } = await import('../plugin/dsh-ghost-hive/lib/cleanup-session-archive.js')
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const REPO = 'acme/alpha'
const REPO_KEY = 'github.com/' + REPO
const NOW_ISO = '2026-12-29T08:00:00.000Z'
const issueUrl = n => 'https://github.com/' + REPO + '/issues/' + n
const keyOf = n => REPO_KEY + '#' + n
const refOf = n => ({ host: 'github.com', owner: 'acme', repo: 'alpha', number: n, repoKey: REPO_KEY, key: keyOf(n), url: issueUrl(n) })

function makeTmpDir(prefix = 'hive-join249all-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makePlanRec(issueKey, steps) {
  return {
    workKey: 'wr-plan-' + issueKey.split('#')[1],
    issueKey,
    spaceId: 'sp1',
    node: 'plan',
    kind: 'plan',
    status: 'verified',
    baseline: { plan: { steps } },
    receipt: { commentId: '1', url: 'https://github.com/' + REPO + '/issues/1#issuecomment-1' },
    updatedAt: NOW_ISO,
  }
}

function makeWorkStore(records) {
  return {
    list({ issueKey } = {}) {
      if (!issueKey) return records
      return records.filter(r => r.issueKey === issueKey)
    },
  }
}

test('join249all: countedAsCompleted:false alone without cancellation evidence must not pass replacement chain', () => {
  const P = keyOf(100)
  const OLD = keyOf(102)
  const NEW1 = keyOf(103)

  const makeCase = ({ itemCancel = false, splitReason = null, intakeState = 'active', intakeReason = null }) => {
    const pIntake = {
      id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root',
      plan: {
        items: [
          { key: P, role: 'root', included: true },
          {
            key: OLD, parentKey: P,
            ...(itemCancel ? { included: false, cancelled: true } : {}),
            replacementKey: NEW1,
            ...(splitReason ? { closeReason: splitReason } : {}),
            countedAsCompleted: false,
          },
          { key: NEW1, parentKey: P, included: true, cancelled: false, replacesKey: OLD },
        ],
        ownerSplits: [
          {
            key: OLD, parentKey: P, replacementKey: NEW1,
            ...(splitReason ? { closeReason: splitReason } : {}),
            countedAsCompleted: false,
            splitMeta: { originTicketKey: P, originPlanStepId: 's1', acceptance: '真机验收' },
          },
          {
            key: NEW1, parentKey: P, replacesKey: OLD,
            splitMeta: { originTicketKey: P, originPlanStepId: 's1', replacesKey: OLD, acceptance: '真机验收' },
          },
        ],
      },
    }
    const intakes = {
      [P]: pIntake,
      [OLD]: {
        id: 'o', spaceId: 'sp1', repoKey: REPO_KEY, number: 102, parentKey: P, directParentKey: P,
        scope: {
          ...(intakeState ? { state: intakeState } : {}),
          replacementKey: NEW1,
          ...(intakeReason ? { closeReason: intakeReason } : {}),
          countedAsCompleted: false,
        },
      },
      [NEW1]: { id: 'n1', spaceId: 'sp1', repoKey: REPO_KEY, number: 103, parentKey: P, directParentKey: P, scope: { state: 'active' } },
    }
    const records = [
      makePlanRec(P, [{ id: 's1', title: '真机验收', status: 'split', link: OLD, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }]),
      makePlanRec(NEW1, [{ id: 'r1', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close', children: [] }]),
    ]
    return evaluateStageReadiness({
      workStore: makeWorkStore(records),
      references: [P],
      spaceId: 'sp1',
      stage: 'close',
      intakeLookup: k => intakes[k] ?? null,
    })
  }

  // Negative 1: bare countedAsCompleted:false with no scope.state / closeReason / cancelled / included:false
  const bareOnly = makeCase({ itemCancel: false, splitReason: null, intakeState: null, intakeReason: null })
  assert.equal(bareOnly.ready, false)
  assert.equal(bareOnly.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')
  assert.equal(bareOnly.reworkCount, 0)

  // Negative 2: bare countedAsCompleted:false even when scope.state is 'active'
  const stillActive = makeCase({ itemCancel: false, splitReason: null, intakeState: 'active', intakeReason: null })
  assert.equal(stillActive.ready, false)
  assert.equal(stillActive.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  // Positive control: genuine NOT_PLANNED + cancelled:true + included:false + scope.state:'cancelled'
  const valid = makeCase({ itemCancel: true, splitReason: 'NOT_PLANNED', intakeState: 'cancelled', intakeReason: 'NOT_PLANNED' })
  assert.equal(valid.ready, true)
})

test('join249all: board snapshot anomaly view and capacity service consistently exclude review and adjudication sessions', () => {
  const tmpDir = makeTmpDir()
  try {
    const visibleSpaces = [{ id: 'sp-a', name: 'Alpha Space', multiRepoMode: false }]
    const intakes = [{
      id: 'i-a', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: REPO_KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
      number: 273, title: '可见工单', url: issueUrl(273), issueState: 'OPEN',
      mainSessionId: 'sess-main-a', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-a' },
    }]
    const executions = [
      { id: 'e-exec', spaceId: 'sp-a', repoKey: REPO_KEY, number: 273, issueKey: keyOf(273), status: 'active', sessionId: 'sess-exec', sessions: [{ sessionId: 'sess-exec', reason: 'initial' }], seats: [{ id: 's-1', status: 'held', acquiredAt: NOW_ISO }] },
      { id: 'e-rev', spaceId: 'sp-a', repoKey: REPO_KEY, number: 274, issueKey: keyOf(274), status: 'active', sessionId: 'sess-rev', sessions: [{ sessionId: 'sess-rev', reason: 'review' }], seats: [{ id: 's-2', status: 'held', acquiredAt: NOW_ISO }] },
      { id: 'e-adj', spaceId: 'sp-a', repoKey: REPO_KEY, number: 275, issueKey: keyOf(275), status: 'active', sessionId: 'sess-adj', sessions: [{ sessionId: 'sess-adj', reason: 'adjudication' }], seats: [{ id: 's-3', status: 'held', acquiredAt: NOW_ISO }] },
    ]
    const reviewStore = { hasSession: id => id === 'sess-rev', list: () => [] }
    const adjudicationStore = { hasSession: id => id === 'sess-adj', list: () => [] }
    const executionStore = { list: () => executions, getByIssue: () => null, getById: id => executions.find(e => e.id === id) ?? null, get: id => executions.find(e => e.id === id) ?? null, update: () => null, save: () => null }
    const store = { listSpaces: () => visibleSpaces, getSpace: id => visibleSpaces.find(s => s.id === id) ?? null }
    const intakeStore = { listTakeovers: () => intakes }
    const settings = openCapacitySettings({ filePath: path.join(tmpDir, 'capacity.json'), capacity: 4 })
    const mockCtx = {
      get: name => ({
        sessionController: { state: async () => ({ running: false }), prompt: async () => ({ accepted: true }) },
        agents: { get: () => null, list: () => [] },
        subagents: { list: () => [] },
      })[name] ?? null,
    }
    const { capacityService } = createCapacityService(
      mockCtx,
      { store, intakeStore, executionStore, reviewStore, adjudicationStore, multiRepo: { allSpaceRepos: () => [], repositoryKey: () => REPO_KEY } },
      { capacitySettings: settings },
    )
    assert.equal(capacityService.isExcludedSession('sess-rev'), true)
    assert.equal(capacityService.isExcludedSession('sess-adj'), true)
    assert.equal(capacityService.isExcludedSession('sess-exec'), false)

    // 1) Snapshot throws -> board reuses capacityService.isExcludedSession (only sess-exec remains counted = 1)
    const brokenViaCapacity = Object.assign(Object.create(capacityService), {
      backfill: { snapshot() { throw new Error('snapshot boom') } },
    })
    const svcCtx = {
      reflect: { provide: () => {}, set: () => {} },
      root: { scope: { dispose: () => {} } },
      scope: { effect: fn => fn?.() },
      provide: () => {},
      on: () => {},
      effect: () => () => {},
      get: () => null,
    }
    const svc1 = new HiveRemoteService(
      svcCtx,
      { store, workspaceRegistry: { list: () => [] }, intakeStore, executionStore, reviewStore, capacityService: brokenViaCapacity },
    )
    const b1 = svc1.board()
    assert.equal(b1.metrics.occupancy.source, 'seats')
    assert.equal(b1.metrics.occupancy.occupied, 1)

    // 2) Fallback without capacityService.isExcludedSession -> adjudicationStore + reviewStore both excluded (= 1)
    const brokenNoHelper = { backfill: { snapshot() { throw new Error('snapshot boom') } } }
    const svc2 = new HiveRemoteService(
      svcCtx,
      { store, workspaceRegistry: { list: () => [] }, intakeStore, executionStore, reviewStore, adjudicationStore, capacityService: brokenNoHelper },
    )
    const b2 = svc2.board()
    assert.equal(b2.metrics.occupancy.source, 'seats')
    assert.equal(b2.metrics.occupancy.occupied, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('join249all: exclusive resource holds and unknown wake receipts block summary handover and session archive', async () => {
  const tmpDir = makeTmpDir()
  try {
    const P = keyOf(200)
    const C = keyOf(201)
    const parentPlan = {
      valid: true,
      steps: [{ id: 's1', title: '子项工作', status: 'split', link: REPO + '#201', requirement: 'required', stage: 'commit', children: [] }],
    }
    const baseInput = () => ({
      ref: refOf(200),
      record: { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 200, role: 'root', scope: { state: 'active' } },
      rootRecord: { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 200, role: 'root', plan: { items: [{ key: P, role: 'root', included: true }, { key: C, parentKey: P, included: true }] } },
      intakeRecords: [
        { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 200, role: 'root', scope: { state: 'active' } },
        { id: 'c', spaceId: 'sp1', repoKey: REPO_KEY, number: 201, parentKey: P, directParentKey: P, scope: { state: 'active' } },
      ],
      parentIssue: { state: 'OPEN', bodyTruncated: false, body: '', subIssues: [{ key: C, repoKey: REPO_KEY }] },
      parentPlan,
      childIssuesByKey: new Map([[C, { key: C, repoKey: REPO_KEY, url: issueUrl(201), state: 'OPEN', body: '', parent: { key: P } }]]),
      handover: { verified: true, remainingResponsibility: { none: true }, recipients: [{ reference: REPO + '#201', stepIds: ['s1'], verified: true }], acceptance: [] },
      spaceId: 'sp1',
    })

    // 1) reported participant with unknown wake receipt -> blocked
    const vUnknownReported = evaluateCompleteHandover({
      ...baseInput(),
      participation: {
        assignments: [{
          assignmentId: 'pa-0000000000000001', kind: 'participant', sessionId: 'sess-p1', status: 'reported',
          stepIds: ['s1'], lastReport: { steps: [{ id: 's1', status: 'split' }] },
          resourceWakeReceipts: { 'hive-resource-req-1': { status: 'unknown' } },
        }],
      },
    })
    assert.equal(vUnknownReported.complete, false)
    assert.equal(vUnknownReported.code, 'OWNER_CONVERT_PARTICIPATION_PENDING')
    assert.ok(vUnknownReported.pending.some(p => p.kind === 'participation-resource-receipt-unknown'))

    // 2) cancelled participant with unknown wake receipt -> blocked
    const vUnknownCancelled = evaluateCompleteHandover({
      ...baseInput(),
      participation: {
        assignments: [{
          assignmentId: 'pa-0000000000000002', kind: 'participant', sessionId: 'sess-p2', status: 'cancelled',
          stepIds: ['s1'],
          resourceWakeReceipts: { 'hive-resource-req-2': { status: 'unknown' } },
        }],
      },
    })
    assert.equal(vUnknownCancelled.complete, false)
    assert.equal(vUnknownCancelled.code, 'OWNER_CONVERT_PARTICIPATION_PENDING')

    // 3) reported participant with active resourceWait -> blocked
    const vWaitActive = evaluateCompleteHandover({
      ...baseInput(),
      participation: {
        assignments: [{
          assignmentId: 'pa-0000000000000003', kind: 'participant', sessionId: 'sess-p3', status: 'reported',
          stepIds: ['s1'], lastReport: { steps: [{ id: 's1', status: 'split' }] },
          resourceWait: { active: true, requestId: 'req-3' },
        }],
      },
    })
    assert.equal(vWaitActive.complete, false)
    assert.equal(vWaitActive.code, 'OWNER_CONVERT_PARTICIPATION_PENDING')
    assert.ok(vWaitActive.pending.some(p => p.kind === 'participation-resource-wait-active'))

    // 4) reported participant holding exclusive resource in store -> blocked
    const resourceStore = openExclusiveResourceStore(path.join(tmpDir, 'exclusive-resources.json'))
    const acquired = resourceStore.request({ spaceId: 'sp1', issueKey: P, sessionId: 'sess-p4', ownerKind: 'participant', assignmentId: 'pa-0000000000000004', resourceIds: ['ios:sim-249'] })
    assert.equal(acquired.entry.status, 'held')
    const vHeldParticipant = evaluateCompleteHandover({
      ...baseInput(),
      exclusiveResourceStore: resourceStore,
      participation: {
        assignments: [{
          assignmentId: 'pa-0000000000000004', kind: 'participant', sessionId: 'sess-p4', status: 'reported',
          stepIds: ['s1'], lastReport: { steps: [{ id: 's1', status: 'split' }] },
        }],
      },
    })
    assert.equal(vHeldParticipant.complete, false)
    assert.equal(vHeldParticipant.code, 'OWNER_CONVERT_PARTICIPATION_PENDING')
    assert.ok(vHeldParticipant.pending.some(p => p.kind === 'participation-resource-active'))

    // 5) issue-level held exclusive resource (no participant entry) -> blocked
    const vHeldIssue = evaluateCompleteHandover({ ...baseInput(), exclusiveResourceStore: resourceStore })
    assert.equal(vHeldIssue.complete, false)
    assert.equal(vHeldIssue.code, 'OWNER_CONVERT_RESOURCE_ACTIVE')

    // 6) unreadable resource store -> fail closed
    const vUnreadable = evaluateCompleteHandover({
      ...baseInput(),
      exclusiveResourceStore: { listActive() { throw new Error('disk boom') } },
    })
    assert.equal(vUnreadable.complete, false)
    assert.equal(vUnreadable.code, 'OWNER_CONVERT_RESOURCE_ACTIVE')

    // 7) released resource + delivered wake receipt + consumed wait -> passes
    resourceStore.release({ requestId: acquired.entry.requestId, sessionId: 'sess-p4', spaceId: 'sp1' })
    const vClean = evaluateCompleteHandover({
      ...baseInput(),
      exclusiveResourceStore: resourceStore,
      participation: {
        assignments: [{
          assignmentId: 'pa-0000000000000004', kind: 'participant', sessionId: 'sess-p4', status: 'reported',
          stepIds: ['s1'], lastReport: { steps: [{ id: 's1', status: 'split' }] },
          resourceWakeReceipts: { 'hive-resource-req-4': { status: 'delivered' } },
          resourceWait: { active: false, requestId: 'req-4', resolvedAt: NOW_ISO, consumedAt: NOW_ISO },
        }],
      },
    })
    assert.equal(vClean.complete, true, JSON.stringify(vClean))

    // 8) cleanup and session archive also block on unknown wake receipt
    const pStore = openParticipationStore(path.join(tmpDir, 'participations.json'))
    pStore.saveIssue({
      issueKey: P, repoKey: REPO_KEY, number: 200, spaceId: 'sp1', primaryExecutorSessionId: 'sess-exec', updatedAt: NOW_ISO,
      assignments: [{
        assignmentId: 'pa-0000000000000009', label: '资源验证', kind: 'participant', contextMode: 'isolated', sessionId: 'sess-p9', status: 'reported',
        stepIds: ['s1'], delivery: { status: 'delivered' }, receipts: {},
        resourceWakeReceipts: { 'hive-resource-req-9': { status: 'unknown' } },
      }],
    })
    const archPlan = await planSessionArchives({
      spaceId: 'sp1',
      scopeIssueKeys: [P],
      participationStore: pStore,
      exclusiveResourceStore: resourceStore,
      executionStore: { list: () => [{ id: 'e-p9', spaceId: 'sp1', repoKey: REPO_KEY, number: 200, issueKey: P, status: 'settled', sessionId: 'sess-p9', sessions: [{ sessionId: 'sess-p9' }], seats: [] }] },
      reviewStore: { list: () => [] },
      adjudicationStore: { list: () => [] },
      sessionController: { list: async () => ({ items: [] }), state: async () => ({ running: false }), readEvents: async () => [] },
      now: () => Date.parse('2026-12-29T08:00:00.000Z'),
      idleMs: 0,
    })
    assert.equal(archPlan.candidates.length, 0)
    assert.ok(archPlan.excluded.some(e => e.sessionId === 'sess-p9' && e.reasons.some(r => r.code === 'SESSION_RESOURCE_RECEIPT_UNKNOWN')), JSON.stringify(archPlan))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
