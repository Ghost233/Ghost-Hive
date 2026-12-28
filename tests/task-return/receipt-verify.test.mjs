import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { recoverResults } from '../../plugin/dsh-ghost-hive/lib/task-return/recover.js'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-receipt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'task')
  fs.writeFileSync(path.join(dir, 'other.txt'), 'unchanged')
  git('add', '.')
  git('commit', '-qm', 'base')
  const baseCommit = git('rev-parse', 'HEAD')
  const start = Date.now() - 2000
  fs.writeFileSync(path.join(dir, 'proof.log'), 'verified')
  git('add', '.')
  git('commit', '-qm', 'candidate')
  const head = git('rev-parse', 'HEAD')
  const intake = { id: 'intake', repoKey: 'github.com/acme/app', number: 1, spaceId: 'space' }
  const issueKey = intake.repoKey + '#1'
  const execution = { ...intake, issueKey, id: 'execution', worktreePath: dir, branch: 'task', baseCommit, sessionId: 'worker',
    seats: [{ deliveryId: 'one', status: 'held' }], deliveries: [{ id: 'one', sessionId: 'worker', status: 'accepted' }] }
  const receipts = []
  const deps = { executionStore: { list: () => [execution], getById: () => execution }, intakeStore: { getTakeover: () => intake },
    reviewStore: { list: () => [] }, adjudicationStore: { list: () => [] }, canActInSpace: () => true,
    taskReturn: { listReturns: async () => receipts, listPendingDecisions: () => [], returnResult: async input => {
      receipts.push({ ...input.assignment, spaceId: 'space', issueKey, sourceSessionId: input.sessionId })
    } } }
  async function recover(evidence, observed = git('rev-parse', 'HEAD'), apply = true, change = () => {}) {
    const args = { reference: 'acme/app#1', evidence, summary: 'finished' }
    const text = 'HIVE-RESULT ' + JSON.stringify({ tool: 'hive_return_task_result', args })
    const events = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: start, type: 'user/message', data: { source: { kind: 'user', rpcId: execution.seats.at(-1).deliveryId } } },
      { seq: 3, type: 'tool/call', data: { turn: 1, step: 1, name: 'bash', callId: 'read', arguments: JSON.stringify({ workdir: dir, command: 'git rev-parse HEAD' }) } },
      { seq: 4, type: 'tool/result', sourceEventSeqs: [3], data: { turn: 1, step: 1, meta: { cwd: dir }, message: { toolCallId: 'read', isError: false, role: 'tool',
        source: { kind: 'tool', callId: 'read' }, content: [{ type: 'text', text: observed + '\n' }] } } },
      { seq: 5, type: 'assistant/message', data: { message: { content: text } } },
      { seq: 6, time: Date.now(), type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    change(events)
    deps.readEvents = async () => events
    return (await recoverResults(deps, apply))[0].status
  }
  return { recover, execution, receipts, git, head, dir, issueKey }
}

test('补收只登记原交办的当前候选及其真实变更文件', async t => {
  const { recover, execution, receipts, head, dir, git } = fixture(t)
  for (const evidence of [[execution.baseCommit], ['missing'], ['other.txt'], ['../proof.log'], [head, 'missing'], ['https://example.org/']]) {
    assert.equal(await recover(evidence), 'unverified', JSON.stringify(evidence))
  }
  assert.equal(await recover([head], execution.baseCommit), 'unverified')
  assert.equal(await recover(['proof.log'], undefined, false), 'found')
  assert.equal(receipts.length, 0)
  git('commit', '--allow-empty', '-qm', 'new head')
  assert.equal(await recover([head]), 'unverified')
  fs.writeFileSync(path.join(dir, 'dirty'), 'other')
  assert.equal(await recover([git('rev-parse', 'HEAD')]), 'unverified')
  assert.equal(receipts.length, 0)
})

test('本轮必须存在可信候选记录，时间相近或其它调用的输出不能绑定 HEAD', async t => {
  const { recover, head, receipts, execution } = fixture(t)
  for (const change of [
    events => { events[3].sourceEventSeqs = [2] },
    events => { events[3].data.meta.cwd = os.tmpdir() },
    events => { events[3].data.message.isError = true },
    events => { events[2].data.arguments = JSON.stringify({ command: 'echo ' + head }) },
    events => { events[3].data.step++ },
    events => { events[3].data.message.source.callId = 'other' },
    events => { events[3].data.message.content[0].text = 'not a candidate' },
    events => { events[3].sourceEventSeqs = '3' },
    events => { events[2].data.arguments = JSON.stringify({ command: 'git rev-parse HEAD', workdir: os.tmpdir() }) },
  ]) assert.equal(await recover([head], head, true, change), 'unverified', String(change))
  assert.equal(receipts.length, 0)
  execution.testRuns = [{ sessionId: 'worker', rootCallId: 'read', callSeq: 3, commandDigest: testCommandDigest('node --test'), exitCode: 0, head, branch: 'task', cwd: execution.worktreePath }]
  const testRun = events => { events[2].data.arguments = JSON.stringify({ command: 'node --test' }) }
  assert.equal(await recover([head], 'tests passed', true, testRun), 'received')
})

test('同会话同工单连续交办分别匹配回执，缺字段不能代替当前交办', async t => {
  const { recover, execution, receipts, head, git, dir, issueKey } = fixture(t)
  assert.equal(await recover([head]), 'received')
  assert.deepEqual(receipts[0], { spaceId: 'space', issueKey, sourceSessionId: 'worker', intakeId: 'intake', executionId: 'execution', deliveryId: 'one' })
  execution.seats[0].status = 'released'
  execution.seats.push({ deliveryId: 'two', status: 'held' })
  execution.deliveries.push({ id: 'two', sessionId: 'worker', status: 'accepted' })
  fs.writeFileSync(path.join(dir, 'proof.log'), 'second')
  git('commit', '-qam', 'second')
  assert.equal(await recover(['proof.log']), 'received')
  assert.equal(await recover(['proof.log']), 'received')
  assert.deepEqual(receipts.map(r => r.deliveryId), ['one', 'two'])
  delete receipts[1].deliveryId
  assert.equal(await recover(['proof.log']), 'unverified')
  assert.equal(receipts.length, 2)
})
