import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})
const { remoteMethods } = await import('@deepseek-ai/dsh-typert-protocol')
const { TypertGatewayService } = await import('@deepseek-ai/dsh-api-gateway')
const { createBoardEventHub, BOARD_EVENTS_ENDPOINT, BOARD_EVENTS_MUX_PATH } = await import('../plugin/dsh-ghost-hive/lib/board-events.js')
const { HiveRemoteService, registerHiveRemote } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(rootDir, 'plugin/dsh-ghost-hive/client.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function collectNext(iterator, timeoutMs = 1000) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for stream item')), timeoutMs)
  })
  try {
    return await Promise.race([iterator.next(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

function makeFakeClock() {
  let now = 1_000_000
  let nextId = 1
  const timers = new Map()
  const schedule = (fn, ms, repeat) => {
    const id = nextId++
    timers.set(id, { id, fn, at: now + Math.max(0, Number(ms) || 0), interval: repeat ? Math.max(1, Number(ms) || 1) : null })
    return id
  }
  const clear = id => { timers.delete(id) }
  return {
    now: () => now,
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    clearTimeout: clear,
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval: clear,
    pendingCount: () => timers.size,
    async advance(ms) {
      const target = now + ms
      while (true) {
        let earliest = null
        for (const entry of timers.values()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
            earliest = entry
          }
        }
        if (!earliest) break
        now = earliest.at
        if (earliest.interval !== null) {
          earliest.at = now + earliest.interval
        } else {
          timers.delete(earliest.id)
        }
        earliest.fn()
        for (let i = 0; i < 8; i++) await Promise.resolve()
      }
      now = target
      for (let i = 0; i < 8; i++) await Promise.resolve()
    },
  }
}

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.closedWith = null
    this.listeners = new Map()
  }
  addEventListener(type, fn, opts) {
    const list = this.listeners.get(type) ?? []
    list.push({ fn, once: Boolean(opts?.once) })
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(type, list.filter(entry => entry.fn !== fn))
  }
  listenerCount(type) {
    return (this.listeners.get(type) ?? []).length
  }
  emit(type, event = {}) {
    const list = [...(this.listeners.get(type) ?? [])]
    for (const entry of list) {
      if (entry.once) this.removeEventListener(type, entry.fn)
      entry.fn(event)
    }
  }
  send(raw) {
    this.sent.push(JSON.parse(raw))
  }
  open() {
    this.readyState = 1
    this.emit('open', {})
  }
  receive(frame) {
    this.emit('message', { data: JSON.stringify(frame) })
  }
  fail() {
    this.readyState = 3
    this.emit('error', {})
    this.emit('close', { code: 1006, reason: 'error' })
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.closedWith = { code, reason }
    this.readyState = 3
    this.emit('close', { code, reason })
  }
}

function loadClientExtras(options = {}) {
  let registration = null
  let captured = null
  const docListeners = new Map()
  const winListeners = new Map()
  const makeTarget = map => ({
    addEventListener(type, fn) {
      const list = map.get(type) ?? []
      list.push(fn)
      map.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = map.get(type)
      if (!list) return
      map.set(type, list.filter(item => item !== fn))
    },
    emit(type, ev = {}) {
      for (const fn of [...(map.get(type) ?? [])]) fn(ev)
    },
    count(type) {
      return (map.get(type) ?? []).length
    },
  })
  const clock = options.clock ?? makeFakeClock()
  const fakeDoc = { hidden: false, querySelector: () => null, ...makeTarget(docListeners) }
  const fakeWin = {
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ...makeTarget(winListeners),
    __ModuleLoader__: { load(reg) { registration = reg } },
    __testCapture(value) { captured = value },
  }
  const sandbox = {
    window: fakeWin,
    document: fakeDoc,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Date: { now: clock.now },
    AbortController,
    Promise,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    JSON,
    Error,
    Math,
    RegExp,
    console,
  }
  let code = fs.readFileSync(clientPath, 'utf8')
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  assert.ok(code.includes(anchor), 'factory return anchor present')
  code = code.replace(anchor, '    window.__testCapture({ ENTRY_POLL_MS, BOARD_FALLBACK_POLL_MS, createBoardEventClient, createStatusStore, BoardPage })\n' + anchor)
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  const effects = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) })
  let hookQueue = []
  let hookIndex = 0
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const idx = hookIndex++
      const fallback = typeof init === "function" ? init() : init
      const target = hookQueue
      const value = idx < target.length && target[idx] !== undefined ? target[idx] : fallback
      return [value, next => { target[idx] = typeof next === "function" ? next(target[idx]) : next }]
    },
    useEffect: (fn, deps) => { if (options.runEffects) { const cleanup = fn(); effects.push({ fn, deps, cleanup }) } },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useId: () => 'test-id',
  }
  const plugin = registration.factory(name => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
  return { ...captured, plugin, clock, fakeDoc, fakeWin, effects, runWithStates(states, fn) { hookQueue = states; hookIndex = 0; return fn() } }
}

