import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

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

test('isolated live guard rejects native delegation before an unapproved child can start', async t => {
  const { apply } = await import('../../scripts/h217-live/probe/index.js')
  const root = fs.mkdtempSync('/tmp/hive217-live-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'trial'))
  fs.writeFileSync(path.join(root, 'trial', 'fixture-manifest.json'), '{}')
  const { H217_ROOT, H217_MODE } = process.env
  let guard
  try {
    process.env.H217_ROOT = path.join(root, 'trial')
    process.env.H217_MODE = '--live'
    apply({ on() {}, effect() {}, tools: { guard(fn) { guard = fn } }, permissionPresets: { current: agent => agent.preset } })
  } finally {
    for (const [key, value] of Object.entries({ H217_ROOT, H217_MODE })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const agent = { session: { preset: 'workspace-write' } }
  for (const name of ['subagent', 'subagent_fork']) {
    assert.equal(guard({ name, agent }), 'Outside isolated trial')
  }
  assert.equal(guard({ name: 'hive_start_issue_review', agent }), undefined)
  assert.equal(guard({ name: 'bash', agent: { session: {} } }), 'Restricted sessions only')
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

test('observation continues after single-session read or state failures and returns partial evidence with errors', async () => {
  const { observeSessions } = await import('../../scripts/h217-live/probe/index.js')
  const items = [
    { sessionId: 'manager' },
    { sessionId: 'child-read-fail', origin: 'subagent', parentSessionId: 'manager' },
    { sessionId: 'exec-state-fail' },
    { sessionId: 'other-child', origin: 'subagent', parentSessionId: 'manager' },
  ]
  const addresses = []
  const ctl = {
    list: async () => ({ items }),
    events: async ({ address }) => {
      addresses.push(address)
      if ((address.sessionId ?? address.childSessionId) === 'child-read-fail') throw Error('subagent descriptor is unavailable')
      return { records: [{ type: 'event', event: { seq: 3, type: 'turn/end' } }], hasMore: false }
    },
    state: async ({ sessionId }) => {
      if (sessionId === 'exec-state-fail') throw Error('state unavailable')
      return { running: false, cursor: 3, queue: [], pendingInput: [] }
    },
  }
  const result = await observeSessions(ctl, () => AbortSignal.timeout(1000))
  assert.deepEqual(result.errors, [
    { sessionId: 'child-read-fail', message: 'subagent descriptor is unavailable' },
    { sessionId: 'exec-state-fail', message: 'state unavailable' },
  ])
  assert.deepEqual(result.summary.map(row => row.sessionId), ['manager', 'other-child'])
  assert.deepEqual(result.events.map(e => [e.sessionId, e.seq]), [['manager', 3], ['other-child', 3]])
  assert.deepEqual(addresses.filter(a => a.kind === 'subagent'), [
    { kind: 'subagent', parentSessionId: 'manager', childSessionId: 'child-read-fail', mode: 'unknown' },
    { kind: 'subagent', parentSessionId: 'manager', childSessionId: 'other-child', mode: 'unknown' },
  ])
})

test('confirmIdle cold subagent: requires durable parent, completed turn, cold state, matching double-read cursor and stable generation', async () => {
  const { confirmIdle, observeSessions } = await import('../../scripts/h217-live/probe/index.js')
  const completedEvents = () => [
    { type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
    { type: 'event', event: { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
  ]
  const coldState = { active: false, running: false, queue: null, pendingInput: [], cursor: 2 }
  const baseItems = [
    { sessionId: 'manager', origin: 'user' },
    { sessionId: 'child', origin: 'subagent', parentSessionId: 'manager' },
  ]
  const makeCtl = ({ items = baseItems, events = completedEvents(), state = coldState } = {}) => ({
    list: async () => ({ items }),
    events: async ({ address }) => ({ records: address.childSessionId === 'child' ? events : completedEvents(), hasMore: false }),
    state: async () => state,
  })
  // Ordinary manager row stays on normal queue semantics: give manager a live-like state so it can pass.
  const normalMgrCtl = (over = {}) => {
    const c = makeCtl(over)
    const baseState = c.state
    c.state = async req => req.sessionId === 'manager'
      ? { active: true, running: false, queue: [], pendingInput: [], cursor: 2 }
      : over.state ?? coldState
    return c
  }
  const obs = await observeSessions(normalMgrCtl(), () => AbortSignal.timeout(2000))
  assert.equal(obs.summary.find(r => r.sessionId === 'child')?.turnCompleted, true)
  assert.equal(await confirmIdle(normalMgrCtl(), obs.summary, 'manager', () => true), true)

  // Ordinary session in cold state (active=false, queue=null) is rejected.
  const plainRow = { sessionId: 'manager', running: false, workCount: 0, pendingCount: 0, seq: 2, cursor: 2, active: false }
  assert.equal(await confirmIdle({ list: async () => ({ items: [plainRow] }), state: async () => coldState }, [plainRow], 'manager', () => true), false)

  const childRow = obs.summary.find(r => r.sessionId === 'child')
  const managerRow = obs.summary.find(r => r.sessionId === 'manager')
  const rejects = async (mutate) => {
    const fixture = mutate()
    const ctl = normalMgrCtl(fixture)
    const summary = fixture.summary ?? (await observeSessions(ctl, () => AbortSignal.timeout(2000))).summary
    assert.equal(await confirmIdle(ctl, summary, 'manager', fixture.current ?? (() => true)), false)
  }
  // Missing / invalid / changed parent identity.
  await rejects(() => ({ summary: [managerRow, { ...childRow, parentSessionId: null }] }))
  await rejects(() => ({ summary: [managerRow, { ...childRow, parentSessionId: 'child' }] }))
  await rejects(() => ({ items: [{ sessionId: 'manager' }, { sessionId: 'child', origin: 'subagent' }], summary: [managerRow, childRow] }))
  await rejects(() => ({ items: [{ sessionId: 'manager' }, { ...baseItems[1], parentSessionId: 'other-parent' }], summary: [managerRow, childRow] }))
  await rejects(() => ({ items: [baseItems[0]], summary: [managerRow, childRow] }))
  // Turn not completed: aborted reason, missing reason, or open turn after end.
  await rejects(() => ({ events: [{ type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } }, { type: 'event', event: { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } } }] }))
  await rejects(() => ({ events: [{ type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } }, { type: 'event', event: { seq: 2, type: 'turn/end', data: { turn: 1 } } }] }))
  await rejects(() => ({ events: [...completedEvents(), { type: 'event', event: { seq: 3, type: 'turn/start', data: { turn: 2 } } }], state: { ...coldState, cursor: 3 } }))
  await rejects(() => ({ events: [] }))
  // Active flag true / active running null / active queue null without cold subagent proof.
  await rejects(() => ({ state: { ...coldState, active: true } }))
  await rejects(() => ({ state: { ...coldState, running: null } }))
  // Pending input.
  await rejects(() => ({ state: { ...coldState, pendingInput: ['question'] } }))
  // Cursor or seq mismatch on double read.
  await rejects(() => ({ state: { ...coldState, cursor: 3 } }))
  await rejects(() => ({ summary: [managerRow, { ...childRow, seq: 1 }] }))
  // Generation changes during read or at list check.
  await rejects(() => { let n = 0; return { current: () => (++n < 3) } })
  // Partial summary omits a listed session.
  await rejects(() => ({ summary: [managerRow] }))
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

async function makeProbeHarness(t, mode) {
  const base = fs.mkdtempSync('/tmp/hive217-live-')
  const root = path.join(base, 'trial')
  const workspace = Object.fromEntries(['fixture-org/coord', 'fixture-org/repo-a', 'fixture-org/repo-b'].map(slug => {
    const dir = path.join(root, 'workspace', slug.split('/')[1])
    fs.mkdirSync(dir, { recursive: true })
    return [slug, dir]
  }))
  const manifest = {
    checkouts: workspace,
    nativeEventsPath: path.join(root, 'native-events.jsonl'),
    stateDir: path.join(root, 'state'),
  }
  fs.writeFileSync(path.join(root, 'fixture-manifest.json'), JSON.stringify(manifest))

  const prevRoot = process.env.H217_ROOT, prevMode = process.env.H217_MODE
  process.env.H217_ROOT = root
  process.env.H217_MODE = mode
  t.after(() => {
    if (prevRoot === undefined) delete process.env.H217_ROOT; else process.env.H217_ROOT = prevRoot
    if (prevMode === undefined) delete process.env.H217_MODE; else process.env.H217_MODE = prevMode
    fs.rmSync(base, { recursive: true, force: true })
  })

  const acks = []
  const realWriteSync = fs.writeSync.bind(fs)
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (fd === 3) { acks.push(String(data)); return String(data).length }
    return realWriteSync(fd, data, ...rest)
  })
  const timeoutFns = [], intervalFns = []
  t.mock.method(globalThis, 'setTimeout', fn => { timeoutFns.push(fn); return 1 })
  t.mock.method(globalThis, 'setInterval', fn => { intervalFns.push(fn); return 2 })

  const items = [{ sessionId: 'manager' }, { sessionId: 'child', origin: 'subagent', parentSessionId: 'manager' }, { sessionId: 'other' }]
  const seqs = { manager: 1, child: 1, other: 1 }
  const failEvents = new Set(), failState = new Set(), runningIds = new Set(), listErrors = []
  let promptCount = 0
  const ctl = {
    list: async () => { if (listErrors.length) throw Error(listErrors[0]); return { items } },
    prompt: async () => { promptCount++; return { accepted: true } },
    events: async ({ address, beforeSeq }) => {
      const id = address.sessionId ?? address.childSessionId
      if (failEvents.has(id)) throw Error('events down for ' + id)
      const events = beforeSeq === undefined ? [{ seq: seqs[id], type: 'turn/end' }] : []
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    state: async ({ sessionId }) => {
      if (failState.has(sessionId)) throw Error('state down for ' + sessionId)
      return { running: runningIds.has(sessionId), cursor: seqs[sessionId], queue: [], pendingInput: [] }
    },
  }
  const remote = {
    createSpace: async () => ({ space: { id: 'space-1' } }),
    enableMultiRepo: async () => {},
    bindWorkspace: async () => {},
    startAuthorizationStore: { setMode() {}, addAllow() {}, setForbidden() {} },
    modelSettings: { setGlobal() {} },
    setCapacityDefault: async () => {},
    managerChat: async () => ({ sessionId: 'manager' }),
    capacity: () => ({ seats: 2 }),
  }
  const { apply } = await import('../../scripts/h217-live/probe/index.js')
  apply({
    on() {},
    tools: { guard() {} },
    effect(fn) { fn() },
    hiveRemote: remote,
    sessionController: ctl,
    workspaceRegistry: { create: async () => ({ id: 'ws' }) },
    sessions: { get: () => ({}) },
    permissionPresets: { current: () => 'workspace-write' },
    get: name => name === 'compaction' ? { compactNow() {} } : null,
  })
  return {
    root, manifest, acks, remote,
    runTimeout: () => timeoutFns[0](),
    runInterval: () => intervalFns[0](),
    seqs, failEvents, failState, runningIds, listErrors, ctl,
    observedPath: path.join(root, 'observed.json'),
    partialPath: path.join(root, 'observation-partial.json'),
    promptCount: () => promptCount,
  }
}

test('live rounds keep last complete snapshot on partial failure, never confirm idle, and recover cleanly', async t => {
  const h = await makeProbeHarness(t, '--live')
  await h.runTimeout()
  assert.ok(fs.existsSync(path.join(h.root, 'accepted.json')))
  await h.runInterval()

  const snapBefore = fs.readFileSync(h.observedPath, 'utf8')
  const eventsBefore = fs.readFileSync(h.manifest.nativeEventsPath, 'utf8')
  assert.equal(JSON.parse(snapBefore).length, 3)

  fs.writeFileSync(path.join(h.root, 'stop'), '')
  h.failEvents.add('child')
  h.failState.add('other')
  h.seqs.manager = 2
  await h.runInterval()

  assert.equal(fs.readFileSync(h.observedPath, 'utf8'), snapBefore)
  assert.equal(fs.readFileSync(h.manifest.nativeEventsPath, 'utf8'), eventsBefore)
  assert.deepEqual(h.acks, [])
  assert.equal(fs.readFileSync(path.join(h.root, 'steps.log'), 'utf8').includes('idle after stop request'), false)

  const partial = JSON.parse(fs.readFileSync(h.partialPath, 'utf8'))
  assert.deepEqual(partial.errors, [
    { sessionId: 'child', message: 'events down for child' },
    { sessionId: 'other', message: 'state down for other' },
  ])
  assert.deepEqual(partial.summary.map(row => row.sessionId), ['manager'])
  assert.deepEqual(partial.events.map(e => [e.sessionId, e.seq]), [['manager', 2]])
  assert.equal(h.promptCount(), 1)

  h.failEvents.clear()
  h.failState.clear()
  h.seqs.child = 2
  h.seqs.other = 2

  const workingCapacity = h.remote.capacity
  h.remote.capacity = () => { throw Error('capacity write fail') }
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), true)
  assert.deepEqual(h.acks, [])
  assert.ok(fs.readFileSync(path.join(h.root, 'steps.log'), 'utf8').includes('observe capacity write fail'))
  h.remote.capacity = workingCapacity

  await h.runInterval()

  assert.equal(fs.existsSync(h.partialPath), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(h.observedPath, 'utf8')).map(row => [row.sessionId, row.seq]),
    [['manager', 2], ['child', 2], ['other', 2]])
  assert.notEqual(fs.readFileSync(h.manifest.nativeEventsPath, 'utf8'), eventsBefore)
  assert.deepEqual(h.acks, ['S'])
  assert.equal(h.promptCount(), 1)
})

test('live list failure after complete round writes failure marker without overwriting detailed partial and recovers', async t => {
  const h = await makeProbeHarness(t, '--live')
  await h.runTimeout()
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)

  h.listErrors.push('list unavailable')
  await h.runInterval()
  const fromListError = JSON.parse(fs.readFileSync(h.partialPath, 'utf8'))
  assert.equal(fromListError.errors.length, 1)
  assert.equal(fromListError.errors[0].message, 'list unavailable')
  assert.deepEqual(h.acks, [])
  assert.ok(fs.readFileSync(path.join(h.root, 'steps.log'), 'utf8').includes('observe list unavailable'))

  h.listErrors.length = 0
  h.failState.add('child')
  await h.runInterval()
  const detailedBefore = fs.readFileSync(h.partialPath, 'utf8')
  assert.deepEqual(JSON.parse(detailedBefore).errors.map(e => e.sessionId), ['child'])

  h.listErrors.push('list unavailable again')
  await h.runInterval()
  assert.equal(fs.readFileSync(h.partialPath, 'utf8'), detailedBefore)

  h.failState.clear()
  h.listErrors.length = 0
  fs.writeFileSync(path.join(h.root, 'stop'), '')
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)
  assert.deepEqual(h.acks, ['S'])
})

test('live capacity failure after complete round writes failure marker while normal non-idle check does not', async t => {
  const h = await makeProbeHarness(t, '--live')
  await h.runTimeout()
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)
  fs.writeFileSync(path.join(h.root, 'stop'), '')

  h.runningIds.add('manager')
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)
  assert.deepEqual(h.acks, [])

  h.runningIds.clear()
  h.remote.capacity = () => { throw Error('capacity write failed') }
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), true)
  const partial = JSON.parse(fs.readFileSync(h.partialPath, 'utf8'))
  assert.equal(partial.errors.length, 1)
  assert.equal(partial.errors[0].message, 'capacity write failed')
  assert.deepEqual(h.acks, [])
  assert.ok(fs.readFileSync(path.join(h.root, 'steps.log'), 'utf8').includes('observe capacity write failed'))

  h.remote.capacity = () => ({ seats: 2 })
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)
  assert.deepEqual(h.acks, ['S'])
})

