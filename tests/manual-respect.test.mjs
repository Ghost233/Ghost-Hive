// T22 manual-respect unit tests (人工停止 / 连续只读提问 / 明确继续 / 旧排队指令).
// Pure policy: no native host, no model — only the deterministic gate planner,
// the user-turn parser and the resume classifier.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isExplicitContinueText,
  isReadOnlyToolName,
  summarizeUserTurns,
  planManualGate,
  classifyResume,
  planResume,
} from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'

const NOW = '2026-12-22T00:00:00.000Z'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)

function intakeOf(overrides = {}) {
  return {
    repoKey: 'github.com/acme-org/service',
    number: 7,
    issueState: 'OPEN',
    bodyExcerpt: '## 验收标准\n\n- [x] 环境准备\n- [ ] 核心实现\n- [ ] 回归验证',
    bodyTruncated: false,
    plan: { items: [] },
    ...overrides,
  }
}

function recordOf(overrides = {}) {
  return {
    issueKey: 'github.com/acme-org/service#7',
    baseCommit: BASE,
    deliveries: [],
    ...overrides,
  }
}

// Build a native-style event list: one turn with a user message, optional tool
// calls, and a turn end. seq numbers increase in array order.
function turnEvents({ seq, text, turn = 1, endKind = 'completed', rpcId = null, toolNames = [], kind = 'user' }) {
  const events = [{ type: 'turn/start', seq, data: { turn } }]
  const source = { kind }
  if (rpcId !== null) source.rpcId = rpcId
  events.push({
    type: 'user/message', seq: seq + 1,
    data: { content: [{ type: 'text', text }], source },
  })
  toolNames.forEach((name, index) => events.push({ type: 'tool/call', seq: seq + 2 + index, data: { turn, step: index + 1, name } }))
  events.push({ type: 'turn/end', seq: seq + 10, data: { turn, reason: endKind === null ? null : { kind: endKind } } })
  return events
}

test('isExplicitContinueText only matches a full explicit continue instruction', () => {
  assert.equal(isExplicitContinueText('继续'), true)
  assert.equal(isExplicitContinueText('  请继续。 '), true)
  assert.equal(isExplicitContinueText('continue'), true)
  assert.equal(isExplicitContinueText('接着做'), true)
  assert.equal(isExplicitContinueText('继续加一个新功能'), false)
  assert.equal(isExplicitContinueText('先继续看看这个问题再说'), false)
  assert.equal(isExplicitContinueText(''), false)
})

test('isReadOnlyToolName only trusts actually verified tool names, never prefixes', () => {
  assert.equal(isReadOnlyToolName('hive_list_spaces'), true)
  assert.equal(isReadOnlyToolName('hive_list_ready_queue'), true)
  assert.equal(isReadOnlyToolName('hive_query_issue_progress'), true)
  assert.equal(isReadOnlyToolName('hive_resolve_issue_owner'), true)
  assert.equal(isReadOnlyToolName('hive_list_foo'), false) // no future-prefix authorization
  assert.equal(isReadOnlyToolName('bash'), false)
  assert.equal(isReadOnlyToolName('run_code'), false)
  assert.equal(isReadOnlyToolName('hive_takeover_issue'), false)
  assert.equal(isReadOnlyToolName(''), false)
  assert.equal(isReadOnlyToolName('hive_list_spaces', { names: new Set(['other']) }), false)
})

test('summarizeUserTurns splits turns and tags hive deliveries by rpcId and header', () => {
  const events = [
    ...turnEvents({ seq: 100, text: '[HIVE-DISPATCH issue=github.com/acme-org/service#7 dispatch=d-1] 开工', rpcId: 'd-1' }),
    ...turnEvents({ seq: 200, text: '现在进度如何？' }),
    ...turnEvents({ seq: 300, text: '继续', endKind: 'completed' }),
  ]
  const turns = summarizeUserTurns(events, ['d-1'])
  assert.equal(turns.length, 3)
  assert.equal(turns[0].hive, true)
  assert.equal(turns[1].hive, false)
  assert.equal(turns[2].hive, false)
  assert.equal(turns[1].endKind, 'completed')
  // An open turn is skipped entirely.
  const open = summarizeUserTurns([{ type: 'turn/start', seq: 1, data: { turn: 1 } }, { type: 'user/message', seq: 2, data: { content: 'x', source: { kind: 'user' } } }], [])
  assert.equal(open.length, 0)
})

test('planManualGate: nothing provable keeps the gate untouched', () => {
  const { gate, changed } = planManualGate({ gate: null, turns: [], now: NOW })
  assert.equal(gate, null)
  assert.equal(changed, false)
})

test('planManualGate: a stopped hive round latches the manual hold', () => {
  const turns = summarizeUserTurns(turnEvents({ seq: 100, text: '[HIVE-RESUME resume=r-1] 续做', rpcId: 'r-1', endKind: 'stopped' }), ['r-1'])
  const { gate, changed } = planManualGate({ gate: null, turns, now: NOW })
  assert.equal(changed, true)
  assert.equal(gate.active, true)
  assert.equal(gate.reason, 'stopped')
})

