import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement, recordExecutorAdvice } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { executeOwnerArrange, executeOwnerReviewAdvice, executeExecutorSuggestAdjustment, executeManagerSummaryResults, ownerArrangementSummaryForProgress } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-service.js'

const REPO = 'github.com/acme-org/service-alpha'
const key = n => `${REPO}#${n}`
const refText = n => `acme-org/service-alpha#${n}`
function agent(id, cwd = '/repo/service-alpha') { return { session: { id, header: { id, cwd } }, model: { current: () => ({ provider: 'mock', model: 'mock-1' }) } } }
function issueFor(n, title) {
  const ref = parseIssueReference(refText(n))
  return { key: ref.key, repoKey: REPO, owner: ref.owner, repo: ref.repo, number: ref.number, title, body: '保持原工单范围与验收，不修改跨仓契约。', bodyExcerpt: '保持原工单范围与验收，不修改跨仓契约。', bodyTruncated: false, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: ref.url, author: 'fixture', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z', parent: null, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [], related: { explicit: [], plain: [] } }
}
function planItem(n, extra = {}) {
  const ref = parseIssueReference(refText(n))
  return { key: key(n), repoKey: REPO, owner: ref.owner, repo: ref.repo, number: n, title: extra.title ?? `子任务 ${n}`, state: 'OPEN', url: ref.url, iterationKey: key(50), requirementRevision: 1, requirementDigest: null, relation: extra.role === 'summary' ? 'summary' : 'native', role: extra.role ?? 'child', summary: extra.summary === true, included: true, cancelled: false, parentKey: key(50), dependencies: extra.dependencies ?? [], dependenciesMissing: [], dependencyDetails: (extra.dependencies ?? []).map(dep => ({ key: dep, status: extra.depStatus ?? 'waiting', reason: '真实前置未满足' })), dependencyBlockers: [], readiness: { readyToStart: extra.ready !== false, blockers: extra.blocked ? ['仓库条件未满足'] : [] }, executableScope: extra.summary ? 'summary' : extra.ready === false ? 'takeover-blocked' : 'ready', queue: { manualPriority: 0, ready: extra.summary !== true && extra.ready !== false, readyAt: '2026-12-25T00:00:00Z' } }
}
async function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-arrange-tools-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-manager-1', 'session-owner-1', 'session-exec-51', 'session-exec-52', 'session-exec-53', 'session-exec-54', 'session-exec-55', 'session-stranger'] }
  const registry = { get: id => id === 'ws-alpha' ? { ...workspace, sessionIds: workspace.sessionIds } : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({ spaceId: created.id, workspace, repoFacts: { remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, repoName: 'service-alpha', gitRoot: '/repo' } })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const rootRef = parseIssueReference(refText(50))
  const rootIssue = issueFor(50, '主管分配原单')
  const spec = { 51: { title: 'A 独立模块', dependencies: [], ready: true }, 52: { title: 'B 依赖 A 的接口', dependencies: [key(51)], depStatus: 'waiting' }, 53: { title: 'C 独立文档', dependencies: [], ready: true } }
  const items = [planItem(50, { title: '主管分配原单', role: 'root', summary: true })]
  const included = []
  for (const [nText, extra] of Object.entries(spec)) {
    const n = Number(nText), ref = parseIssueReference(refText(n)), issue = issueFor(n, extra.title), item = planItem(n, extra)
    items.push(item); included.push({ ref, issue, item })
  }
  intakeStore.takeOverPlan({ space, rootRef, rootIssue, plan: { version: 1, items }, included, sessionId: 'session-manager-1', startRequested: true })
  const arrangementStore = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
  const executions = new Map()
  const executionStore = { getByIssue: (repoKey, n) => executions.get(repoKey + '#' + n) ?? null, list: () => [...executions.values()] }
  const reworkStore = { list: () => [] }
  const deps = { listSpaces: () => hiveStore.listSpaces(), workspaceRegistry: registry, intakeStore, executionStore, arrangementStore, reworkStore }
  return { stateDir, hiveStore, space, registry, intakeStore, arrangementStore, executionStore, executions, reworkStore, deps, rootRef }
}

test('owner arranges real persisted children in parallel; only unmet real prerequisite waits, priorities persist, and no execution or GitHub write occurs', async t => {
  const f = await fixture(t)
  const before = fs.readFileSync(path.join(f.stateDir, 'intakes.json'), 'utf8')
  const created = await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51), priority: 7 }, { reference: refText(52) }, { reference: refText(53), kind: 'rework' }], policy: { reworkBacklogThreshold: 2 } })
  assert.equal(created.created, true)
  assert.equal(created.arrangement.revision, 1)
  assert.deepEqual(created.arrangement.dispatchable.sort(), [key(51), key(53)].sort())
  const byKey = Object.fromEntries(created.arrangement.tickets.map(ticket => [ticket.key, ticket]))
  assert.equal(byKey[key(50)].state, 'summary-rollup-only')
  assert.equal(byKey[key(50)].executable, false)
  assert.equal(byKey[key(52)].state, 'waiting-prerequisite')
  assert.match(byKey[key(52)].reason, /真实前置未满足/)
  assert.equal(f.executions.size, 0, 'arranging never starts a session or creates worktrees')
  assert.equal(f.intakeStore.getTakeover(parseIssueReference(refText(51))).queue.manualPriority, 7)
  assert.ok(fs.readFileSync(path.join(f.stateDir, 'intakes.json'), 'utf8') !== before, 'only the explicitly requested priority was persisted in intake metadata')
  assert.equal(f.intakeStore.getTakeover(f.rootRef).plan.items.length, 4, 'formal ownership and plan remain intact')
  // Reloading from disk returns the same durable arrangement; repeating without changes reuses revision 1.
  const reloaded = openOwnerArrangementStore(path.join(f.stateDir, 'owner-arrangements.json')).getByRoot(key(50))
  assert.equal(reloaded.revision, 1); assert.deepEqual(reloaded.policy, { reworkBacklogThreshold: 2, throttleNewOnBacklog: true })
  const repeated = await executeOwnerArrange({ ...f.deps, arrangementStore: openOwnerArrangementStore(path.join(f.stateDir, 'owner-arrangements.json')), agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  assert.equal(repeated.reused, true); assert.equal(repeated.changed, false); assert.equal(repeated.arrangement.revision, 1)
  // Owner sequences B after A: only B waits; A and C stay parallel. No plan items or requirements are edited.
  const adjusted = await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), adjustments: [{ reference: refText(52), after: [key(51)], priority: 5 }, { reference: refText(51), hold: true }], note: '按执行者现场预排' })
  assert.equal(adjusted.changed, true); assert.equal(adjusted.arrangement.revision, 2)
  const afterAdjust = Object.fromEntries(adjusted.arrangement.tickets.map(ticket => [ticket.key, ticket]))
  assert.equal(afterAdjust[key(51)].state, 'owner-held')
  assert.equal(afterAdjust[key(52)].state, 'waiting-prerequisite')
  assert.equal(afterAdjust[key(53)].state, 'dispatchable')
  assert.equal(f.intakeStore.getTakeover(parseIssueReference(refText(52))).queue.manualPriority, 5)
  assert.equal(f.intakeStore.getTakeover(f.rootRef).plan.items.length, 4)
})