test('host preflight rejects partial observation without writing complete snapshot, host-checked or C', async t => {
  const h = await makeProbeHarness(t, '--check-host')
  h.failState.add('child')
  await h.runTimeout()

  const error = JSON.parse(fs.readFileSync(path.join(h.root, 'error.json'), 'utf8'))
  assert.equal(error.message, 'Preflight idle observation failed')
  assert.equal(fs.existsSync(h.observedPath), false)
  assert.equal(fs.existsSync(h.manifest.nativeEventsPath), false)
  assert.equal(fs.existsSync(path.join(h.root, 'host-checked.json')), false)
  assert.deepEqual(h.acks, [])
  assert.deepEqual(JSON.parse(fs.readFileSync(h.partialPath, 'utf8')).errors,
    [{ sessionId: 'child', message: 'state down for child' }])
})

test('confirmIdle cold subagent checks real tail events after last turn/end for user/message or unhandled inbox insertion', async () => {
  const { confirmIdle, observeSessions } = await import('../../scripts/h217-live/probe/index.js')
  const completed = () => [
    { type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
    { type: 'event', event: { seq: 2, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '本轮输入' }] } } },
    { type: 'event', event: { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
  ]
  const build = (extra) => {
    const events = [...completed(), ...extra.map(e => ({ type: 'event', event: e }))]
    const cursor = events.at(-1).event.seq
    const childState = { active: false, running: false, queue: null, pendingInput: [], cursor }
    const items = [{ sessionId: 'manager', origin: 'user' }, { sessionId: 'child', origin: 'subagent', parentSessionId: 'manager' }]
    const ctl = {
      list: async () => ({ items }),
      events: async ({ address }) => ({ records: address.childSessionId === 'child' ? events : [{ type: 'event', event: { seq: 1, type: 'turn/end' } }], hasMore: false }),
      state: async ({ sessionId }) => sessionId === 'manager'
        ? { active: true, running: false, queue: [], pendingInput: [], cursor: 1 }
        : childState,
    }
    return ctl
  }
  for (const goodTail of [
    [],
    [{ seq: 4, type: 'session/title', data: { title: '子会话' } }, { seq: 5, type: 'agent/inbox/spliced', data: { inserted: [], removed: [1] } }],
  ]) {
    const ctl = build(goodTail)
    const obs = await observeSessions(ctl, () => AbortSignal.timeout(2000))
    assert.deepEqual(obs.errors, [])
    const child = obs.summary.find(r => r.sessionId === 'child')
    assert.equal(child.turnCompleted, true)
    assert.equal(child.tailIdle, true)
    assert.equal(await confirmIdle(ctl, obs.summary, 'manager', () => true), true)
  }
  for (const badTail of [
    [{ seq: 4, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '交办后追加' }] } }],
    [{ seq: 4, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user', content: [{ type: 'text', text: '未处理 inbox' }] }] } }],
  ]) {
    const ctl = build(badTail)
    const obs = await observeSessions(ctl, () => AbortSignal.timeout(2000))
    assert.deepEqual(obs.errors, [])
    const child = obs.summary.find(r => r.sessionId === 'child')
    assert.equal(child.turnCompleted, true)
    assert.equal(child.tailIdle, false)
    assert.equal(await confirmIdle(ctl, obs.summary, 'manager', () => true), false)
  }
})