test('planManualGate: a completed stale queued instruction never lifts the hold', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const staleTurns = summarizeUserTurns(turnEvents({ seq: 200, text: 'hive stale', rpcId: 'd-2' }), ['d-1', 'd-2'])
  const after = planManualGate({ gate: held, turns: staleTurns, now: NOW })
  assert.equal(after.changed, false)
  assert.equal(after.gate.active, true)
  assert.equal(after.gate.reason, 'stopped')
})

test('planManualGate: two consecutive read-only questions latch questioning; one does not', () => {
  const one = summarizeUserTurns(turnEvents({ seq: 100, text: '现在进度如何？' }), [])
  const afterOne = planManualGate({ gate: null, turns: one, now: NOW })
  assert.equal(afterOne.gate.active, false)
  const two = [
    ...one,
    ...summarizeUserTurns(turnEvents({ seq: 200, text: '验收还剩几项？', toolNames: ['hive_query_issue_progress'] }), []),
  ]
  const afterTwo = planManualGate({ gate: null, turns: two, now: NOW })
  assert.equal(afterTwo.gate.active, true)
  assert.equal(afterTwo.gate.reason, 'questioning')
})

test('planManualGate: a write-like user turn resets the read-only run', () => {
  const turns = [
    ...summarizeUserTurns(turnEvents({ seq: 100, text: '问题一' }), []),
    ...summarizeUserTurns(turnEvents({ seq: 200, text: '顺手改一下配置', toolNames: ['run_code'] }), []),
    ...summarizeUserTurns(turnEvents({ seq: 300, text: '问题二' }), []),
  ]
  const { gate } = planManualGate({ gate: null, turns, now: NOW })
  assert.equal(gate.active, false)
})

test('planManualGate: one explicit continue lifts once and is consumed by its native round', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const continueTurns = summarizeUserTurns(turnEvents({ seq: 200, text: '继续' }), [])
  const lifted = planManualGate({ gate: held, turns: continueTurns, now: NOW })
  assert.equal(lifted.gate.active, false)
  assert.equal(lifted.gate.untilSeq, 201)
  // The same continue can never lift again (no new continue since the horizon).
  const replay = planManualGate({ gate: lifted.gate, turns: [...stopTurns, ...continueTurns], now: NOW })
  assert.equal(replay.gate.active, false)
  assert.equal(replay.changed, false)
  // A new stop after the horizon latches again, and a second continue lifts once more.
  const stop2 = summarizeUserTurns(turnEvents({ seq: 300, text: 'hive', rpcId: 'd-2', endKind: 'stopped' }), ['d-1', 'd-2'])
  const reheld = planManualGate({ gate: lifted.gate, turns: stop2, now: NOW }).gate
  assert.equal(reheld.active, true)
  const continue2 = summarizeUserTurns(turnEvents({ seq: 400, text: '请继续。' }), [])
  const lifted2 = planManualGate({ gate: reheld, turns: continue2, now: NOW })
  assert.equal(lifted2.gate.active, false)
  assert.equal(lifted2.gate.untilSeq, 401)
})

test('planManualGate: a continue the user immediately stops is itself a fresh stop', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const abortedContinue = summarizeUserTurns(turnEvents({ seq: 200, text: '继续', endKind: 'aborted' }), [])
  const after = planManualGate({ gate: held, turns: abortedContinue, now: NOW }).gate
  assert.equal(after.active, true)
  assert.equal(after.reason, 'stopped')
  assert.equal(after.untilSeq, 201)
})

test('planManualGate: an open turn changes nothing (proves nothing yet)', () => {
  const gate = { active: true, reason: 'stopped', untilSeq: null, updatedAt: NOW }
  const open = [{ type: 'turn/start', seq: 500, data: { turn: 9 } }, { type: 'user/message', seq: 501, data: { content: '继续', source: { kind: 'user' } } }]
  const { gate: next, changed } = planManualGate({ gate, turns: summarizeUserTurns(open, []), now: NOW })
  assert.equal(changed, false)
  assert.equal(next.active, true)
  const openTurns = summarizeUserTurns(open, [], { includeOpen: true })
  assert.equal(openTurns.length, 1)
  assert.equal(openTurns[0].kind, 'user')
  assert.equal(openTurns[0].endKind, null)
})

test('planManualGate: questioning latches again after a continue followed by two read-only questions', () => {
  const turns = [
    ...summarizeUserTurns(turnEvents({ seq: 100, text: '继续' }), []),
    ...summarizeUserTurns(turnEvents({ seq: 200, text: '问题一' }), []),
    ...summarizeUserTurns(turnEvents({ seq: 300, text: '问题二', toolNames: ['hive_list_spaces'] }), []),
  ]
  const { gate } = planManualGate({ gate: null, turns, now: NOW })
  assert.equal(gate.active, true)
  assert.equal(gate.reason, 'questioning')
})

