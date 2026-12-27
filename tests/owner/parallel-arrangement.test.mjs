import test from 'node:test'
import assert from 'node:assert/strict'
import { createOwnerArrangement, updateOwnerArrangement, evaluateOwnerArrangement, arrangementHoldOfEntry, recordExecutorAdvice, applyExecutorAdvice, countOpenRework, buildOwnerSummaryReport } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'

const REPO = 'github.com/acme-org/service-alpha'
const key = n => `${REPO}#${n}`
const command = { sessionId: 'owner-1' }
function plansOf(states = {}) {
  const planItems = Object.entries(states).map(([n, spec]) => ({
    key: key(n), repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: Number(n), title: spec.title ?? `任务 ${n}`,
    included: true, cancelled: false, summary: spec.summary === true, role: spec.summary ? 'summary' : 'child',
    dependencies: spec.dependencies ?? [], dependenciesMissing: spec.dependenciesMissing ?? [],
    dependencyDetails: (spec.dependencies ?? []).map(dep => ({ key: dep, status: (spec.statuses ?? {})[dep] ?? 'waiting', reason: (spec.reasons ?? {})[dep] ?? '前置未满足' })),
    dependencyBlockers: [], executableScope: spec.summary ? 'summary' : (spec.blocked ? 'takeover-blocked' : 'ready'),
    readiness: { readyToStart: spec.blocked !== true, blockers: spec.blocked ? ['开工条件未满足'] : [] },
    queue: { manualPriority: spec.priority ?? 0, ready: spec.summary !== true && spec.blocked !== true, readyAt: '2026-12-25T00:00:00.000Z' },
  }))
  // Root 10 is the manager-assigned work order.
  return { plan: { version: 1, items: planItems } }
}
function intake(record) {
  return { getTakeover: () => record, listTakeovers: () => [record] }
}
function resultExecution(id, overrides = {}) {
  return { id, sessionId: `exec-${id}`, status: 'settled', worktreePath: `/tmp/wt-${id}`,
    seats: [{ status: 'released', deliveryId: `delivery-${id}` }],
    deliveries: [{ id: `delivery-${id}`, status: 'observed', endKind: 'completed', endSeq: 9, superseded: false, delivery: { summary: `结果 ${id}` }, ...overrides }] }
}
function executionStore(records = {}) { return { getByIssue: (first, second) => records[typeof second === 'number' ? second : first] ?? null, list: () => Object.values(records) } }
function make(children, policy = {}) {
  const root = { key: key(10), title: '主管分配原单', role: 'summary', summary: true, executable: false }
  return createOwnerArrangement({ spaceId: 'space-a', repoKey: REPO, rootKey: key(10), rootTitle: root.title, ownerId: 'owner-a', ownerSessionId: 'owner-1', managerSessionId: 'manager-1', tickets: [root, ...children], policy, now: '2026-12-25T00:00:00.000Z' })
}
const child = (n, extra = {}) => ({ key: key(n), title: `子任务 ${n}`, role: 'child', ...extra })

test('independent children are dispatchable in parallel while only the ticket with an unmet real prerequisite waits', () => {
  const record = plansOf({ 10: { summary: true }, 11: { title: 'A', priority: 5 }, 12: { title: 'B' }, 13: { title: 'C', dependencies: [key(11)], statuses: { [key(11)]: 'waiting' }, reasons: { [key(11)]: '接口未发布' } } })
  const arrangement = make([child(11), child(12), child(13, { prerequisites: [key(11)], prerequisiteDetails: [{ key: key(11), status: 'waiting' }] })])
  const out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore() })
  const byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(10)].state, 'summary-rollup-only')
  assert.equal(byKey[key(10)].allowed, false)
  assert.equal(byKey[key(11)].state, 'dispatchable')
  assert.equal(byKey[key(12)].state, 'dispatchable')
  assert.equal(byKey[key(13)].state, 'waiting-prerequisite')
  assert.equal(byKey[key(13)].allowed, false)
  assert.match(byKey[key(13)].reason, /接口未发布/)
  assert.deepEqual(out.dispatchable.sort(), [key(11), key(12)].sort())
  // A released satisfied status changes only C; A and B stay dispatchable in the same plan.
  const ready = plansOf({ 10: { summary: true }, 11: { title: 'A' }, 12: { title: 'B' }, 13: { title: 'C', dependencies: [key(11)], statuses: { [key(11)]: 'ready' } } })
  const next = evaluateOwnerArrangement({ arrangement, intakeStore: intake(ready), executionStore: executionStore() })
  assert.deepEqual(next.dispatchable.sort(), [key(11), key(12), key(13)].sort())
})