test('progress summary accepts only an arrangement whose space matches the current worker record', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  const base = { arrangementStore: f.arrangementStore, intakeStore: f.intakeStore, executionStore: f.executionStore, reworkStore: f.reworkStore, ref: f.rootRef, now: new Date() }
  const current = f.intakeStore.getTakeover(f.rootRef)
  const wrongSpace = ownerArrangementSummaryForProgress({ ...base, record: { ...current, spaceId: 'space-other' } })
  assert.equal(typeof wrongSpace.error, 'string')
  assert.match(wrongSpace.error, /空间/)
  assert.equal(ownerArrangementSummaryForProgress({ ...base, record: null }).error !== undefined, true, 'missing current record fails closed')
  const report = ownerArrangementSummaryForProgress({ ...base, record: current })
  assert.equal(report.assignedKey, key(50))
  assert.equal(report.children.some(child => child.key === key(50)), false, 'summary remains non-executable in progress output')
})

test('omitting tickets pre-arranges all in-scope children by their canonical plan references without changing ownership', async t => {
  const f = await fixture(t)
  const all = await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: key(50), note: '提前安排当前原计划内全部下级' })
  assert.equal(all.created, true)
  assert.deepEqual(all.arrangement.dispatchable.sort(), [key(51), key(53)].sort())
  assert.equal(all.arrangement.tickets.find(ticket => ticket.key === key(52)).state, 'waiting-prerequisite')
  assert.deepEqual(all.arrangement.tickets.filter(ticket => ticket.key !== key(50)).map(ticket => ticket.key).sort(), [key(51), key(52), key(53)].sort())
  assert.equal(f.intakeStore.getTakeover(f.rootRef).plan.items.length, 4)
})

