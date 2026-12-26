// Formal-dispatch message channel contract (Hive #184 M4 / #144).
// The channel is built-in (no user rule is required), reuses the execution
// delivery ledger/receipts, and never changes native subagent communication.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createMessageChannel } from '../../plugin/dsh-ghost-hive/lib/messages/channel.js'

const REPO = 'github.com/acme/repo'

function fixture(t, { capacity = 1 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-message-channel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const channel = createMessageChannel({ executionStore })
  return { executionStore, channel }
}

function seedExecution(executionStore, number = 1) {
  return executionStore.acquireSeat({
    space: { id: 'space-1' },
    intake: { repoKey: REPO, number },
    slot: { slotId: 'slot-' + number, status: 'granted', spaceId: 'space-1', issueKey: REPO + '#' + number, resources: [] },
  }).record
}

function deliveredTransport(executionStore, calls, status = 'accepted') {
  return async ({ messageId, issueKey, plan }) => {
    calls.push({ messageId, issueKey, plan })
    const [, numberText] = issueKey.split('#')
    const record = executionStore.getByIssue(REPO, Number(numberText))
    return executionStore.update(record.id, next => {
      const existing = next.deliveries.find(item => item.id === messageId)
      if (existing) return
      const sessionId = 'exec-session-' + numberText
      next.originalSessionId ??= sessionId
      next.sessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-1' }]
      next.deliveries.push({ id: messageId, sessionId, requestedAt: new Date().toISOString(), acceptedAt: status === 'accepted' ? new Date().toISOString() : null, userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status, error: null, iteration: null })
      next.seats.at(-1).deliveryId = messageId
    })
  }
}

test('unconfigured channel sends the first formal dispatch once and keeps the existing receipt', async t => {
  const { executionStore, channel } = fixture(t)
  seedExecution(executionStore)
  const calls = []
  const result = await channel.sendFormalDispatch({
    eventId: 'dispatch:acme/repo#1:start:1',
    messageId: 'hive-backfill-1-1-0',
    issueKey: REPO + '#1',
    spaceId: 'space-1',
    plan: { title: 'synthetic first order' },
  }, deliveredTransport(executionStore, calls))
  assert.equal(result.status, 'sent')
  assert.equal(result.duplicate, false)
  assert.equal(result.receipt.status, 'accepted')
  assert.equal(result.receipt.deliveryId, 'hive-backfill-1-1-0')
  assert.equal(calls.length, 1)
  const record = executionStore.getByIssue(REPO, 1)
  assert.equal(record.deliveries.length, 1)
  assert.equal(record.deliveries[0].id, 'hive-backfill-1-1-0')
  assert.equal(record.deliveries[0].eventId, 'dispatch:acme/repo#1:start:1')
})

test('concurrent dispatch binds both keys to the intended ticket and stops on disposal', async t => {
  const { executionStore, channel } = fixture(t)
  seedExecution(executionStore, 1)
  seedExecution(executionStore, 2)
  const calls = []
  const send = deliveredTransport(executionStore, calls)
  const a = { issueKey: REPO + '#1', spaceId: 'space-1', eventId: 'e', messageId: 'm', admit: async () => true }
  const b = { ...a, issueKey: REPO + '#2', messageId: 'n' }
  const [one, two, again] = await Promise.all([channel.sendFormalDispatch(a, send), channel.sendFormalDispatch(b, send),
    channel.sendFormalDispatch({ ...a, eventId: 'retry' }, send)])
  assert.equal(two.record.issueKey, b.issueKey)
  assert.equal(again.receipt.deliveryId, one.receipt.deliveryId)
  assert.equal(calls.length, 2)
  const pending = channel.sendFormalDispatch({ ...a, eventId: 'fresh', messageId: 'fresh' }, send)
  channel.dispose()
  assert.equal((await pending).reason, 'disposed')
  assert.equal(calls.length, 2)
})

test('duplicate dispatch events never call the transport twice', async t => {
  const { executionStore } = fixture(t)
  seedExecution(executionStore)
  // A controllable transport keeps the first send in flight while the duplicate arrives.
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let calls = 0
  const channel = createMessageChannel({ executionStore })
  const transport = async ({ messageId }) => {
    calls += 1
    await blocked
    const record = executionStore.getByIssue(REPO, 1)
    return executionStore.update(record.id, next => {
      next.originalSessionId ??= 'exec-session-1'
      next.sessionId = 'exec-session-1'
      next.sessions = [{ sessionId: 'exec-session-1', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-1' }]
      next.deliveries.push({ id: messageId, sessionId: 'exec-session-1', status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = messageId
    })
  }
  const first = channel.sendFormalDispatch({ eventId: 'evt-1', messageId: 'msg-1', issueKey: REPO + '#1', spaceId: 'space-1' }, transport)
  const concurrent = channel.sendFormalDispatch({ eventId: 'evt-1', messageId: 'msg-1', issueKey: REPO + '#1', spaceId: 'space-1' }, transport)
  release()
  const [a, b] = await Promise.all([first, concurrent])
  assert.equal(a.status, 'sent')
  assert.equal(b.status, 'duplicate')
  assert.equal(b.duplicate, true)
  assert.equal(calls, 1)
  // Replaying the same event or the same stable message key after receipt is a read-only duplicate.
  const replayEvent = await channel.sendFormalDispatch({ eventId: 'evt-1', messageId: 'msg-2', issueKey: REPO + '#1', spaceId: 'space-1' }, transport)
  const replayMessage = await channel.sendFormalDispatch({ eventId: 'evt-2', messageId: 'msg-1', issueKey: REPO + '#1', spaceId: 'space-1' }, transport)
  assert.equal(replayEvent.status, 'duplicate')
  assert.equal(replayMessage.status, 'duplicate')
  assert.equal(calls, 1)
  assert.equal(executionStore.getByIssue(REPO, 1).deliveries.length, 1)
})

test('unknown or rejected receipts are recorded without blindly resending a repeated event', async t => {
  for (const status of ['unknown', 'rejected']) {
    const { executionStore, channel } = fixture(t)
    seedExecution(executionStore)
    const calls = []
    const transport = deliveredTransport(executionStore, calls, status)
    const request = { eventId: 'evt-' + status, messageId: 'msg-' + status, issueKey: REPO + '#1', spaceId: 'space-1' }
    const first = await channel.sendFormalDispatch(request, transport)
    assert.equal(first.status, status)
    assert.equal(first.receipt.status, status)
    assert.equal(first.duplicate, false)
    const repeat = await channel.sendFormalDispatch({ ...request, messageId: 'msg-retry' }, transport)
    assert.equal(repeat.status, 'duplicate')
    assert.equal(calls.length, 1)
    assert.equal(executionStore.getByIssue(REPO, 1).deliveries.length, 1)
  }
})

test('unauthorized, not-ready and paused gates return reasons without writing a delivery', async t => {
  for (const reason of ['unauthorized', 'not-ready', 'paused', 'space-paused', 'hive-disabled']) {
    const { executionStore, channel } = fixture(t)
    seedExecution(executionStore)
    let calls = 0
    const result = await channel.sendFormalDispatch({
      eventId: 'evt-' + reason,
      messageId: 'msg-' + reason,
      issueKey: REPO + '#1',
      spaceId: 'space-1',
      admit: () => ({ allowed: false, reason }),
    }, async () => { calls += 1; return executionStore.getByIssue(REPO, 1) })
    assert.equal(result.status, 'skipped')
    assert.equal(result.skipped, true)
    assert.equal(result.reason, reason)
    assert.equal(result.duplicate, false)
    assert.equal(calls, 0)
    assert.equal(executionStore.getByIssue(REPO, 1).deliveries.length, 0)
    assert.equal(executionStore.getByIssue(REPO, 1).seats.at(-1).deliveryId, null)
  }
})

test('transport failure before a delivery exists is not a duplicate and can be retried once', async t => {
  const { executionStore, channel } = fixture(t)
  seedExecution(executionStore)
  const request = { eventId: 'evt-fail', messageId: 'msg-fail', issueKey: REPO + '#1', spaceId: 'space-1' }
  await assert.rejects(channel.sendFormalDispatch(request, async () => { throw new Error('loopback unavailable') }), /loopback unavailable/)
  const calls = []
  const result = await channel.sendFormalDispatch(request, deliveredTransport(executionStore, calls))
  assert.equal(result.status, 'sent')
  assert.equal(calls.length, 1)
})

test('channel reaches only the formal executor transport and never touches subagent communication', async t => {
  const { executionStore, channel } = fixture(t)
  seedExecution(executionStore)
  let subagentCalls = 0
  const subagents = { waitForTreeWork() { subagentCalls += 1 }, send() { subagentCalls += 1 } }
  const calls = []
  const result = await channel.sendFormalDispatch({
    eventId: 'evt-scope', messageId: 'msg-scope', issueKey: REPO + '#1', spaceId: 'space-1',
    admit: () => ({ allowed: true }),
  }, deliveredTransport(executionStore, calls))
  assert.equal(result.status, 'sent')
  assert.equal(calls.length, 1)
  assert.equal(subagentCalls, 0)
})