test('a complete usable upstream result advances only its owner-sequenced successors and never repeats delivery', () => {
  const record = plansOf({ 10: { summary: true }, 11: { title: 'A' }, 12: { title: 'B' }, 13: { title: 'C' }, 14: { title: 'D' } })
  const arrangement = make([child(11), child(12, { after: [key(11)] }), child(13), child(14, { after: [key(12)] })])
  // Accepted/running evidence is not a finished result.
  let out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: { id: 'e11', sessionId: 's11', seats: [{ status: 'held', deliveryId: 'd11' }], deliveries: [{ id: 'd11', status: 'accepted', endSeq: null, endKind: null }] } }) })
  let byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(11)].state, 'running')
  assert.equal(byKey[key(12)].state, 'waiting-prerequisite')
  assert.equal(byKey[key(13)].state, 'dispatchable')
  assert.equal(byKey[key(14)].state, 'waiting-prerequisite')
  // An aborted round does not satisfy a prerequisite.
  out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: resultExecution('e11', { endKind: 'interrupted' }) }) })
  byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(12)].state, 'waiting-prerequisite')
  // A successfully ended result unlocks B immediately, while D still waits for B and C remains independent.
  out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: resultExecution('e11') }) })
  byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(11)].state, 'result-ready')
  assert.equal(byKey[key(11)].allowed, false, 'a finished ticket must not be dispatched again')
  assert.equal(byKey[key(12)].state, 'dispatchable')
  assert.equal(byKey[key(13)].state, 'dispatchable')
  assert.equal(byKey[key(14)].state, 'waiting-prerequisite')
  // After B's result exists, D automatically becomes dispatchable with no new owner call.
  out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: resultExecution('e11'), 12: resultExecution('e12') }) })
  byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(14)].state, 'dispatchable')
  assert.equal(byKey[key(10)].state, 'summary-rollup-only')
})

test('scheduler admission returns only narrow holds for summary, owner sequencing, held and backlogged fresh tickets', () => {
  const record = plansOf({ 10: { summary: true }, 11: {}, 12: {}, 13: {}, 14: {} })
  const arrangement = make([child(11, { hold: true }), child(12), child(13, { after: [key(12)] }), child(14, { kind: 'rework' })], { reworkBacklogThreshold: 1 })
  const reworks = [{ status: 'pending-reopen', spaceId: 'space-a', repoKey: REPO }]
  const out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore(), reworkStore: { list: () => reworks } })
  const byKey = Object.fromEntries(out.tickets.map(t => [t.key, t]))
  assert.equal(byKey[key(11)].state, 'owner-held')
  assert.equal(byKey[key(12)].state, 'throttled-new')
  assert.equal(byKey[key(12)].code, 'REWORK_BACKLOG')
  assert.equal(byKey[key(13)].state, 'waiting-prerequisite')
  assert.equal(byKey[key(14)].state, 'dispatchable', 'an explicit rework ticket is not held behind fresh work')
  const block = k => arrangementHoldOfEntry(out, { key: k, repoKey: REPO, number: Number(k.split('#')[1]) }, null)
  assert.equal(block(key(10)).reason, 'summary-rollup-only')
  assert.equal(block(key(11)).reason, 'owner-held')
  assert.equal(block(key(12)).reason, 'rework-backlog')
  assert.equal(block(key(13)).reason, 'arrangement-prerequisite')
  assert.equal(block(key(14)), null)
  // A resume candidate that already started is never hidden behind the fresh-work throttle.
  assert.equal(block(key(12) === key(12) ? key(14) : ''), null)
  const started = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 12: resultExecution('e12', { status: 'observed', endKind: 'completed' }) }), reworkStore: { list: () => reworks } })
  assert.equal(arrangementHoldOfEntry(started, { key: key(12), repoKey: REPO, number: 12 }, resultExecution('e12')), null)
})