test('registered owner-only boundaries reject stranger orchestration; executor advice stays pending until the owner decides, then adjusts priority only', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51), priority: 1 }, { reference: refText(52) }, { reference: refText(53) }] })
  await assert.rejects(() => executeOwnerArrange({ ...f.deps, agent: agent('session-stranger'), reference: refText(50), adjustments: [{ reference: refText(51), hold: true }] }), error => error.code === 'OWNER_SESSION_REQUIRED')
  f.executions.set(key(51), { id: 'exec-51', repoKey: REPO, number: 51, spaceId: f.space.id, sessionId: 'session-exec-51', status: 'running', seats: [{ status: 'held' }], deliveries: [{ id: 'd51', status: 'accepted', endSeq: null, endKind: null }] })
  await assert.rejects(() => executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: agent('session-stranger'), reference: refText(51), kind: 'defer', note: '越权' }), error => error.code === 'EXECUTOR_SESSION_REQUIRED')
  await assert.rejects(() => executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: agent('session-exec-52'), reference: refText(51), kind: 'defer', note: '冒充' }), error => error.code === 'EXECUTOR_SESSION_REQUIRED')
  const suggested = await executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: agent('session-exec-51'), reference: refText(51), kind: 'defer', note: '接口尚需确认' })
  assert.equal(suggested.status, 'pending'); assert.equal(suggested.advice.status, 'pending')
  const pending = f.arrangementStore.getByRoot(key(50))
  assert.equal(pending.tickets.find(t => t.key === key(51)).hold, false, 'pending advice never changes scheduling')
  const accepted = await executeOwnerReviewAdvice({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), adviceId: suggested.advice.id, decision: 'accept', note: '先让独立单并行，A 等接口确认后再启' })
  assert.equal(accepted.advice.status, 'accepted'); assert.equal(accepted.changed, true)
  assert.equal(accepted.arrangement.tickets.find(t => t.key === key(51)).hold, true, 'accepted defer applies to the local schedule without stopping the already-running native round')
  assert.equal(accepted.arrangement.tickets.find(t => t.key === key(51)).state, 'running')
  f.executions.delete(key(51))
  const afterFinished = await executeManagerSummaryResults({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50) })
  assert.equal(afterFinished.report.children.find(c => c.key === key(51)).state, 'owner-held', 'once no round is running the accepted defer holds the fresh dispatch')
  assert.equal(afterFinished.report.children.find(c => c.key === key(53)).state, 'dispatchable', 'independent work keeps moving')
  f.executions.set(key(51), { id: 'exec-51', repoKey: REPO, number: 51, spaceId: f.space.id, sessionId: 'session-exec-51', status: 'running', seats: [{ status: 'held' }], deliveries: [{ id: 'd51', status: 'accepted', endSeq: null, endKind: null }] })
  await assert.rejects(() => executeOwnerReviewAdvice({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), adviceId: suggested.advice.id, decision: 'reject' }), error => error.code === 'ADVICE_ALREADY_RESOLVED')
  const priorityAdvice = await executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: agent('session-exec-51'), reference: refText(51), kind: 'priority', payload: { priority: 11 }, note: '解除阻塞后先恢复 A' })
  const reordered = await executeOwnerReviewAdvice({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), adviceId: priorityAdvice.advice.id, decision: 'accept' })
  assert.equal(reordered.arrangement.tickets.find(t => t.key === key(51)).priority, 11)
  assert.equal(f.intakeStore.getTakeover(parseIssueReference(refText(51))).queue.manualPriority, 11)
  assert.deepEqual(reordered.appliedPriority, [{ key: key(51), priority: 11 }])
})