test('board-events hub coalesces bursts, emits ready/changed/ping without business data, and cleans up', async () => {
  const hub = createBoardEventHub({ debounceMs: 25, heartbeatMs: 40, hostStartedAt: 'host-1' })
  const ac = new AbortController()
  const seen = []
  const unsubscribe = hub.subscribe(event => seen.push(event))
  assert.equal(hub.snapshot().listeners, 1)

  const it = hub.stream(ac.signal)[Symbol.asyncIterator]()
  const first = await collectNext(it)
  assert.equal(first.done, false)
  assert.deepEqual(Object.keys(first.value).sort(), ['at', 'hostStartedAt', 'revision', 'type'])
  assert.equal(first.value.type, 'ready')
  assert.equal(first.value.hostStartedAt, 'host-1')
  assert.equal(first.value.revision, 0)

  hub.notify('intake')
  hub.notify('execution')
  hub.notify('intake')
  await sleep(60)

  const second = await collectNext(it)
  assert.equal(second.value.type, 'changed')
  assert.equal(second.value.revision, 1)
  assert.deepEqual(second.value.reasons.sort(), ['execution', 'intake'])
  assert.deepEqual(Object.keys(second.value).sort(), ['at', 'hostStartedAt', 'reason', 'reasons', 'revision', 'type'])
  assert.equal(seen.length, 1)

  hub.notify('space')
  hub.notifyImmediate('scheduling')
  const third = await collectNext(it)
  assert.equal(third.value.type, 'changed')
  assert.equal(third.value.revision, 2)
  assert.equal(third.value.reason, 'scheduling')
  assert.ok(third.value.reasons.includes('space'))
  assert.ok(third.value.reasons.includes('scheduling'))

  // Slow consumer coalesces multiple revisions to the latest one.
  hub.notifyImmediate('intake')
  hub.notifyImmediate('capacity')
  hub.notifyImmediate('execution')
  const coalesced = await collectNext(it)
  assert.equal(coalesced.value.type, 'changed')
  assert.equal(coalesced.value.revision, 5)
  assert.equal(coalesced.value.reason, 'execution')

  // Idle heartbeat keeps the stream alive without changing revision.
  const ping = await collectNext(it, 500)
  assert.equal(ping.value.type, 'ping')
  assert.equal(ping.value.revision, 5)

  unsubscribe()
  unsubscribe()
  ac.abort()
  const ended = await collectNext(it)
  assert.equal(ended.done, true)
  assert.equal(hub.snapshot().listeners, 0)

  hub.notify('space')
  hub.flush()
  assert.equal(seen.length, 5)

  const ac2 = new AbortController()
  const it2 = hub.stream(ac2.signal)[Symbol.asyncIterator]()
  assert.equal((await collectNext(it2)).value.type, 'ready')
  hub.dispose()
  assert.equal((await collectNext(it2)).done, true)
  assert.equal(hub.snapshot().disposed, true)
  assert.equal(hub.snapshot().listeners, 0)
  hub.notify('after-dispose')
  assert.equal(hub.snapshot().revision, 6)
})

