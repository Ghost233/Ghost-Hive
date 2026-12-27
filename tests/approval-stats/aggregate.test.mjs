import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateApprovalStats, APPROVAL_STATS_WINDOW_MS, DEFAULT_APPROVAL_STATS_WINDOW, DEFAULT_APPROVAL_STATS_SORT, HISTORY_RETENTION_DAYS } from '../../plugin/dsh-ghost-hive/lib/approval-stats.js'

const NOW = Date.parse('2026-12-26T00:00:00.000Z')
const H = 60 * 60 * 1000
const D = 24 * H
let seq = 0
const rootCall = (callId, name, args, time) => ({ seq: ++seq, type: 'tool/call', time, data: { turn: 1, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })
const ptcStart = (subCallId, name, args, time) => ({ seq: ++seq, type: 'tool/ptc-dispatch-start', time, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId, name, arguments: args } })
const ptcDone = (subCallId, name, args, time, extra = {}) => ({ seq: ++seq, type: 'tool/ptc-dispatch', time, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId, name, arguments: args, isError: false, content: [], ...extra } })
const asked = (id, toolName, callId, time, reason = 'escalate sandbox') => ({ seq: ++seq, type: 'approval/asked', time, data: { id, toolName, callId, reason } })
const decided = (id, outcome, time) => ({ seq: ++seq, type: 'approval/decided', time, data: { id, outcome } })

function run(sessions, options = {}) {
  return aggregateApprovalStats({ sessions, nowMs: NOW, ...options })
}
const group = (report, key) => report.groups.find(item => item.key === key)

test('defaults: 7-day window, common-usage view, retention constant 30 days', () => {
  assert.equal(DEFAULT_APPROVAL_STATS_WINDOW, '7d')
  assert.equal(DEFAULT_APPROVAL_STATS_SORT, 'usage')
  assert.equal(HISTORY_RETENTION_DAYS, 30)
  assert.deepEqual(Object.keys(APPROVAL_STATS_WINDOW_MS), ['24h', '7d', '30d'])
  assert.equal(APPROVAL_STATS_WINDOW_MS['24h'], D)
  assert.equal(APPROVAL_STATS_WINDOW_MS['7d'], 7 * D)
  assert.equal(APPROVAL_STATS_WINDOW_MS['30d'], 30 * D)
  const report = run([{ sessionId: 's1', events: [rootCall('c1', 'bash', { command: 'git status' }, NOW - H)] }])
  assert.equal(report.window, '7d')
  assert.equal(report.sort, 'usage')
  assert.equal(report.readOnly, true)
  assert.equal(report.authorizes, false)
  assert.equal(report.groups[0].key, 'git status')
})

test('24h exact boundary is included, 24h + 1ms excluded from 24h but present in 7d', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - D),
    rootCall('c2', 'bash', { command: 'git status' }, NOW - D - 1),
  ]
  const w24 = run([{ sessionId: 's1', events }], { window: '24h' })
  assert.equal(group(w24, 'git status').uses, 1)
  const w7 = run([{ sessionId: 's1', events }])
  assert.equal(group(w7, 'git status').uses, 2)
  assert.equal(run([{ sessionId: 's1', events }], { window: '7d' }).groups.length, 1)
})

test('7d boundary and 30d retention: exactly 30 days is kept, 30 days + 1ms expires', () => {
  const exact7 = rootCall('c1', 'bash', { command: 'git status' }, NOW - 7 * D)
  const just7 = rootCall('c2', 'bash', { command: 'git status' }, NOW - 7 * D - 1)
  const w7 = run([{ sessionId: 's1', events: [exact7, just7] }], { window: '7d' })
  assert.equal(group(w7, 'git status').uses, 1)
  const exact30 = rootCall('c3', 'bash', { command: 'git log' }, NOW - 30 * D)
  const expired = rootCall('c4', 'bash', { command: 'git log' }, NOW - 30 * D - 1)
  const w30 = run([{ sessionId: 's1', events: [exact30, expired] }], { window: '30d' })
  assert.equal(group(w30, 'git log').uses, 1)
  assert.equal(group(w30, 'git log').lastUsedAt, new Date(NOW - 30 * D).toISOString())
  assert.equal(group(w30, 'git log').firstUsedAt, new Date(NOW - 30 * D).toISOString())
})

