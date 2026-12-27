import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeManagerContinueIntent, summarizeExecutionGate, renderExecutionGateSummary } from '../plugin/dsh-ghost-hive/lib/manager-control.js'
import { assertSpaceManagerSession } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { readCurrentTurnUserText } from '../plugin/dsh-ghost-hive/lib/github-issue.js'

test('manager continue intent accepts only an explicit continue with the exact matching full reference', () => {
  assert.equal(analyzeManagerContinueIntent('继续 acme-org/service#12', 'acme-org/service#12').allowed, true)
  assert.equal(analyzeManagerContinueIntent('请明确继续 https://github.com/acme-org/service/issues/12', 'https://github.com/acme-org/service/issues/12').allowed, true)
  assert.equal(analyzeManagerContinueIntent('继续 acme-org/service#12，另一单先不动', 'acme-org/service#12').allowed, true)
  const bad = [
    ['继续 #12', 'short ref'],
    ['继续', 'no ref'],
    ['继续 acme-org/service#12 吗？', 'question mark'],
    ['请问是否继续 acme-org/service#12', 'question word'],
    ['讨论一下继续 acme-org/service#12', 'discussion'],
    ['不要继续 acme-org/service#12', 'negated'],
    ['先别继续 acme-org/service#12', 'deferred negation'],
    ['暂不继续 acme-org/service#12', 'paused negation'],
    ['会议纪要里写了继续 acme-org/service#12', 'reported speech'],
    ['等测试完成后再继续 acme-org/service#12', 'conditional'],
    ['继续 acme-org/service#12 之前先检查状态', 'deferred'],
    ['Why was resume acme-org/service#12 mentioned', 'question without punctuation'],
    ['“继续 acme-org/service#12”', 'quotation'],
    ['继续 acme-org/other#12', 'different repo'],
    ['继续 acme-org/service#13', 'different number'],
    ['继续 acme-org/service#12 以及 acme-org/other#13', 'two full refs'],
    ['继续 acme-org/service#12 和 #13', 'second bare ref'],
    ['', 'empty'],
  ]
  for (const [text, label] of bad) {
    assert.equal(analyzeManagerContinueIntent(text, 'acme-org/service#12').allowed, false, label)
  }
  assert.throws(() => analyzeManagerContinueIntent('继续 #12', '#12'), /完整 GitHub 工单引用/)
})

test('manager continuation only accepts a native user message from an open turn', async () => {
  const events = [
    { type: 'turn/start' },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续 acme-org/service#12' }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '继续 acme-org/other#12' }] } },
  ]
  const agent = { session: { readEvents: async () => events } }
  assert.equal(await readCurrentTurnUserText(agent, { requireOpen: true }), '继续 acme-org/service#12')
  events.push({ type: 'turn/end' })
  assert.equal(await readCurrentTurnUserText(agent, { requireOpen: true }), '')
})

test('progress distinguishes an active external wait from its explicit release without exposing free text', () => {
  const issueKey = 'github.com/org/repo#3'
  const registeredAt = '2026-12-26T14:16:32.992Z'
  const resolvedAt = '2026-12-26T14:19:01.000Z'
  const wait = { issueKey, sessionId: 'exec', active: true, registeredAt, resolvedAt: null, condition: 'private note' }
  const record = { issueKey, sessionId: 'exec', registeredWait: wait, manualGate: { active: true, reason: 'stopped' } }
  const snapshot = structuredClone(record)
  const summary = summarizeExecutionGate(record)
  assert.deepEqual(record, snapshot)
  assert.doesNotMatch(JSON.stringify(summary), /private note/)
  const text = renderExecutionGateSummary(summary).join('\n')
  assert.match(text, /等待仍有效.*14:16:32.*执行者/)
  assert.match(text, /人工停止/)
  const released = summarizeExecutionGate({ ...record, registeredWait: { ...wait, active: false, resolvedAt } })
  assert.match(renderExecutionGateSummary(released).join('\n'), /等待已解除.*14:19:01/)
  assert.equal(released.gateActive, true)
  assert.equal(summarizeExecutionGate({ ...record, issueKey: 'other' }).registeredWait, undefined)
})

test('summarizeExecutionGate and renderExecutionGateSummary expose manual stop read-only', () => {
  const stopped = summarizeExecutionGate({ sessionId: 's-exec', seats: [{ status: 'released' }], manualGate: { active: true, reason: 'stopped' } })
  assert.equal(stopped.gateActive, true)
  assert.equal(stopped.seat, 'released')
  assert.ok(renderExecutionGateSummary(stopped).join('\n').includes('人工停止'))
  const questioning = summarizeExecutionGate({ sessionId: 's-exec', seats: [{ status: 'released' }], manualGate: { active: true, reason: 'questioning' } })
  assert.ok(renderExecutionGateSummary(questioning).join('\n').includes('连续只读提问保持停止'))
  assert.equal(summarizeExecutionGate(null).present, false)
  const openGate = summarizeExecutionGate({ sessionId: 's-exec', seats: [{ status: 'held' }], manualGate: { active: false } })
  assert.equal(openGate.gateActive, false)
})

test('assertSpaceManagerSession requires same space workspace and the recorded manager main session', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-mgr-auth-'))
  try {
    const wsDir = path.join(root, 'ws')
    fs.mkdirSync(wsDir)
    const realDir = fs.realpathSync(wsDir)
    const space = { id: 's1', name: 'S1', repo: { workspaceId: 'ws1', workspacePath: realDir, remote: { host: 'github.com', owner: 'acme-org', repo: 'service' } } }
    const registry = { get: id => id === 'ws1' ? { id: 'ws1', path: realDir, sessionIds: ['mgr-1', 'other-1'] } : null }
    const intakeStore = { listTakeovers: () => [{ spaceId: 's1', mainSessionId: 'mgr-1' }] }
    const agentOf = (id, header = {}) => ({ session: { id, header: { cwd: realDir, ...header } } })
    const args = { listSpaces: () => [space], workspaceRegistry: registry, intakeStore, existing: { spaceId: 's1', mainSessionId: 'mgr-1' } }
    assert.equal(assertSpaceManagerSession({ ...args, agent: agentOf('mgr-1') }).space.id, 's1')
    assert.throws(() => assertSpaceManagerSession({ ...args, agent: agentOf('other-1') }), /总管主会话已记录为/)
    assert.throws(() => assertSpaceManagerSession({ ...args, agent: agentOf('outsider') }), /不属于接管来源空间/)
    assert.throws(() => assertSpaceManagerSession({ ...args, agent: agentOf('mgr-1', { parentSession: 'p' }) }), /原生主会话/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
