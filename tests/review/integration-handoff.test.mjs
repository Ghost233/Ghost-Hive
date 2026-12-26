import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCoalesceService } from '../../plugin/dsh-ghost-hive/lib/coalesce/service.js'
import { createIntegrationHandoff } from '../../plugin/dsh-ghost-hive/lib/review/integration-handoff.js'
import { withoutExchangeDeliveries } from '../../plugin/dsh-ghost-hive/lib/exchange.js'

function setup(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-handoff-'))
  const calls = []
  const ctx = { sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } } }
  const coalesce = createCoalesceService({ ctx, stateDir, debounceMs: 60000, validateItem: item => handoff.valid(item) })
  t.after(() => { coalesce.dispose(); fs.rmSync(stateDir, { recursive: true, force: true }) })
  const repo = name => ({ remote: { host: 'github.com', owner: 'org', repo: name } })
  const space = { id: 'space', multiRepoMode: true, managerSessionId: 'manager', coordinationRepo: repo('home'), businessRepos: [repo('a'), repo('b')] }
  const base = { spaceId: space.id, mainSessionId: 'manager', takeover: { state: 'taken-over' }, issueState: 'OPEN' }
  const root = { ...base, role: 'root', coordinationOnly: true, repoKey: 'github.com/org/home', number: 100, startIntent: { requested: false } }
  const main = root.repoKey + '#100'
  const children = ['a', 'b'].map(name => ({ ...base, role: 'child', repoKey: 'github.com/org/' + name, number: 1, parentKey: main, startIntent: { requested: true } }))
  root.plan = { items: [{ role: 'root', key: main, repoKey: root.repoKey, number: root.number, included: true, summary: true, authorization: { startRequested: true, sessionId: 'manager', source: 'direct-takeover-user-turn', startSource: { userSeq: 5, turnSeq: 1, turn: 1 } } },
    ...children.map(c => ({ role: 'child', included: true, key: c.repoKey + '#1', repoKey: c.repoKey, number: 1 }))] }
  const jobs = children.map(c => ({ spaceId: space.id, id: 'execution-' + c.repoKey, issueKey: c.repoKey + '#1', status: 'settled', seats: [{ status: 'released' }] }))
  const reviews = jobs.map((job, i) => {
    const commit = (i ? 'b' : 'a').repeat(40)
    return { id: 'review-' + i, spaceId: space.id, issueKey: job.issueKey, executionId: job.id, status: 'passed', currentCandidate: { commit },
      rounds: [{ round: 1, verdict: 'pass', reviewerSessionId: 'reviewer-' + i, candidateCommit: commit }] }
  })
  const records = reviews.flatMap(r => [
    { issueKey: r.issueKey, spaceId: space.id, status: 'verified', node: 'execution', role: 'execution', version: { commit: r.currentCandidate.commit }, source: { binding: { executionId: r.executionId } } },
    { issueKey: r.issueKey, spaceId: space.id, status: 'verified', node: 'review', role: 'reviewer', createdBy: r.rounds[0].reviewerSessionId, source: { binding: { reviewId: r.id, candidateCommit: r.currentCandidate.commit, verdict: 'pass', round: 1 } } },
  ])
  const options = { coalesce, store: { getSpace: () => space }, intakeStore: { getTakeover: ref => [root, ...children].find(r => r.repoKey === ref.repoKey && r.number === ref.number) },
    executionStore: { getByIssue: repoKey => jobs.find(r => r.issueKey === repoKey + '#1') }, reviewStore: { getByExecution: id => reviews.find(r => r.executionId === id) },
    executionPrStore: { findByExecutionCandidate: () => null }, workRecordStore: { list: ({ issueKey }) => records.filter(r => r.issueKey === issueKey) },
    authorizeManager: () => true }
  const handoff = createIntegrationHandoff(options)
  const complete = () => handoff.afterVerified({ verified: true, record: records.at(-1) })
  return { stateDir, calls, complete, space, children, root, records, jobs, reviews, options, coalesce, handoff }
}

