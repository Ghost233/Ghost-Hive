import test from 'node:test'
import assert from 'node:assert/strict'
import { collectMessageFlow, resolveViewerSpaces } from '../../plugin/dsh-ghost-hive/lib/diagnostics/message-flow.js'

const T = '2026-12-25T10:00:00.000Z'
const spaceA = {
  id: 'space-a', name: '甲空间', multiRepoMode: false, managerSessionId: 'session-manager',
  repo: { workspaceId: 'ws-a', workspacePath: '/work/space-a', displayName: 'repo-a', owner: { id: 'owner-a', displayName: '负责人甲', sessionId: 'session-owner-a' } },
}
const spaceB = {
  id: 'space-b', name: '乙空间', multiRepoMode: false, managerSessionId: 'session-manager-b',
  repo: { workspaceId: 'ws-b', workspacePath: '/work/space-b', displayName: 'repo-b', owner: { id: 'owner-b', displayName: '负责人乙', sessionId: 'session-owner-b' } },
}
const workspaces = [
  { id: 'ws-a', path: '/work/space-a', sessionIds: ['viewer-a', 'session-manager', 'session-owner-a'] },
  { id: 'ws-b', path: '/work/space-b', sessionIds: ['viewer-b', 'session-manager-b', 'session-owner-b'] },
]
const registry = { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null }