test('live rounds on incomplete pagination keep last snapshot, write partial errors, and never send idle ack', async t => {
  const h = await makeProbeHarness(t, '--live')
  await h.runTimeout()
  await h.runInterval()
  const snapBefore = fs.readFileSync(h.observedPath, 'utf8')
  const eventsBefore = fs.readFileSync(h.manifest.nativeEventsPath, 'utf8')
  const acksBefore = [...h.acks]
  fs.writeFileSync(path.join(h.root, 'stop'), '')

  const normalEvents = h.ctl.events
  const badPages = [
    // Child log has 30000 events; 50 pages of 500 returns 25000 with hasMore still true.
    async ({ address, beforeSeq, maxMessages }) => {
      const id = address.sessionId ?? address.childSessionId
      if (id !== 'child') return normalEvents({ address, beforeSeq, maxMessages })
      const end = beforeSeq === undefined ? 30000 : beforeSeq - 1
      const start = Math.max(1, end - maxMessages + 1)
      const seqs = []
      for (let s = start; s <= end; s++) seqs.push(s)
      return { records: seqs.map(seq => ({ type: 'event', event: { seq, type: 'message' } })), hasMore: start > 1 }
    },
    // First page ok, second page empty with hasMore: true.
    async ({ address, beforeSeq, maxMessages }) => {
      const id = address.sessionId ?? address.childSessionId
      if (id !== 'child') return normalEvents({ address, beforeSeq, maxMessages })
      if (beforeSeq === undefined) return { records: [{ type: 'event', event: { seq: 9, type: 'message' } }], hasMore: true }
      return { records: [], hasMore: true }
    },
    // Cursor does not advance backwards.
    async ({ address, beforeSeq, maxMessages }) => {
      const id = address.sessionId ?? address.childSessionId
      if (id !== 'child') return normalEvents({ address, beforeSeq, maxMessages })
      const seq = beforeSeq ?? 5
      return { records: [{ type: 'event', event: { seq, type: 'message' } }], hasMore: true }
    },
  ]
  for (const bad of badPages) {
    h.ctl.events = bad
    await h.runInterval()
    assert.equal(fs.readFileSync(h.observedPath, 'utf8'), snapBefore)
    assert.equal(fs.readFileSync(h.manifest.nativeEventsPath, 'utf8'), eventsBefore)
    assert.deepEqual(h.acks, acksBefore)
    assert.ok(fs.existsSync(h.partialPath))
    const partial = JSON.parse(fs.readFileSync(h.partialPath, 'utf8'))
    assert.ok(partial.errors.some(e => e.sessionId === 'child'))
  }
  h.ctl.events = normalEvents
  await h.runInterval()
  assert.equal(fs.existsSync(h.partialPath), false)
  assert.deepEqual(h.acks, ['S'])
})
