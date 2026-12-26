import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { executeDependencyVerification, renderDependencyVerification } from '../../plugin/dsh-ghost-hive/lib/intake/dependency-verification.js'
import { refreshPlanDependencies } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { inventoryFingerprint } from '../../plugin/dsh-ghost-hive/lib/artifact/dependency-verification.js'
import { parseIssueReference, IssueIntakeError } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { fakeAgent, issueFor, reader, setup } from '../replan/helpers.mjs'

const A = 'acme-org/service-alpha'
const B = 'acme-org/service-beta'
const key = (repo, number) => 'github.com/' + repo + '#' + number

function multiSetup() {
  const root = setup()
  const beta = {
    workspaceId: 'ws-beta', workspacePath: '/repo/service-beta', repoName: 'service-beta', displayName: 'service-beta',
    remote: { name: 'origin', url: 'https://github.com/' + B + '.git', host: 'github.com', owner: 'acme-org', repo: 'service-beta' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev' }, owner: { id: 'owner-beta', role: 'repo-owner', displayName: 'beta 负责人', sessionId: null },
  }
  const space = {
    id: 'space-1', name: '跨仓空间', multiRepoMode: true, lifecycle: { state: 'active' },
    coordinationRepo: root.space.repo, businessRepos: [beta],
  }
  return { ...root, space, beta, listSpaces: () => [space] }
}

function managerRegistry(f, sessionIds = ['manager-sess']) {
  const repos = f.space.multiRepoMode ? [f.space.coordinationRepo, ...(f.space.businessRepos ?? [])] : [f.space.repo]
  const rows = repos.map(repo => ({ id: repo.workspaceId, path: repo.workspacePath, title: 'workspace', sessionIds: [...sessionIds] }))
  return { get: id => rows.find(row => row.id === id), list: () => rows }
}

function baseItem(ref, role = 'child', overrides = {}) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    role, relation: role === 'root' ? 'root' : 'user-appended', title: '工单 ' + ref.number, state: 'OPEN', url: ref.url,
    included: true, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
    dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
    dependencyConditions: [], artifactRequirements: [], dependencyUnresolved: [],
    executableScope: 'ready', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: 't' },
    requirementRevision: 1, requirementDigest: null,
    ...overrides,
  }
}

function recordingStore(plan, ref, mainSessionId = 'manager-sess') {
  const saved = []
  const store = {
    getTakeover(reference) {
      if (reference.key !== ref.key) return null
      return { spaceId: 'space-1', mainSessionId, plan: structuredClone(store.current) }
    },
    listTakeovers() {
      return [{ spaceId: 'space-1', mainSessionId, repoKey: ref.repoKey, number: ref.number }]
    },
    refreshPlan({ plan: next, summary, sessionId }) {
      saved.push({ plan: structuredClone(next), summary, sessionId })
      store.current = structuredClone(next)
      return { found: true, record: { plan: structuredClone(next) } }
    },
    saved,
    current: structuredClone(plan),
  }
  return store
}

function fakeConsult({ managerSession = 'manager-sess', state = { consults: [], replies: [] }, onSubmit = null } = {}) {
  const calls = []
  return {
    calls, state,
    async submitConsultation(input) {
      calls.push(input)
      if (onSubmit) return onSubmit(input)
      const record = { consultId: input.consultId, spaceId: input.spaceId, ownerId: 'owner-alpha', ownerSessionId: 'owner-sess-alpha', fromSessionId: input.fromSessionId, fromLabel: input.fromLabel, question: input.question, ticket: input.ticket, delivered: true, status: 'queued', repositoryWorkspaceId: 'ws-alpha', targetWorkspaceId: 'ws-alpha' }
      state.consults = state.consults.filter(item => item.consultId !== input.consultId).concat([record])
      return { accepted: true, duplicate: false, retried: false, delivered: true, consultId: input.consultId, ownerSessionId: record.ownerSessionId, ownerId: record.ownerId, status: 'queued' }
    },
    getStatus(spaceId) {
      assert.equal(spaceId, 'space-1')
      return { ok: true, consults: structuredClone(state.consults), replies: structuredClone(state.replies) }
    },
    managerSession,
  }
}

function readerWith(base, extra) {
  const read = reader(new Map(base))
  return async ({ ref, ...options }) => {
    if (extra.has(ref.key)) return extra.get(ref.key)
    return read({ ref, ...options })
  }
}