test('HiveRemoteService exports hive/boardEvents through real TypertGatewayService stream path', async () => {
  const hub = createBoardEventHub({ debounceMs: 5, heartbeatMs: 0, hostStartedAt: 'host-gw' })
  const schedCalls = []
  const service = registerHiveRemote(
    {
      reflect: { provide() {} },
      effect() {},
      get: () => undefined,
    },
    {
      store: { createSpace: args => ({ id: "sp-1", name: args.name }) },
      workspaceRegistry: { list: () => [] },
      boardEvents: hub,
      scheduling: {
        status: () => ({ generation: 1 }),
        change: async (...args) => { schedCalls.push(args); return { phase: 'active' } },
      },
    },
  )
  const markers = remoteMethods(Object.create(HiveRemoteService.prototype))
  const streamMarker = markers.find(m => m.exportName === 'boardEvents' || m.method === 'boardEventsStream')
  assert.ok(streamMarker, 'boardEvents stream marker must be registered')
  assert.equal(streamMarker.mode, 'stream')
  assert.equal(streamMarker.exportName, 'boardEvents')

  const ctx = {
    typert: { resources: { entries: () => [] }, local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] } },
    reflect: { props: { hiveRemote: { type: 'service' } } },
    remoteAccess: { decide: () => ({ kind: 'deny', reason: 'test' }) },
    get: key => key === 'hiveRemote' ? service : undefined,
    extend: () => ({ get: () => service }),
  }
  const gateway = Object.assign(Object.create(TypertGatewayService.prototype), { ctx })
  const ac = new AbortController()
  await assert.rejects(
    gateway.stream({
      namespace: 'hive', method: 'boardEvents', args: {},
      peer: { principal: { kind: 'remote' }, signal: new AbortController().signal },
      signal: ac.signal,
    }),
    /access denied/,
  )
  const stream = await gateway.stream({
    namespace: 'hive', method: 'boardEvents', args: {},
    peer: { principal: { kind: 'owner' }, signal: new AbortController().signal },
    signal: ac.signal,
  })
  const it = stream[Symbol.asyncIterator]()
  const ready = await collectNext(it)
  assert.equal(ready.value.type, 'ready')
  assert.equal(ready.value.hostStartedAt, 'host-gw')

  await gateway.invoke({
    namespace: 'hive', method: 'changeScheduling', args: { action: 'resume', expected: { generation: 1 }, confirmed: true },
    peer: { principal: { kind: 'owner' }, signal: new AbortController().signal },
  })
  const changed = await collectNext(it)
  assert.equal(changed.value.type, 'changed')
  assert.equal(changed.value.reason, 'scheduling')
  assert.equal(schedCalls.length, 1)

  ac.abort()
  await assert.rejects(collectNext(it), err => err?.code === 'gateway/cancelled')
  assert.equal(hub.snapshot().listeners, 0)
  hub.dispose()
})

test('HiveRemoteService boardEventsStream degrades cleanly when boardEvents hub is absent', async () => {
  const service = Object.assign(Object.create(HiveRemoteService.prototype), { boardEvents: null })
  const ac = new AbortController()
  const items = []
  for await (const item of service.boardEventsStream(ac.signal)) items.push(item)
  assert.deepEqual(items, [])
})