test('manager sees actual subordinate results from the assigned summary; partial results never complete it and summary has no execution', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  f.executions.set(key(51), { id: 'exec-51', repoKey: REPO, number: 51, sessionId: 'session-exec-51', status: 'settled', worktreePath: '/tmp/wt-a', seats: [{ status: 'released', deliveryId: 'd51' }], deliveries: [{ id: 'd51', status: 'observed', endKind: 'completed', endSeq: 21, delivery: { summary: 'A 已完成，接口可用并附测试', commit: 'aaa111' } }] })
  f.executions.set(key(52), { id: 'exec-52', repoKey: REPO, number: 52, sessionId: 'session-exec-52', status: 'running', seats: [{ status: 'held', deliveryId: 'd52' }], deliveries: [{ id: 'd52', status: 'accepted', endSeq: null, endKind: null }] })
  f.executions.set(key(50), { id: 'stray-summary', repoKey: REPO, number: 50, sessionId: 'old', status: 'settled', seats: [{ status: 'released' }], deliveries: [{ id: 'd50', status: 'observed', endKind: 'completed', endSeq: 3 }] })
  const manager = await executeManagerSummaryResults({ ...f.deps, agent: agent('session-manager-1'), reference: refText(50) })
  const report = manager.report
  assert.equal(report.assignedKey, key(50)); assert.equal(report.executable, false); assert.equal(report.summaryExecutionIgnored, true)
  assert.equal(report.complete, false, 'A result plus running B cannot pass the whole summary')
  assert.equal(report.counts.resultReady, 1); assert.equal(report.counts.running, 1)
  const a = report.children.find(c => c.key === key(51))
  assert.equal(a.state, 'result-ready'); assert.equal(a.result.summary, 'A 已完成，接口可用并附测试'); assert.equal(a.result.sessionId, 'session-exec-51'); assert.equal(a.result.commit, 'aaa111')
  assert.equal(report.children.find(c => c.key === key(52)).state, 'running')
  assert.equal(report.children.find(c => c.key === key(53)).state, 'dispatchable')
  // Owner may read too; a stranger or an unrelated executor cannot.
  const ownerView = await executeManagerSummaryResults({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50) })
  assert.equal(ownerView.report.children.length, 3)
  await assert.rejects(() => executeManagerSummaryResults({ ...f.deps, agent: agent('session-stranger'), reference: refText(50) }), error => error.code === 'ARRANGEMENT_VIEW_FORBIDDEN')
  await assert.rejects(() => executeManagerSummaryResults({ ...f.deps, agent: agent('session-exec-51'), reference: refText(50) }), error => error.code === 'ARRANGEMENT_VIEW_FORBIDDEN')
})

test('executor advice requires the current non-subagent executor registered in the arrangement space, never a historical session', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  const current = { id: 'exec-51', repoKey: REPO, number: 51, spaceId: f.space.id, sessionId: 'session-new-exec', sessions: [{ sessionId: 'session-old-exec' }, { id: 'session-old-exec' }], status: 'running', seats: [{ status: 'held' }], deliveries: [{ id: 'd51', status: 'accepted', endSeq: null, endKind: null }] }
  f.executions.set(key(51), current)
  const ledger = path.join(f.stateDir, 'owner-arrangements.json')
  const before = fs.readFileSync(ledger, 'utf8')
  const suggest = (session, overrides = {}) => executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: session, reference: refText(51), kind: 'defer', note: '按现场调整', ...overrides })
  await assert.rejects(() => suggest(agent('session-old-exec')), error => error.code === 'EXECUTOR_SESSION_REQUIRED', 'historical session must not advise')
  const subagent = { ...agent('session-new-exec'), session: { id: 'session-new-exec', header: { id: 'session-new-exec', cwd: '/repo/service-alpha', origin: 'subagent' } } }
  await assert.rejects(() => suggest(subagent), error => error.code === 'EXECUTOR_SESSION_REQUIRED', 'subagent must not advise as executor')
  f.executions.set(key(51), { ...current, spaceId: 'space-other' })
  await assert.rejects(() => suggest(agent('session-new-exec')), error => error.code === 'EXECUTOR_SESSION_REQUIRED', 'execution from another space must not authorize this arrangement')
  const missingSpace = { ...current }; delete missingSpace.spaceId
  f.executions.set(key(51), missingSpace)
  await assert.rejects(() => suggest(agent('session-new-exec')), error => error.code === 'EXECUTOR_SESSION_REQUIRED', 'missing execution space is not trusted')
  assert.equal(fs.readFileSync(ledger, 'utf8'), before, 'rejected advice attempts leave the durable ledger byte-for-byte unchanged')
  assert.equal(f.arrangementStore.getByRoot(key(50)).advice.length, 0)
  f.executions.set(key(51), current)
  const valid = await suggest(agent('session-new-exec'))
  assert.equal(valid.status, 'pending')
  assert.equal(f.arrangementStore.getByRoot(key(50)).advice.length, 1)
})