test('open rework accounts per repo, ignores terminal records, and releases fresh dispatch once below the threshold', () => {
  const records = [
    { status: 'pending-reopen', spaceId: 'space-a', repoKey: REPO },
    { status: 'repairing', spaceId: 'space-a', repoKey: REPO },
    { status: 'repaired', spaceId: 'space-a', repoKey: REPO },
    { status: 'delivered', spaceId: 'space-a', repoKey: REPO },
    { status: 'pending-reopen', spaceId: 'space-a', repoKey: 'github.com/acme-org/other' },
  ]
  assert.equal(countOpenRework(records, { spaceId: 'space-a', repoKey: REPO }), 2)
  const record = plansOf({ 10: { summary: true }, 11: {}, 12: {} })
  const arrangement = make([child(11), child(12)], { reworkBacklogThreshold: 2 })
  let out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore(), reworkStore: { list: () => records } })
  assert.equal(out.backlog.count, 2)
  assert.equal(out.backlog.throttled, true)
  assert.equal(out.dispatchable.length, 0)
  out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore(), reworkStore: { list: () => records.slice(1) } })
  assert.equal(out.backlog.count, 1)
  assert.equal(out.dispatchable.length, 2)
  // An explicit non-throttling policy keeps the owner's pre-arranged orders.
  const none = make([child(11), child(12)], { reworkBacklogThreshold: 2, throttleNewOnBacklog: false })
  assert.equal(evaluateOwnerArrangement({ arrangement: none, intakeStore: intake(record), executionStore: executionStore(), reworkStore: { list: () => records } }).dispatchable.length, 2)
})