function fixture() {
  const executions = [
    { id: 'exec-1', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', sessionId: 'session-exec', worktreePath: '/work/space-a/.worktrees/t1',
      deliveries: [
        { id: 'del-ok', status: 'accepted', requestedAt: T, acceptedAt: T, sessionId: 'session-exec' },
        { id: 'del-no', status: 'rejected', requestedAt: T, sessionId: 'session-exec', error: 'denied token=supersecret123 at /Users/ghost/private/file.txt for session-exec' },
        { id: 'del-unknown', status: 'unknown', requestedAt: T, sessionId: 'session-exec', error: 'transport lost for session-exec' },
      ],
      boardContinue: { requestId: 'bc-ok', status: 'delivered', at: T, updatedAt: T } },
    { id: 'exec-2', spaceId: 'space-a', issueKey: 'github.com/acme/a#2', sessionId: 'session-exec-2', deliveries: [], boardContinue: { requestId: 'bc-no', status: 'rejected', at: T, updatedAt: T } },
    { id: 'exec-3', spaceId: 'space-a', issueKey: 'github.com/acme/a#3', sessionId: 'session-exec-3', deliveries: [], boardContinue: { requestId: 'bc-unknown', status: 'unknown', at: T, updatedAt: T } },
    { id: 'exec-b', spaceId: 'space-b', issueKey: 'github.com/acme/b#9', sessionId: 'session-exec-b', deliveries: [{ id: 'del-b', status: 'accepted', requestedAt: T }], boardContinue: { requestId: 'bc-b', status: 'requested', at: T } },
  ]
  const reminders = {
    'rem-ok': { id: 'rem-ok', eventId: 'evt-rem-ok', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', sessionId: 'session-manager', status: 'delivered', deliveredAt: T, updatedAt: T },
    'rem-no': { id: 'rem-no', eventId: 'evt-rem-no', spaceId: 'space-a', issueKey: 'github.com/acme/a#2', sessionId: 'session-manager', status: 'unavailable', error: 'manager session session-manager has no live agent', updatedAt: T },
    'rem-unknown': { id: 'rem-unknown', eventId: 'evt-rem-unknown', spaceId: 'space-a', issueKey: 'github.com/acme/a#3', sessionId: 'session-manager', status: 'unverified', error: 'sealed before send; native log could not prove the outcome', updatedAt: T },
    'rem-b': { id: 'rem-b', eventId: 'evt-rem-b', spaceId: 'space-b', issueKey: 'github.com/acme/b#9', sessionId: 'session-manager-b', status: 'delivered', updatedAt: T },
  }
  const consult = { calls: [], getStatus(spaceId) {
    this.calls.push(spaceId)
    if (spaceId === 'space-b') return { consults: [{ consultId: 'consult-b', spaceId, fromSessionId: 'viewer-b', ownerSessionId: 'session-owner-b', ticket: 'github.com/acme/b#9', delivered: true, status: 'answered' }], replies: [] }
    return {
      consults: [
        { consultId: 'consult-ok', ownerRequestId: 'creq-ok', spaceId: 'space-a', fromLabel: '发起者甲', fromSessionId: 'session-origin', ownerSessionId: 'session-owner-a', ticket: 'github.com/acme/a#1', delivered: true, status: 'answered', createdAt: T },
        { consultId: 'consult-no', ownerRequestId: 'creq-no', spaceId: 'space-a', fromSessionId: 'session-origin', ownerSessionId: 'session-owner-a', ticket: 'github.com/acme/a#1', delivered: false, status: 'delivery-rejected', deliveryError: 'native sessionController.prompt returned accepted: false', createdAt: T },
        { consultId: 'consult-unknown', ownerRequestId: 'creq-unknown', spaceId: 'space-a', fromSessionId: 'session-origin', ownerSessionId: 'session-owner-a', ticket: 'github.com/acme/a#1', delivered: false, status: 'delivery-unknown', deliveryError: 'prompt timeout for session-owner-a', createdAt: T },
      ],
      replies: [
        { replyId: 'creply-ok', replyRequestId: 'crep-ok', spaceId: 'space-a', consultId: 'consult-ok', fromSessionId: 'session-owner-a', toSessionId: 'session-origin', routed: true, status: 'routed-to-origin', routedAt: T },
        { replyId: 'creply-no', replyRequestId: 'crep-no', spaceId: 'space-a', consultId: 'consult-no', fromSessionId: 'session-owner-a', toSessionId: 'session-origin', routed: false, status: 'route-rejected', routeError: 'native sessionController.prompt returned accepted: false', observedAt: T },
        { replyId: 'creply-unknown', replyRequestId: 'crep-unknown', spaceId: 'space-a', consultId: 'consult-unknown', fromSessionId: 'session-owner-a', toSessionId: 'session-origin', routed: false, status: 'route-failed', routeError: 'proxy timeout', observedAt: T },
      ],
    }
  } }
  const consultNotices = {
    'notice-ok': { noticeId: 'notice-ok', sessionId: 'session-owner-a', text: '状态同步', createdAt: T },
    'notice-b': { noticeId: 'notice-b', sessionId: 'session-owner-b', text: '其他空间', createdAt: T },
  }
  const exchanges = [
    { exchangeId: 'xok', requestId: 'xreq-ok', spaceId: 'space-a', ticket: 'github.com/acme/a#1', kind: 'consult', originSessionId: 'session-origin', originLabel: '发起者甲', targetSessionId: 'session-exec', targetKind: 'executor', delivered: true, status: 'reply-routed', createdAt: T, updatedAt: T, escalation: null },
    { exchangeId: 'xno', requestId: 'xreq-no', spaceId: 'space-a', ticket: 'github.com/acme/a#1', kind: 'consult', originSessionId: 'session-origin', originLabel: '发起者甲', targetSessionId: 'session-exec', targetKind: 'executor', delivered: false, status: 'delivery-rejected', deliveryError: 'native sessionController.prompt returned accepted: false', createdAt: T, updatedAt: T, escalation: null },
    { exchangeId: 'xunknown', requestId: 'xreq-unknown', spaceId: 'space-a', ticket: 'github.com/acme/a#1', kind: 'consult', originSessionId: 'session-origin', originLabel: '发起者甲', targetSessionId: 'session-exec', targetKind: 'executor', delivered: false, status: 'delivery-unknown', deliveryError: 'prompt timeout', createdAt: T, updatedAt: T, escalation: null },
    { exchangeId: 'xesc-ok', requestId: 'xreq-esc-ok', spaceId: 'space-a', ticket: 'github.com/acme/a#2', kind: 'scope-request', originSessionId: 'session-exec', targetSessionId: 'session-owner-a', targetKind: 'owner', delivered: false, status: 'escalated', createdAt: T, updatedAt: T, escalation: { escalationId: 'esc-ok', reason: 'user-decision-required', targetSessionId: 'session-manager', delivered: true, status: 'delivered', deliveryNote: 'manager saw escalation', at: T } },
    { exchangeId: 'xesc-no', requestId: 'xreq-esc-no', spaceId: 'space-a', ticket: 'github.com/acme/a#2', kind: 'scope-request', originSessionId: 'session-exec', targetSessionId: 'session-owner-a', targetKind: 'owner', delivered: false, status: 'escalated', createdAt: T, updatedAt: T, escalation: { escalationId: 'esc-no', reason: 'user-decision-required', targetSessionId: 'session-manager', delivered: false, status: 'delivery-rejected', deliveryError: 'native rejected escalation', at: T } },
    { exchangeId: 'xesc-unknown', requestId: 'xreq-esc-unknown', spaceId: 'space-a', ticket: 'github.com/acme/a#2', kind: 'scope-request', originSessionId: 'session-exec', targetSessionId: 'session-owner-a', targetKind: 'owner', delivered: false, status: 'escalated', createdAt: T, updatedAt: T, escalation: { escalationId: 'esc-unknown', reason: 'user-decision-required', targetSessionId: 'session-manager', delivered: false, status: 'delivery-unknown', deliveryError: 'manager transport lost', at: T } },
  ]
  const xReplies = [
    { replyId: 'reply:xok', replyRequestId: 'xrep-ok', exchangeId: 'xok', spaceId: 'space-a', fromSessionId: 'session-exec', toSessionId: 'session-origin', routed: true, status: 'routed-to-origin', routedAt: T },
    { replyId: 'reply:xno', replyRequestId: 'xrep-no', exchangeId: 'xno', spaceId: 'space-a', fromSessionId: 'session-exec', toSessionId: 'session-origin', routed: false, status: 'route-forbidden', routeError: '原请求未确认，拒绝回投。', observedAt: T },
    { replyId: 'reply:xunknown', replyRequestId: 'xrep-unknown', exchangeId: 'xunknown', spaceId: 'space-a', fromSessionId: 'session-exec', toSessionId: 'session-origin', routed: false, status: 'delivery-unknown', routeError: 'reply transport lost', observedAt: T },
  ]
  const escalations = exchanges.filter(item => item.escalation).map(item => ({ escalationId: item.escalation.escalationId, exchangeId: item.exchangeId, targetSessionId: item.escalation.targetSessionId, ...item.escalation }))
  const exchange = { calls: [], getStatus(spaceId) {
    this.calls.push(spaceId)
    if (spaceId === 'space-b') return { exchanges: [{ exchangeId: 'xb', requestId: 'xb', spaceId, delivered: true, status: 'delivered', targetSessionId: 'session-exec-b' }], replies: [], escalations: [] }
    return { exchanges: structuredClone(exchanges), replies: structuredClone(xReplies), escalations: structuredClone(escalations) }
  } }
  const reviews = [
    { id: 'review-a', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', executorSessionId: 'session-exec', worktreePath: '/work/space-a/.worktrees/t1', reviewer: { sessionId: 'session-reviewer' },
      briefings: [
        { deliveryId: 'brief-ok', round: 1, commit: 'abc', outcome: 'accepted', detail: null, at: T },
        { deliveryId: 'brief-no', round: 1, commit: 'abc', outcome: 'rejected', detail: 'native rejected briefing', at: T },
        { deliveryId: 'brief-unknown', round: 1, commit: 'abc', outcome: 'unknown', detail: null, at: T },
      ],
      rounds: [{ round: 1, fixAttempts: [
        { deliveryId: 'fix-ok', sessionId: 'session-exec', outcome: 'accepted', detail: null, at: T },
        { deliveryId: 'fix-no', sessionId: 'session-exec', outcome: 'rejected', detail: 'actualSession=other', at: T },
        { deliveryId: 'fix-unknown', sessionId: 'session-exec', outcome: 'error', detail: 'executor transport timeout', at: T },
      ] }],
      manualChanges: [
        { id: 'manual-ok', at: T, notification: { state: 'delivered', at: T, detail: 'manager notified' } },
        { id: 'manual-no', at: T, notification: { state: 'failed', at: T, detail: 'notify hook failed' } },
        { id: 'manual-unknown', at: T, notification: { state: 'pending', at: T, detail: '没有可用送达入口：通知保持待送达。' } },
      ] },
    { id: 'review-b', spaceId: 'space-b', issueKey: 'github.com/acme/b#9', executorSessionId: 'session-exec-b', reviewer: { sessionId: 'session-reviewer-b' }, briefings: [{ deliveryId: 'brief-b', outcome: 'accepted', at: T }], rounds: [], manualChanges: [] },
  ]
  const conflicts = [
    { id: 'conflict-a', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', updatedAt: T, deliveries: [
      { key: 'conflict-ok', sessionId: 'session-owner-a', status: 'sent', attempts: 1, receipt: { accepted: true }, sentAt: T, request: { issueKey: 'github.com/acme/a#1' } },
      { key: 'conflict-no', sessionId: 'session-owner-a', status: 'pending', attempts: 0, receipt: null, request: { issueKey: 'github.com/acme/a#1' } },
      { key: 'conflict-unknown', sessionId: 'session-owner-a', status: 'pending', attempts: 1, receipt: null, lastAttemptAt: T, request: { issueKey: 'github.com/acme/a#1' } },
    ] },
    { id: 'conflict-b', spaceId: 'space-b', issueKey: 'github.com/acme/b#9', updatedAt: T, deliveries: [{ key: 'conflict-b1', sessionId: 'session-owner-b', status: 'sent', receipt: { accepted: true }, request: { issueKey: 'github.com/acme/b#9' } }] },
  ]
  return { now: T, viewerSessionId: 'viewer-a', spaces: [spaceA, spaceB], executions, workspaceRegistry: registry, workspaces, reminders, consult, consultNotices, exchange, reviews, conflicts }
}