test('invalid window or sort is rejected instead of silently falling back', () => {
  assert.throws(() => run([], { window: '90d' }), /window/)
  assert.throws(() => run([], { sort: 'unknown' }), /sort/)
})

test('sorts by usage, approvals or most recent use and computes differences', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - 3 * H),
    rootCall('c2', 'bash', { command: 'git status' }, NOW - 2 * H),
    rootCall('c3', 'bash', { command: 'git status' }, NOW - 1 * H),
    rootCall('c4', 'bash', { command: 'npm test' }, NOW - 4 * H),
    rootCall('c5', 'bash', { command: 'git log' }, NOW - 5 * H),
    asked('a1', 'bash', 'c4', NOW - 4 * H + 1), decided('a1', 'allowed-once', NOW - 4 * H + 2),
    asked('a2', 'bash', 'c4', NOW - 4 * H + 3), decided('a2', 'rejected', NOW - 4 * H + 4),
    asked('a3', 'bash', 'c5', NOW - 5 * H + 1), decided('a3', 'cancelled', NOW - 5 * H + 2),
    asked('a4', 'bash', 'c1', NOW - 3 * H + 1), decided('a4', 'unavailable', NOW - 3 * H + 2),
  ]
  const sessions = [{ sessionId: 's1', events }]
  const usage = run(sessions, { sort: 'usage' })
  assert.deepEqual(usage.groups.map(item => item.key), ['git status', 'npm test', 'git log'])
  const approvals = run(sessions, { sort: 'approvals' })
  assert.deepEqual(approvals.groups.map(item => item.key), ['npm test', 'git status', 'git log'])
  const recent = run(sessions, { sort: 'recent' })
  assert.deepEqual(recent.groups.map(item => item.key), ['git status', 'npm test', 'git log'])
  const npm = group(approvals, 'npm test')
  assert.equal(npm.uses, 1)
  assert.deepEqual({ asked: npm.approvals.asked, allowedOnce: npm.approvals.allowedOnce, rejected: npm.approvals.rejected, cancelled: npm.approvals.cancelled, unavailable: npm.approvals.unavailable, pending: npm.approvals.pending }, { asked: 2, allowedOnce: 1, rejected: 1, cancelled: 0, unavailable: 0, pending: 0 })
  assert.equal(group(approvals, 'git log').approvals.cancelled, 1)
  assert.equal(group(approvals, 'git status').approvals.unavailable, 1)
  // Nested command hierarchy exposes subcommand differences under each command.
  const git = approvals.commands.find(item => item.command === 'git')
  assert.equal(git.uses, 4)
  assert.deepEqual(git.subcommands.map(item => item.key), ['git status', 'git log'])
  assert.equal(git.approvals.asked, 2)
})

