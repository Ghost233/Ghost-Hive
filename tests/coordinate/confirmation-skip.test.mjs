import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { verifyStartSource } from '../../plugin/dsh-ghost-hive/lib/start/source.js'
import { analyzePlanInstruction, confirmationHoldOfRecord, summarizePlanAcceptance, renderPlanConfirmation } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

const MAIN = 'session-main'
const ALPHA = 'github.com/acme-org/service-alpha#1'
const ALPHA2 = 'github.com/acme-org/service-alpha#2'
const BETA = 'github.com/acme-org/service-beta#3'
const R_A = 'acme-org/service-alpha#1'
const R_A2 = 'acme-org/service-alpha#2'
const R_B = 'acme-org/service-beta#3'
const plan = (overrides = {}) => ({
  version: 1,
  planId: 'plan-skip-146', spaceId: 'space-146',
  handoff: { to: 'space-manager', ownerEnvelopes: [{ repoKey: 'github.com/acme-org/service-alpha', issueKeys: [ALPHA, ALPHA2] }, { repoKey: 'github.com/acme-org/service-beta', issueKeys: [BETA] }] },
  authorization: { mode: 'user-direct-instruction' },
  dispatch: { started: true, state: 'ready-for-dispatch' },
  participants: [
    { repoKey: 'github.com/acme-org/service-alpha', owner: { id: 'owner-alpha', displayName: '甲' }, issueKeys: [ALPHA, ALPHA2] },
    { repoKey: 'github.com/acme-org/service-beta', owner: { id: 'owner-beta', displayName: '乙' }, issueKeys: [BETA] },
  ],
  items: [
    { key: ALPHA, repoKey: 'github.com/acme-org/service-alpha', ownerId: 'owner-alpha', included: true, executableScope: 'ready', dependencies: [], externalDependencies: [], dependenciesMissing: [] },
    { key: ALPHA2, repoKey: 'github.com/acme-org/service-alpha', ownerId: 'owner-alpha', included: true, executableScope: 'ready', dependencies: [ALPHA], externalDependencies: [], dependenciesMissing: [] },
    { key: BETA, repoKey: 'github.com/acme-org/service-beta', ownerId: 'owner-beta', included: true, executableScope: 'ready', dependencies: [], externalDependencies: [], dependenciesMissing: [] },
  ],
  ...overrides,
})
const handoffOf = (p = plan()) => ({ planId: p.planId, spaceId: p.spaceId, mainSessionId: MAIN, issueKeys: p.items.map(i => i.key), plan: p })
const recordOf = (key, overrides = {}) => {
  const [repoKey, number] = [key.slice(0, key.indexOf('#')), Number(key.slice(key.indexOf('#') + 1))]
  const now = '2026-12-26T00:00:00.000Z'
  return {
    id: 'intake-' + number, spaceId: 'space-146', spaceName: '跳过确认空间', repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/')[2], repoName: repoKey.split('/')[2], number,
    title: '工单 ' + number, url: 'https://' + repoKey + '/issues/' + number, state: 'OPEN', issueState: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false,
    mainSessionId: MAIN, takeover: { state: 'taken-over', takenOverAt: now, sessionId: MAIN, model: null },
    startIntent: { requested: true, requestedAt: now, sessionId: MAIN, model: null },
    queue: { ready: true }, scope: { state: 'active' }, hold: { active: false }, activity: [], createdAt: now, updatedAt: now,
    ...overrides,
  }
}
const skipOf = (overrides = {}) => ({
  id: 'cskip-146', spaceId: 'space-146', issueKey: ALPHA, planId: 'plan-skip-146', mainSessionId: MAIN,
  source: { kind: 'native-user-turn', sessionId: MAIN, userSeq: 2, turnSeq: 1, turn: 1, text: '跳过 ' + ALPHA + ' 的负责人确认', registeredAt: '2026-12-26T00:00:00.000Z' },
  status: 'active', registeredAt: '2026-12-26T00:00:00.000Z', consumedAt: null, consumedDeliveryId: null, executionId: null, sessionId: null, worktreePath: null,
  ...overrides,
})
const emptyLedger = { consults: [], replies: [] }

