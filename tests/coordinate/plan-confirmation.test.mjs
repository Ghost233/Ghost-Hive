import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizePlanAcceptance, evaluatePlanConfirmation, renderPlanConfirmation, renderHandoffAcceptance } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

const repo = name => `github.com/acme-org/${name}`
const key = (name, n) => `${repo(name)}#${n}`
const main = 'session-coordinator'
const participants = [
  { repoKey: repo('alpha'), owner: { id: 'owner-alpha', displayName: '甲' }, issueKeys: [key('alpha', 1), key('alpha', 2)] },
  { repoKey: repo('beta'), owner: { id: 'owner-beta', displayName: '乙' }, issueKeys: [key('beta', 3)] },
  { repoKey: repo('gamma'), owner: { id: 'owner-gamma', displayName: '丙' }, issueKeys: [key('gamma', 4)] },
  { repoKey: repo('delta'), owner: { id: 'owner-delta', displayName: '丁' }, issueKeys: [key('delta', 5)] },
]
const item = (name, n, dependencies = []) => ({ key: key(name, n), repoKey: repo(name), ownerId: participants.find(p => p.repoKey === repo(name)).owner.id, included: true, executableScope: 'ready', dependencies, externalDependencies: [], dependenciesMissing: [] })
const plan = (overrides = {}) => ({
  planId: 'plan-batch-145', spaceId: 'space-145',
  authorization: { mode: 'registered-start' },
  dispatch: { started: true, state: 'ready' },
  participants,
  items: [
    item('alpha', 1),
    item('alpha', 2, [key('alpha', 1)]),
    item('beta', 3),
    item('gamma', 4, [key('alpha', 2)]),
    item('delta', 5),
  ],
  ...overrides,
})
const repoName = name => name.includes('/') ? name : repo(name)
const participantOf = name => participants.find(x => x.repoKey === repoName(name))
const consultId = (p, name) => `plan:${p.planId}:${repoName(name)}`
const delivered = (p, name) => ({ consultId: consultId(p, name), ownerId: participantOf(name).owner.id, ownerSessionId: `owner-session-${repoName(name)}`, delivered: true })
const reply = (p, name, planReceipt) => ({ replyId: `reply:${consultId(p, name)}`, consultId: consultId(p, name), fromSessionId: `owner-session-${repoName(name)}`, toSessionId: main, routed: true, ...(planReceipt ? { planReceipt } : {}) })
const receipt = (p, name, results) => ({ consultId: consultId(p, name), repoKey: repoName(name), ownerId: participantOf(name).owner.id, ownerSessionId: `owner-session-${repoName(name)}`, issueKeys: participantOf(name).issueKeys, items: participantOf(name).issueKeys.map(k => ({ issueKey: k, ownerId: participantOf(name).owner.id, result: results[k.split('#')[1]], splitSummary: '逐单安排' })) })
const ledger = (p, entries) => ({
  consults: participants.filter(x => entries[x.repoKey] !== undefined).map(x => delivered(p, x.repoKey)),
  replies: participants.filter(x => entries[x.repoKey] !== undefined).map(x => entries[x.repoKey] === 'ordinary' ? reply(p, x.repoKey) : entries[x.repoKey] === 'pending' ? null : reply(p, x.repoKey, receipt(p, x.repoKey, entries[x.repoKey])).filter(Boolean)),
})

test('#145 confirmation: delivery or ordinary reply is not confirmation and dispatches nothing', () => {
  const p = plan()
  const status = { consults: participants.map(x => delivered(p, x.repoKey)), replies: [{ ...reply(p, 'alpha') }, { ...reply(p, 'beta', { not: 'receipt' }) }] }
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main })
  const gate = summary.confirmation
  assert.equal(gate.authorized, true)
  assert.equal(gate.dispatched, false)
  assert.deepEqual(gate.dispatchableIssueKeys, [])
  assert.ok(gate.items.every(x => x.state !== 'confirmed' && x.state !== 'dispatchable'))
})

test('#145 confirmation: formal receipt after an ordinary reply confirms only stated tickets without another start request', () => {
  const p = plan()
  const status = { consults: participants.map(x => delivered(p, x.repoKey)), replies: [{ ...reply(p, 'alpha') }, reply(p, 'beta', receipt(p, 'beta', { 3: 'accepted' }))] }
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main })
  const gate = summary.confirmation
  assert.equal(gate.authorized, true)
  assert.equal(gate.dispatched, false)
  assert.ok(gate.dispatchableIssueKeys.includes(key('beta', 3)))
  assert.deepEqual(gate.items.find(x => x.issueKey === key('alpha', 1)).state, 'awaiting-confirmation')
  assert.ok(gate.waitingIssueKeys.includes(key('alpha', 1)))
  assert.match(renderPlanConfirmation(gate), /不重复索取开工授权|不派发/)
  const text = renderHandoffAcceptance(summary)
  assert.match(text, /确认门/)
})

test('#145 confirmation: partial acceptance continues confirmed tickets while deferred and true dependents wait', () => {
  const p = plan()
  const status = {
    consults: participants.map(x => delivered(p, x.repoKey)),
    replies: [
      reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'deferred' })),
      reply(p, 'beta', receipt(p, 'beta', { 3: 'accepted' })),
    ],
  }
  const gate = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main }).confirmation
  assert.equal(gate.items.find(x => x.issueKey === key('alpha', 1)).state, 'confirmed')
  assert.equal(gate.items.find(x => x.issueKey === key('alpha', 2)).state, 'deferred')
  assert.equal(gate.items.find(x => x.issueKey === key('gamma', 4)).state, 'awaiting-dependency')
  assert.deepEqual(gate.items.find(x => x.issueKey === key('gamma', 4)).waitingFor, [key('alpha', 2)])
  assert.deepEqual(gate.dispatchableIssueKeys.sort(), [key('alpha', 1), key('beta', 3)].sort())
  assert.ok(gate.waitingIssueKeys.includes(key('gamma', 4)))
})