test('the last verified review hands the decision to the current manager once and confers no merge permission', async t => {
  const h = setup(t)
  h.records[1].status = 'deferred'
  await h.complete(); await h.coalesce.flush()
  assert.equal(h.calls.length, 0)
  h.records[1].status = 'verified'
  await Promise.all([h.complete(), h.complete()]); await h.coalesce.flush()
  await h.complete(); await h.coalesce.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].sessionId, 'manager')
  assert.equal(h.calls[0].mode, 'queue')
  assert.match(h.calls[0].content[0].text, /org\/home#100/)
  assert.match(h.calls[0].content[0].text, /不授予.*合入/)
})

test('only the intact queued handoff with a delivered ledger receipt is an internal message', async t => {
  const h = setup(t)
  await h.complete()
  await h.coalesce.flush()
  const ledger = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'coalesce.json'), 'utf8'))
  const { requestId, sessionId, content } = h.calls[0]
  const data = { id: 'message', role: 'user', source: { kind: 'user', rpcId: requestId }, content }
  const queued = { sessionId, seq: 1, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } }
  const delivered = { sessionId, seq: 2, type: 'user/message', data }
  const external = () => withoutExchangeDeliveries([queued, delivered], null, ledger, null, h.space.id).includes(delivered)
  assert.equal(external(), false)
  const original = content[0].text
  content[0].text += ' edited'
  assert.equal(external(), true)
  content[0].text = original
  Object.values(ledger.batches)[0].status = 'delivery-unknown'
  assert.equal(external(), true)
})

test('a stale candidate, cancelled scope, changed manager or explicit stop invalidates the queued handoff before delivery', async t => {
  for (const invalidate of [h => { h.reviews[1].currentCandidate.commit = 'c'.repeat(40) }, h => { h.children[0].startIntent.revoked = true },
    h => { h.root.plan.items[1].cancelled = true }, h => { h.jobs[0].manualGate = { active: true } }, h => { h.space.managerSessionId = 'replacement' },
    h => { h.jobs[0].registeredWait = { active: true } }, h => { h.options.executionPrStore.findByExecutionCandidate = () => ({ status: 'created' }) }]) {
    const h = setup(t)
    await h.complete()
    invalidate(h)
    await h.coalesce.flush()
    assert.equal(h.calls.length, 0, String(invalidate))
  }
})

test('passive results, unsettled tasks and untrusted review receipts do not wake a manager', async t => {
  const h = setup(t)
  for (const [row, key, invalid] of [[h.space, 'multiRepoMode', false], [h.root, 'issueState', 'CLOSED'],
    [h.root.plan.items[0].authorization, 'startRequested', false], [h.children[0], 'parentKey', 'other'],
    [h.jobs[0], 'status', 'active'], [h.jobs[1], 'authorizationStop', { active: true }], [h.reviews[0], 'status', 'in-review'],
    [h.records[1].source.binding, 'round', 2], [h.records[0].version, 'commit', 'f'.repeat(40)],
    [h.records[1], 'createdBy', 'wrong'], [h.records[1], 'status', 'unverified']]) {
    const original = row[key]
    row[key] = invalid
    await h.complete()
    assert.equal(h.coalesce.status().items.length, 0, key)
    row[key] = original
  }
  await h.handoff.afterVerified({ verified: true, reused: true, record: h.records.at(-1) })
  await h.handoff.afterVerified({ verified: true, record: { ...h.records.at(-1), role: 'manager' } })
  await h.handoff.afterVerified({ verified: false, record: h.records.at(-1) })
  assert.equal(h.coalesce.status().items.length, 0)
  await h.handoff.afterVerified({ verified: true, reused: true, record: h.records.at(-1) }, true)
  await h.coalesce.flush()
  assert.equal(h.calls.length, 1)
})
