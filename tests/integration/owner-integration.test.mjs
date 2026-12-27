import test from 'node:test'
import assert from 'node:assert/strict'
import {
  authorizeOwnerRepoAction, authorizeRepoToolCall, authorizeManagerSession,
} from '../../plugin/dsh-ghost-hive/lib/integration/owner-authority.js'
import {
  organizeOwnerIntegration, resolveSummaryIntegrationScope,
} from '../../plugin/dsh-ghost-hive/lib/integration/owner-organizer.js'
import { IntegrationMergeError } from '../../plugin/dsh-ghost-hive/lib/integration-merge.js'

const REPO_KEY = 'github.com/acme-org/service'

function makeSpace() {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: '/tmp/repo-service',
      repoName: 'service',
      displayName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: 'owner-session-1' },
    },
  }
}

function authorityFixture({ running = false, stateError = null, ownerInWorkspace = true, managerInWorkspace = true, intake = true, managerState = null, claims = null } = {}) {
  const space = makeSpace()
  const sessions = ['owner-session-1', 'manager-session-1']
  if (!ownerInWorkspace) sessions.splice(sessions.indexOf('owner-session-1'), 1)
  if (!managerInWorkspace) sessions.splice(sessions.indexOf('manager-session-1'), 1)
  const workspaceRegistry = { list: () => [{ id: 'ws-1', path: '/tmp/repo-service', sessionIds: sessions }] }
  const sessionController = {
    state: async ({ sessionId }) => {
      if (stateError) throw stateError
      if (sessionId === 'manager-session-1') return { sessionId, ...(managerState ?? { running }) }
      return { sessionId, running: true }
    },
  }
  const intakeStore = { listTakeovers: () => claims ?? (intake ? [{ spaceId: 'space-1', mainSessionId: 'manager-session-1' }] : []) }
  return { space, workspaceRegistry, sessionController, intakeStore }
}

test('owner membership removed during the manager idle check invalidates the call', async () => {
  const f = authorityFixture()
  f.sessionController.state = async () => {
    f.workspaceRegistry.list()[0].sessionIds.splice(0, 1)
    return { running: false }
  }
  await assert.rejects(authorizeOwnerRepoAction({ ...f, agent: { id: 'owner-session-1' } }), { code: 'OWNER_WORKSPACE_MISMATCH' })
})

test('current repo owner is authorized for its own repo while the registered manager is idle', async () => {
  const f = authorityFixture()
  const authority = await authorizeOwnerRepoAction({
    space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry,
    sessionController: f.sessionController, intakeStore: f.intakeStore, expectedRepoKey: REPO_KEY,
  })
  assert.equal(authority.kind, 'repo-owner')
  assert.equal(authority.ownerId, 'owner-1')
  assert.equal(authority.ownerSessionId, 'owner-session-1')
  assert.equal(authority.role ?? authority.ownerRole, 'repo-owner')
  assert.equal(authority.repoKey, REPO_KEY)
  assert.equal(authority.managerSessionId, 'manager-session-1')
  assert.equal(authority.managerState, 'idle')
})

test('stale, replaced and cross-repository callers are refused before any write', async () => {
  const f = authorityFixture()
  await assert.rejects(
    authorizeOwnerRepoAction({ space: f.space, agent: { id: 'attacker' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
    error => error?.code === 'OWNER_REQUIRED',
  )
  await assert.rejects(
    authorizeOwnerRepoAction({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore, expectedRepoKey: 'github.com/acme-org/other' }),
    error => error?.code === 'OWNER_REPO_MISMATCH',
  )
  const stale = makeSpace()
  stale.repo.owner.sessionId = 'owner-session-new'
  await assert.rejects(
    authorizeOwnerRepoAction({ space: stale, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
    error => error?.code === 'OWNER_REQUIRED',
  )
  const left = authorityFixture({ ownerInWorkspace: false })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: left.space, agent: { id: 'owner-session-1' }, workspaceRegistry: left.workspaceRegistry, sessionController: left.sessionController, intakeStore: left.intakeStore }),
    error => error?.code === 'OWNER_WORKSPACE_MISMATCH',
  )
})

test('owner authority requires a verifiably idle manager and refuses unknown or busy state', async () => {
  const busy = authorityFixture({ running: true })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: busy.space, agent: { id: 'owner-session-1' }, workspaceRegistry: busy.workspaceRegistry, sessionController: busy.sessionController, intakeStore: busy.intakeStore }),
    error => error?.code === 'MANAGER_NOT_IDLE',
  )
  const unknown = authorityFixture({ stateError: new Error('controller offline') })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: unknown.space, agent: { id: 'owner-session-1' }, workspaceRegistry: unknown.workspaceRegistry, sessionController: unknown.sessionController, intakeStore: unknown.intakeStore }),
    error => error?.code === 'MANAGER_STATE_UNKNOWN',
  )
  const noManagerWorkspace = authorityFixture({ managerInWorkspace: false })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: noManagerWorkspace.space, agent: { id: 'owner-session-1' }, workspaceRegistry: noManagerWorkspace.workspaceRegistry, sessionController: noManagerWorkspace.sessionController, intakeStore: noManagerWorkspace.intakeStore }),
    error => error?.code === 'MANAGER_UNVERIFIED',
  )
  const noClaim = authorityFixture({ intake: false })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: noClaim.space, agent: { id: 'owner-session-1' }, workspaceRegistry: noClaim.workspaceRegistry, sessionController: noClaim.sessionController, intakeStore: noClaim.intakeStore }),
    error => error?.code === 'MANAGER_UNVERIFIED',
  )
})

