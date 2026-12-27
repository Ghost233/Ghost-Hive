import assert from 'node:assert/strict'
import test from 'node:test'
import { observeSessions, confirmIdle } from '../../scripts/h217-live/probe/index.js'
import { runChildHostCheck, startHost, stopHost } from '../../scripts/h217-live/child-check.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sig = () => AbortSignal.timeout(2000)

function makeFakeHostController({ items, eventPages, stateById }) {
  const calls = []
  const byId = new Map(items.map(item => [item.sessionId, item]))
  return {
    calls,
    list: async () => ({ items }),
    events: async ({ address, beforeSeq, maxMessages }) => {
      calls.push({ address, beforeSeq, maxMessages })
      if (address.kind === 'session') {
        const meta = byId.get(address.sessionId)
        if (meta?.origin === 'subagent') throw new Error('subagent Sessions require their durable parent address')
        return eventPages(address.sessionId, beforeSeq)
      }
      const meta = byId.get(address.childSessionId)
      if (!meta || meta.origin !== 'subagent' || meta.parentSessionId !== address.parentSessionId) {
        throw new Error('subagent does not belong to the supplied parent')
      }
      return eventPages(address.childSessionId, beforeSeq)
    },
    state: async ({ sessionId }) => stateById[sessionId] ?? { running: false, cursor: 1, queue: [], pendingInput: [] },
  }
}

test('counterexample: observeSessions rejects subagent missing parentSessionId', async () => {
  const ctl = makeFakeHostController({
    items: [{ sessionId: 'parent' }, { sessionId: 'child-orphan', origin: 'subagent' }],
    eventPages: () => ({ records: [{ type: 'event', event: { seq: 1, type: 'turn/end' } }], hasMore: false }),
    stateById: {},
  })
  await assert.rejects(observeSessions(ctl, sig), /Missing subagent parent address/)
})