test('approval outcomes join root calls and nested PTC sub-calls by callId', () => {
  const events = [
    rootCall('root-1', 'run_code', { code: 'tools.bash(...)' }, NOW - 2 * H),
    rootCall('c-root', 'bash', { command: 'git status --short' }, NOW - 2 * H + 1),
    asked('a1', 'bash', 'c-root', NOW - 2 * H + 2), decided('a1', 'allowed-once', NOW - 2 * H + 3),
    ptcStart('root-1:ptc:1', 'bash', { command: 'git status --short', justification: 'nested' }, NOW - H),
    ptcDone('root-1:ptc:1', 'bash', { command: 'git status --short', justification: 'nested' }, NOW - H + 5),
    asked('a2', 'bash', 'root-1:ptc:1', NOW - H + 1), decided('a2', 'rejected', NOW - H + 2),
    ptcStart('root-1:ptc:2', 'bash', { command: 'npm test' }, NOW - H + 10),
    ptcDone('root-1:ptc:2', 'bash', { command: 'npm test' }, NOW - H + 15),
  ]
  const report = run([{ sessionId: 's1', events }])
  assert.equal(group(report, 'run_code'), undefined)
  assert.equal(report.totals.ignored.container, 1)
  const status = group(report, 'git status')
  assert.equal(status.uses, 2)
  assert.equal(status.approvals.asked, 2)
  assert.equal(status.approvals.allowedOnce, 1)
  assert.equal(status.approvals.rejected, 1)
  assert.equal(status.variants.length, 1)
  assert.equal(status.variants[0].shape, 'git status --short')
  assert.equal(status.variants[0].uses, 2)
  assert.equal(status.variants[0].approvals.asked, 2)
  assert.equal(group(report, 'npm test').uses, 1)
  assert.equal(report.totals.uses, 3)
})

test('over-100 and sensitive commands are ignored whole, including their approvals', () => {
  const long = 'echo ' + 'a'.repeat(96)
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - H),
    rootCall('c2', 'bash', { command: 'echo ' + 'a'.repeat(95) }, NOW - H),
    rootCall('c3', 'bash', { command: long }, NOW - H),
    asked('a1', 'bash', 'c3', NOW - H + 1), decided('a1', 'allowed-once', NOW - H + 2),
    rootCall('c4', 'bash', { command: 'curl -H "Authorization: Bearer abcdefgh12345678" https://example.invalid' }, NOW - H),
    asked('a2', 'bash', 'c4', NOW - H + 1), decided('a2', 'rejected', NOW - H + 2),
    rootCall('c5', 'bash', { command: 'export API_KEY=sk-test-secret123456' }, NOW - H),
  ]
  const report = run([{ sessionId: 's1', events }])
  assert.deepEqual(report.groups.map(item => item.key), ['echo', 'git status'])
  assert.equal(group(report, 'echo').uses, 1)
  assert.equal(group(report, 'git status').uses, 1)
  assert.equal(report.totals.ignored.tooLong, 1)
  assert.equal(report.totals.ignored.sensitive, 2)
  assert.equal(report.totals.approvals.asked, 0)
  assert.equal(report.totals.ignoredApprovals.asked, 2)
  assert.equal(report.totals.ignoredApprovals.allowedOnce, 1)
  assert.equal(report.totals.ignoredApprovals.rejected, 1)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes('abcdefgh12345678'), false)
  assert.equal(serialized.includes('sk-test-secret'), false)
  assert.equal(serialized.includes('a'.repeat(96)), false)
})

test('compound usage marks the group ineligible for quick-add and shows variant differences', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status --short' }, NOW - 3 * H),
    rootCall('c2', 'bash', { command: 'git status --short' }, NOW - 2 * H),
    rootCall('c3', 'bash', { command: 'git status && echo done' }, NOW - H),
  ]
  const report = run([{ sessionId: 's1', events }])
  const status = group(report, 'git status')
  assert.equal(status.uses, 3)
  assert.equal(status.eligibleUses, 2)
  assert.equal(status.nonEligibleUses, 1)
  assert.equal(status.quickAdd.eligible, false)
  assert.equal(status.quickAdd.reason, 'compound')
  assert.equal(status.parseStatuses.simple, 2)
  assert.equal(status.parseStatuses.compound, 1)
  assert.equal(status.variants.length, 2)
  const combined = status.variants.find(item => item.parseStatus === 'compound')
  assert.equal(combined.uses, 1)
  const simpleOnly = run([{ sessionId: 's2', events: events.slice(0, 2) }])
  assert.equal(group(simpleOnly, 'git status').quickAdd.eligible, true)
})