test('classifyResume: an active manual gate keeps the issue stopped even with new evidence', () => {
  const record = recordOf({
    resume: { headCommit: BASE, checkedCount: 1, attempts: 1 },
    manualGate: { active: true, reason: 'stopped', untilSeq: null, updatedAt: NOW },
  })
  const result = classifyResume({ record, intake: intakeOf(), evidence: { headCommit: HEAD, issueState: 'OPEN' } })
  assert.equal(result.state, 'stopped')
  assert.match(result.reason, /人工停止/)
})

test('classifyResume: an active questioning gate stays stopped after two read-only questions', () => {
  const record = recordOf({
    resume: { headCommit: BASE, checkedCount: 1, attempts: 1 },
    manualGate: { active: true, reason: 'questioning', untilSeq: null, updatedAt: NOW },
  })
  const result = classifyResume({ record, intake: intakeOf(), evidence: { headCommit: HEAD, issueState: 'OPEN' } })
  assert.equal(result.state, 'stopped')
  assert.match(result.reason, /只读提问/)
})

test('classifyResume: an inactive gate lets a stopped-but-lifted round resume from new evidence', () => {
  const record = recordOf({
    deliveries: [{ id: 'd-1', status: 'observed', endKind: 'stopped', userSeq: 10 }],
    resume: { headCommit: BASE, checkedCount: 1, attempts: 1 },
    manualGate: { active: false, reason: null, untilSeq: 201, updatedAt: NOW },
  })
  const result = classifyResume({ record, intake: intakeOf(), evidence: { headCommit: HEAD, issueState: 'OPEN', commitProgress: 'advanced' } })
  assert.equal(result.state, 'resumable')
})

test('classifyResume: no gate keeps the legacy stopped behavior (offline compat)', () => {
  const record = recordOf({ deliveries: [{ id: 'd-1', status: 'observed', endKind: 'stopped', userSeq: 10 }] })
  const result = classifyResume({ record, intake: intakeOf(), evidence: { headCommit: HEAD, issueState: 'OPEN' } })
  assert.equal(result.state, 'stopped')
})

test('planManualGate: runtime-context "继续" never lifts (source.kind must be user)', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const runtimeContinue = summarizeUserTurns(turnEvents({ seq: 200, text: '继续', kind: 'runtime-context' }), [])
  const after = planManualGate({ gate: held, turns: runtimeContinue, now: NOW })
  assert.equal(after.gate.active, true)
  assert.equal(after.changed, false)
})

test('planManualGate: a long "继续……先别恢复" message never lifts (full text, no truncation)', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const longText = '继续' + ' '.repeat(510) + '先别恢复自动派发'
  const longTurn = summarizeUserTurns(turnEvents({ seq: 200, text: longText }), [])
  assert.ok(longTurn[0].text.length > 500)
  const after = planManualGate({ gate: held, turns: longTurn, now: NOW })
  assert.equal(after.gate.active, true)
  assert.equal(after.changed, false)
})

test('planManualGate: a genuine user non-continue message never lifts a stopped hold', () => {
  const stopTurns = summarizeUserTurns(turnEvents({ seq: 100, text: 'hive', rpcId: 'd-1', endKind: 'stopped' }), ['d-1'])
  const held = planManualGate({ gate: null, turns: stopTurns, now: NOW }).gate
  const note = summarizeUserTurns(turnEvents({ seq: 200, text: '先别动，我确认一下结果' }), [])
  const after = planManualGate({ gate: held, turns: note, now: NOW })
  assert.equal(after.gate.active, true)
  assert.equal(after.changed, false)
})

test('summarizeUserTurns: system context never masks the following user message', () => {
  const [start, user, end] = turnEvents({ seq: 200, text: '现在进度如何？', kind: 'user' })
  const events = [
    ...turnEvents({ seq: 100, text: '继续', kind: 'runtime-context' }),
    start,
    { ...user, data: { ...user.data, source: { kind: 'runtime-context' } } },
    { ...user, seq: user.seq + 1 },
    end,
  ]
  const turns = summarizeUserTurns(events, [])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].kind, 'user')
  assert.equal(turns[0].userSeq, user.seq + 1)
})

test('planResume: a lifted continue still needs new evidence; the lift is not a blank cheque', () => {
  const record = recordOf({
    deliveries: [{ id: 'd-1', status: 'observed', endKind: 'stopped', userSeq: 10 }],
    manualGate: { active: false, reason: null, untilSeq: 201, updatedAt: NOW },
  })
  const noEvidence = planResume({ record, intake: intakeOf(), evidence: { headCommit: BASE, issueState: 'OPEN', commitProgress: 'same' } })
  assert.equal(noEvidence.action, 'skip')
  assert.equal(noEvidence.state, 'no-evidence')
})