test('executor advice stays advisory until the owner accepts it, and acceptance adjusts only the named ticket', () => {
  const record = plansOf({ 10: { summary: true }, 11: {}, 12: {}, 13: {} })
  const arrangement = make([child(11), child(12), child(13)])
  const defer = recordExecutorAdvice({ arrangement, ticketKey: key(11), authorSessionId: 'exec-11', kind: 'defer', note: '接口还需确认', now: '2026-12-25T01:00:00.000Z' })
  assert.equal(defer.advice.length, 1)
  assert.equal(defer.advice[0].status, 'pending')
  assert.equal(evaluateOwnerArrangement({ arrangement: defer.advice ? { ...defer } : arrangement, intakeStore: intake(record), executionStore: executionStore() }).tickets.find(t => t.key === key(11)).state, 'dispatchable', 'pending advice cannot change the schedule')
  const accepted = applyExecutorAdvice({ arrangement: defer, adviceId: defer.advice[0].id, decision: 'accept', actorSessionId: 'owner-1', note: '同意先缓派', now: '2026-12-25T02:00:00.000Z' })
  const acceptedEval = evaluateOwnerArrangement({ arrangement: accepted, intakeStore: intake(record), executionStore: executionStore() })
  assert.equal(acceptedEval.tickets.find(t => t.key === key(11)).state, 'owner-held')
  assert.equal(acceptedEval.tickets.find(t => t.key === key(12)).state, 'dispatchable')
  const priority = recordExecutorAdvice({ arrangement: accepted, ticketKey: key(12), authorSessionId: 'exec-12', kind: 'priority', payload: { priority: 9 } })
  const reordered = applyExecutorAdvice({ arrangement: priority, adviceId: priority.advice.at(-1).id, decision: 'accept', actorSessionId: 'owner-1' })
  assert.equal(reordered.tickets.find(t => t.key === key(12)).priority, 9)
  const fresh = recordExecutorAdvice({ arrangement, ticketKey: key(11), authorSessionId: 'exec-11', kind: 'defer', note: '请求缓派' })
  const rejected = applyExecutorAdvice({ arrangement: fresh, adviceId: fresh.advice[0].id, decision: 'reject', actorSessionId: 'owner-1', note: '保持先前安排' })
  assert.equal(rejected.tickets.find(t => t.key === key(11)).hold, false)
  assert.equal(rejected.advice[0].status, 'rejected')
  assert.throws(() => applyExecutorAdvice({ arrangement: reordered, adviceId: reordered.advice[0].id, decision: 'reject', actorSessionId: 'owner-1' }), /已处理/)
  const later = recordExecutorAdvice({ arrangement: rejected, ticketKey: key(13), authorSessionId: 'exec-13', kind: 'after', payload: { after: [key(12)] } })
  const adjusted = applyExecutorAdvice({ arrangement: later, adviceId: later.advice.at(-1).id, decision: 'accept', actorSessionId: 'owner-1' })
  const evalAdjusted = evaluateOwnerArrangement({ arrangement: adjusted, intakeStore: intake(record), executionStore: executionStore() })
  assert.equal(evalAdjusted.tickets.find(t => t.key === key(13)).state, 'waiting-prerequisite')
  assert.throws(() => applyExecutorAdvice({ arrangement: adjusted, adviceId: adjusted.advice.at(-1).id, decision: 'accept', actorSessionId: 'owner-1' }), /已处理|已决定/)
})

test('owner updates adjust priority, hold, sequence and policy without changing outer requirements or ticket ownership', () => {
  const arrangement = make([child(11), child(12)], { reworkBacklogThreshold: 2 })
  const updated = updateOwnerArrangement({ arrangement, actorSessionId: 'owner-1', adjustments: [{ reference: key(12), after: [key(11)], priority: 7 }, { reference: key(11), hold: true }], policy: { reworkBacklogThreshold: 3 }, now: '2026-12-25T03:00:00.000Z' })
  assert.equal(updated.revision, arrangement.revision + 1)
  const a = updated.tickets.find(t => t.key === key(11)), b = updated.tickets.find(t => t.key === key(12))
  assert.equal(a.hold, true)
  assert.equal(b.priority, 7)
  assert.deepEqual(b.after, [key(11)])
  assert.equal(updated.policy.reworkBacklogThreshold, 3)
  assert.equal(updated.tickets[0].role, 'summary')
  assert.throws(() => updateOwnerArrangement({ arrangement, actorSessionId: 'owner-1', adjustments: [{ reference: key(11), after: [key(12)] }, { reference: key(12), after: [key(11)] }] }), /循环/)
})