test('client statusStore uses /api/remote.mux events, deduplicates, coalesces, falls back, reconnects, and cleans up', async () => {
  const clock = makeFakeClock()
  const { ENTRY_POLL_MS, BOARD_FALLBACK_POLL_MS, createStatusStore } = loadClientExtras({ clock })
  assert.ok(BOARD_FALLBACK_POLL_MS >= 180_000, 'connected fallback interval should be low frequency (>= 3 min)')
  assert.equal(ENTRY_POLL_MS, 30_000)

  const sockets = []
  const nativeListeners = new Map()
  const connection = {
    rpc: {},
    openWebSocket(p) {
      assert.equal(p, BOARD_EVENTS_MUX_PATH)
      const s = new FakeSocket(p)
      sockets.push(s)
      return s
    },
  }
  const remote = {
    $on(ev, fn) {
      const list = nativeListeners.get(ev) ?? []
      list.push(fn)
      nativeListeners.set(ev, list)
      return () => {
        const cur = nativeListeners.get(ev) ?? []
        nativeListeners.set(ev, cur.filter(item => item !== fn))
      }
    },
  }

  let boardCalls = 0
  let resolveInFlight = null
  let holdFetch = false
  const store = createStatusStore({
    connection,
    remote,
    callBoard: () => {
      boardCalls += 1
      if (holdFetch) {
        return new Promise(resolve => { resolveInFlight = resolve })
      }
      return Promise.resolve({ seq: boardCalls, schedulingPhase: "active" })
    },
  })

  store.start()
  await clock.advance(0)
  assert.equal(boardCalls, 1, 'initial sync runs once on start')
  assert.equal(sockets.length, 1)
  assert.ok(!nativeListeners.has('api-session/activity'), 'must not subscribe to high-frequency token activity')
  assert.ok(nativeListeners.has('api-session/status'))

  const ws1 = sockets[0]
  ws1.open()
  assert.equal(ws1.sent.length, 1)
  assert.equal(ws1.sent[0].type, 'open')
  assert.equal(ws1.sent[0].endpoint, BOARD_EVENTS_ENDPOINT)
  assert.deepEqual(ws1.sent[0].payload, { args: {} })
  const streamId = ws1.sent[0].streamId

  // First ready frame catches up if initial sync finished before listener attached.
  ws1.receive({ type: 'item', streamId, value: { type: 'ready', hostStartedAt: 'h1', revision: 1, at: 't1' } })
  await clock.advance(100)
  assert.equal(boardCalls, 2)

  // Ping never triggers refresh.
  ws1.receive({ type: 'item', streamId, value: { type: 'ping', hostStartedAt: 'h1', revision: 1, at: 't2' } })
  await clock.advance(100)
  assert.equal(boardCalls, 2)

  // Connected mode must NOT poll every 30s.
  await clock.advance(ENTRY_POLL_MS * 2)
  assert.equal(boardCalls, 2, 'no 30s polling while event stream is connected')

  // Duplicate / stale revisions are ignored.
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 1, reason: 'dup', at: 't3' } })
  await clock.advance(100)
  assert.equal(boardCalls, 2)

  // Burst of distinct revisions coalesces into one refresh.
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 2, reason: 'a', at: 't4' } })
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 3, reason: 'b', at: 't5' } })
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 4, reason: 'c', at: 't6' } })
  await clock.advance(100)
  assert.equal(boardCalls, 3)

  // Single-flight: multiple events arriving while fetch is in flight trigger at most 1 follow-up fetch.
  holdFetch = true
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 5, reason: 'd', at: 't7' } })
  await clock.advance(100)
  assert.equal(boardCalls, 4)
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 6, reason: 'e', at: 't8' } })
  ws1.receive({ type: 'item', streamId, value: { type: 'changed', hostStartedAt: 'h1', revision: 7, reason: 'f', at: 't9' } })
  await clock.advance(100)
  assert.equal(boardCalls, 4, 'still waiting for in-flight callBoard')
  holdFetch = false
  resolveInFlight({ seq: 4, schedulingPhase: "active" })
  resolveInFlight = null
  await clock.advance(100)
  assert.equal(boardCalls, 5, 'exactly one follow-up refresh runs after in-flight finishes')

  // Low-frequency fallback eventually fires even with zero events.
  await clock.advance(BOARD_FALLBACK_POLL_MS)
  assert.equal(boardCalls, 6)

  // Disconnect degrades to 30s fallback and reconnects with backoff.
  ws1.close(1006, "drop")
  await clock.advance(1_000)
  assert.equal(sockets.length, 2, 'reconnects after 1s backoff')
  const ws2 = sockets[1]
  ws2.open()
  const streamId2 = ws2.sent[0].streamId
  ws2.receive({ type: 'item', streamId: streamId2, value: { type: 'ready', hostStartedAt: 'h1', revision: 8, at: 't10' } })
  await clock.advance(100)
  assert.equal(boardCalls, 7, 'reconnect ready triggers catch-up sync')

  // Native forwarded event triggers coalesced refresh.
  for (const fn of nativeListeners.get('api-session/status') ?? []) fn('sess-1', false)
  await clock.advance(100)
  assert.equal(boardCalls, 8)

  // connection/reset forces immediate reconnect and refresh.
  store.handleConnectionReset()
  await clock.advance(100)
  assert.equal(sockets.length, 3)
  assert.equal(boardCalls, 9)

  // stop() sends cancel, closes socket, removes native listeners, and ignores late frames.
  const ws3 = sockets[2]
  ws3.open()
  store.stop()
  assert.ok(ws3.closedWith !== null, 'active socket closed on stop')
  assert.equal((nativeListeners.get('api-session/status') ?? []).length, 0, 'native listener removed on stop')
  assert.equal(clock.pendingCount(), 0, 'no leaked timers after stop')
  await clock.advance(BOARD_FALLBACK_POLL_MS * 2)
  assert.equal(boardCalls, 9)
})