const EXPECTED = {
  'execution-dispatch': { delivered: 1, undelivered: 1, unknown: 1 },
  'board-continue': { delivered: 1, undelivered: 1, unknown: 1 },
  'reminder': { delivered: 1, undelivered: 1, unknown: 1 },
  'consult-request': { delivered: 1, undelivered: 1, unknown: 1 },
  'consult-reply': { delivered: 1, undelivered: 1, unknown: 1 },
  'consult-notice': { delivered: 1, undelivered: 0, unknown: 0 },
  'exchange-request': { delivered: 1, undelivered: 4, unknown: 1 },
  'exchange-reply': { delivered: 1, undelivered: 1, unknown: 1 },
  'exchange-escalation': { delivered: 1, undelivered: 1, unknown: 1 },
  'review-briefing': { delivered: 1, undelivered: 1, unknown: 1 },
  'review-fix': { delivered: 1, undelivered: 1, unknown: 1 },
  'review-manual-notice': { delivered: 1, undelivered: 1, unknown: 1 },
  'merge-conflict-notice': { delivered: 1, undelivered: 1, unknown: 1 },
}

// One shared assertion group applied to every row of every channel.
function assertDeliveryProjection(message) {
  assert.ok(EXPECTED[message.channel], 'known channel ' + message.channel)
  assert.match(message.id, /^message-\d{4}$/)
  assert.ok(['delivered', 'undelivered', 'unknown'].includes(message.status))
  assert.equal(message.statusLabel, { delivered: '已送达', undelivered: '未送达', unknown: '结果不明' }[message.status])
  assert.ok(message.source.length > 0 && message.recipient.length > 0, 'source and target are identified')
  assert.ok(message.reason.length > 0, 'failure/unknown always explains why')
  assert.equal(message.deliveryOnly, true, 'receipt is transport evidence only')
  assert.equal(message.businessOutcome, 'not-evaluated', 'inbox acceptance never means business completion')
  assert.match(message.completionNote, /不代表.*完成/)
}