test('manager report exposes actual child results from the assigned summary, keeps summary non-executable, and never claims completion from partial results', () => {
  const record = plansOf({ 10: { summary: true }, 11: {}, 12: {}, 13: { dependencies: [key(11)], statuses: { [key(11)]: 'waiting' } } })
  const arrangement = make([child(11), child(12), child(13, { prerequisites: [key(11)] })])
  let report = buildOwnerSummaryReport({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: resultExecution('e11', { delivery: { summary: '完成了 A 的实现与验证', commit: 'abc123' } }), 10: resultExecution('e-root-gap') }) })
  assert.equal(report.assignedKey, key(10))
  assert.equal(report.executable, false)
  assert.equal(report.summaryExecutionIgnored, true, 'a stray execution on the summary is never displayed as a result or dispatched again')
  assert.equal(report.children.find(c => c.key === key(11)).state, 'result-ready')
  assert.equal(report.children.find(c => c.key === key(11)).result.summary, '完成了 A 的实现与验证')
  assert.equal(report.children.find(c => c.key === key(12)).state, 'dispatchable')
  assert.equal(report.children.find(c => c.key === key(13)).state, 'waiting-prerequisite')
  assert.equal(report.complete, false)
  assert.equal(report.counts.resultReady, 1)
  assert.equal(report.counts.pending, 2)
  // A later report picks up all three real results and then (and only then) reports complete.
  const all = { 11: resultExecution('e11'), 12: resultExecution('e12'), 13: resultExecution('e13') }
  const readyRecord = plansOf({ 10: { summary: true }, 11: {}, 12: {}, 13: { dependencies: [key(11)], statuses: { [key(11)]: 'ready' } } })
  report = buildOwnerSummaryReport({ arrangement, intakeStore: intake(readyRecord), executionStore: executionStore(all) })
  assert.equal(report.complete, true)
  assert.equal(report.counts.resultReady, 3)
  // Text is optional: native completion evidence alone is reported without fabricating a reply.
  assert.equal(report.children.find(c => c.key === key(12)).result.summary, '结果 e12')
})
test('a newly discovered child absent from the old arrangement is shown as a gap and blocks overall completion', () => {
  const record = plansOf({ 10: { summary: true }, 11: {}, 12: {}, 15: { title: '迟到的新子单' } })
  const arrangement = make([child(11), child(12)])
  const report = buildOwnerSummaryReport({ arrangement, intakeStore: intake(record), executionStore: executionStore({ 11: resultExecution('e11'), 12: resultExecution('e12') }) })
  assert.equal(report.complete, false)
  assert.equal(report.children.find(c => c.key === key(15)).state, 'unarranged')
  assert.equal(report.counts.unarranged, 1)
})