test('unadded items are prioritized when added information is provided; stats never grant anything', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - H),
    rootCall('c2', 'bash', { command: 'git status' }, NOW - H),
    rootCall('c3', 'bash', { command: 'npm test' }, NOW - H),
  ]
  const withoutInfo = run([{ sessionId: 's1', events }])
  assert.equal(withoutInfo.groups.every(item => item.added === null), true)
  const withSet = run([{ sessionId: 's1', events }], { added: new Set(['git status']) })
  assert.deepEqual(withSet.groups.map(item => item.key), ['npm test', 'git status'])
  assert.equal(group(withSet, 'git status').added, true)
  assert.equal(group(withSet, 'npm test').added, false)
  assert.equal(withSet.authorizes, false)
  const withPredicate = run([{ sessionId: 's1', events }], { added: row => row.command === 'git' })
  assert.deepEqual(withPredicate.groups.map(item => item.key), ['npm test', 'git status'])
})

test('non-bash tools are counted by tool name and malformed calls are ignored without guessing', () => {
  const events = [
    rootCall('c1', 'write', { file_path: '/tmp/x', content: 'private text' }, NOW - H),
    { seq: ++seq, type: 'tool/call', time: NOW - H, data: { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: '{not json' } },
    { seq: ++seq, type: 'tool/call', time: NOW - H, data: { turn: 1, step: 1, callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 42 }) } },
    asked('a1', 'write', 'c1', NOW - H + 1), decided('a1', 'allowed-once', NOW - H + 2),
    asked('a2', 'bash', 'missing-call', NOW - H + 1), decided('a2', 'rejected', NOW - H + 2),
    decided('orphan', 'allowed-once', NOW - H + 3),
  ]
  const report = run([{ sessionId: 's1', events }])
  const write = group(report, 'write')
  assert.equal(write.kind, 'tool')
  assert.equal(write.uses, 1)
  assert.equal(write.approvals.allowedOnce, 1)
  assert.equal(report.totals.ignored.unparseable, 2)
  assert.equal(report.totals.unattributedApprovals.asked, 1)
  assert.equal(report.totals.unattributedApprovals.rejected, 1)
  assert.equal(report.totals.orphanDecided, 1)
  assert.equal(JSON.stringify(report).includes('private text'), false)
  assert.equal(report.totals.approvals.asked, 1)
})

test('report explicitly marks what native records cannot observe', () => {
  const report = run([{ sessionId: 's1', events: [rootCall('c1', 'bash', { command: 'git status' }, NOW - H)] }])
  const ids = report.observability.unobservable.map(item => item.id)
  for (const id of ['answerer-kind', 'silent-allow', 'direct-deny-reason', 'outside-visible-sessions', 'command-arguments', 'approval-reason']) {
    assert.ok(ids.includes(id), id)
  }
  assert.equal(report.observability.complete, true)
  assert.equal(report.observability.source, 'native-session-events')
})
test('commands[*] times and approvals.lastAt reflect the latest raw millisecond timestamps', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - 5 * H),
    rootCall('c2', 'bash', { command: 'git log' }, NOW - 3 * H),
    asked('a1', 'bash', 'c2', NOW - 2 * H), decided('a1', 'allowed-once', NOW - 2 * H + 10),
    rootCall('c3', 'bash', { command: 'npm test' }, NOW - H),
    asked('a2', 'bash', 'c3', NOW - 30 * 60 * 1000), decided('a2', 'rejected', NOW - 30 * 60 * 1000 + 10),
  ]
  const report = run([{ sessionId: 's1', events }])
  const git = report.commands.find(item => item.kind === 'command' && item.command === 'git')
  assert.equal(git.lastUsedAt, new Date(NOW - 3 * H).toISOString())
  assert.equal(git.lastApprovalAt, new Date(NOW - 2 * H).toISOString())
  assert.equal(git.approvals.lastAt, new Date(NOW - 2 * H).toISOString())
  const npm = report.commands.find(item => item.command === 'npm')
  assert.equal(npm.lastUsedAt, new Date(NOW - H).toISOString())
  assert.equal(npm.lastApprovalAt, new Date(NOW - 30 * 60 * 1000).toISOString())
  assert.equal(npm.approvals.lastAt, new Date(NOW - 30 * 60 * 1000).toISOString())
  assert.equal(report.groups.every(item => item.lastUsedAt !== null), true)
})

