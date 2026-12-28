import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bootPlugin, createNativeHost, waitFor } from './automation/helpers.mjs'
import { openLifecycleGate, reconcileDisableWindow } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { testCommandDigest } from '../plugin/dsh-ghost-hive/lib/review.js'

test('load pairs offline test events without treating current HEAD or assistant text as test evidence', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-load-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  const repo = path.join(dir, 'repo')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'initial'])
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const repoKey = 'github.com/acme-org/service-alpha'
  const { record } = store.acquireSeat({
    space: { id: 'space-a', name: 'test' },
    intake: { repoKey, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    slot: { slotId: 'slot-1', status: 'granted', spaceId: 'space-a', issueKey: repoKey + '#1' },
  })
  store.update(record.id, next => {
    next.sessionId = next.originalSessionId = 'session-1'
    next.sessions.push({ sessionId: next.sessionId, replaces: null, reason: 'initial', at: new Date().toISOString() })
    next.worktreePath = repo
    next.deliveries.push({ id: 'delivery-1', sessionId: next.sessionId, status: 'accepted', endKind: null })
    next.branch = 'main'
  })
  const host = createNativeHost()
  const sessionId = 'session-1'
  host.sessionController.state = async () => ({ running: false, queue: [] })
  host.sessionController.list = async () => ({ items: [{ sessionId }] })
  const events = host.recordsBySession[sessionId] = []
  function add(type, data) {
    const seq = events.length + 1
    events.push({ seq, type, sessionId, data: { turn: 1, step: 1, ...data } })
    return seq
  }
  add('turn/start', {})
  add('user/message', { source: { kind: 'user', rpcId: 'delivery-1' } })
  for (const kind of ['runtime-context', 'skill-catalog', 'time-context']) add('user/message', { source: { kind } })
  function run(id, code, candidate, source = id) {
    const command = 'node --test ' + id + ' # private-fixture'
    const args = { description: '[HIVE-TEST] check', command, workdir: repo }
    const callSeq = add('tool/call', { name: 'bash', arguments: JSON.stringify(args), callId: id })
    if (candidate) store.recordTestRun({ executionId: record.id, spaceId: record.spaceId, sessionId, rootCallId: id, callSeq,
      commandDigest: testCommandDigest(command), cwd: fs.realpathSync(repo), head: candidate, branch: 'main', exitCode: code })
    if (code !== null) add('tool/result', { message: { role: 'tool', toolCallId: id, source: { kind: 'tool', callId: source }, isError: false,
      content: [{ type: 'text', text: 'private-fixture\n[exit code: 0]\n[exit code: ' + code + ']' }] } })
    return testCommandDigest(command)
  }
  const current = run('bound', 0, head)
  const old = run('old', 0, 'a'.repeat(head.length))
  const offline = run('offline', 9)
  events.at(-1).data.meta = { cwd: repo }
  function nativeSuccess(id, cwd) {
    const digest = run(id, 0)
    const result = events.at(-1).data
    result.meta = { cwd }
    result.message.content = [{ type: 'text', text: '✔ offline.test.mjs\nℹ pass 1' }]
    return digest
  }
  const success = nativeSuccess('success', repo)
  const noMeta = nativeSuccess('no-meta', repo)
  delete events.at(-1).data.meta
  const invalidStep = nativeSuccess('invalid-step', repo)
  events.at(-1).data.step = events.at(-2).data.step = 'not-a-step'
  const background = nativeSuccess('background-request', repo)
  events.at(-2).data.arguments = JSON.stringify({ ...JSON.parse(events.at(-2).data.arguments), run_in_background: true })
  const wrongCwd = nativeSuccess('wrong-cwd', dir)
  const invalid = [{ timedOut: true }, { aborted: true }, { signal: 'SIGKILL' }, { stopped: true },
    { kind: 'background' }, { kind: 'promoted' }, { jobId: 'job' }, { cwd: '.' }, { cwd: '' }].map((meta, i) => {
    const digest = nativeSuccess('invalid-' + i, repo)
    Object.assign(events.at(-1).data.meta, meta)
    return digest
  })
  for (const text of ['[still running after 100ms; moved to background job bash-daa048884d0a4ecc]',
    '(no output)\n[killed by signal: SIGTERM]', 'started background job bash-123',
    '[timed out after 100ms]\n[exit code: 1]', '[stopped: user]\n[exit code: 1]',
    '[sandbox: file access denied under workspace-write mode]\n[exit code: 1]']) {
    invalid.push(nativeSuccess('footer-' + invalid.length, repo))
    events.at(-1).data.message.content = [{ type: 'text', text }]
  }
  const failed = nativeSuccess('failed', repo)
  events.at(-1).data.message.isError = true
  const forged = run('forged', 0, null, 'different')
  const missing = run('missing', null)
  const other = run('other', 0, head)
  events.at(-2).data.arguments = JSON.stringify({ ...JSON.parse(events.at(-2).data.arguments), workdir: dir })
  const nested = { rootCallId: 'root', parentCallId: 'root', subCallId: 'inner', name: 'bash',
    arguments: { command: '# [HIVE-TEST]\nnode --test nested', workdir: repo } }
  add('tool/call', { name: 'run_code', callId: 'root' })
  add('tool/ptc-dispatch-start', nested)
  add('tool/ptc-dispatch', { ...nested, isError: false, content: [{ type: 'text', text: '[exit code: 2]' }] })
  const repeated = { ...nested, rootCallId: 'repeat', parentCallId: 'repeat', arguments: { command: '# [HIVE-TEST]\nnode --test twice' } }
  const callSeq = add('tool/call', { name: 'run_code', callId: 'repeat' })
  const digest = testCommandDigest(repeated.arguments.command)
  store.recordTestRun({ executionId: record.id, spaceId: record.spaceId, sessionId, rootCallId: 'repeat', callSeq,
    commandDigest: digest, cwd: fs.realpathSync(repo), head, branch: 'main', exitCode: 0 })
  for (const code of [1, 0]) {
    const inner = { ...repeated, subCallId: 'repeat-' + code }
    add('tool/ptc-dispatch-start', inner)
    add('tool/ptc-dispatch', { ...inner, isError: false, content: [{ type: 'text', text: '[exit code: ' + code + ']' }] })
  }
  add('assistant/message', { message: { content: [{ type: 'text', text: '[exit code: 0]' }] } })
  add('user/message', { source: { kind: 'user' } })
  const followUp = run('follow-up', 0)
  add('turn/end', {})
  add('turn/start', { turn: 2 })
  add('user/message', { turn: 2 })
  run('unrelated', 0)
  const before = store.getById(record.id)
  const plugin = bootPlugin(dir, {}, {}, host)
  t.after(() => plugin.gracefulDispose())
  await waitFor(() => gate.phase() === 'awaiting-manual-resume')
  const report = gate.snapshot().reconciliations.at(-1)
  const { tests } = report.entries[0]
  const repeats = tests.filter(item => item.commandDigest === digest)
  assert.deepEqual(repeats.map(item => item.exitCode), [1, 0])
  assert.ok(repeats.every(item => item.status === 'unverified' && item.head === null))
  assert.equal(tests.length, 13 + invalid.length)
  const byDigest = digest => tests.find(item => item.commandDigest === digest)
  assert.equal(byDigest(followUp), undefined)
  assert.equal(byDigest(background), undefined)
  assert.equal(byDigest(invalidStep), undefined)
  assert.equal(byDigest(noMeta).exitCode, null)
  assert.equal(byDigest(current).status, 'verified')
  assert.equal(byDigest(old).status, 'unverified')
  assert.equal(byDigest(offline).exitCode, 9)
  assert.equal(byDigest(success).exitCode, 0)
  assert.equal(byDigest(success).status, 'unverified')
  assert.equal(byDigest(success).head, null)
  assert.equal(byDigest(wrongCwd).exitCode, null)
  assert.equal(byDigest(failed).exitCode, null)
  for (const digest of invalid) assert.equal(byDigest(digest).exitCode, null)
  assert.equal(byDigest(offline).head, null)
  assert.equal(byDigest(other).status, 'unverified')
  const inner = byDigest(testCommandDigest(nested.arguments.command))
  assert.equal(inner.exitCode, 2)
  assert.equal(inner.status, 'unverified')
  for (const digest of [missing, forged]) {
    assert.equal(byDigest(digest).exitCode, null)
    assert.equal(byDigest(digest).status, 'unverified')
  }
  assert.ok(report.unverified.includes(record.issueKey))
  assert.doesNotMatch(JSON.stringify(report), /private-fixture/)
  assert.deepEqual(openExecutionStore(path.join(dir, 'executions.json')).getById(record.id), before)
})