test('after references to the summary or other non-executable tickets are rejected on create/update/advice and acceptance', () => {
  const bareRoot = { key: key(10), title: '主管分配原单', role: 'summary', summary: true, executable: false }
  for (const [label, children] of [
    ['root', [child(11, { after: [key(10)] })]],
    ['summary child', [child(11, { role: 'summary', summary: true }), child(12, { after: [key(11)] })]],
    ['excluded child', [child(11, { included: false }), child(12, { after: [key(11)] })]],
    ['cancelled child', [child(11, { cancelled: true }), child(12, { after: [key(11)] })]],
  ]) {
    assert.throws(() => createOwnerArrangement({ spaceId: 'space-a', repoKey: REPO, rootKey: key(10), rootTitle: '主管分配原单', managerSessionId: 'manager-1', tickets: [bareRoot, ...children] }), error => error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE', label)
  }
  const arrangement = make([child(11), child(12, { after: [key(11)] }), child(13)])
  const before = structuredClone(arrangement)
  assert.throws(() => updateOwnerArrangement({ arrangement, actorSessionId: 'owner-1', adjustments: [{ reference: key(12), after: [key(10)] }] }), error => error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE')
  assert.throws(() => updateOwnerArrangement({ arrangement, actorSessionId: 'owner-1', adjustments: [{ reference: key(11), included: false }] }), error => error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE')
  assert.throws(() => updateOwnerArrangement({ arrangement, actorSessionId: 'owner-1', adjustments: [{ reference: key(11), cancelled: true }] }), error => error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE')
  assert.deepEqual(arrangement, before, 'failed updates never mutate the stored arrangement')
  for (const invalid of [{}, { after: [] }, { after: ['not a ticket'] }, { after: [key(10)] }, { after: [key(12)] }, { after: [key(11), key(11)] }]) {
    assert.throws(() => recordExecutorAdvice({ arrangement, ticketKey: key(12), authorSessionId: 'exec-12', kind: 'after', payload: invalid }), error => error.code === 'ADVICE_PAYLOAD_INVALID' || error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE' || error.code === 'ARRANGEMENT_AFTER_CYCLE', JSON.stringify(invalid))
  }
  assert.deepEqual(arrangement, before, 'rejected advice never mutates the arrangement')
  const cyclic = make([child(11), child(12, { after: [key(11)] }), child(13)])
  assert.throws(() => recordExecutorAdvice({ arrangement: cyclic, ticketKey: key(11), authorSessionId: 'exec-11', kind: 'after', payload: { after: [key(12)] } }), error => error.code === 'ARRANGEMENT_AFTER_CYCLE')
  const storedBad = structuredClone(cyclic)
  storedBad.advice.push({ id: 'advice-bad-root', ticketKey: key(13), authorSessionId: 'exec-13', kind: 'after', payload: { after: [key(10)] }, status: 'pending' }, { id: 'advice-bad-empty', ticketKey: key(13), authorSessionId: 'exec-13', kind: 'after', payload: { after: [] }, status: 'pending' })
  for (const id of ['advice-bad-root', 'advice-bad-empty']) {
    assert.throws(() => applyExecutorAdvice({ arrangement: storedBad, adviceId: id, decision: 'accept', actorSessionId: 'owner-1' }), error => error.code === 'ADVICE_PAYLOAD_INVALID' || error.code === 'ARRANGEMENT_AFTER_UNEXECUTABLE')
  }
})

test('creation normalizes shorthand and GitHub URL after references and rejects invalid references before returning an arrangement', () => {
  for (const after of ['acme-org/service-alpha#11', 'https://github.com/acme-org/service-alpha/issues/11']) {
    const arrangement = make([child(11), child(12, { after: [after] })])
    assert.deepEqual(arrangement.tickets.find(ticket => ticket.key === key(12)).after, [key(11)], after)
  }
  for (const invalid of [
    [child(11, { after: [key(11)] })],
    [child(11, { after: [key(12)] }), child(12, { after: [key(11)] })],
    [child(11, { after: ['not a ticket'] })],
    [child(11, { after: [''] })],
  ]) {
    assert.throws(() => createOwnerArrangement({ spaceId: 'space-a', repoKey: REPO, rootKey: key(10), tickets: [child(10, { role: 'summary', summary: true, executable: false }), ...invalid] }), error => ['ARRANGEMENT_AFTER_CYCLE', 'ARRANGEMENT_AFTER_UNKNOWN', 'ARRANGEMENT_AFTER_INVALID', 'ARRANGEMENT_TICKET_INVALID'].includes(error.code))
  }
})

test('admission hard-holds blocked and not-ready arrangement tickets and fails closed on unknown states', () => {
  const record = plansOf({ 10: { summary: true }, 12: { blocked: true } })
  const arrangement = make([child(11), child(12)])
  const out = evaluateOwnerArrangement({ arrangement, intakeStore: intake(record), executionStore: executionStore() })
  const blocked = out.tickets.find(t => t.key === key(11)), notReady = out.tickets.find(t => t.key === key(12))
  assert.equal(blocked.state, 'blocked')
  assert.equal(notReady.state, 'not-ready')
  assert.equal(arrangementHoldOfEntry(out, { key: key(11), repoKey: REPO, number: 11 }, null)?.reason, 'arrangement-blocked')
  assert.equal(arrangementHoldOfEntry(out, { key: key(12), repoKey: REPO, number: 12 }, null)?.reason, 'arrangement-not-ready')
  const unknown = { ...out, tickets: out.tickets.map(t => t.key === key(11) ? { ...t, state: 'unexpected-state', allowed: false } : t) }
  assert.equal(arrangementHoldOfEntry(unknown, { key: key(11), repoKey: REPO, number: 11 }, null)?.reason, 'arrangement-unverified', 'unknown states fail closed')
})
