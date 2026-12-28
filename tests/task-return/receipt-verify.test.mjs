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
  async function inspectResult(evidence, observed = git('rev-parse', 'HEAD'), apply = true, change = () => {}) {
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
    return (await recoverResults(deps, apply))[0]
  }
  const recover = async (...options) => (await inspectResult(...options)).status
  return { recover, inspectResult, execution, receipts, git, head, dir, issueKey }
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
function nestedHead(events, command = 'git log -1 --format=%H') {
  const root = events[2].data
  const outer = events[3].data
  const inner = { rootCallId: root.callId, parentCallId: root.callId, subCallId: 'inner', name: 'bash',
    arguments: { workdir: outer.meta.cwd, command } }
  root.name = 'run_code'
  root.arguments = '{}'
  const text = outer.message.content[0].text
  events.splice(3, 0, { type: 'tool/ptc-dispatch-start', data: inner },
    { type: 'tool/ptc-dispatch', data: { ...inner, meta: { cwd: outer.meta.cwd }, isError: false, content: [{ type: 'text', text }] } })
  events.forEach((event, i) => { event.seq = i + 1 })
}

test('嵌套 Bash 以原生子调用结果验证候选，拒绝拼接、错根、伪造或重复返回', async t => {
  const { inspectResult, receipts, head } = fixture(t)
  for (const mutate of [
    e => { e[4].data.rootCallId = 'other' }, e => { e[4].data.subCallId = 'unknown' },
    e => { e[4].data.isError = true }, e => { e[4].data.content[0].text = 'forged' },
    e => { e[3].data.arguments.command += ' && echo ' + head },
    e => { e.splice(5, 0, structuredClone(e[4])); e.forEach((item, i) => { item.seq = i + 1 }) },
  ]) {
    const row = await inspectResult([head], head, true, e => { nestedHead(e); mutate(e) })
    assert.equal(row.status, 'unverified', String(mutate))
    assert.notEqual(row.reason, 'missing-proof')
  }
  assert.equal(receipts.length, 0)
  const missing = await inspectResult([head], head, true, e => { nestedHead(e); delete e[4].data.content })
  assert.equal(missing.status, 'unverified')
  assert.equal(missing.reason, 'missing-proof')
  const row = await inspectResult([head], head, true, e => { nestedHead(e); e[5].data.message.content[0].text = 'model output' })
  assert.equal(row.status, 'received')
})

test('同仓 Actions、PR 和 Issue 链接可补问，混合证据中的冲突或凭据禁止补问', async t => {
  const { head, execution, inspectResult, receipts } = fixture(t)
  const repo = 'https://github.com/Acme/App/'
  for (const route of ['actions/runs/123', 'actions/runs/123/job/456#step:2:1', 'pull/12', 'pull/12/files', 'issues/1#issuecomment-123', 'pull/12/checks?check_run_id=234', 'actions/runs/123?pr=12']) {
    const row = await inspectResult([head, repo + route])
    assert.equal(row.status, 'unverified', route)
    assert.equal(row.reason, 'missing-proof', route)
  }
  for (const invalid of [repo + 'commit/' + execution.baseCommit, repo + 'commit/not-a-sha', repo + 'pull/12/commits/' + execution.baseCommit,
    'https://ci.example.org/run/1?access_token=example', repo + 'actions/runs/123?access_token=example', repo + 'pull/12#token=example', repo + 'pull/../pull/12',
    repo.replace('Acme', 'other') + 'pull/12', repo.replace('github.com', 'github.com.evil.test') + 'actions/runs/123',
    repo.replace('github.com', 'user@github.com') + 'pull/12', repo.replace('https:', 'http:') + 'pull/12']) {
    const row = await inspectResult([head, repo + 'pull/12', invalid])
    assert.equal(row.status, 'unverified', invalid)
    assert.notEqual(row.reason, 'missing-proof', invalid)
  }
  assert.equal(receipts.length, 0)
})

test('本仓本候选 GitHub 提交链接和文件证据逐项核验，不访问外部地址', async t => {
  const { head, dir, inspectResult, execution, receipts } = fixture(t)
  const url = 'https://github.com/acme/app/commit/' + head
  for (const invalid of [url.replace('/app/', '/other/'), url.replace(head, execution.baseCommit), url.replace('github.com', 'github.com@evil.test'), url + '/other', execution.baseCommit, '../escape']) {
    const row = await inspectResult([url, invalid])
    assert.equal(row.status, 'unverified')
    assert.notEqual(row.reason, 'missing-proof')
  }
  const unrelated = await inspectResult([url, 'other.txt'])
  assert.equal(unrelated.status, 'unverified')
  assert.notEqual(unrelated.reason, 'missing-proof')
  const gap = await inspectResult([url, 'https://ci.example.org/run/12'])
  assert.equal(gap.status, 'unverified')
  assert.equal(gap.reason, 'missing-proof')
  assert.equal(receipts.length, 0)
  const row = await inspectResult([head, url, path.join(dir, 'proof.log')], head, true, e => {
    e[2].data.arguments = JSON.stringify({ command: 'git log -1 --format=%H', workdir: dir })
  })
  assert.equal(row.status, 'received')
})

test('缺失原生候选证明时保留待核实，只允许补问真实缺口', async t => {
  const { head, inspectResult, receipts, execution } = fixture(t)
  const withoutCall = e => { e.splice(2, 2); e.forEach((event, i) => { event.seq = i + 1 }) }
  const gap = await inspectResult([head], head, true, withoutCall)
  assert.equal(gap.status, 'unverified')
  assert.equal(gap.reason, 'missing-proof')
  assert.notEqual((await inspectResult([execution.baseCommit], head, true, withoutCall)).reason, 'missing-proof')
  assert.equal(receipts.length, 0)
})

test('忽略目录内的本地报告须有原生读取见证且内容与候选一致', async t => {
  const { head, dir, inspectResult, receipts } = fixture(t)
  const file = path.join(dir, 'test-report.log')
  fs.appendFileSync(path.join(dir, '.git/info/exclude'), '\ntest-report.log\n')
  const body = 'validated ' + head + '\n'
  fs.writeFileSync(file, body)
  const readReport = events => {
    const call = { type: 'tool/call', data: { turn: 1, step: 2, name: 'read', callId: 'read-report', arguments: JSON.stringify({ file_path: file }) } }
    const output = { type: 'tool/result', sourceEventSeqs: [5], data: { turn: 1, step: 2, message: { toolCallId: 'read-report', isError: false, role: 'tool',
      source: { kind: 'tool', callId: 'read-report' }, content: [{ type: 'text', text: body }] } } }
    events.splice(4, 0, call, output)
    events.forEach((event, i) => { event.seq = i + 1 })
  }
  assert.equal((await inspectResult([file])).reason, 'missing-proof')
  fs.writeFileSync(file, body + 'changed')
  const stale = await inspectResult([head, file], head, true, readReport)
  assert.equal(stale.status, 'unverified')
  assert.notEqual(stale.reason, 'missing-proof')
  assert.equal(receipts.length, 0)
  fs.writeFileSync(file, body)
  assert.equal((await inspectResult([head, file], head, true, readReport)).status, 'received')
})