test('malformed executor after payloads are rejected before any durable write', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  f.executions.set(key(51), { id: 'exec-51', repoKey: REPO, number: 51, spaceId: f.space.id, sessionId: 'session-exec-51', status: 'running', seats: [{ status: 'held' }], deliveries: [{ id: 'd51', status: 'accepted', endSeq: null, endKind: null }] })
  const ledger = path.join(f.stateDir, 'owner-arrangements.json')
  const before = fs.readFileSync(ledger, 'utf8')
  for (const payload of [{}, { after: [] }, { after: ['bad ref'] }, { after: [key(50)] }, { after: [key(51)] }]) {
    await assert.rejects(() => executeExecutorSuggestAdjustment({ ...f.deps, listSpaces: () => f.hiveStore.listSpaces(), agent: agent('session-exec-51'), reference: refText(51), kind: 'after', payload, note: '无效顺序建议' }), error => ['ADVICE_PAYLOAD_INVALID', 'ARRANGEMENT_AFTER_UNEXECUTABLE', 'ARRANGEMENT_AFTER_CYCLE'].includes(error.code), JSON.stringify(payload))
  }
  assert.equal(fs.readFileSync(ledger, 'utf8'), before)
  assert.equal(f.arrangementStore.getByRoot(key(50)).advice.length, 0)
})

test('creating an arrangement accepts shorthand and GitHub URL after references, while invalid targets write nothing', async t => {
  const f = await fixture(t)
  const ledger = path.join(f.stateDir, 'owner-arrangements.json')
  const before = fs.readFileSync(ledger, 'utf8')
  const invalidTickets = [
    { reference: refText(51), after: [refText(50)] },
    [{ reference: refText(51), excluded: true }, { reference: refText(52), after: [refText(51)] }],
    [{ reference: refText(51), cancelled: true }, { reference: refText(52), after: [refText(51)] }],
    { reference: refText(51), after: [refText(51)] },
    { reference: refText(51), after: ['https://github.com/acme-org/service-alpha/issues/52'] }, { reference: refText(52), after: [refText(51)] },
    { reference: refText(51), after: ['not a ticket'] },
  ]
  for (const invalid of invalidTickets) {
    await assert.rejects(() => executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: Array.isArray(invalid) ? invalid : [invalid] }), error => ['ARRANGEMENT_AFTER_UNEXECUTABLE', 'ARRANGEMENT_AFTER_CYCLE', 'ARRANGEMENT_AFTER_UNKNOWN', 'ARRANGEMENT_TICKET_INVALID', 'ADVICE_PAYLOAD_INVALID'].includes(error.code))
    assert.equal(fs.readFileSync(ledger, 'utf8'), before, 'rejected creation leaves the arrangement ledger unchanged')
    assert.equal(f.arrangementStore.getByRoot(key(50)), null)
  }
  const created = await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [
    { reference: refText(51) },
    { reference: refText(52), after: ['acme-org/service-alpha#51'] },
    { reference: refText(53), after: ['https://github.com/acme-org/service-alpha/issues/52'] },
  ] })
  assert.equal(created.created, true)
  const byKey = Object.fromEntries(created.arrangement.tickets.map(ticket => [ticket.key, ticket]))
  assert.deepEqual(byKey[key(52)].after, [key(51)])
  assert.deepEqual(byKey[key(53)].after, [key(52)])
})