test('counterexample: observeSessions keeps unrelated ordinary session unmixed and enforces parent addresses', async () => {
  const items = [
    { sessionId: 'parent' },
    { sessionId: 'unrelated' },
    { sessionId: 'child-a', origin: 'subagent', parentSessionId: 'parent' },
    { sessionId: 'child-b', origin: 'subagent', parentSessionId: 'parent' },
  ]
  const ctl = makeFakeHostController({
    items,
    eventPages: id => ({
      records: [{ type: 'event', event: { seq: 1, type: 'user/message', data: { text: `only:${id}` } } }],
      hasMore: false,
    }),
    stateById: {},
  })
  await assert.rejects(
    ctl.events({ address: { kind: 'session', sessionId: 'child-a' }, maxMessages: 10 }, sig()),
    /durable parent address/
  )
  await assert.rejects(
    ctl.events({ address: { kind: 'subagent', parentSessionId: 'unrelated', childSessionId: 'child-a', mode: 'unknown' }, maxMessages: 10 }, sig()),
    /does not belong/
  )
  await assert.rejects(
    ctl.events({ address: { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'unrelated', mode: 'unknown' }, maxMessages: 10 }, sig()),
    /does not belong/
  )
  ctl.calls.length = 0
  const result = await observeSessions(ctl, sig)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(
    ctl.calls.filter(c => c.address.kind === 'session').map(c => c.address.sessionId),
    ['parent', 'unrelated']
  )
  assert.deepEqual(
    ctl.calls.filter(c => c.address.kind === 'subagent').map(c => c.address),
    [
      { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child-a', mode: 'unknown' },
      { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child-b', mode: 'unknown' },
    ]
  )
  for (const id of items.map(i => i.sessionId)) {
    const texts = result.events.filter(e => e.sessionId === id).map(e => e.data.text)
    assert.deepEqual(texts, [`only:${id}`])
  }
})

test('counterexample: busy or queued child blocks confirmIdle even when parent and unrelated are idle', async () => {
  const items = [
    { sessionId: 'parent' },
    { sessionId: 'unrelated' },
    { sessionId: 'child-a', origin: 'subagent', parentSessionId: 'parent' },
  ]
  const eventPages = () => ({ records: [{ type: 'event', event: { seq: 2, type: 'turn/end' } }], hasMore: false })
  const runningCtl = makeFakeHostController({
    items,
    eventPages,
    stateById: {
      parent: { running: false, cursor: 2, queue: [], pendingInput: [] },
      unrelated: { running: false, cursor: 2, queue: [], pendingInput: [] },
      'child-a': { running: true, cursor: 2, queue: [], pendingInput: [] },
    },
  })
  const runningObs = await observeSessions(runningCtl, sig)
  assert.equal(await confirmIdle(runningCtl, runningObs.summary, 'parent', () => true), false)

  const queuedCtl = makeFakeHostController({
    items,
    eventPages,
    stateById: {
      parent: { running: false, cursor: 2, queue: [], pendingInput: [] },
      unrelated: { running: false, cursor: 2, queue: [], pendingInput: [] },
      'child-a': { running: false, cursor: 2, queue: [{ kind: 'user', text: 'still queued' }], pendingInput: [] },
    },
  })
  const queuedObs = await observeSessions(queuedCtl, sig)
  assert.equal(await confirmIdle(queuedCtl, queuedObs.summary, 'parent', () => true), false)

  const idleCtl = makeFakeHostController({
    items,
    eventPages,
    stateById: {
      parent: { running: false, cursor: 2, queue: [], pendingInput: [] },
      unrelated: { running: false, cursor: 2, queue: [], pendingInput: [] },
      'child-a': { running: false, cursor: 2, queue: [], pendingInput: [] },
    },
  })
  const idleObs = await observeSessions(idleCtl, sig)
  assert.equal(await confirmIdle(idleCtl, idleObs.summary, 'parent', () => true), true)
})

test('counterexample: multi-page child history keeps durable parent address on every page and merges oldest first', async () => {
  const childPages = new Map([
    [undefined, { seqs: [5, 6], hasMore: true }],
    [5, { seqs: [3, 4], hasMore: true }],
    [3, { seqs: [1, 2], hasMore: false }],
  ])
  const ctl = makeFakeHostController({
    items: [
      { sessionId: 'parent' },
      { sessionId: 'child-a', origin: 'subagent', parentSessionId: 'parent' },
    ],
    eventPages: (id, beforeSeq) => {
      if (id !== 'child-a') return { records: [{ type: 'event', event: { seq: 1, type: 'turn/end' } }], hasMore: false }
      const page = childPages.get(beforeSeq)
      assert.ok(page, `unexpected beforeSeq ${beforeSeq}`)
      return {
        records: page.seqs.map(seq => ({ type: 'event', event: { seq, type: 'turn/end' } })),
        hasMore: page.hasMore,
      }
    },
    stateById: {
      parent: { running: false, cursor: 1, queue: [], pendingInput: [] },
      'child-a': { running: false, cursor: 6, queue: [], pendingInput: [] },
    },
  })
  const result = await observeSessions(ctl, sig)
  assert.deepEqual(result.errors, [])
  const childCalls = ctl.calls.filter(c => c.address.kind === 'subagent')
  assert.deepEqual(childCalls.map(c => c.beforeSeq), [undefined, 5, 3])
  assert.ok(childCalls.every(c =>
    c.address.parentSessionId === 'parent' && c.address.childSessionId === 'child-a' && c.address.mode === 'unknown'
  ))
  assert.deepEqual(
    result.events.filter(e => e.sessionId === 'child-a').map(e => e.seq),
    [1, 2, 3, 4, 5, 6]
  )
  assert.equal(result.summary.find(s => s.sessionId === 'child-a')?.seq, 6)
})

test('startHost reaps spawned process on startup failure without leaking token in error', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive217-startfail-'))
  try {
    const script = path.join(temp, 'fail.mjs')
    fs.writeFileSync(script, "process.stdout.write('boot noise\\n'); process.stderr.write('failure detail token=SUPER_SECRET_TOKEN\\n'); process.exit(3)\n")
    let spawnFailure = null
    await startHost({ cwd: temp, overlayPath: script, port: 1, env: { PATH: '/usr/bin:/bin' }, logPath: path.join(temp, 'host.log'), nodeBin: process.execPath, cliPath: script }).catch(e => { spawnFailure = e })
    assert.ok(spawnFailure, 'expected startHost to reject on early exit')
    assert.equal(String(spawnFailure.message).includes('SUPER_SECRET_TOKEN'), false, spawnFailure.message)
    assert.deepEqual(spawnFailure.childExit, { code: 3, signal: null })

    // Spawn-level ENOENT must reject promptly (no hang on a never-emitted exit event) and clean up.
    let enoentError = null
    await startHost({ cwd: temp, overlayPath: script, port: 1, env: { PATH: '/usr/bin:/bin' }, logPath: path.join(temp, 'host2.log'), nodeBin: path.join(temp, 'no-such-node-binary') }).catch(e => { enoentError = e })
    assert.ok(enoentError, 'expected startHost to reject on spawn error')
    assert.equal(String(enoentError.message).includes('token='), false, enoentError.message)
    // Startup timeout (process alive but never prints ready URL) must also kill the spawned child.
    fs.writeFileSync(script, "process.stdout.write('token=TIMEOUT_SECRET'); setInterval(() => {}, 1000)", 'utf8')
    const t0 = Date.now()
    let timeoutFailure = null
    await startHost({ cwd: temp, overlayPath: script, port: 1, env: { PATH: '/usr/bin:/bin' }, logPath: path.join(temp, 'host3.log'), nodeBin: process.execPath, cliPath: script, readyTimeoutMs: 300 }).catch(e => { timeoutFailure = e })
    assert.ok(timeoutFailure, 'expected startHost to reject on ready timeout')
    assert.ok(Date.now() - t0 < 5_000, 'timeout cleanup should not wait 60s')
    assert.equal(String(timeoutFailure.message).includes('TIMEOUT_SECRET'), false, timeoutFailure.message)
    assert.ok(timeoutFailure.childExit && (timeoutFailure.childExit.code !== null || timeoutFailure.childExit.signal !== null), 'spawned process must be reaped on timeout')
    assert.equal(await stopHost(null), null)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})


test('isolated real DSH host: parallel native subagents, observeSessions addressing, paging, busy gate, and ordinary isolation', { timeout: 120_000 }, async () => {
  const report = await runChildHostCheck()
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter(c => !c.pass), null, 2))
  assert.equal(report.parallel.bothStartedBeforeRelease, true)
  assert.equal(report.parallel.childCount, 2)
  assert.equal(report.busyObservation.confirmIdle, false)
  assert.equal(report.idleObservation.allSummaryNotRunningAndSynced, true)
  assert.equal(report.idleObservation.childAddressesAllDurableParent, true)
  assert.equal(report.idleObservation.parentAndUnrelatedUseSessionAddress, true)
  // Cold children keep their raw active=false / queue=null evidence (no fabricated queue) and now confirm idle.
  assert.equal(report.idleObservation.coldQueueNullSessions.length, 2)
  for (const childId of report.idleObservation.coldQueueNullSessions) {
    const raw = report.idleObservation.rawStates[childId]
    assert.equal(raw.active, false)
    assert.equal(raw.running, false)
    assert.equal(raw.queue, null)
  }
  assert.equal(report.idleObservation.confirmIdle, true)
  assert.equal(report.pagination.realMultiPage, true)
  assert.ok(report.pagination.childAlphaPages >= 2)
  assert.equal(report.integration.parentReceivedBothResults, true)
  assert.equal(report.isolation.unrelatedUnmixed, true)
  assert.equal(report.negativeAddressing.directSessionRejected, true)
  assert.equal(report.negativeAddressing.unrelatedParentRejected, true)
  assert.equal(report.negativeAddressing.siblingParentRejected, true)
  assert.equal(report.negativeAddressing.ordinaryAsSubagentRejected, true)
  assert.equal(report.negativeAddressing.missingParentThrows, true)
})

