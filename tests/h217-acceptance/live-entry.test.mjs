import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'

const entry = fileURLToPath(new URL('../../scripts/h217-live/launch.mjs', import.meta.url))
test('live fixture requires an explicit mode before creating a profile or starting models', () => {
  for (const args of [[], ['--live', '--check-host'], ['--resume']]) {
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /--check-host.*--live/)
  }
})

test('live exit requires an idle acknowledgment before the deadline, even when the host exits cleanly', async t => {
  const { EventEmitter } = await import('node:events')
  const { monitorTrial } = await import('../../scripts/h217-live/monitor.mjs')
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  async function run({ mode = '--live', files = ['handoff.lock', 'accepted.json', 'stop'], ack, elapsed = 0, code = 0 }) {
    const pipe = new EventEmitter()
    const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, pipe], exitCode: null,
      kill(signal) { assert.equal(signal, 'SIGTERM'); this.killed = true } })
    const done = monitorTrial(child, mode, name => files.includes(name))
    t.mock.timers.tick(elapsed)
    if (ack) pipe.emit('data', Buffer.from(ack))
    child.exitCode = code
    child.emit('exit', code)
    return done
  }
  assert.equal(await run({}), 1)
  assert.equal(await run({ ack: 'S', elapsed: 21 * 60000 }), 0)
  assert.equal(await run({ ack: 'S', elapsed: 30 * 60000 }), 124)
  assert.equal(await run({ ack: 'C' }), 1)
  assert.equal(await run({ ack: 'S', files: ['handoff.lock', 'accepted.json'] }), 1)
  assert.equal(await run({ ack: 'S', code: 1 }), 1)
  assert.equal(await run({ ack: 'S', files: ['handoff.lock', 'accepted.json', 'stop', 'error.json'] }), 1)
  const probe = { mode: '--check-host', ack: 'C', files: ['host-checked.json'] }
  assert.equal(await run(probe), 0)
  assert.equal(await run({ ...probe, elapsed: 90000 }), 124)
  assert.equal(await run({ ...probe, files: [...probe.files, 'handoff.lock'] }), 1)
})

test('passive observation distinguishes context from queued work without retaining message bodies', async () => {
  const { queueCounts } = await import('../../scripts/h217-live/probe/index.js')
  const notice = { placement: 'context', content: [{ type: 'text', text: 'private message' }] }
  assert.deepEqual(queueCounts({ queue: [notice, { placement: 'queued' }, { placement: 'steering' }, {}], pendingInput: ['question'] }),
    { contextCount: 1, workCount: 3, pendingCount: 1 })
  assert.deepEqual(queueCounts({ queue: [notice], pendingInput: [] }), { contextCount: 1, workCount: 0, pendingCount: 0 })
  assert.deepEqual(queueCounts({ queue: null }), { contextCount: null, workCount: null, pendingCount: null })
})

test('observation keeps direct child histories, page addresses and child state in the idle check', async () => {
  const { observeSessions, confirmIdle } = await import('../../scripts/h217-live/probe/index.js')
  const items = [{ sessionId: 'manager' }, { sessionId: 'child', origin: 'subagent', parentSessionId: 'manager' },
    { sessionId: 'fork', origin: 'fork', parentSessionId: 'manager' }]
  const addresses = []
  const ctl = {
    list: async () => ({ items }),
    events: async ({ address, beforeSeq }) => {
      addresses.push(address)
      if (address.sessionId === 'child') throw Error('subagent Sessions require their durable parent address')
      const seq = beforeSeq === undefined ? 2 : 1
      return { records: [{ type: 'event', event: { seq, type: 'turn/end' } }], hasMore: seq === 2 }
    },
    state: async ({ sessionId }) => ({ running: sessionId === 'child', cursor: 2, queue: [], pendingInput: [] }),
  }
  const { events, summary } = await observeSessions(ctl, () => AbortSignal.timeout(1000))
  const child = { kind: 'subagent', parentSessionId: 'manager', childSessionId: 'child', mode: 'unknown' }
  assert.deepEqual(addresses.filter(a => a.kind === 'subagent'), [child, child])
  assert.deepEqual(addresses.at(-1), { kind: 'session', sessionId: 'fork' })
  assert.deepEqual(events.map(e => [e.sessionId, e.seq]), items.flatMap(r => [[r.sessionId, 1], [r.sessionId, 2]]))
  assert.equal(await confirmIdle(ctl, summary, 'manager', () => true), false)
  delete items[1].parentSessionId
  await assert.rejects(observeSessions(ctl, () => AbortSignal.timeout(1000)), /parent/)
})