test('owner advice review rejects an arrangement belonging to another space without writing it', async t => {
  const f = await fixture(t)
  let foreign = createOwnerArrangement({ spaceId: 'space-other', repoKey: REPO, rootKey: key(60), rootTitle: '其他空间汇总', ownerId: 'owner-b', ownerSessionId: 'session-other-owner', managerSessionId: 'session-other-manager', tickets: [{ key: key(61), title: '其他空间子单', role: 'child' }] })
  foreign = recordExecutorAdvice({ arrangement: foreign, ticketKey: key(61), authorSessionId: 'session-other-exec', kind: 'defer', note: '其他空间的建议' })
  f.arrangementStore.put(foreign)
  const before = structuredClone(f.arrangementStore.getByRoot(key(60)))
  await assert.rejects(() => executeOwnerReviewAdvice({ ...f.deps, agent: agent('session-owner-1'), reference: refText(60), adviceId: foreign.advice[0].id, decision: 'accept', note: '跨空间越权' }), error => error.code === 'SPACE_ACCESS_DENIED')
  assert.deepEqual(f.arrangementStore.getByRoot(key(60)), before)
  assert.equal(f.arrangementStore.getByRoot(key(60)).advice[0].status, 'pending')
})

test('manager summary authorizes the current authority and workspace membership even when the business summary record has no mainSessionId', async t => {
  const f = await fixture(t)
  await executeOwnerArrange({ ...f.deps, agent: agent('session-owner-1'), reference: refText(50), tickets: [{ reference: refText(51) }, { reference: refText(52) }, { reference: refText(53) }] })
  const direct = f.intakeStore.getTakeover(f.rootRef)
  assert.equal(direct.mainSessionId, 'session-manager-1')
  const multiRepoIntake = {
    ...f.intakeStore,
    getTakeover: ref => {
      const record = f.intakeStore.getTakeover(ref)
      if (record && record.repoKey === f.rootRef.repoKey && record.number === f.rootRef.number) return { ...record, mainSessionId: null }
      return record
    },
  }
  const manager = await executeManagerSummaryResults({ ...f.deps, intakeStore: multiRepoIntake, agent: agent('session-manager-1'), reference: refText(50) })
  assert.equal(manager.found, true)
  assert.equal(manager.report.noWrite, undefined)
  const ledger = fs.readFileSync(path.join(f.stateDir, 'owner-arrangements.json'), 'utf8')
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'intakes.json'), 'utf8').includes('"mainSessionId": null'), false)
  assert.ok(ledger.length > 0)
  // Losing workspace membership removes read authority even if the old session id was recorded.
  const restrictedRegistry = {
    get: id => id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/service-alpha', sessionIds: ['session-owner-1', 'session-owner-1'] } : undefined,
    list: () => [],
  }
  await assert.rejects(() => executeManagerSummaryResults({ ...f.deps, workspaceRegistry: restrictedRegistry, agent: agent('session-manager-1'), reference: refText(50) }), error => error.code === 'ARRANGEMENT_VIEW_FORBIDDEN')
  // A forged stored managerSessionId cannot make an ordinary workspace session into the manager.
  const forgedStore = { getByRoot: rootKey => { const found = f.arrangementStore.getByRoot(rootKey); return found ? { ...found, managerSessionId: 'session-stranger' } : null } }
  await assert.rejects(() => executeManagerSummaryResults({ ...f.deps, arrangementStore: forgedStore, agent: agent('session-stranger'), reference: refText(50) }), error => error.code === 'ARRANGEMENT_VIEW_FORBIDDEN')
  // Only the current recorded manager authority passes; an older/first historical main row does not.
  f.hiveStore.setManagerSession({ spaceId: f.space.id, sessionId: 'session-manager-1' })
  const staleFirst = {
    ...f.intakeStore,
    listTakeovers: () => [{ ...f.intakeStore.getTakeover(f.rootRef), mainSessionId: 'session-stranger' }, ...f.intakeStore.listTakeovers()],
  }
  await assert.rejects(() => executeManagerSummaryResults({ ...f.deps, intakeStore: staleFirst, agent: agent('session-stranger'), reference: refText(50) }), error => error.code === 'ARRANGEMENT_VIEW_FORBIDDEN', 'stored historical takeover main rows must not outrank registered space manager')
})