test('owner reply unlocks the affected item only after a real routed consult reply; invalid source never unlocks and unrelated bytes stay identical', async () => {
  const f = setup()
  const refs = Object.fromEntries([100, 101, 102, 103, 99].map(n => [n, parseIssueReference(A + '#' + n)]))
  const dep = refs[99].key
  const unknown = { dependencyKey: dep, kind: 'unknown', basis: '等待 99 号答复后继续', reason: '无法核实' }
  const independent = baseItem(refs[101])
  const dependent = baseItem(refs[102], 'child', { dependencies: [dep], dependencyConditions: [unknown], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const downstream = baseItem(refs[103], 'child', { dependencies: [refs[102].key], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const plan = { items: [baseItem(refs[100], 'root'), independent, dependent, downstream] }
  const ref = refs[100]
  const issues = new Map([[refs[99].key, issueFor(refs[99])], [refs[101].key, issueFor(refs[101])], [refs[102].key, issueFor(refs[102])], [refs[103].key, issueFor(refs[103])]])
  const readIssue = readerWith([], issues)
  const initial = await refreshPlanDependencies({ space: f.space, plan, readIssue, now: new Date('2026-12-25T12:00:00Z') })
  const store = recordingStore(initial.plan, ref)
  const consult = fakeConsult({ state: { consults: [], replies: [] } })
  const seenOnly = []
  const refresh = async args => {
    seenOnly.push([...(args.only ?? [])].sort())
    return refreshPlanDependencies(args)
  }
  const run = (extra = {}) => executeDependencyVerification({
    listSpaces: f.listSpaces, workspaceRegistry: managerRegistry(f), intakeStore: store, consult, agent: fakeAgent('核实', { id: 'manager-sess' }),
    reference: ref.key, readIssue, refreshPlan: refresh, now: new Date('2026-12-25T12:00:00Z'), ...extra,
  })
  const beforeIndependent = JSON.stringify(plan.items[1])
  const stale = recordingStore(initial.plan, ref)
  const delayed = fakeConsult({ onSubmit() {
    stale.current.items[2].cancelled = true
    return { delivered: true }
  } })
  await assert.rejects(run({ intakeStore: stale, consult: delayed }), { code: 'DEPENDENCY_CONTEXT_CHANGED' })
  assert.equal(stale.saved.length, 0)
  assert.equal(stale.current.items[2].cancelled, true)
  const pending = await run()
  assert.equal(pending.requests.length, 1)
  const writesAfterPending = store.saved.length
  const pendingAgain = await run()
  assert.equal(pendingAgain.requests[0].status, 'pending')
  assert.equal(pendingAgain.changed, false)
  assert.equal(store.saved.length, writesAfterPending, 'polling an unchanged pending request must not append duplicate persisted evidence')
  const request = pending.requests[0]
  assert.equal(request.kind, 'condition')
  assert.equal(request.target.role, 'repo-owner')
  assert.equal(request.status, 'pending')
  assert.equal(consult.calls.length, 2, 'owner request is actually submitted through consult, and polling reuses the same consult id')
  assert.equal(consult.calls[0].coordinator, true)
  assert.equal(consult.calls[0].fromSessionId, 'manager-sess')
  assert.equal(pending.verified.length, 0)
  assert.equal(store.current.items.find(item => item.key === refs[102].key).readiness.readyToStart, false)
  assert.equal(pending.managerActions.length, 0)

  const protocol = JSON.stringify({ requestId: request.requestId, outcome: 'satisfied', reason: '负责人已核对交付结果', existingResults: ['接口实现提交 abc123'] })
  consult.state.replies = [{ replyId: 'reply:' + request.requestId, consultId: request.requestId, fromSessionId: 'forged-session', toSessionId: 'manager-sess', routed: true, answer: 'HIVE-DEPENDENCY-VERIFY ' + protocol }]
  const forged = await run()
  assert.equal(forged.verified.length, 0)
  assert.equal(forged.requests[0].status, 'rejected')
  assert.match(forged.requests[0].rejectionReason, /来源|负责人会话/)
  assert.equal(store.current.items.find(item => item.key === refs[102].key).readiness.readyToStart, false, 'invalid source must not unlock')

  consult.state.replies = [
    { replyId: 'rep-1', consultId: request.requestId, fromSessionId: 'owner-sess-alpha', toSessionId: 'manager-sess', routed: true, answer: '收到，我查一下，稍后补正式结论。', observedAt: '2026-12-25T12:01:00Z' },
    { replyId: 'rep-2', consultId: request.requestId, fromSessionId: 'owner-sess-alpha', toSessionId: 'manager-sess', routed: true, answer: 'HIVE-DEPENDENCY-VERIFY ' + protocol, observedAt: '2026-12-25T12:02:00Z' },
  ]
  consult.state.consults[0].replyId = 'rep-2'
  const verified = await run()
  assert.equal(verified.verified.length, 1, JSON.stringify(verified.requests))
  assert.equal(verified.verified[0].source.role, 'repo-owner')
  assert.equal(verified.verified[0].source.ownerId, 'owner-alpha')
  assert.equal(verified.verified[0].source.sessionId, 'owner-sess-alpha')
  assert.equal(verified.requests[0].status, 'verified')
  assert.deepEqual(seenOnly.at(-1), [refs[102].key, refs[103].key].sort(), 'only dependent and its downstream are re-evaluated')
  const after = store.current
  assert.equal(after.items.find(item => item.key === refs[102].key).readiness.readyToStart, true)
  assert.equal(JSON.stringify(after.items.find(item => item.key === refs[101].key)), beforeIndependent, 'unrelated item stays byte-identical')
  const saves = store.saved.length
  const repeated = await run()
  assert.equal(repeated.summary.current, 0)
  assert.equal(repeated.verified.length, 1)
  assert.equal(store.saved.length, saves, 'an unchanged verified request is a no-op and does not append activity')
  assert.equal(renderDependencyVerification(verified).includes('负责人已核对交付结果'), true)
})

test('cross-repo unknown condition is answered only by the recorded manager session; owner-targeted requests reject manager substitution', async () => {
  const f = multiSetup()
  const refs = Object.fromEntries([100, 102, 99].map(n => [n, parseIssueReference(A + '#' + n)]))
  const dep = key(B, 99)
  const unknown = { dependencyKey: dep, kind: 'unknown', basis: '等待 beta 接口答复', reason: '无法核实跨仓条件' }
  const item = baseItem(refs[102], 'child', { dependencies: [dep], dependencyConditions: [unknown], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const plan = { items: [baseItem(refs[100], 'root'), item] }
  const readonlyIssue = issueFor({ ...refs[99], repoKey: key(B, 99), owner: 'acme-org', repo: 'service-beta' })
  const readIssue = async () => readonlyIssue
  const initial = await refreshPlanDependencies({ space: f.space, plan, readIssue, now: new Date('2026-12-25T12:00:00Z') })
  const store = recordingStore(initial.plan, refs[100])
  const consult = fakeConsult()
  const run = (extra = {}, sessionId = 'manager-sess') => executeDependencyVerification({
    listSpaces: f.listSpaces, workspaceRegistry: managerRegistry(f), intakeStore: store, consult, agent: fakeAgent('核实', { id: sessionId }),
    reference: refs[100].key, readIssue, now: new Date('2026-12-25T12:00:00Z'), ...extra,
  })
  const first = await run()
  const request = first.requests[0]
  assert.equal(request.target.role, 'space-manager')
  assert.equal(first.managerActions.length, 1)
  assert.equal(consult.calls.length, 0, 'cross-repo clarification goes to manager, not directly to another repo owner')
  await assert.rejects(run({ requestId: request.requestId, resolution: { outcome: 'satisfied', reason: '代答' }, workspaceRegistry: managerRegistry(f, ['manager-sess', 'not-manager']) }, 'not-manager'), error => error instanceof IssueIntakeError && error.code === 'MAIN_SESSION_MISMATCH')
  const invalid = await run({ requestId: request.requestId, resolution: { outcome: 'satisfied', reason: '' } })
  assert.equal(invalid.verified.length, 0)
  assert.equal(invalid.requests[0].status, 'rejected')
  const resolved = await run({ requestId: request.requestId, resolution: { outcome: 'satisfied', reason: '主管已向 beta 负责人核实接口就绪', existingResults: ['beta 负责人答复'] } })
  assert.equal(resolved.verified.length, 1)
  assert.equal(resolved.verified[0].source.role, 'space-manager')
  assert.equal(resolved.verified[0].source.sessionId, 'manager-sess')
  assert.equal(store.current.items.find(entry => entry.key === refs[102].key).readiness.readyToStart, true)
  const writesAfterResolution = store.saved.length
  const sameAgain = await run({ requestId: request.requestId, resolution: { outcome: 'satisfied', reason: '主管已向 beta 负责人核实接口就绪', existingResults: ['beta 负责人答复'] } })
  assert.equal(sameAgain.changed, false)
  assert.equal(store.saved.length, writesAfterResolution, 'recording the same manager resolution twice is a no-op')

  // A manager cannot substitute an answer for an owner-targeted verification.
  const single = setup()
  const ownerRef = parseIssueReference(A + '#101')
  const ownerDep = key(A, 99)
  const ownerItem = baseItem(ownerRef, 'child', { dependencies: [ownerDep], dependencyConditions: [{ dependencyKey: ownerDep, kind: 'unknown', basis: '等待本仓答复', reason: '无法核实' }], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const ownerIssues = new Map([[key(A, 99), issueFor(refs[99])]])
  const ownerReadIssue = readerWith([], ownerIssues)
  const ownerInitial = await refreshPlanDependencies({ space: single.space, plan: { items: [baseItem(refs[100], 'root'), ownerItem] }, readIssue: ownerReadIssue, now: new Date('2026-12-25T12:00:00Z') })
  const ownerStore = recordingStore(ownerInitial.plan, refs[100])
  const ownerConsult = fakeConsult()
  const ownerRun = extra => executeDependencyVerification({ listSpaces: single.listSpaces, workspaceRegistry: managerRegistry(single), intakeStore: ownerStore, consult: ownerConsult, agent: fakeAgent('核实', { id: 'manager-sess' }), reference: refs[100].key, readIssue: ownerReadIssue, now: new Date('2026-12-25T12:00:00Z'), ...extra })
  const ownerFirst = await ownerRun()
  assert.equal(ownerFirst.requests[0].target.role, 'repo-owner')
  await assert.rejects(ownerRun({ requestId: ownerFirst.requests[0].requestId, resolution: { outcome: 'satisfied', reason: '主管代答' } }), error => error instanceof IssueIntakeError && error.code === 'DEPENDENCY_VERIFICATION_FORBIDDEN')
  assert.equal((ownerStore.current.dependencyVerifications ?? []).filter(entry => entry.status === 'verified').length, 0)
})

test('cancelled or abnormal closure keeps the prerequisite blocked while recording reason and existing results; manager cannot silently treat closure as completion', async () => {
  const f = multiSetup()
  const refs = Object.fromEntries([100, 102, 99].map(n => [n, parseIssueReference(A + '#' + n)]))
  const dep = key(B, 99)
  const item = baseItem(refs[102], 'child', { dependencies: [dep], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const basePlan = { items: [baseItem(refs[100], 'root'), item] }
  const issue99 = issueFor({ ...refs[99], repoKey: dep.slice(0, dep.indexOf('#')), owner: 'acme-org', repo: 'service-beta' }, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-24T08:00:00Z', closedByPullRequestsReferences: [{ number: 501, state: 'OPEN', verified: true, merged: null, baseRefName: 'dev', mergedAt: null }], body: '## 要构建什么\n草稿\n## 验收标准\n- [ ] 集成联调' })
  const readIssue = async () => issue99
  const initial = await refreshPlanDependencies({ space: f.space, plan: basePlan, readIssue, now: new Date('2026-12-25T12:00:00Z') })
  assert.equal(initial.plan.items[1].dependencyDetails[0].stateReason ?? initial.plan.items[1].dependencyDetails[0].closure.stateReason, 'NOT_PLANNED')
  const store = recordingStore(initial.plan, refs[100])
  const consult = fakeConsult()
  const run = (extra = {}) => executeDependencyVerification({ listSpaces: f.listSpaces, workspaceRegistry: managerRegistry(f), intakeStore: store, consult, agent: fakeAgent('核实', { id: 'manager-sess' }), reference: refs[100].key, readIssue, now: new Date('2026-12-25T12:00:00Z'), ...extra })
  const pending = await run()
  const closureRequest = pending.requests.find(entry => entry.kind === 'closure')
  assert.ok(closureRequest, JSON.stringify(pending.requests))
  assert.equal(closureRequest.observed.existingResults.some(line => line.includes('PR #501')), true)
  assert.equal(closureRequest.observed.uncheckedAcceptance.includes('集成联调'), true)
  const incomplete = await run({ requestId: closureRequest.requestId, resolution: { outcome: 'cancelled', reason: '维护者取消', existingResults: [] } })
  assert.equal(incomplete.verified.length, 0)
  assert.equal(incomplete.requests.find(entry => entry.requestId === closureRequest.requestId).status, 'rejected')
  assert.match(incomplete.requests.find(entry => entry.requestId === closureRequest.requestId).rejectionReason, /已有成果|existingResults/)
  const answered = await run({ requestId: closureRequest.requestId, resolution: { outcome: 'abnormal-close', reason: '维护者误关，存有草稿 PR 与未验收项', existingResults: ['PR #501 OPEN', '未勾选验收 集成联调'] } })
  const verified = answered.verified.find(entry => entry.requestId === closureRequest.requestId)
  assert.equal(verified.source.role, 'space-manager')
  assert.equal(verified.answer.outcome, 'abnormal-close')
  assert.deepEqual(verified.answer.existingResults, ['PR #501 OPEN', '未勾选验收 集成联调'])
  const blocked = store.current.items.find(entry => entry.key === refs[102].key)
  assert.equal(blocked.readiness.readyToStart, false, 'abnormal closure never releases the dependent')
  assert.equal(blocked.queue.ready, false)
  assert.match(blocked.readiness.blockers.join(' '), /非完成原因关闭|关闭原因不明|已关闭/)
})

test('a shared closure request aggregates every affected dependent, and confirmed not-required releases all of them without touching unrelated items', async () => {
  const f = multiSetup()
  const refs = Object.fromEntries([100, 102, 103, 101, 99].map(number => [number, parseIssueReference(A + '#' + number)]))
  const dep = key(B, 99)
  const dependentA = baseItem(refs[102], 'child', { dependencies: [dep], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const dependentB = baseItem(refs[103], 'child', { dependencies: [dep], executableScope: 'takeover-blocked', queue: { ready: false, readyAt: null } })
  const independent = baseItem(refs[101])
  const issue99 = issueFor({ ...refs[99], repoKey: key(B, '').slice(0, -1), owner: 'acme-org', repo: 'service-beta' }, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-24T08:00:00Z', body: '## 要构建什么\n草稿' })
  const readIssue = async ({ ref }) => ref.key === refs[101].key ? issueFor(refs[101]) : issue99
  const plan = { items: [baseItem(refs[100], 'root'), independent, dependentA, dependentB] }
  const initial = await refreshPlanDependencies({ space: f.space, plan, readIssue, now: new Date('2026-12-25T12:00:00Z') })
  const store = recordingStore(initial.plan, refs[100])
  const consult = fakeConsult()
  const run = (extraParams = {}) => executeDependencyVerification({ listSpaces: f.listSpaces, workspaceRegistry: managerRegistry(f), intakeStore: store, consult, agent: fakeAgent('核实', { id: 'manager-sess' }), reference: refs[100].key, readIssue, now: new Date('2026-12-25T12:00:00Z'), ...extraParams })
  const beforeIndependent = JSON.stringify(initial.plan.items[1])
  const pending = await run()
  const shared = pending.requests.filter(entry => entry.kind === 'closure')
  assert.equal(shared.length, 1, JSON.stringify(pending.requests))
  assert.ok(shared[0].affected.includes(refs[102].key))
  assert.ok(shared[0].affected.includes(refs[103].key))
  assert.equal(shared[0].affected.includes(refs[101].key), false)
  const released = await run({ requestId: shared[0].requestId, resolution: { outcome: 'not-required', reason: '维护者确认该前置已取消且不构成阻塞', existingResults: ['原单确认取消'] } })
  assert.equal(released.verified.length, 1)
  assert.deepEqual(released.reprocessed.sort(), [refs[102].key, refs[103].key].sort())
  for (const keyValue of [refs[102].key, refs[103].key]) {
    const item = store.current.items.find(entry => entry.key === keyValue)
    assert.equal(item.readiness.readyToStart, true, keyValue)
    assert.equal(item.executableScope, 'ready', keyValue)
  }
  assert.equal(JSON.stringify(store.current.items.find(entry => entry.key === refs[101].key)), beforeIndependent)
})

test('inventory approval is bound to its missing-list fingerprint and cannot clear newly changed gaps', async () => {
  const f = setup()
  const refs = Object.fromEntries([100, 101].map(number => [number, parseIssueReference(A + '#' + number)]))
  const oldMissing = ['前置工单列表不完整（只返回 2/5）']
  const item = baseItem(refs[101], 'child', { dependenciesMissing: oldMissing })
  const plan = {
    items: [baseItem(refs[100], 'root'), item],
    dependencyVerifications: [{ requestId: 'depverify-old-inventory', kind: 'inventory', status: 'verified', source: { role: 'repo-owner', ownerId: 'owner-alpha' }, dependentKey: item.key, dependencyKey: item.key, fingerprint: inventoryFingerprint(item.key, oldMissing), answer: { outcome: 'not-required', reason: '负责人已核对完整清单' }, affected: [item.key] }],
  }
  const cleared = await refreshPlanDependencies({ space: f.space, plan, now: new Date('2026-12-25T12:00:00Z') })
  const clearedItem = cleared.plan.items.find(entry => entry.key === item.key)
  assert.equal(clearedItem.readiness.readyToStart, true)
  assert.deepEqual(clearedItem.dependencyBlockers, [])
  const changed = structuredClone(plan)
  changed.items[1].dependenciesMissing = [...oldMissing, '新增缺口：另一个前置不可见']
  const blocked = await refreshPlanDependencies({ space: f.space, plan: changed, now: new Date('2026-12-25T12:00:00Z') })
  const blockedItem = blocked.plan.items.find(entry => entry.key === item.key)
  assert.equal(blockedItem.readiness.readyToStart, false)
  assert.match(blockedItem.readiness.blockers.join(' '), /新增缺口/)
})

test('standalone taken-over issue without a plan verifies dependencies and persists evidence and queue without fabricating a parent plan', async () => {
  const f = setup()
  const refs = Object.fromEntries([100, 99].map(number => [number, parseIssueReference(A + '#' + number)]))
  const dep = refs[99].key
  const condition = { dependencyKey: dep, kind: 'unknown', basis: '等待本仓 99 号确认交付条件', reason: '无法从原文核实' }
  const rootIssue = issueFor(refs[100], { title: '独立单', blockedBy: [{ ...refs[99], state: 'OPEN' }], blockedByTotal: 1, dependencyConditions: [condition], artifactRequirements: [] })
  const depIssue = issueFor(refs[99], { title: '前置' })
  const taken = f.intakeStore.takeOver({
    space: f.space, ref: refs[100], issue: rootIssue, sessionId: 'session-main-1', model: null,
    startRequested: true, claimMainSession: true, queue: { ready: false, blockers: ['等待依赖核实'] },
  })
  assert.equal(taken.record.plan, undefined, 'standalone intake begins without a plan')
  const readIssue = async ({ ref }) => {
    if (ref.key === refs[100].key) return rootIssue
    if (ref.key === refs[99].key) return depIssue
    throw new Error('unexpected read ' + ref.key)
  }
  const consult = fakeConsult({ state: { consults: [], replies: [] } })
  const run = () => executeDependencyVerification({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    consult, agent: fakeAgent('核实', { id: 'session-main-1' }), reference: refs[100].key, readIssue,
    now: new Date('2026-12-25T12:00:00Z'),
  })
  const pending = await run()
  assert.equal(pending.requests.length, 1, JSON.stringify(pending))
  const request = pending.requests[0]
  assert.equal(request.target.role, 'repo-owner')
  assert.equal(request.dependentKey, refs[100].key)
  const diskPending = f.intakeStore.getTakeover(refs[100])
  assert.equal(diskPending.plan, undefined, 'verification must not fabricate a plan for a standalone issue')
  assert.equal(diskPending.dependencyVerifications.find(entry => entry.requestId === request.requestId).status, 'pending')
  assert.equal(diskPending.queue.ready, false)
  assert.equal(diskPending.queue.blockers.some(line => /无法核实|核实|依赖/.test(line)), true)

  const protocol = JSON.stringify({ requestId: request.requestId, outcome: 'satisfied', reason: '负责人确认独立单依赖条件已满足', existingResults: ['已核对 99 号交付'] })
  consult.state.replies = [{ replyId: 'rep-standalone', consultId: request.requestId, fromSessionId: 'owner-sess-alpha', toSessionId: 'session-main-1', routed: true, answer: 'HIVE-DEPENDENCY-VERIFY ' + protocol, observedAt: '2026-12-25T12:05:00Z' }]
  consult.state.consults[0].replyId = 'rep-standalone'
  const verified = await run()
  assert.equal(verified.verified.length, 1, JSON.stringify(verified.requests))
  const diskVerified = f.intakeStore.getTakeover(refs[100])
  assert.equal(diskVerified.plan, undefined, 'standalone issue still has no synthetic plan after verification')
  assert.equal(diskVerified.dependencyVerifications[0].status, 'verified')
  assert.equal(diskVerified.dependencyVerifications[0].source.sessionId, 'owner-sess-alpha')
  assert.equal(diskVerified.queue.ready, true)
  assert.deepEqual(diskVerified.queue.blockers, [])
  assert.equal(diskVerified.activity.at(-1).recheck?.dependencyVerification?.verified, 1)
})

test('verification fails closed with zero writes for paused or archived spaces, lost workspace membership, wrong main session, and subagent callers', async () => {
  const f = multiSetup()
  const ref = parseIssueReference(A + '#100')
  const makeCase = (overrides = {}) => {
    const plan = { items: [baseItem(ref, 'root')] }
    const store = recordingStore(plan, ref)
    const consult = fakeConsult()
    const space = overrides.space ?? f.space
    const args = {
      listSpaces: overrides.listSpacesOverride ?? (() => [space]), workspaceRegistry: overrides.workspaceRegistry ?? managerRegistry(f), intakeStore: store,
      consult, agent: overrides.agent ?? fakeAgent('核实', { id: 'manager-sess' }), reference: ref.key,
      readIssue: async () => { throw new Error('must not read on rejected authority') }, now: new Date('2026-12-25T12:00:00Z'),
    }
    return { store, consult, args }
  }
  const spaceFile = path.join(f.root, 'lifecycle-spaces.json')
  fs.writeFileSync(spaceFile, JSON.stringify({ version: 1, spaces: [{ ...f.space, lifecycle: null }], removals: {} }))
  const hiveStore = openHiveStore(spaceFile)
  for (const state of ['paused', 'archived']) {
    hiveStore.setSpaceLifecycle({ spaceId: f.space.id, state })
    const lifecycleSpace = hiveStore.getSpace(f.space.id)
    assert.equal(lifecycleSpace.lifecycle.state, state)
    const c = makeCase({ space: lifecycleSpace, listSpacesOverride: () => [lifecycleSpace] })
    await assert.rejects(executeDependencyVerification(c.args), error => error instanceof IssueIntakeError && /SPACE_(LIFECYCLE_INACTIVE|NOT_FOUND)/.test(error.code), state)
    assert.equal(c.store.saved.length, 0, state + ' writes no state')
    assert.equal(c.consult.calls.length, 0, state + ' submits no consult')
    assert.equal(f.intakeStore.listTakeovers().length, 0, state + ' leaves intake store untouched')
  }
  const lost = makeCase({ workspaceRegistry: managerRegistry(f, ['another-session']) })
  await assert.rejects(executeDependencyVerification(lost.args), error => error instanceof IssueIntakeError && error.code === 'SPACE_ACCESS_DENIED')
  assert.equal(lost.store.saved.length, 0)
  assert.equal(lost.consult.calls.length, 0)

  const wrongAgent = fakeAgent('核实', { id: 'other-session' })
  const wrong = makeCase({ agent: wrongAgent, workspaceRegistry: managerRegistry(f, ['manager-sess', 'other-session']) })
  await assert.rejects(executeDependencyVerification(wrong.args), error => error instanceof IssueIntakeError && error.code === 'MAIN_SESSION_MISMATCH')
  assert.equal(wrong.store.saved.length, 0)
  assert.equal(wrong.consult.calls.length, 0)

  const subAgent = fakeAgent('核实', { id: 'manager-sess' })
  subAgent.session.header = { ...subAgent.session.header, parentSession: 'parent-session', origin: 'subagent', delegationDepth: 1 }
  const child = makeCase({ agent: subAgent })
  await assert.rejects(executeDependencyVerification(child.args), error => error instanceof IssueIntakeError && error.code === 'MAIN_SESSION_REQUIRED')
  assert.equal(child.store.saved.length, 0)
  assert.equal(child.consult.calls.length, 0)
})