test('stop waits for fresh, idle, unchanged sessions including the accepted manager', async () => {
  const { confirmIdle } = await import('../../scripts/h217-live/probe/index.js')
  const row = { sessionId: 'manager', running: false, workCount: 0, pendingCount: 0, seq: 7, cursor: 7 }
  const state = { running: false, queue: [{ placement: 'context' }], pendingInput: [], cursor: 7 }
  const ctl = { list: async () => ({ items: [row] }), state: async () => state }
  const check = (before = row, current = () => true) => confirmIdle(ctl, [before], 'manager', current)
  assert.equal(await check(), true)
  for (const diff of [{ running: true }, { workCount: null }, { pendingCount: 1 }, { sessionId: 'other' }, { seq: 6 }]) {
    assert.equal(await check({ ...row, ...diff }), false)
  }
  for (const diff of [{ running: true }, { running: null }, { queue: null }, { queue: [{}] }, { pendingInput: ['ask'] }, { cursor: 8 }]) {
    ctl.state = async () => ({ ...state, ...diff })
    assert.equal(await check(), false)
  }
  ctl.state = async () => { throw Error('unavailable') }
  await assert.rejects(check(), /unavailable/)
  let current = true
  ctl.state = async () => { current = false; return state }
  assert.equal(await check(row, () => current), false)
  ctl.list = async () => ({ items: [row, { sessionId: 'new' }] })
  assert.equal(await check(), false)
})

test('stop requires the actual queued supervision message and its durable receipt in the same space', async () => {
  const { supervisionRecorded } = await import('../../scripts/h217-live/probe/index.js')
  const requestId = 'hive:supervision:late'
  const data = { id: 'msg', source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: '[HIVE-SUPERVISION]\ncheck' }] }
  const inbox = { sessionId: 's', seq: 115, type: 'agent/inbox/spliced', data: { inserted: [data] } }
  const user = { sessionId: 's', seq: 117, type: 'user/message', data }
  const turn = { requestId, supervisorBaselineSeq: 111, supervisorAfterSeq: 132 }
  const check = (diff, row, events = [inbox, user]) => supervisionRecorded(events, 'space', { relations: { r: { spaceId: 'space', sessionId: 's', turns: [{ ...turn, ...diff }], ...row } } })
  assert.equal(check(), true)
  assert.equal(check({}, { turns: [] }), false)
  assert.equal(check({}, { spaceId: 'other' }), false)
  assert.equal(check({}, { sessionId: 'other' }), false)
  assert.equal(check({ supervisorAfterSeq: 111 }), false)
  assert.equal(check({ supervisorBaselineSeq: 115 }), false)
  assert.equal(check({ requestId: 'hive:supervision:other' }), false)
  assert.equal(check({}, {}, [user]), false)
  assert.equal(check({}, {}, [inbox, user, { ...user, seq: 118 }]), false)
})

test('probe only initiates the original handoff and never fills or retries the queue', () => {
  const source = fs.readFileSync(new URL('../../scripts/h217-live/probe/index.js', import.meta.url), 'utf8')
  assert.equal(source.match(/ctl\.prompt\(/g)?.length, 1)
  assert.ok(source.indexOf('handoff.lock') < source.indexOf('ctl.prompt('))
  assert.doesNotMatch(source, /\.(?:tick|backfill|resend|retry|submitReviewRound)\(/)
})

test('only an actual first review message samples manager state, without copying its body or sending input', async () => {
  const { sampleReviewStart } = await import('../../scripts/h217-live/probe/index.js')
  const message = { type: 'user/message', seq: 7, data: { source: { kind: 'user', rpcId: 'hive-review-review-a-1-abc' }, content: [{ type: 'text', text: '[HIVE-REVIEW] private\n[HIVE-REVIEW-CONTEXT review=a issue=b executor=c candidate=d round=1]' }] } }
  let reads = 0
  const ctl = { state: async ({ sessionId }) => {
    reads++
    assert.equal(sessionId, 'manager')
    return { cursor: 47, running: false, queue: [{ placement: 'context' }], pendingInput: [] }
  } }
  const observe = event => sampleReviewStart(ctl, 'manager', 'reviewer', event)
  assert.equal(await observe({ ...message, type: 'tool/call' }), undefined)
  const result = await observe(message)
  assert.equal(result.workCount, 0)
  assert.equal(result.contextCount, 1)
  assert.equal(result.seq, 7)
  assert.equal(result.cursor, 47)
  assert.equal(result.reviewerSessionId, 'reviewer')
  assert.equal(JSON.stringify(result).includes('private'), false)
  message.data.content[0].text = message.data.content[0].text.replace('round=1', 'round=2')
  assert.equal(await observe(message), undefined)
  assert.equal(reads, 1)
})