test('strict readSessionEvents rejects 30000-event page-cap truncation (25000 read, hasMore) while default keeps legacy bound', async () => {
  const { readSessionEvents } = await import('../../plugin/dsh-ghost-hive/lib/execution.js')
  const all = Array.from({ length: 30000 }, (_, i) => ({ seq: i + 1, type: 'message' }))
  const ctl = {
    events: async ({ maxMessages, beforeSeq }) => {
      const end = beforeSeq === undefined ? all.length : beforeSeq - 1
      const start = Math.max(0, end - maxMessages)
      return { records: all.slice(start, end).map(event => ({ type: 'event', event })), hasMore: start > 0 }
    },
  }
  const legacy = await readSessionEvents(ctl, 's', sig())
  assert.equal(legacy.length, 25000)
  assert.equal(legacy[0].seq, 5001)
  assert.equal(legacy.at(-1).seq, 30000)
  await assert.rejects(readSessionEvents(ctl, 's', sig(), { strict: true }), /hasMore|分页上限/)
})

test('strict readSessionEvents rejects empty pages with hasMore and non-advancing or forward cursors', async () => {
  const { readSessionEvents } = await import('../../plugin/dsh-ghost-hive/lib/execution.js')
  const wrap = (seqs, hasMore = true) => ({ records: seqs.map(seq => ({ type: 'event', event: { seq, type: 'message' } })), hasMore })
  const cases = [
    [wrap([10, 11]), wrap([], true)],
    [wrap([5, 6]), wrap([5, 6])],
    [wrap([5, 6]), wrap([7, 8])],
  ]
  for (const pages of cases) {
    let calls = 0
    const ctl = { events: async () => pages[Math.min(calls++, pages.length - 1)] }
    await assert.rejects(readSessionEvents(ctl, 's', sig(), { strict: true }), /hasMore|cursor not advancing/)
    // Legacy contract: empty page stops quietly with collected events; cursor guard stops without throwing.
    calls = 0
    const legacy = await readSessionEvents(ctl, 's', sig())
    assert.ok(Array.isArray(legacy) && legacy.length >= pages[0].records.length)
  }
})