test('#145 confirmation: an unavailable owner holds only that repository while unrelated confirmed and dependency-ready tickets continue', () => {
  const p = plan()
  const status = {
    consults: participants.map(x => delivered(p, x.repoKey)),
    replies: [
      reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'accepted' })),
      reply(p, 'beta', receipt(p, 'beta', { 3: 'accepted' })),
      reply(p, 'delta', receipt(p, 'delta', { 5: 'accepted' })),
    ],
  }
  // gamma's owner has accepted nothing and its delivery was cleared; alpha 2 -> gamma 4 is a real dependency chain.
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main })
  assert.deepEqual(summary.confirmation.dispatchableIssueKeys.sort(), [key('alpha', 1), key('alpha', 2), key('beta', 3), key('delta', 5)].sort())
  const unavailable = evaluatePlanConfirmation({ plan: p, acceptance: summary, unavailableOwners: ['owner-gamma'] })
  assert.equal(unavailable.items.find(x => x.issueKey === key('gamma', 4)).state, 'owner-unavailable')
  assert.deepEqual(unavailable.dispatchableIssueKeys.sort(), [key('alpha', 1), key('alpha', 2), key('beta', 3), key('delta', 5)].sort())
})

test('#145 confirmation: unavailable owner does not block unrelated confirmed batch, and dependent only waits for real dependency', () => {
  const p = plan({
    participants: participants.slice(0, 1),
    items: [item('alpha', 1), item('alpha', 2, [key('alpha', 1)])],
  })
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: { consults: [delivered(p, 'alpha')], replies: [reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'accepted' }))] }, mainSessionId: main, unavailableOwners: ['some-other-repo'] })
  assert.deepEqual(summary.confirmation.dispatchableIssueKeys.sort(), [key('alpha', 1), key('alpha', 2)].sort())
  const stillReady = evaluatePlanConfirmation({ plan: p, acceptance: summary, unavailableOwners: ['owner-gamma'] })
  assert.equal(stillReady.items.find(x => x.issueKey === key('alpha', 1)).reason, null)
  assert.equal(stillReady.dispatched, false)
})

test('#145 confirmation: without start authorization confirmed tickets wait without dispatching, and missing start is never solicited again', () => {
  const p = plan({ dispatch: { started: false, state: 'read-only-discussion' }, authorization: { mode: 'none' } })
  const status = { consults: participants.map(x => delivered(p, x.repoKey)), replies: [reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'accepted' }))] }
  const gate = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main }).confirmation
  assert.equal(gate.authorized, false)
  assert.equal(gate.dispatched, false)
  assert.deepEqual(gate.dispatchableIssueKeys, [])
  assert.equal(gate.items.find(x => x.issueKey === key('alpha', 1)).state, 'awaiting-authorization')
  assert.equal(gate.authorizedAfterConfirmation, false)
  assert.equal(gate.requestsStartAuthorization, false)
})

test('#145 confirmation: stale receipt from an older owner session or ordinary answer after acceptance is not reused', () => {
  const p = plan()
  const good = reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'accepted' }))
  good.fromSessionId = 'stale-owner-session'
  const status = { consults: participants.map(x => delivered(p, x.repoKey)), replies: [good, reply(p, 'beta')] }
  const gate = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main }).confirmation
  assert.equal(gate.items.find(x => x.issueKey === key('alpha', 1)).state, 'awaiting-verification')
  assert.equal(gate.items.find(x => x.issueKey === key('beta', 3)).state, 'awaiting-confirmation')
  assert.deepEqual(gate.dispatchableIssueKeys, [])
})

test('#145 confirmation: verified formal acceptance survives a later ordinary reply and a forged source; history keeps each reply', () => {
  const p = plan({ participants: participants.slice(0, 1), items: [item('alpha', 1), item('alpha', 2)] })
  const cid = consultId(p, 'alpha')
  const formal = reply(p, 'alpha', receipt(p, 'alpha', { 1: 'accepted', 2: 'accepted' }))
  const ordinary = { ...reply(p, 'alpha'), replyId: 'reply:' + cid + ':event:7:0', ownerEventSeq: 7, answer: '已收到，安排保持不变。' }
  const forged = { ...reply(p, 'alpha', receipt(p, 'alpha', { 1: 'returned', 2: 'returned' })), replyId: 'reply:' + cid + ':event:8:0', ownerEventSeq: 8, fromSessionId: 'stale-owner-session' }
  const status = { consults: [delivered(p, 'alpha')], replies: [formal, ordinary, forged] }
  const summary = summarizePlanAcceptance({ plan: p, consultStatus: status, mainSessionId: main })
  assert.equal(summary.complete, true)
  assert.deepEqual(summary.confirmation.dispatchableIssueKeys, [key('alpha', 1), key('alpha', 2)].sort())
  assert.equal(summary.repos[0].replyHistory.length, 3)
  assert.deepEqual(summary.repos[0].replyHistory.map(entry => [entry.kind, entry.ok]), [['formal', true], ['ordinary', true], ['source-mismatch', false]])
  assert.deepEqual(summary.repos[0].items.map(entry => [entry.issueKey, entry.result]), [[key('alpha', 1), 'accepted'], [key('alpha', 2), 'accepted']])
})