test('same-named shell commands and native tools stay separate by kind and sort independently', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'read x' }, NOW - 2 * H),
    rootCall('c2', 'bash', { command: 'read y' }, NOW - H),
    rootCall('c3', 'read', { file_path: '/tmp/foo.txt' }, NOW - 30 * 60 * 1000),
    asked('a1', 'read', 'c3', NOW - 30 * 60 * 1000 + 5), decided('a1', 'allowed-once', NOW - 30 * 60 * 1000 + 10),
  ]
  const report = run([{ sessionId: 's1', events }])
  const shellRead = report.groups.find(item => item.kind === 'command' && item.key === 'read')
  const toolRead = report.groups.find(item => item.kind === 'tool' && item.key === 'read')
  assert.ok(shellRead && toolRead)
  assert.equal(shellRead.uses, 2)
  assert.equal(shellRead.approvals.asked, 0)
  assert.equal(toolRead.uses, 1)
  assert.equal(toolRead.approvals.asked, 1)
  assert.equal(toolRead.approvals.allowedOnce, 1)
  const readCommands = report.commands.filter(item => item.command === 'read')
  assert.equal(readCommands.length, 2)
  assert.deepEqual(readCommands.map(item => item.kind).sort(), ['command', 'tool'])
  assert.equal(readCommands.find(item => item.kind === 'command').uses, 2)
  assert.equal(readCommands.find(item => item.kind === 'tool').uses, 1)
})

test('sensitive non-Bash calls and their approvals are ignored whole, normal tool calls remain counted', () => {
  const events = [
    rootCall('c1', 'read', { file_path: '/repo/.env' }, NOW - H),
    asked('a1', 'read', 'c1', NOW - H + 1), decided('a1', 'allowed-once', NOW - H + 2),
    rootCall('c2', 'write', { file_path: '/tmp/normal.txt', content: 'normal text ' + 'y'.repeat(140) }, NOW - H),
    asked('a2', 'write', 'c2', NOW - H + 1), decided('a2', 'rejected', NOW - H + 2),
  ]
  const report = run([{ sessionId: 's1', events }])
  assert.equal(report.groups.some(item => item.kind === 'tool' && item.key === 'read'), false)
  const write = report.groups.find(item => item.kind === 'tool' && item.key === 'write')
  assert.equal(write.uses, 1)
  assert.equal(write.approvals.asked, 1)
  assert.equal(write.approvals.rejected, 1)
  assert.equal(report.totals.ignored.sensitive, 1)
  assert.equal(report.totals.ignoredApprovals.asked, 1)
  assert.equal(report.totals.ignoredApprovals.allowedOnce, 1)
  assert.equal(report.totals.approvals.asked, 1)
})

test('orphan approval decisions count only when the decision itself falls inside the selected window', () => {
  const events = [
    rootCall('c1', 'bash', { command: 'git status' }, NOW - H),
    decided('orphan-old', 'allowed-once', NOW - 31 * D),
    decided('orphan-24h', 'rejected', NOW - 2 * D),
    decided('orphan-recent', 'cancelled', NOW - H),
  ]
  const w24 = run([{ sessionId: 's1', events }], { window: '24h' })
  assert.equal(w24.totals.orphanDecided, 1)
  const w7 = run([{ sessionId: 's1', events }], { window: '7d' })
  assert.equal(w7.totals.orphanDecided, 2)
  const w30 = run([{ sessionId: 's1', events }], { window: '30d' })
  assert.equal(w30.totals.orphanDecided, 2)
})