test('#146 parser: only explicitly named, affirmative skip clauses are parsed; other tickets keep waiting', () => {
  const message = `制定迭代计划：${R_A} ${R_A2} ${R_B}，跳过 ${R_A} 的负责人确认，协商`
  const parsed = analyzePlanInstruction(message)
  assert.deepEqual(parsed.confirmationSkips.map(ref => ref.key), [ALPHA])
  assert.ok(parsed.references.some(ref => ref.key === ALPHA2) && parsed.references.some(ref => ref.key === BETA))
  assert.equal(parsed.handoffRequested, true)
  const onlySkip = analyzePlanInstruction(`跳过 ${R_A} 的负责人确认`)
  assert.deepEqual(onlySkip.confirmationSkips.map(ref => ref.key), [ALPHA], 'skip-only command explicitly names the ticket')
  assert.deepEqual(onlySkip.references.map(ref => ref.key), [ALPHA])
  const english = analyzePlanInstruction(`Skip confirmation for ${R_A}，跳过 ${R_B} 的确认`)
  assert.deepEqual(english.confirmationSkips.map(ref => ref.key).sort(), [ALPHA, BETA].sort())
  const mixed = analyzePlanInstruction(`跳过 ${R_A} 的负责人确认，${R_A2} 仍需负责人确认`)
  assert.deepEqual(mixed.confirmationSkips.map(ref => ref.key), [ALPHA], 'a clause about another ticket is never skipped')
})

test('#146 parser: negated, questioned, conditional, reported or unnamed skips never grant a skip or a reference', () => {
  for (const message of [
    `不要跳过 ${R_A} 的负责人确认`,
    `别跳过 ${R_A} 的负责人确认`,
    `无需跳过 ${R_A} 的负责人确认`,
    `跳过 ${R_A} 的负责人确认？`,
    `可以跳过 ${R_A} 的负责人确认吗`,
    `如果跳过 ${R_A} 的负责人确认就开工`,
    `他说跳过 ${R_A} 的负责人确认`,
    `跳过 #1 的负责人确认`,
    `跳过机构里所有单的负责人确认`,
  ]) {
    const parsed = analyzePlanInstruction(message)
    assert.deepEqual(parsed.confirmationSkips, [], 'must not skip: ' + message)
    assert.ok(!parsed.references.some(ref => ref.key === ALPHA), 'must not become an item authorization: ' + message)
  }
})