test('projects all message channels into the same three-state contract', () => {
  const input = fixture()
  const flow = collectMessageFlow(input)
  assert.equal(flow.viewerResolved, true)
  assert.deepEqual(flow.scope.spaces.map(item => item.name), ['甲空间'])
  assert.deepEqual(flow.sourceErrors, [])
  assert.deepEqual(input.consult.calls, ['space-a'])
  assert.deepEqual(input.exchange.calls, ['space-a'])
  for (const message of flow.messages) assertDeliveryProjection(message)
  assert.equal(flow.channels.length, Object.keys(EXPECTED).length)
  for (const [channel, expected] of Object.entries(EXPECTED)) {
    const row = flow.channels.find(item => item.id === channel)
    assert.ok(row, 'channel present: ' + channel)
    assert.deepEqual({ delivered: row.delivered, undelivered: row.undelivered, unknown: row.unknown }, expected, channel + ' three-state counts')
  }
  assert.deepEqual({ total: flow.summary.total, delivered: flow.summary.delivered, undelivered: flow.summary.undelivered, unknown: flow.summary.unknown }, { total: 40, delivered: 13, undelivered: 15, unknown: 12 })
  assert.ok(flow.messages.every(item => item.spaceId === 'space-a'))
  assert.ok(flow.messages.every(item => item.spaceName === '甲空间'))
})