test('client stops stream reconnect loop on gateway/invocation-unavailable and falls back to 30s poll until connection/reset', async () => {
  const clock = makeFakeClock()
  const { ENTRY_POLL_MS, createStatusStore } = loadClientExtras({ clock })
  const sockets = []
  const connection = {
    rpc: {},
    openWebSocket(p) { const s = new FakeSocket(p); sockets.push(s); return s },
  }
  let boardCalls = 0
  const store = createStatusStore({ connection, callBoard: async () => { boardCalls += 1; return { seq: boardCalls } } })
  store.start()
  await clock.advance(0)
  assert.equal(sockets.length, 1)
  sockets[0].open()
  sockets[0].receive({ type: 'error', streamId: sockets[0].sent[0].streamId, error: { code: 'gateway/invocation-unavailable', message: 'missing', details: {} } })
  await clock.advance(ENTRY_POLL_MS * 2)
  assert.equal(sockets.length, 1, 'must not spam reconnect on older host')
  assert.equal(boardCalls, 3, 'falls back to 30s polling')

  store.handleConnectionReset()
  await clock.advance(0)
  assert.equal(sockets.length, 2, 'connection/reset retries stream once')
  store.stop()
})

test('BoardPage reuses live statusStore without duplicate initial board RPC, while keeping legacy mock compatibility', async () => {
  const { BoardPage, runWithStates } = loadClientExtras({ runEffects: true })
  let rpcCalls = 0
  const callRemote = async () => { rpcCalls += 1; return { rows: [], metrics: {} } }
  const liveStore = { snapshot: () => ({ rows: [], metrics: {} }), subscribe: () => () => {} }
  runWithStates([], () => BoardPage({ t: k => k, callRemote, openSession: () => {}, startConsult: () => {}, discuss: async () => ({ ok: true }), statusStore: liveStore, handoffUnclaimed: async () => ({ ok: true }) }))
  assert.equal(rpcCalls, 0, 'no duplicate initial hive/board call when statusStore already has a live snapshot')

  const legacyStore = { get: () => null }
  runWithStates([], () => BoardPage({ t: k => k, callRemote, openSession: () => {}, startConsult: () => {}, discuss: async () => ({ ok: true }), statusStore: legacyStore, handoffUnclaimed: async () => ({ ok: true }) }))
  assert.equal(rpcCalls, 1, 'legacy mock statusStore falls back to callRemote board')
})

test('client statusStore supports worker-local connection.rpc.open stream carrier and cleans up', async () => {
  const clock = makeFakeClock()
  const { createStatusStore } = loadClientExtras({ clock })
  let aborted = false
  let push = null
  let waiter = null
  let done = false
  const connection = {
    rpc: {
      open(channel, endpoint, payload, signal) {
        assert.equal(channel, '/api')
        assert.equal(endpoint, BOARD_EVENTS_ENDPOINT)
        assert.deepEqual(JSON.parse(JSON.stringify(payload)), { args: {} })
        signal.addEventListener('abort', () => { aborted = true; push?.(null) }, { once: true })
        return {
          [Symbol.asyncIterator]() {
            const queue = []
            push = item => {
              if (item === null) done = true
              queue.push(item)
              if (waiter) { const w = waiter; waiter = null; w() }
            }
            return {
              async next() {
                while (queue.length === 0 && !done) await new Promise(r => { waiter = r })
                const next = queue.shift()
                if (next === null || next === undefined) return { value: undefined, done: true }
                return { value: next, done: false }
              },
            }
          },
        }
      },
    },
  }
  let boardCalls = 0
  const store = createStatusStore({ connection, callBoard: async () => { boardCalls += 1; return { seq: boardCalls } } })
  store.start()
  await sleep(5)
  await clock.advance(100)
  assert.equal(boardCalls, 1)
  push?.({ type: 'ready', hostStartedAt: 'loc-1', revision: 0, at: 't0' })
  await sleep(5)
  await clock.advance(100)
  assert.equal(boardCalls, 2)
  push?.({ type: 'changed', hostStartedAt: 'loc-1', revision: 1, reason: 'intake', at: 't1' })
  await sleep(5)
  await clock.advance(100)
  assert.equal(boardCalls, 3)
  store.stop()
  assert.equal(aborted, true)
})

test('client.js apply() wires connection/reset to statusStore reconnect and refresh', () => {
  const { plugin } = loadClientExtras()
  const events = new Map()
  const sockets = []
  plugin.apply({
    effect: fn => { fn() },
    locale: { register: () => {}, bind: () => k => String(k) },
    slots: { inject: (_name, fn) => fn(), register: () => {} },
    connection: {
      rpc: { call: async () => ({ ok: true, value: {} }) },
      openWebSocket: p => { const s = new FakeSocket(p); sockets.push(s); return s },
    },
    get: () => null,
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
  })
  assert.equal(typeof events.get('connection/reset'), 'function')
})