test('strict readSessionEvents validates cross-page boundary on the last hasMore=false page', async () => {
  const { readSessionEvents } = await import('../../plugin/dsh-ghost-hive/lib/execution.js')
  const wrap = (seqs, hasMore) => ({ records: seqs.map(seq => ({ type: 'event', event: { seq, type: 'message' } })), hasMore })
  for (const lastPage of [wrap([3, 4], false), wrap([1, 2, 3], false), wrap([4, 5], false)]) {
    const pages = [wrap([3, 4], true), lastPage]
    let calls = 0
    const ctl = { events: async () => pages[Math.min(calls++, pages.length - 1)] }
    await assert.rejects(readSessionEvents(ctl, 's', sig(), { strict: true }), /boundary|cursor/)
    calls = 0
    assert.equal((await readSessionEvents(ctl, 's', sig())).length, 2 + lastPage.records.length)
  }
  for (const lastPage of [wrap([1, 2], false), wrap([], false)]) {
    const pages = [wrap([3, 4], true), lastPage]
    let calls = 0
    const ctl = { events: async ({ beforeSeq }) => {
      if (calls === 1) assert.equal(beforeSeq, 3)
      return pages[Math.min(calls++, pages.length - 1)]
    } }
    const got = await readSessionEvents(ctl, 's', sig(), { strict: true })
    assert.deepEqual(got.map(e => e.seq), lastPage.records.length ? [1, 2, 3, 4] : [3, 4])
  }
})

test('observeSessions collects strictly so incomplete child pages land in errors and never in summary or events', async () => {
  const items = [
    { sessionId: 'manager' },
    { sessionId: 'child', origin: 'subagent', parentSessionId: 'manager' },
  ]
  const stateById = {
    manager: { active: true, running: false, queue: [], pendingInput: [], cursor: 1 },
    child: { active: false, running: false, queue: null, pendingInput: [], cursor: 50000 },
  }
  const cases = [
    // 50 pages of 500 events each, still hasMore after cap.
    (_, beforeSeq) => {
      const end = beforeSeq === undefined ? 30000 : beforeSeq - 1
      const start = end - 499
      return { records: Array.from({ length: 500 }, (_, i) => ({ type: 'event', event: { seq: start + i, type: 'turn/end' } })), hasMore: start > 1 }
    },
    // Empty page claiming more follows.
    (_, beforeSeq) => beforeSeq === undefined
      ? { records: [{ type: 'event', event: { seq: 100, type: 'turn/end' } }], hasMore: true }
      : { records: [], hasMore: true },
    // Cursor stuck at same first seq.
    (_, beforeSeq) => ({ records: [{ type: 'event', event: { seq: beforeSeq ?? 10, type: 'turn/end' } }], hasMore: true }),
  ]
  for (const pageFn of cases) {
    const ctl = makeFakeHostController({
      items,
      eventPages: (id, beforeSeq) => id === 'child'
        ? pageFn(id, beforeSeq)
        : { records: [{ type: 'event', event: { seq: 1, type: 'turn/end' } }], hasMore: false },
      stateById,
    })
    const obs = await observeSessions(ctl, sig)
    assert.deepEqual(obs.errors.map(e => e.sessionId), ['child'])
    assert.match(obs.errors[0].message, /hasMore|cursor not advancing/)
    assert.deepEqual(obs.summary.map(r => r.sessionId), ['manager'])
    assert.deepEqual(obs.events.map(e => e.sessionId), ['manager'])
  }
})