test('dispatch target follows the ticket when a native session is reused', () => {
  const input = fixture()
  input.executions[1].sessionId = input.executions[0].sessionId
  input.executions[1].deliveries.push({ id: 'shared-second', status: 'accepted', requestedAt: T })
  const msg = collectMessageFlow(input).messages.find(item => item.ref === 'shared-second')
  assert.equal(msg.recipient, '执行者 · github.com/acme/a#2')
})

test('failure records identify the target and reason and redact secrets and session ids', () => {
  const flow = collectMessageFlow(fixture())
  const dispatch = flow.messages.find(item => item.channel === 'execution-dispatch' && item.status === 'undelivered')
  assert.equal(dispatch.recipient, '执行者 · github.com/acme/a#1')
  assert.equal(dispatch.issueKey, 'github.com/acme/a#1')
  assert.match(dispatch.reason, /<凭据>/)
  assert.match(dispatch.reason, /<路径>/)
  const fix = flow.messages.find(item => item.channel === 'review-fix' && item.status === 'undelivered')
  assert.equal(fix.source, '审查者 · github.com/acme/a#1')
  assert.equal(fix.recipient, '执行者 · github.com/acme/a#1')
  assert.equal(fix.reason, 'actualSession=other')
  const reminder = flow.messages.find(item => item.channel === 'reminder' && item.status === 'undelivered')
  assert.equal(reminder.recipient, '总管')
  assert.ok(reminder.reason.length > 0)
  const all = JSON.stringify(flow)
  for (const secret of ['session-exec', 'session-manager', 'session-owner-a', 'session-origin', 'supersecret123', '/Users/ghost/private/file.txt']) assert.ok(!all.includes(secret), 'projection never exposes ' + secret)
})

test('delivered and inbox receipts are never projected as business completion', () => {
  const flow = collectMessageFlow(fixture())
  for (const channel of ['execution-dispatch', 'board-continue', 'reminder', 'consult-request', 'consult-reply', 'exchange-request', 'exchange-reply', 'exchange-escalation', 'review-briefing', 'review-fix', 'merge-conflict-notice']) {
    const delivered = flow.messages.find(item => item.channel === channel && item.status === 'delivered')
    assert.ok(delivered, channel + ' delivered fixture')
    assert.equal(delivered.businessOutcome, 'not-evaluated')
    assert.match(delivered.reason + ' ' + delivered.completionNote, /不代表.*(完成|通过)/)
  }
})