test('#146 ledger: skip registration records authorization source, ticket, plan and is idempotent per turn; a later turn supersedes it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-146-skip-'))
  try {
    const file = path.join(root, 'intakes.json')
    const store = openIntakeStore(file)
    const space = { id: 'space-146', name: '跳过确认空间' }
    const p = plan()
    const entries = [ALPHA, ALPHA2, BETA].map(key => ({
      ref: { key, repoKey: key.slice(0, key.indexOf('#')), number: Number(key.slice(key.indexOf('#') + 1)), owner: 'acme-org', repo: key.includes('alpha') ? 'service-alpha' : 'service-beta', host: 'github.com', url: 'https://' + key },
      issue: { number: Number(key.slice(key.indexOf('#') + 1)), title: '工单', url: 'https://' + key, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false },
    }))
    store.registerPlanHandoff({ space, plan: p, entries, sessionId: MAIN, model: null })
    const first = store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 2, turnSeq: 1, turn: 1, text: `跳过 ${R_A} 的负责人确认` })
    assert.equal(first.changed, true)
    assert.equal(first.record.status, 'active')
    assert.equal(first.record.issueKey, ALPHA)
    assert.equal(first.record.planId, p.planId)
    assert.deepEqual(first.record.source, { kind: 'native-user-turn', sessionId: MAIN, userSeq: 2, turnSeq: 1, turn: 1, text: `跳过 ${R_A} 的负责人确认`, registeredAt: first.record.source.registeredAt })
    assert.deepEqual(store.getActiveConfirmationSkip({ spaceId: space.id, issueKey: ALPHA }), first.record)
    assert.equal(store.getActiveConfirmationSkip({ spaceId: space.id, issueKey: BETA }), null, 'other tickets have no skip')
    const replay = store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 2, turnSeq: 1, turn: 1, text: `跳过 ${R_A} 的负责人确认` })
    assert.equal(replay.changed, false, 'same turn registration is idempotent')
    assert.equal(replay.record.id, first.record.id)
    const second = store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 9, turnSeq: 5, turn: 5, text: `再次跳过 ${R_A} 的确认` })
    assert.equal(second.changed, true)
    assert.notEqual(second.record.id, first.record.id)
    const persisted = openIntakeStore(file)
    const skips = persisted.listConfirmationSkips({ spaceId: space.id }).filter(item => item.issueKey === ALPHA)
    assert.deepEqual(skips.map(item => [item.status, item.source.userSeq]), [['superseded', 2], ['active', 9]])
    assert.equal(persisted.getActiveConfirmationSkip({ spaceId: space.id, issueKey: ALPHA }).id, second.record.id)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('#146 ledger: refuses unknown, closed, cancelled or held tickets with zero write; consumption binds execution session and worktree and is single-use', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-146-skip-refuse-'))
  try {
    const file = path.join(root, 'intakes.json')
    let store = openIntakeStore(file)
    const space = { id: 'space-146', name: '跳过确认空间' }
    const p = plan()
    const entries = [ALPHA, ALPHA2, BETA].map(key => ({
      ref: { key, repoKey: key.slice(0, key.indexOf('#')), number: Number(key.slice(key.indexOf('#') + 1)), owner: 'acme-org', repo: key.includes('alpha') ? 'service-alpha' : 'service-beta', host: 'github.com', url: 'https://' + key },
      issue: { number: Number(key.slice(key.indexOf('#') + 1)), title: '工单', url: 'https://' + key, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false },
    }))
    store.registerPlanHandoff({ space, plan: p, entries, sessionId: MAIN, model: null })
    const mutateIntakeOnDisk = (number, mutate) => {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      mutate(doc.intakes.find(item => item.spaceId === space.id && item.number === number))
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
      store = openIntakeStore(file)
    }
    assert.throws(() => store.registerConfirmationSkip({ spaceId: space.id, issueKey: 'github.com/acme-org/service-alpha#404', planId: p.planId, mainSessionId: MAIN, userSeq: 2 }), error => error.code === 'CONFIRMATION_SKIP_NOT_ALLOWED')
    assert.deepEqual(store.listConfirmationSkips({ spaceId: space.id }), [])
    mutateIntakeOnDisk(1, item => { item.hold = { active: true, code: 'user-hold', reason: '人工暂缓', at: '2026-12-26T00:00:00.000Z' } })
    assert.throws(() => store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 2 }), error => error.code === 'CONFIRMATION_SKIP_NOT_ALLOWED')
    mutateIntakeOnDisk(1, item => { delete item.hold })
    mutateIntakeOnDisk(1, item => { item.scope = { state: 'cancelled' } })
    assert.throws(() => store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 2 }), error => error.code === 'CONFIRMATION_SKIP_NOT_ALLOWED')
    mutateIntakeOnDisk(1, item => { item.scope = { state: 'active' } })
    mutateIntakeOnDisk(1, item => { item.issueState = 'CLOSED' })
    assert.throws(() => store.registerConfirmationSkip({ spaceId: space.id, issueKey: ALPHA, planId: p.planId, mainSessionId: MAIN, userSeq: 2 }), error => error.code === 'CONFIRMATION_SKIP_NOT_ALLOWED')
    assert.deepEqual(store.listConfirmationSkips({ spaceId: space.id }), [])
    const registered = store.registerConfirmationSkip({ spaceId: space.id, issueKey: BETA, planId: p.planId, mainSessionId: MAIN, userSeq: 2, turnSeq: 1, turn: 1, text: `跳过 ${BETA} 的确认` })
    const consumed = store.consumeConfirmationSkip({ spaceId: space.id, issueKey: BETA, skipId: registered.record.id, executionId: 'exec-1', sessionId: 'session-exec-1', worktreePath: '/tmp/wt-146', deliveryId: 'delivery-1' })
    assert.equal(consumed.changed, true)
    assert.deepEqual([consumed.record.status, consumed.record.executionId, consumed.record.sessionId, consumed.record.worktreePath, consumed.record.consumedDeliveryId], ['consumed', 'exec-1', 'session-exec-1', '/tmp/wt-146', 'delivery-1'])
    assert.equal(store.getActiveConfirmationSkip({ spaceId: space.id, issueKey: BETA }), null, 'a consumed skip is single-use')
    assert.equal(store.consumeConfirmationSkip({ spaceId: space.id, issueKey: BETA, skipId: registered.record.id, executionId: 'exec-2', sessionId: 's2', worktreePath: '/tmp/wt-2', deliveryId: 'delivery-2' }).changed, false)
    assert.equal(store.registerConfirmationSkip({ spaceId: space.id, issueKey: BETA, planId: p.planId, mainSessionId: MAIN, userSeq: 2 }).changed, false, 'replaying the same turn after consumption must not reactivate a consumed skip')
    const tampered = openIntakeStore(path.join(root, 'bad.json'))
    tampered.dispose?.()
    fs.writeFileSync(path.join(root, 'bad.json'), JSON.stringify({ version: 1, intakes: [], confirmationSkips: [{ id: 'x', status: 'weird' }] }))
    assert.throws(() => openIntakeStore(path.join(root, 'bad.json')), /invalid confirmation skip ledger/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('#146 confirmation gate: a skip only bypasses owner confirmation for its own named ticket, once, with authorization, dependencies and explicit owner receipts intact', () => {
  const p = plan()
  const handoff = handoffOf(p)
  const skip = skipOf()
  const alpha = recordOf(ALPHA)
  const allowed = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(allowed.applicable, true)
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.authorized, true)
  assert.equal(allowed.state, 'user-skipped')
  assert.equal(allowed.confirmationSkipped, true)
  assert.equal(allowed.skipId, skip.id)
  const others = confirmationHoldOfRecord({ record: recordOf(ALPHA2), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(others.allowed, false, 'skip for one ticket never covers another ticket')
  assert.equal(others.reason, 'plan-confirmation')
  const crossTicket = confirmationHoldOfRecord({ record: recordOf(BETA), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(crossTicket.allowed, false)
  const wrongPlan = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skipOf({ planId: 'plan-other' }) })
  assert.equal(wrongPlan.allowed, false)
  const consumed = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skipOf({ status: 'consumed' }) })
  assert.equal(consumed.allowed, false, 'consumed skip is never reused')
  const wrongSpace = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skipOf({ spaceId: 'space-other' }) })
  assert.equal(wrongSpace.allowed, false)
  const unauthorizedPlan = plan({ authorization: { mode: 'none' }, dispatch: { started: false, state: 'waiting-for-start' } })
  const unauthorized = confirmationHoldOfRecord({ record: alpha, handoff: handoffOf(unauthorizedPlan), consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(unauthorized.authorized, false, 'skip never grants start authorization')
  assert.equal(unauthorized.allowed, false)
  const returnedStatus = { consults: [], replies: [] }
  const returned = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: returnedStatus, mainSessionId: MAIN, confirmationSkip: skip })
  // Alpha has no formal receipt yet -> skip applies. Now a formal returned receipt must win over the skip.
  assert.equal(returned.allowed, true)
  const deliveredAlpha = { consultId: `plan:${p.planId}:github.com/acme-org/service-alpha`, ownerId: 'owner-alpha', ownerSessionId: 'owner-session-alpha', delivered: true }
  const returnedLedger = {
    consults: [deliveredAlpha],
    replies: [{ replyId: `reply:${deliveredAlpha.consultId}`, consultId: deliveredAlpha.consultId, fromSessionId: 'owner-session-alpha', toSessionId: MAIN, routed: true, planReceipt: { consultId: deliveredAlpha.consultId, repoKey: 'github.com/acme-org/service-alpha', ownerId: 'owner-alpha', ownerSessionId: 'owner-session-alpha', issueKeys: [ALPHA, ALPHA2], items: [{ issueKey: ALPHA, ownerId: 'owner-alpha', result: 'returned', splitSummary: '不接' }, { issueKey: ALPHA2, ownerId: 'owner-alpha', result: 'returned', splitSummary: '不接' }] } }],
  }
  const returnedHold = confirmationHoldOfRecord({ record: alpha, handoff, consultStatus: returnedLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(returnedHold.allowed, false, 'an explicit owner return is not skipped')
  assert.equal(returnedHold.state, 'returned')
  const deliveredLedgerPlaceholder = { consults: p.participants.map(part => ({ consultId: `plan:${p.planId}:${part.repoKey}`, ownerId: part.owner.id, ownerSessionId: 'owner-session-x', delivered: true })), replies: [] }
  const dependentSkip = confirmationHoldOfRecord({ record: recordOf(ALPHA2), handoff, consultStatus: deliveredLedgerPlaceholder, mainSessionId: MAIN, confirmationSkip: skipOf({ issueKey: ALPHA2 }) })
  assert.equal(dependentSkip.allowed, false, 'skip never bypasses an unmet real dependency')
  assert.equal(dependentSkip.state, 'awaiting-dependency')
  const closed = confirmationHoldOfRecord({ record: recordOf(ALPHA, { issueState: 'CLOSED' }), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(closed.allowed, false, 'a closed ticket is not dispatched through a skip')
  const cancellation = confirmationHoldOfRecord({ record: recordOf(ALPHA, { scope: { state: 'cancelled' } }), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(cancellation.allowed, false)
  const held = confirmationHoldOfRecord({ record: recordOf(ALPHA, { hold: { active: true, code: 'user-hold', reason: '人工暂缓', at: '2026-12-26T00:00:00.000Z' } }), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: skip })
  assert.equal(held.allowed, false, 'manual hold is never bypassed')
  const deliveredLedger = {
    consults: p.participants.map(part => ({ consultId: `plan:${p.planId}:${part.repoKey}`, ownerId: part.owner.id, ownerSessionId: 'owner-session-' + part.repoKey.split('-').pop(), delivered: true })),
    replies: [],
  }
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: deliveredLedger, mainSessionId: MAIN, confirmationSkips: [skip] })
  const gate = summary.confirmation
  assert.deepEqual(gate.dispatchableIssueKeys, [ALPHA], 'only the skipped, dependency-free, authorized ticket is dispatchable')
  assert.equal(gate.items.find(item => item.issueKey === ALPHA).state, 'user-skipped')
  assert.equal(gate.items.find(item => item.issueKey === ALPHA2).state, 'awaiting-confirmation')
  assert.equal(gate.items.find(item => item.issueKey === BETA).state, 'awaiting-confirmation')
  assert.match(renderPlanConfirmation(gate), /user-skipped/)
})
test('#146 parent and child isolation: naming only the parent never skips a child ticket confirmation, even when the child has no dependency on it', () => {
  const base = plan()
  const p = plan({ items: [base.items[0], { ...base.items[1], dependencies: [] }, base.items[2]] })
  const handoff = handoffOf(p)
  const parentSkip = skipOf({ issueKey: ALPHA })
  const childHold = confirmationHoldOfRecord({ record: recordOf(ALPHA2, { parentKey: ALPHA }), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: parentSkip })
  assert.equal(childHold.allowed, false)
  assert.notEqual(childHold.state, 'user-skipped')
  const parentHold = confirmationHoldOfRecord({ record: recordOf(ALPHA), handoff, consultStatus: emptyLedger, mainSessionId: MAIN, confirmationSkip: parentSkip })
  assert.equal(parentHold.allowed, true, 'control: the explicitly named parent itself does skip')
})

test('#146 skip-only text never acts as a native start source under four-tier verification, even though the exact same skip grants confirmation bypass', async () => {
  const record = recordOf(ALPHA, { startIntent: { requested: true, requestedAt: '2026-12-26T00:00:00.000Z', sessionId: MAIN, model: null, source: { userSeq: 2, turnSeq: 1, turn: 1 } } })
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `跳过 ${R_A} 的负责人确认` }] } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const verified = await verifyStartSource(record, { readEvents: async sessionId => sessionId === MAIN ? events : [] })
  assert.equal(verified.ok, false, 'skip confirmation alone is never a start authorization source')
  assert.equal(verified.reason, 'source-unverified')
  const startEvents = events.map(event => event.type === 'user/message'
    ? { ...event, data: { ...event.data, content: [{ type: 'text', text: `接管 ${R_A} 并开工` }] } }
    : event)
  const startVerified = await verifyStartSource(record, { readEvents: async () => startEvents })
  assert.equal(startVerified.ok, true, 'control: a real start instruction in the bound turn still verifies')
})