test('manager with pending input or a non-empty queue is not idle and never delegates to the owner', async () => {
  for (const managerState of [
    { running: false, pendingInput: [{ requestId: 'in-1' }], queue: [] },
    { running: false, pendingInput: [], queue: [{ requestId: 'q1' }] },
    { running: false, queued: undefined, pendingInput: [], queue: { length: 1 } },
  ]) {
    const f = authorityFixture({ managerState })
    await assert.rejects(
      authorizeOwnerRepoAction({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
      error => error?.code === 'MANAGER_NOT_IDLE',
    )
  }
  const empty = authorityFixture({ managerState: { running: false, pendingInput: [], queue: [] } })
  const authority = await authorizeOwnerRepoAction({ space: empty.space, agent: { id: 'owner-session-1' }, workspaceRegistry: empty.workspaceRegistry, sessionController: empty.sessionController, intakeStore: empty.intakeStore })
  assert.equal(authority.managerState, 'idle')
})

test('only passive host context leaves the manager idle and never consumes the notices', async () => {
  const notices = Array.from({ length: 5 }, (_, index) => ({ id: 'notice-' + index, placement: 'context' }))
  const state = { running: false, queue: structuredClone(notices), pendingInput: [] }
  const f = authorityFixture({ managerState: state })
  const authorize = () => authorizeOwnerRepoAction({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore })
  assert.equal((await authorize()).managerState, 'idle')
  assert.deepEqual(state.queue, notices)
  for (const placement of ['queued', 'steering', 'unknown', undefined]) {
    state.queue = [...notices, { placement, content: [{ type: 'text', text: '[HIVE-KEY-REPORT]' }] }]
    await assert.rejects(authorize(), { code: 'MANAGER_NOT_IDLE' })
  }
  state.queue = notices
  for (const kind of ['approval', 'question', 'other']) {
    state.pendingInput = [kind]
    await assert.rejects(authorize(), { code: 'MANAGER_NOT_IDLE' })
  }
})

test('conflicting intake manager claims are refused for owner and manager paths when no authoritative manager is registered', async () => {
  const claims = [
    { spaceId: 'space-1', mainSessionId: 'manager-session-1' },
    { spaceId: 'space-1', mainSessionId: 'manager-session-2' },
  ]
  const f = authorityFixture({ claims })
  await assert.rejects(
    authorizeOwnerRepoAction({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
    error => error?.code === 'MANAGER_SESSION_CONFLICT',
  )
  assert.throws(
    () => authorizeManagerSession({ space: f.space, agent: { id: 'manager-session-1' }, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore }),
    error => error?.code === 'MANAGER_SESSION_CONFLICT',
  )
  const registered = makeSpace()
  registered.managerSessionId = 'manager-session-1'
  const stored = authorityFixture({ claims })
  const manager = authorizeManagerSession({ space: registered, agent: { id: 'manager-session-1' }, workspaceRegistry: stored.workspaceRegistry, intakeStore: stored.intakeStore })
  assert.equal(manager.kind, 'manager')
})

test('subagent or delegated side sessions are refused as owner or manager even when they share a registered session id', async () => {
  const f = authorityFixture()
  for (const agent of [
    { id: 'owner-session-1', session: { header: { origin: 'subagent' } } },
    { id: 'owner-session-1', session: { header: { parentSession: 'owner-parent' } } },
    { id: 'owner-session-1', session: { header: { delegationDepth: 1 } } },
  ]) {
    await assert.rejects(
      authorizeOwnerRepoAction({ space: f.space, agent, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
      error => error?.code === 'MAIN_SESSION_REQUIRED',
    )
    await assert.rejects(
      authorizeRepoToolCall({ space: f.space, agent, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
      error => error?.code === 'MAIN_SESSION_REQUIRED',
    )
  }
  for (const agent of [
    { id: 'manager-session-1', session: { header: { origin: 'subagent' } } },
    { id: 'manager-session-1', session: { header: { parentSession: 'manager-parent' } } },
  ]) {
    assert.throws(
      () => authorizeManagerSession({ space: f.space, agent, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore }),
      error => error?.code === 'MAIN_SESSION_REQUIRED',
    )
    await assert.rejects(
      authorizeRepoToolCall({ space: f.space, agent, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
      error => error?.code === 'MAIN_SESSION_REQUIRED',
    )
  }
})

test('tool-call authority keeps the manager path and limits owner calls to its own repository', async () => {
  const f = authorityFixture()
  const manager = await authorizeRepoToolCall({ space: f.space, agent: { id: 'manager-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore })
  assert.equal(manager.kind, 'manager')
  const owner = await authorizeRepoToolCall({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore, expectedRepoKey: REPO_KEY })
  assert.equal(owner.kind, 'repo-owner')
  await assert.rejects(
    authorizeRepoToolCall({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore, expectedRepoKey: 'github.com/acme-org/other' }),
    error => error?.code === 'OWNER_REPO_MISMATCH',
  )
  await assert.rejects(
    authorizeRepoToolCall({ space: f.space, agent: { id: 'stranger' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore }),
    error => error?.code === 'CALLER_NOT_AUTHORIZED',
  )
  await assert.rejects(
    authorizeRepoToolCall({ space: f.space, agent: { id: 'manager-session-1' }, workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, intakeStore: f.intakeStore, requireOwner: true }),
    error => error?.code === 'OWNER_REQUIRED',
  )
  assert.throws(
    () => authorizeManagerSession({ space: f.space, agent: { id: 'owner-session-1' }, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore }),
    error => error?.code === 'CALLER_NOT_AUTHORIZED',
  )
})

function hierarchyFixture({ includeHeadless = false } = {}) {
  const key = n => `${REPO_KEY}#${n}`
  const planItems = [
    { key: key(100), repoKey: REPO_KEY, number: 100, role: 'root', summary: true, parentKey: null, included: true, title: '协调主单' },
    { key: key(201), repoKey: REPO_KEY, number: 201, role: 'summary', summary: true, parentKey: key(100), included: true, title: '业务汇总单' },
    { key: key(202), repoKey: REPO_KEY, number: 202, role: 'child', summary: false, parentKey: key(201), included: true, title: '下级候选 A' },
    { key: key(203), repoKey: REPO_KEY, number: 203, role: 'child', summary: false, parentKey: key(201), included: true, title: '下级候选 B' },
    { key: key(204), repoKey: REPO_KEY, number: 204, role: 'child', summary: false, parentKey: key(201), included: false, cancelled: true, title: '已取消候选' },
    { key: key(205), repoKey: REPO_KEY, number: 205, role: 'child', summary: false, parentKey: key(100), included: true, title: '汇总单之外候选' },
    { key: key(206), repoKey: REPO_KEY, number: 206, role: 'summary', summary: true, parentKey: key(201), included: true, title: '嵌套汇总' },
    { key: key(207), repoKey: REPO_KEY, number: 207, role: 'child', summary: false, parentKey: key(206), included: true, title: '嵌套下级候选' },
  ]
  if (includeHeadless) planItems.push({ key: key(208), repoKey: REPO_KEY, number: 208, role: 'child', summary: false, parentKey: key(201), included: true, title: '无接管记录候选' })
  const records = [
    { id: 'intake-100', spaceId: 'space-1', repoKey: REPO_KEY, number: 100, role: 'root', mainSessionId: 'manager-session-1', parentKey: null, plan: { version: 1, items: planItems }, activity: [] },
    { id: 'intake-201', spaceId: 'space-1', repoKey: REPO_KEY, number: 201, role: 'summary', mainSessionId: 'manager-session-1', parentKey: key(100), directParentKey: key(100), activity: [] },
  ]
  for (const item of planItems) {
    if (item.role !== 'child') continue
    if (item.number === 208 && !includeHeadless) continue
    records.push({ id: `intake-${item.number}`, spaceId: 'space-1', repoKey: REPO_KEY, number: item.number, role: 'child', mainSessionId: 'manager-session-1', parentKey: key(100), directParentKey: item.parentKey, scope: item.cancelled ? { state: 'cancelled' } : { state: 'active' }, activity: [] })
  }
  return { records, summaryRecord: records.find(r => r.number === 201) }
}

function fakeMergeResult(number, { already = false, commit = String(number).padStart(40, 'a') } = {}) {
  return {
    merged: !already,
    settled: true,
    record: {
      id: `merge-${number}`, issueKey: `${REPO_KEY}#${number}`, repoKey: REPO_KEY, number, status: 'merged',
      candidateCommit: String(number).padStart(40, 'c'), reviewId: `review-${number}`, executionPrId: `pr-${number}`,
      iterationId: 'iteration-1', baseBranch: 'dev-service-100',
      pr: { number: 700 + number, url: `https://github.com/acme-org/service/pull/${700 + number}` },
      merge: { commit, baseTipBefore: '1'.repeat(40), baseTipAfter: commit, mergedAt: '2026-12-25T00:00:00.000Z', readBackAt: '2026-12-25T00:00:01.000Z' },
      checks: { rerun: [], reused: [{ command: 'node --test', source: 'review-round-1', reason: '无重叠' }], affectedBy: [], affectedFiles: ['feature.js'] },
    },
  }
}

const fakeAuthority = { kind: 'repo-owner', ownerId: 'owner-1', ownerSessionId: 'owner-session-1', ownerRole: 'repo-owner', repoKey: REPO_KEY, repo: makeSpace().repo, managerSessionId: 'manager-session-1', managerState: 'idle', verifiedAt: '2026-12-25T00:00:00.000Z' }

function organizerArgs({ includeHeadless = false, mergeCandidate, candidates } = {}) {
  const hierarchy = hierarchyFixture({ includeHeadless })
  const iteration = { id: 'iteration-1', branch: 'dev-service-100', integrationCommit: '0'.repeat(40), baseCommit: '0'.repeat(40), status: 'active' }
  return {
    space: makeSpace(), summaryIntake: hierarchy.summaryRecord, candidates, authority: fakeAuthority,
    intakeStore: { listTakeovers: () => hierarchy.records },
    executionStore: { getByIssue: () => null },
    reviewStore: { getByExecution: () => null },
    prStore: { findByExecutionCandidate: () => null },
    iterationStore: { getById: id => id === iteration.id ? iteration : undefined },
    mergeStore: {}, mergeAdapter: {}, conflictStore: null, reworkStore: null, evidenceGate: null,
    exec: async () => ({ stdout: '', stderr: '' }), env: {},
    mergeCandidate,
  }
}

test('summary scope contains only active lower child candidates in direct or nested summary lineage', () => {
  const hierarchy = hierarchyFixture()
  const scope = resolveSummaryIntegrationScope({ space: makeSpace(), summaryIntake: hierarchy.summaryRecord, intakeStore: { listTakeovers: () => hierarchy.records } })
  assert.equal(scope.summaryKey, `${REPO_KEY}#201`)
  assert.deepEqual(scope.lowerLeaves.map(item => item.number).sort((a, b) => a - b), [202, 203, 204, 207])
})

test('summary organizer refuses non-summary, root or non-plan tickets before any merge call', async () => {
  const hierarchy = hierarchyFixture()
  const args = organizerArgs({ mergeCandidate: async () => { throw new Error('must not be called') } })
  const base = { space: args.space, intakeStore: args.intakeStore, summaryIntake: hierarchy.records.find(r => r.number === 202) }
  assert.throws(() => resolveSummaryIntegrationScope(base), error => error?.code === 'SUMMARY_ROLE_REQUIRED')
  const rootRecord = hierarchy.records.find(r => r.number === 100)
  assert.throws(() => resolveSummaryIntegrationScope({ ...base, summaryIntake: rootRecord }), error => error?.code === 'SUMMARY_NOT_SUBORDINATE')
  const plan = hierarchy.records.find(r => r.number === 100).plan.items
  const fakeChild = { ...hierarchy.records.find(r => r.number === 202) }
  assert.throws(() => resolveSummaryIntegrationScope({ ...base, summaryIntake: fakeChild }), error => error?.code === 'SUMMARY_ROLE_REQUIRED')
  const inactiveRecords = hierarchy.records.map(record => record.number === 201 ? { ...record, scope: { state: 'cancelled' } } : record)
  const inactive = inactiveRecords.find(record => record.number === 201)
  assert.throws(() => resolveSummaryIntegrationScope({ ...base, intakeStore: { listTakeovers: () => inactiveRecords }, summaryIntake: inactive }), error => error?.code === 'SUMMARY_NOT_ACTIVE')
  assert.ok(plan.length > 0)
})

test('owner organizer merges passed candidates in plan order, reports refusals without merging and keeps formal delivery separate', async () => {
  const calls = []
  const report = await organizeOwnerIntegration(organizerArgs({
    mergeCandidate: async input => {
      calls.push({ number: input.intake.number, actor: input.actorSessionId })
      if (input.intake.number === 203) throw new IntegrationMergeError('PROTECTION_CHECK_UNSATISFIED', 'required check failed；不合。')
      return fakeMergeResult(input.intake.number)
    },
    candidates: undefined,
  }))
  assert.deepEqual(calls, [{ number: 202, actor: 'owner-session-1' }, { number: 203, actor: 'owner-session-1' }, { number: 207, actor: 'owner-session-1' }])
  assert.deepEqual(report.integrated.map(item => item.key), [`${REPO_KEY}#202`, `${REPO_KEY}#207`])
  assert.equal(report.integrated[0].status, 'merged')
  assert.equal(report.integrated[0].receipt.readBackVerified, true)
  assert.equal(report.integrated[0].receipt.mergeCommit, report.integrated[0].mergeCommit)
  assert.equal(report.refused.length, 1)
  assert.equal(report.refused[0].key, `${REPO_KEY}#203`)
  assert.equal(report.refused[0].code, 'PROTECTION_CHECK_UNSATISFIED')
  assert.equal(report.refused[0].merged, false)
  assert.equal(report.branch.reused, true)
  assert.equal(report.branch.name, 'dev-service-100')
  assert.equal(report.formalDelivery.authorized, false)
  assert.equal(report.formalDelivery.completed, false)
  assert.match(report.formalDelivery.note, /不替代原单要求的正式交付/)
  assert.equal(report.stopped, null)
})

test('explicit candidate subset must be active descendants; invalid selection fails before any merge call', async () => {
  let calls = 0
  const good = await organizeOwnerIntegration(organizerArgs({
    mergeCandidate: async input => { calls += 1; return fakeMergeResult(input.intake.number, { already: true }) },
    candidates: ['acme-org/service#203', 'https://github.com/acme-org/service/issues/202'],
  }))
  assert.equal(calls, 2)
  assert.deepEqual(good.integrated.map(item => item.key), [`${REPO_KEY}#203`, `${REPO_KEY}#202`])
  assert.equal(good.integrated[0].status, 'already-integrated')
  for (const invalid of [['acme-org/service#204'], ['acme-org/service#205'], ['acme-org/service#206'], ['https://github.com/acme-org/other/issues/1']]) {
    calls = 0
    await assert.rejects(organizeOwnerIntegration(organizerArgs({ mergeCandidate: async () => { calls += 1; return fakeMergeResult(1) }, candidates: invalid })), error => ['CANDIDATE_NOT_IN_SUMMARY', 'OWNER_REPO_MISMATCH'].includes(error?.code))
    assert.equal(calls, 0)
  }
  calls = 0
  await assert.rejects(organizeOwnerIntegration(organizerArgs({ mergeCandidate: async () => { calls += 1; return fakeMergeResult(1) }, candidates: ['acme-org/service#202', 'acme-org/service#202'] })), error => error?.code === 'DUPLICATE_CANDIDATE')
  assert.equal(calls, 0)
})

test('missing intake is refused without merge; a fatal integration state stops later candidates without writes', async () => {
  const calls = []
  const report = await organizeOwnerIntegration(organizerArgs({
    includeHeadless: true,
    mergeCandidate: async input => {
      calls.push(input.intake.number)
      if (input.intake.number === 202) return fakeMergeResult(202)
      if (input.intake.number === 203) throw new IntegrationMergeError('ITERATION_TIP_DIVERGED', 'target tip changed outside registration')
      throw new Error('must not be called after fatal stop')
    },
  }))
  assert.deepEqual(calls, [202, 203])
  assert.deepEqual(report.refused.map(item => item.key), [`${REPO_KEY}#203`])
  assert.equal(report.stopped.key, `${REPO_KEY}#203`)
  assert.equal(report.notAttempted.length, 2)
  assert.equal(report.notAttempted.every(item => item.status === 'not-attempted'), true)
})

test('organizer requires verified owner authority and creates no merge when there is no eligible lower candidate', async () => {
  let calls = 0
  await assert.rejects(organizeOwnerIntegration({ ...organizerArgs({ mergeCandidate: async () => { calls += 1 } }), authority: null }), error => error?.code === 'OWNER_AUTHORITY_REQUIRED')
  assert.equal(calls, 0)
  const hierarchy = hierarchyFixture()
  const emptyPlan = hierarchy.records.find(r => r.number === 100).plan.items.filter(item => [100, 201].includes(item.number))
  const root = hierarchy.records.find(r => r.number === 100)
  const records = [{ ...root, plan: { version: 1, items: emptyPlan } }, hierarchy.summaryRecord]
  const report = await organizeOwnerIntegration({ ...organizerArgs({ mergeCandidate: async () => { calls += 1 } }), intakeStore: { listTakeovers: () => records } })
  assert.equal(calls, 0)
  assert.deepEqual(report.selected, [])
  assert.deepEqual(report.integrated, [])
  assert.deepEqual(report.refused, [])
})

test('organizer hard-refuses a cross-repository summary before selection or merge and never reveals its title', async () => {
  let calls = 0
  const otherKey = 'github.com/acme-org/api-doc'
  const otherKeyWithNumber = `${otherKey}#200`
  const hierarchy = hierarchyFixture()
  const rootRecord = hierarchy.records.find(record => record.number === 100)
  const rootKey = `${REPO_KEY}#100`
  const otherSummary = {
    id: 'intake-api-doc-200', spaceId: 'space-1', repoKey: otherKey, number: 200, role: 'summary', summary: true,
    mainSessionId: 'manager-session-1', parentKey: rootKey, directParentKey: rootKey, title: 'API-Doc 跨仓汇总秘密', activity: [],
  }
  const records = [
    { ...rootRecord, plan: { version: 1, items: [...rootRecord.plan.items, { key: otherKeyWithNumber, repoKey: otherKey, number: 200, role: 'summary', summary: true, parentKey: rootKey, included: true, title: 'API-Doc 跨仓汇总秘密' }] } },
    ...hierarchy.records.filter(record => record.number !== 100),
    otherSummary,
  ]
  const args = organizerArgs({ mergeCandidate: async () => { calls += 1; return fakeMergeResult(202) } })
  await assert.rejects(
    organizeOwnerIntegration({ ...args, summaryIntake: otherSummary, intakeStore: { listTakeovers: () => records } }),
    error => {
      assert.equal(error?.code, 'OWNER_REPO_MISMATCH')
      assert.ok(!String(error?.message ?? '').includes('API-Doc 跨仓汇总秘密'))
      return true
    },
  )
  assert.equal(calls, 0)
})

test('organizer forwards resolveTestCommand to mergeCandidate and defaults it to null', async () => {
  const seen = []
  const resolver = async () => 'node --version'
  await organizeOwnerIntegration({
    ...organizerArgs({
      candidates: ['acme-org/service#202'],
      mergeCandidate: async input => { seen.push(input.resolveTestCommand); return fakeMergeResult(input.intake.number) },
    }),
    resolveTestCommand: resolver,
  })
  await organizeOwnerIntegration(organizerArgs({
    candidates: ['acme-org/service#202'],
    mergeCandidate: async input => { seen.push(input.resolveTestCommand); return fakeMergeResult(input.intake.number) },
  }))
  assert.equal(seen.length, 2)
  assert.equal(seen[0], resolver)
  assert.equal(seen[1], null)
})

test('organizer forwards signal to mergeCandidate and defaults it to undefined', async () => {
  const seen = []
  const controller = new AbortController()
  await organizeOwnerIntegration({
    ...organizerArgs({
      candidates: ['acme-org/service#202'],
      mergeCandidate: async input => { seen.push(input.signal); return fakeMergeResult(input.intake.number) },
    }),
    signal: controller.signal,
  })
  await organizeOwnerIntegration(organizerArgs({
    candidates: ['acme-org/service#202'],
    mergeCandidate: async input => { seen.push(input.signal); return fakeMergeResult(input.intake.number) },
  }))
  assert.equal(seen.length, 2)
  assert.equal(seen[0], controller.signal)
  assert.equal(seen[1], undefined)
})