test('viewer scope follows live workspace membership and refuses cross-space or revoked probing', () => {
  const input = fixture()
  const other = collectMessageFlow({ ...input, viewerSessionId: 'viewer-b' })
  assert.deepEqual(other.scope.spaces.map(item => item.name), ['乙空间'])
  assert.ok(other.messages.length > 0)
  assert.ok(other.messages.every(item => item.spaceId === 'space-b'))
  assert.ok(!JSON.stringify(other).includes('甲空间'))
  assert.ok(!JSON.stringify(other).includes('github.com/acme/a#'))
  // A guessed session id that is not a member receives nothing and triggers no channel reads.
  for (const guessed of ['session-exec-b', 'session-reviewer', 'unknown', '', null]) {
    const consult = { calls: 0, getStatus() { this.calls += 1; throw new Error('must not read') } }
    const exchange = { calls: 0, getStatus() { this.calls += 1; throw new Error('must not read') } }
    const denied = collectMessageFlow({ ...input, viewerSessionId: guessed, consult, exchange })
    assert.equal(denied.viewerResolved, false)
    assert.deepEqual(denied.messages, [])
    assert.equal(denied.summary.total, 0)
    assert.equal(consult.calls, 0)
    assert.equal(exchange.calls, 0)
    assert.match(denied.notice, /未返回其他空间/)
  }
  // Owner loses the bound workspace membership: previously visible records disappear without leaking existence.
  const revoked = { ...registry, list: () => workspaces.map(ws => ws.id === 'ws-a' ? { ...ws, sessionIds: ['session-manager', 'session-owner-a'] } : ws) }
  const lost = collectMessageFlow({ ...fixture(), workspaceRegistry: revoked })
  assert.equal(lost.viewerResolved, false)
  assert.deepEqual(lost.messages, [])
  assert.equal(lost.summary.total, 0)
  // A mismatched registry path (stale binding) fails closed.
  const moved = { ...registry, list: () => workspaces.map(ws => ws.id === 'ws-a' ? { ...ws, path: '/work/elsewhere' } : ws) }
  assert.equal(resolveViewerSpaces({ viewerSessionId: 'viewer-a', spaces: [spaceA, spaceB], executions: [], workspaceRegistry: moved }).denied, true)
})