test('nested Bash inherits only a unique live run_code root in the assigned turn', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-ptc-')))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const sessionId = 'worker'
  const delivery = { sessionId, id: 'assignment', status: 'accepted' }
  const record = { sessionId, worktreePath: cwd, deliveries: [delivery] }
  const command = '# [HIVE-TEST]\nnode --test offline.test.mjs'
  const root = { type: 'tool/call', data: { turn: 1, step: 1, name: 'run_code', callId: 'root' } }
  const sub = { rootCallId: 'root', parentCallId: 'root', subCallId: 'root:ptc:1', name: 'bash', arguments: { command, workdir: cwd } }
  const start = { type: 'tool/ptc-dispatch-start', data: sub }
  const finish = { type: 'tool/ptc-dispatch', data: { ...sub, isError: false, meta: { cwd }, content: [{ type: 'text', text: 'passed' }] } }
  const close = { type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'root', isError: false,
    source: { kind: 'tool', callId: 'root' }, content: [{ type: 'text', text: 'passed' }] } } }
  const assigned = { type: 'user/message', data: { source: { kind: 'user', rpcId: delivery.id } } }
  async function check(...body) {
    const events = [{ type: 'turn/start', data: { turn: 1 } }, assigned, ...body].map((e, i) => ({ sessionId, seq: i + 1, ...e }))
    const report = await reconcileDisableWindow({
      window: { inFlight: [{ issueKey: 'org/repo#1', sessionId, deliveries: [delivery] }] },
      executionStore: { getByIssue: () => record },
      nativeState: async () => ({ events, worktree: { toplevel: cwd } }),
    })
    return report.entries[0].tests
  }
  assert.deepEqual(await check(root, start, finish, close), [{ nativeSeq: 4, commandDigest: testCommandDigest(command),
    head: null, exitCode: 0, status: 'unverified' }])
  const changed = fields => ({ ...finish, data: { ...finish.data, ...fields } })
  assert.equal((await check(root, start, changed({ arguments: { workdir: cwd, command } })))[0].exitCode, 0)
  for (const body of [
    [root, start, finish, changed({ rootCallId: 'other' })],
    [root, start, { ...finish, sessionId: 'foreign' }],
    [root, start, changed({ turn: 2 })],
    [root, start, changed({ meta: { cwd: path.dirname(cwd) } })],
    [start, finish], [root, close, start, finish], [root, start, close, finish],
    [root, start, finish, root], [root, start, start, finish], [root, start, finish, finish],
    [root, start, changed({ isError: true })], [root, start, changed({ parentCallId: 'other' })],
    [root, start, changed({ step: 2 })], [root, start, changed({ rootCallId: 'other' })],
    [root, start, changed({ arguments: { command: 'other' } })],
    [root, start, changed({ content: [{ type: 'text', text: '[killed by signal: SIGTERM]' }] })],
    [root, start, { type: 'turn/end', data: { turn: 1 } }, { type: 'turn/start', data: { turn: 2 } }, assigned, finish],
  ]) assert.ok((await check(...body)).every(item => item.exitCode === null && item.status === 'unverified'), JSON.stringify(body))
})