test('executor viewers only see the space whose registered worktree matches their live workspace', () => {
  const executions = [{ id: 'exec', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', sessionId: 'viewer-a', worktreePath: '/work/space-a/.worktrees/t1', sessions: [{ workspaceId: 'ws-exec' }] }]
  const wsExec = { id: 'ws-exec', path: '/work/space-a/.worktrees/t1', sessionIds: ['viewer-a'] }
  const execRegistry = { list: () => [wsExec], get: id => id === 'ws-exec' ? wsExec : null }
  const allowed = resolveViewerSpaces({ viewerSessionId: 'viewer-a', spaces: [spaceA, spaceB], executions, workspaceRegistry: execRegistry })
  assert.deepEqual(allowed.spaces.map(item => item.id), ['space-a'])
  // Executor is still sitting in the shared repo workspace, not its dedicated worktree.
  const wrongWorkspace = resolveViewerSpaces({ viewerSessionId: 'viewer-a', spaces: [spaceA, spaceB], executions, workspaceRegistry: registry })
  assert.equal(wrongWorkspace.denied, true)
})


test('multi-workspace membership and multiple execution records resolve across all candidates without weakening workspace checks', () => {
  const wsOther = { id: 'ws-other', path: '/work/other-repo', sessionIds: ['multi-owner', 'multi-exec'] }
  const wsRepo = { id: 'ws-a', path: '/work/space-a', sessionIds: ['multi-owner'] }
  const wsCurrent = { id: 'ws-current', path: '/work/space-a/.worktrees/current', sessionIds: ['multi-exec'] }
  const wsOld = { id: 'ws-old', path: '/work/space-a/.worktrees/old', sessionIds: [] }
  const multiRegistry = { list: () => [wsOther, wsOld, wsRepo, wsCurrent], get: id => [wsOther, wsOld, wsRepo, wsCurrent].find(item => item.id === id) ?? null }

  const ownerScope = resolveViewerSpaces({ viewerSessionId: 'multi-owner', spaces: [spaceA, spaceB], executions: [], workspaceRegistry: multiRegistry })
  assert.equal(ownerScope.denied, false)
  assert.deepEqual(ownerScope.spaces.map(item => item.id), ['space-a'])

  const executions = [
    { id: 'ex-old', spaceId: 'space-a', sessionId: 'multi-exec', worktreePath: '/work/space-a/.worktrees/old', sessions: [{ workspaceId: 'ws-old' }] },
    { id: 'ex-current', spaceId: 'space-a', sessionId: 'multi-exec', worktreePath: '/work/space-a/.worktrees/current', sessions: [{ workspaceId: 'ws-current' }] },
  ]
  const execScope = resolveViewerSpaces({ viewerSessionId: 'multi-exec', spaces: [spaceA, spaceB], executions, workspaceRegistry: multiRegistry })
  assert.equal(execScope.denied, false)
  assert.deepEqual(execScope.spaces.map(item => item.id), ['space-a'])

  const wrongOnly = resolveViewerSpaces({ viewerSessionId: 'multi-exec', spaces: [spaceA], executions: [executions[0]], workspaceRegistry: multiRegistry })
  assert.equal(wrongOnly.denied, true, 'historical worktree only does not authorize a workspace the viewer is no longer inside')
})

test('malformed or unknown receipts degrade to unknown and never delivered', () => {
  const input = fixture()
  input.executions = [{ id: 'exec-weird', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', sessionId: 'session-exec', deliveries: [{ id: 'weird', status: 'mystery' }], boardContinue: { requestId: 'bc-weird', status: 'mystery' } }]
  input.reminders = { weird: { id: 'weird', spaceId: 'space-a', status: 'mystery' } }
  input.consultNotices = {}
  input.consult.getStatus = () => ({ consults: [{ consultId: 'c-weird', spaceId: 'space-a', status: 'mystery' }], replies: [{ replyId: 'r-weird', spaceId: 'space-a', status: 'mystery' }] })
  input.exchange.getStatus = () => ({ exchanges: [{ exchangeId: 'x-weird', spaceId: 'space-a', status: 'mystery', escalation: { escalationId: 'e-weird', status: 'mystery' } }], replies: [{ replyId: 'xr-weird', spaceId: 'space-a', status: 'mystery' }], escalations: [{ escalationId: 'e-weird', status: 'mystery' }] })
  input.reviews = [{ id: 'rv-weird', spaceId: 'space-a', reviewer: { sessionId: 'session-reviewer' }, executorSessionId: 'session-exec', briefings: [{ deliveryId: 'b-weird', outcome: 'mystery' }], rounds: [{ round: 1, fixAttempts: [{ deliveryId: 'f-weird', outcome: 'mystery' }] }], manualChanges: [{ id: 'm-weird', notification: { state: 'mystery' } }] }]
  input.conflicts = [{ id: 'cf-weird', spaceId: 'space-a', deliveries: [{ key: 'cf-d', sessionId: 'session-owner-a', status: 'sent', receipt: null }] }]
  const flow = collectMessageFlow(input)
  const expected = { 'execution-dispatch': 1, 'board-continue': 1, reminder: 1, 'consult-request': 1, 'consult-reply': 1, 'exchange-request': 1, 'exchange-reply': 1, 'exchange-escalation': 1, 'review-briefing': 1, 'review-fix': 1, 'review-manual-notice': 1, 'merge-conflict-notice': 1 }
  assert.equal(flow.messages.length, Object.keys(expected).length)
  assert.ok(flow.messages.every(item => item.status === 'unknown'), 'every ambiguous receipt is unknown')
  assert.equal(flow.summary.delivered, 0)
  assert.equal(flow.summary.undelivered, 0)
  assert.equal(flow.summary.unknown, Object.keys(expected).length)
})

test('board continue pre-write requested latch is not misreported as delivered', () => {
  const input = fixture()
  input.executions = [{ id: 'exec-pre', spaceId: 'space-a', issueKey: 'github.com/acme/a#1', sessionId: 'session-exec', deliveries: [], boardContinue: { requestId: 'bc-pre', status: 'requested', at: T } }]
  const flow = collectMessageFlow(input)
  const row = flow.messages.find(item => item.channel === 'board-continue')
  assert.equal(row.status, 'unknown')
  assert.equal(row.businessOutcome, 'not-evaluated')
  assert.match(row.reason, /未留存明确入箱状态/)
})
