// #166 timed wake of a fixed session. Uses an injected clock and native
// controller stub in an isolated temp ledger; no real user schedule, DSH
// profile, GitHub or external model is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

const T0 = Date.parse('2026-12-25T10:00:00.000Z')
const MIN = 60_000
const MANAGER = 'session-manager-alpha'
const WORKER = 'session-fixed-worker'
const OTHER = 'session-other'
const HANDOFF = 'session-new-manager'
const SPACE = { id: 'space-alpha', name: 'Alpha', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }

function makeEnv(t, { stateDir = null, nowMs = T0, intakes = [{ spaceId: SPACE.id, mainSessionId: MANAGER }], space = null, canWake = null, onWakeBlocked = null } = {}) {
  const root = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-wake-'))
  let now = nowMs
  let liveIntakes = structuredClone(intakes)
  const activeSpace = space ?? SPACE
  const injected = []
  const prompted = []
  const startedTurns = []
  const eventsLog = []
  const unavailable = new Set()
  const agentsMap = new Map()
  for (const id of [MANAGER, WORKER, OTHER, HANDOFF]) {
    agentsMap.set(id, { id, status: 'idle', inject(message) { injected.push({ sessionId: id, message }) } })
  }
  const agents = { get: id => agentsMap.get(id) }
  const queued = new Map()
  const pendingPrompt = []
  const env = {
    root, injected, prompted, startedTurns, eventsLog, agentsMap, unavailable, queued, pendingPrompt,
    promptMode: 'accept',
    canWake,
    blocked: [],
    onWakeBlocked: onWakeBlocked ?? (action => { env.blocked.push(action) }),
    onPrompt: null,
    setNow: value => { now = value },
    setIntakes: value => { liveIntakes = structuredClone(value) },
    setSpaceManager: id => { activeSpace.managerSessionId = id },
    readDisk: () => JSON.parse(fs.readFileSync(path.join(root, 'reminders.json'), 'utf8')),
  }
  const sessionController = {
    async resolveAgent(id) {
      if (unavailable.has(id) || !agentsMap.has(id)) {
        const error = new Error('session not found: ' + id)
        error.code = 'session/not-found'
        return { error }
      }
      return { agent: agentsMap.get(id) }
    },
    events: async () => ({ records: eventsLog }),
    state: ({ sessionId }) => ({ queue: (queued.get(sessionId) ?? []).map(item => ({ ...item })) }),
    async prompt(request) {
      prompted.push(structuredClone(request))
      if (env.onPrompt) await env.onPrompt(request)
      const found = await sessionController.resolveAgent(request.sessionId)
      if (found.error) throw found.error
      if (env.promptMode === 'throw-before') throw new Error('native transport unavailable')
      if (env.promptMode === 'reject') return { accepted: false }
      if (env.promptMode === 'queued-then-lost') {
        // The session is busy: native host appends the request to its durable
        // pending queue but the response is lost. No user/message event yet and
        // no turn has started, so it is admission only, never completion.
        const list = queued.get(request.sessionId) ?? []
        list.push({ rpcId: request.requestId, text: request.content?.[0]?.text ?? '' })
        queued.set(request.sessionId, list)
        throw new Error('response lost after native queue admission')
      }
      if (env.promptMode === 'queue-only') {
        const list = queued.get(request.sessionId) ?? []
        list.push({ rpcId: request.requestId, text: request.content?.[0]?.text ?? '' })
        queued.set(request.sessionId, list)
        return { accepted: true, queued: true }
      }
      // Durable admission to this exact session inbox, then the Agent starts a turn.
      eventsLog.push({ sessionId: request.sessionId, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content }] } })
      eventsLog.push({ sessionId: request.sessionId, type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
      startedTurns.push({ sessionId: request.sessionId, requestId: request.requestId, content: request.content })
      found.agent.status = 'running'
      if (env.promptMode === 'throw-after-admit') throw new Error('response lost after native admission')
      return { accepted: true }
    },
  }
  const registry = { list: () => [{ id: 'ws-alpha', name: 'Alpha workspace', path: '/repo/alpha', sessionIds: [MANAGER, WORKER, OTHER, HANDOFF] }] }
  const store = {
    getSpace: id => (id === activeSpace.id ? activeSpace : undefined),
    listSpaces: () => [activeSpace],
  }
  const ctx = { get: name => ({ agents, sessionController, workspaceRegistry: registry, logger: { warn: () => {} } })[name] }
  const service = createReminderService({
    ctx, stateDir: root,
    intakeStore: { listTakeovers: () => structuredClone(liveIntakes), clearAll() {} },
    executionStore: { list: () => [], clearAll() {} },
    store,
    now: () => now,
    ...(env.canWake ? { canWake: () => env.canWake(), onWakeBlocked: action => env.onWakeBlocked(action) } : {}),
  })
  env.service = service
  t.after(() => { service.dispose(); if (!stateDir) fs.rmSync(root, { recursive: true, force: true }) })
  return env
}

function wakeRule(service, extra = {}) {
  return service.saveRule({ title: '定时唤醒', message: '检查当前工作并继续', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), mode: 'wake', targetSessionId: WORKER, ...extra })
}

test('ordinary reminder stays non-waking while timed wake starts an Agent turn in the fixed session', async t => {
  const env = makeEnv(t)
  const ordinary = env.service.saveRule({ title: '普通提醒', message: '仅入站', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  const wake = wakeRule(env.service)
  env.setNow(T0 + MIN)
  await env.service.scan()
  const rows = env.service.ruleDeliveries()
  assert.equal(rows.length, 2, 'ordinary and wake deliveries share the one rule ledger')
  const ordinaryRow = rows.find(row => row.ruleId === ordinary.id)
  const wakeRow = rows.find(row => row.ruleId === wake.id)
  assert.equal(ordinaryRow.mode, 'reminder')
  assert.equal(ordinaryRow.noticeStatus, 'delivered')
  assert.equal(ordinaryRow.wakeStatus, undefined)
  assert.equal(wakeRow.mode, 'wake')
  assert.equal(wakeRow.targetSessionId, WORKER)
  assert.equal(wakeRow.noticeStatus, 'not-requested')
  assert.equal(wakeRow.wakeStatus, 'accepted')
  assert.equal(env.injected.length, 1, 'only the ordinary reminder used the non-waking inject channel')
  assert.equal(env.injected[0].sessionId, MANAGER)
  assert.equal(env.prompted.length, 1, 'only the wake rule invoked native prompt')
  assert.equal(env.prompted[0].sessionId, WORKER)
  assert.equal(env.prompted[0].mode, 'queue')
  assert.match(env.prompted[0].requestId, /^hive-reminder-wake:/)
  assert.match(env.prompted[0].content[0].text, /定时唤醒/)
  assert.match(env.prompted[0].content[0].text, /检查当前工作并继续/)
  assert.deepEqual(env.startedTurns.map(turn => turn.sessionId), [WORKER], 'an Agent turn actually started only in the fixed target')
  assert.equal(env.agentsMap.get(MANAGER).status, 'idle', 'ordinary reminder never wakes the manager')
  assert.equal(env.agentsMap.get(OTHER).status, 'idle')
  assert.equal(env.agentsMap.get(WORKER).status, 'running')
})

test('wake receipt is not task completion evidence and is never replayed on tick or restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-wake-restart-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = makeEnv(t, { stateDir: dir })
  const rule = wakeRule(env.service)
  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries()[0]
  assert.equal(row.wakeStatus, 'accepted')
  assert.ok(row.wakeAcceptedAt, 'receipt time is recorded')
  assert.equal(row.wakeError, null)
  assert.equal(row.jobCompletedAt, undefined)
  assert.equal(row.completedEvidence, undefined)
  const view = buildInboxSnapshot({ ruleDeliveries: env.service.ruleDeliveries(), nowMs: T0 + MIN }).notifications[0]
  assert.equal(view.wake.status, 'accepted')
  assert.equal(view.wake.taskCompletion, 'unknown', 'accepted prompt receipt never claims the requested work completed')
  assert.equal(env.agentsMap.get(WORKER).status, 'running', 'the target turn is still running, yet delivery was acknowledged')
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'same occurrence never prompts twice')
  env.service.dispose()
  const restarted = makeEnv(t, { stateDir: dir, nowMs: T0 + MIN })
  await restarted.service.scan()
  const after = restarted.service.ruleDeliveries()
  assert.equal(after.length, 1)
  assert.equal(after[0].id, row.id)
  assert.equal(after[0].wakeStatus, 'accepted')
  assert.equal(restarted.prompted.length, 0, 'restart never replays an accepted wake')
})

test('role handoff never retargets a saved wake rule', async t => {
  const env = makeEnv(t, { intakes: [], space: { ...SPACE, managerSessionId: MANAGER } })
  const rule = wakeRule(env.service, { kind: 'recurring', intervalMinutes: 5 })
  env.setSpaceManager(HANDOFF)
  env.setIntakes([{ spaceId: SPACE.id, mainSessionId: OTHER }])
  env.setNow(T0 + MIN)
  await env.service.scan()
  env.setIntakes([{ spaceId: SPACE.id, mainSessionId: MANAGER }])
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.service.listRules()[0].targetSessionId, WORKER, 'stored fixed target is unchanged by handoff')
  assert.deepEqual(env.prompted.map(call => call.sessionId), [WORKER, WORKER])
  assert.deepEqual(env.startedTurns.map(turn => turn.sessionId), [WORKER, WORKER])
  assert.equal(env.injected.length, 0, 'handoff changes neither fixed target nor channel')
  assert.equal(env.agentsMap.get(HANDOFF).status, 'idle')
  assert.equal(env.agentsMap.get(OTHER).status, 'idle')
  assert.equal(env.agentsMap.get(MANAGER).status, 'idle')
  assert.equal(env.service.ruleDeliveries().length, 2)
})

test('an invalid fixed target records failure without rerouting to the valid manager or another session', async t => {
  const env = makeEnv(t)
  const rule = wakeRule(env.service)
  env.unavailable.add(WORKER)
  env.setNow(T0 + MIN)
  await env.service.scan()
  const rows = env.service.ruleDeliveries()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ruleId, rule.id)
  assert.equal(rows[0].status, 'delivered', 'the separate Hive inbox occurrence still exists')
  assert.equal(rows[0].wakeStatus, 'unavailable')
  assert.match(rows[0].wakeError, /session not found/)
  assert.equal(rows[0].wakeAcceptedAt, null)
  assert.deepEqual(env.prompted.map(call => call.sessionId), [WORKER], 'only the fixed target was attempted')
  assert.equal(env.injected.length, 0, 'manager fallback is never used')
  assert.equal(env.startedTurns.length, 0)
  assert.equal(env.agentsMap.get(MANAGER).status, 'idle')
  assert.equal(env.agentsMap.get(OTHER).status, 'idle')
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'a definitively invalid target is not retried or rerouted')
  const view = buildInboxSnapshot({ ruleDeliveries: env.service.ruleDeliveries(), nowMs: T0 + MIN }).notifications[0]
  assert.equal(view.wake.status, 'unavailable')
  assert.equal(view.wake.taskCompletion, 'unknown')
})

test('wake input requires a fixed existing session and never stores a manager-relative target', t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: '缺少目标', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), mode: 'wake' }), /固定.*会话|目标会话/)
  assert.throws(() => env.service.saveRule({ title: '不存在', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), mode: 'wake', targetSessionId: 'missing-session' }), /不存在|未找到/)
  assert.throws(() => env.service.saveRule({ title: '混合目标', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), mode: 'wake', targetSessionId: WORKER, spaceId: SPACE.id }), /空间|普通提醒/)
  assert.equal(env.service.listRules().length, 0)
  const rule = wakeRule(env.service)
  assert.equal(rule.mode, 'wake')
  assert.equal(rule.targetSessionId, WORKER)
  assert.equal(rule.spaceId, null)
})

test('editing a wake rule changes only future triggers and never re-fires a delivered occurrence', async t => {
  const env = makeEnv(t)
  const rule = wakeRule(env.service, { kind: 'recurring', intervalMinutes: 5 })
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  assert.equal(env.prompted[0].sessionId, WORKER)
  const edited = env.service.saveRule({ id: rule.id, title: '唤醒（已编辑）', message: '去处理第二项', targetSessionId: OTHER })
  assert.equal(edited.title, '唤醒（已编辑）')
  assert.equal(edited.targetSessionId, OTHER)
  assert.equal(edited.nextDueAt, new Date(T0 + 6 * MIN).toISOString(), 'content and target edits preserve the pending schedule')
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'editing never re-prompts the already delivered occurrence')
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2)
  assert.equal(env.prompted[1].sessionId, OTHER, 'the next trigger uses the explicitly edited fixed target')
  assert.match(env.prompted[1].content[0].text, /唤醒（已编辑）/)
  assert.match(env.prompted[1].content[0].text, /去处理第二项/)
  assert.deepEqual(env.startedTurns.map(turn => turn.sessionId), [WORKER, OTHER])
  assert.equal(env.injected.length, 0)
})

test('editing a recurring wake schedule reschedules future triggers while keeping the original occurrence', async t => {
  const env = makeEnv(t, { nowMs: T0 })
  const rule = wakeRule(env.service, { kind: 'recurring', intervalMinutes: 5 })
  env.setNow(T0 + MIN)
  await env.service.scan()
  const edited = env.service.saveRule({ id: rule.id, startAt: new Date(T0 + 20 * MIN).toISOString(), intervalMinutes: 10 })
  assert.equal(edited.nextDueAt, new Date(T0 + 20 * MIN).toISOString())
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'old cadence no longer fires after explicit reschedule')
  env.setNow(T0 + 20 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2)
  assert.equal(env.service.ruleDeliveries()[1].scheduledAt, new Date(T0 + 20 * MIN).toISOString())
})

test('disabling, resuming and deleting a wake rule control later triggers without touching prior receipts', async t => {
  const env = makeEnv(t)
  const rule = wakeRule(env.service, { kind: 'recurring', intervalMinutes: 5 })
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  env.service.setRuleEnabled(rule.id, false)
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'disabled wake rule does not start a turn')
  assert.equal(env.service.ruleDeliveries().length, 1, 'first receipt and occurrence history remain')
  env.setNow(T0 + 6 * MIN + 30_000)
  env.service.setRuleEnabled(rule.id, true)
  assert.equal(env.service.listRules()[0].nextDueAt, new Date(T0 + 11 * MIN).toISOString())
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'resuming never backfills a missed wake')
  env.setNow(T0 + 11 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2)
  const acceptedBeforeDelete = env.service.ruleDeliveries()[0]
  assert.equal(acceptedBeforeDelete.wakeStatus, 'accepted')
  assert.equal(env.service.deleteRule(rule.id), true)
  env.setNow(T0 + 60 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2, 'deleted wake rule never triggers again')
  assert.equal(env.service.ruleDeliveries().length, 2, 'deleting keeps historical wake receipts')
  assert.equal(env.service.ruleDeliveries()[0].wakeStatus, 'accepted')
})

test('a once wake rule can be edited to the future and resumed, but never with a past completed target', async t => {
  const env = makeEnv(t)
  const rule = wakeRule(env.service)
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  assert.equal(env.service.listRules()[0].enabled, false)
  assert.throws(() => env.service.setRuleEnabled(rule.id, true), /未来|已完成/)
  env.service.saveRule({ id: rule.id, startAt: new Date(T0 + 10 * MIN).toISOString(), targetSessionId: OTHER })
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'future rearmed occurrence is not due yet')
  env.setNow(T0 + 10 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2)
  assert.equal(env.prompted[1].sessionId, OTHER)
  assert.equal(env.service.ruleDeliveries().length, 2, 'two occurrences, two distinct receipts')
})

test('switching between ordinary reminder and wake changes only later triggers and cancels old pending notice retry', async t => {
  const env = makeEnv(t)
  env.agentsMap.get(MANAGER).status = 'running'
  const rule = env.service.saveRule({ title: '稍后改成唤醒', kind: 'recurring', startAt: new Date(T0 + MIN).toISOString(), intervalMinutes: 5, spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  let row = env.service.ruleDeliveries()[0]
  assert.equal(row.noticeStatus, 'pending')
  assert.equal(env.injected.length, 0)
  env.agentsMap.get(MANAGER).status = 'idle'
  const changed = env.service.saveRule({ id: rule.id, mode: 'wake', targetSessionId: WORKER, spaceId: null })
  assert.equal(changed.mode, 'wake')
  assert.equal(env.service.ruleDeliveries()[0].noticeStatus, 'cancelled', 'old channel pending notice is cancelled, not sent later')
  await env.service.scan()
  assert.equal(env.injected.length, 0, 'pending notice from the old ordinary mode is not retried')
  assert.equal(env.prompted.length, 0, 'already delivered occurrence is not turned into an immediate wake')
  env.setNow(T0 + 6 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  assert.equal(env.prompted[0].sessionId, WORKER)
  assert.equal(env.injected.length, 0)
  env.service.saveRule({ id: rule.id, mode: 'reminder', targetSessionId: null, spaceId: null })
  env.setNow(T0 + 11 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 1, 'switching back to ordinary reminder stops starting turns')
  row = env.service.ruleDeliveries().find(item => item.scheduledAt === new Date(T0 + 11 * MIN).toISOString())
  assert.equal(row.mode, 'reminder')
  assert.equal(row.noticeStatus, 'not-requested')
  assert.equal(env.injected.length, 0)
})

test('lost wake responses verify the native log by stable request id and never blindly resend', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-wake-verify-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const admitted = makeEnv(t, { stateDir: dir })
  admitted.promptMode = 'throw-after-admit'
  wakeRule(admitted.service)
  admitted.setNow(T0 + MIN)
  await admitted.service.scan()
  let row = admitted.service.ruleDeliveries()[0]
  assert.equal(row.wakeStatus, 'accepted', 'durable native admission observed after a lost response')
  assert.ok(row.wakeAcceptedAt)
  assert.equal(row.wakeEvidence, 'native-session-log')
  assert.equal(admitted.prompted.length, 1)
  await admitted.service.scan()
  assert.equal(admitted.prompted.length, 1, 'observed admission is never resent')
  admitted.service.dispose()
  fs.rmSync(dir, { recursive: true, force: true })

  const unknown = makeEnv(t)
  unknown.promptMode = 'throw-before'
  wakeRule(unknown.service)
  unknown.setNow(T0 + MIN)
  await unknown.service.scan()
  row = unknown.service.ruleDeliveries()[0]
  assert.equal(row.wakeStatus, 'unverified')
  assert.match(row.wakeError, /not re-sent|not proved|could not prove/i)
  await unknown.service.scan()
  assert.equal(unknown.prompted.length, 1, 'unverified wake outcome is never blindly resent')
  assert.equal(row.wakeAcceptedAt, null)
})

test('a sealed sending wake row survives restart for native-log verification and history pruning', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminders-wake-seal-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = makeEnv(t, { stateDir: dir })
  env.service.saveRule({ title: '已封存', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), mode: 'wake', targetSessionId: WORKER })
  // Simulate a crash after the durable seal but before any native prompt call.
  const now = new Date(T0 + MIN).toISOString()
  const ruleId = env.service.listRules()[0].id
  const rowId = 'rule:' + ruleId + '@' + now
  const disk = env.readDisk()
  disk.rules[ruleId] = { ...disk.rules[ruleId], enabled: false, nextDueAt: null }
  disk.ruleDeliveries[rowId] = { id: rowId, ruleId, mode: 'wake', title: '已封存', message: '', kind: 'once', scheduledAt: now, triggeredAt: now, deliveredAt: now, status: 'delivered', targetSessionId: WORKER, sessionId: WORKER, wakeStatus: 'sending', wakeAcceptedAt: null, wakeError: null }
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify(disk))
  env.service.dispose()
  const restarted = makeEnv(t, { stateDir: dir, nowMs: T0 + MIN })
  assert.equal(restarted.service.pruneHistory({ nowMs: T0 + 40 * 24 * 60 * MIN }).removed, 0, 'sealed wake row is retained for verification')
  await restarted.service.scan()
  const row = restarted.service.ruleDeliveries()[0]
  assert.equal(row.wakeStatus, 'unverified')
  assert.equal(restarted.prompted.length, 0, 'restart verifies the seal and never blindly sends')
})

test('wake prompt rejection is terminal, records no receipt, and does not fall back to a valid session', async t => {
  const env = makeEnv(t)
  env.promptMode = 'reject'
  wakeRule(env.service)
  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries()[0]
  assert.equal(row.wakeStatus, 'rejected')
  assert.equal(row.wakeAcceptedAt, null)
  assert.equal(env.prompted.length, 1)
  assert.equal(env.prompted[0].sessionId, WORKER)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  assert.equal(env.startedTurns.length, 0)
  assert.equal(env.injected.length, 0)
})

test('stale sweep snapshot never resurrects deleted B, wakes disabled C, or overwrites edited D', async t => {
  const env = makeEnv(t, { nowMs: T0 })
  const a = wakeRule(env.service, { title: 'A' })
  env.setNow(T0 + 1); const b = wakeRule(env.service, { title: 'B', targetSessionId: OTHER })
  env.setNow(T0 + 2); const c = wakeRule(env.service, { title: 'C' })
  env.setNow(T0 + 3); const d = wakeRule(env.service, { title: 'D', targetSessionId: WORKER })
  assert.ok([a, b, c, d].every(rule => rule.id))
  env.setNow(T0 + MIN)
  let mutated = false
  env.onPrompt = async request => {
    if (mutated) return
    mutated = true
    assert.equal(request.sessionId, WORKER)
    env.service.deleteRule(b.id)
    env.service.setRuleEnabled(c.id, false)
    env.service.saveRule({ id: d.id, title: 'D 已编辑', message: '新正文', startAt: new Date(T0 + 2 * MIN).toISOString(), targetSessionId: OTHER })
  }
  await env.service.scan()
  assert.equal(mutated, true)
  assert.equal(env.prompted.length, 1, 'only A may fire from the old due set')
  assert.deepEqual(env.prompted.map(p => p.sessionId), [WORKER])
  const disk = env.readDisk()
  assert.equal(disk.rules[b.id], undefined, 'deleted B is not resurrected')
  assert.equal(disk.rules[c.id].enabled, false)
  assert.equal(disk.rules[d.id].title, 'D 已编辑')
  assert.equal(disk.rules[d.id].targetSessionId, OTHER)
  assert.equal(disk.rules[d.id].nextDueAt, new Date(T0 + 2 * MIN).toISOString())
  assert.equal(Object.values(disk.ruleDeliveries).some(row => row.ruleId === b.id || row.ruleId === c.id || row.ruleId === d.id), false)
  // New target of edited D fires only at its new time, and never at old WORKER.
  env.onPrompt = null
  env.setNow(T0 + 2 * MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 2)
  assert.equal(env.prompted[1].sessionId, OTHER)
  assert.equal(env.startedTurns.filter(turn => turn.sessionId === WORKER).length, 1)
})

test('closed lifecycle gate blocks due wake without sealing, consuming the cursor or touching ordinary reminders', async t => {
  let open = false
  const env = makeEnv(t, { canWake: () => open })
  const wake = wakeRule(env.service)
  const ordinary = env.service.saveRule({ title: '普通提醒', message: '仍应入箱', kind: 'once', startAt: new Date(T0 + MIN).toISOString(), spaceId: SPACE.id })
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.equal(env.prompted.length, 0, 'gate closed: no Agent turn may start')
  assert.equal(env.blocked.length > 0, true)
  assert.ok(env.blocked.every(action => action === 'reminder-wake'))
  const blockedDisk = env.readDisk()
  assert.equal(blockedDisk.rules[wake.id].enabled, true)
  assert.equal(blockedDisk.rules[wake.id].nextDueAt, new Date(T0 + MIN).toISOString(), 'cursor is not consumed')
  assert.equal(Object.values(blockedDisk.ruleDeliveries).some(row => row.ruleId === wake.id), false, 'no wake row sealed')
  assert.equal(Object.values(blockedDisk.ruleDeliveries).find(row => row.ruleId === ordinary.id).noticeStatus, 'delivered', 'ordinary reminder contract remains')
  // Reopen: the same due occurrence fires exactly once, then is consumed normally.
  open = true
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
  assert.equal(env.startedTurns.length, 1)
  assert.equal(env.startedTurns[0].sessionId, WORKER)
  await env.service.scan()
  assert.equal(env.prompted.length, 1)
})

test('native queue admission is an accepted receipt only, even after transport loss or restart recovery', async t => {
  const env = makeEnv(t)
  env.promptMode = 'queued-then-lost'
  const rule = wakeRule(env.service)
  env.setNow(T0 + MIN)
  await env.service.scan()
  let row = env.service.ruleDeliveries()[0]
  assert.equal(env.prompted.length, 1)
  assert.equal(row.wakeStatus, 'accepted')
  assert.equal(row.wakeEvidence, 'native-session-queue')
  assert.equal(row.wakeAcceptedAt, new Date(T0 + MIN).toISOString())
  assert.equal(env.startedTurns.length, 0, 'queued admission is never task or turn completion')
  // Crash right after sealing: a fresh service must recover the queue receipt, not mark unverified or resend.
  const dir = env.root
  const disk = env.readDisk()
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify({ ...disk, rules: { ...disk.rules, [rule.id]: { ...disk.rules[rule.id], enabled: false } }, ruleDeliveries: { ...disk.ruleDeliveries, [row.id]: { ...row, wakeStatus: 'sending', wakeAcceptedAt: null, wakeEvidence: null } } }))
  env.service.dispose()
  const restarted = makeEnv(t, { stateDir: dir, nowMs: T0 + MIN })
  // Seed the native durable queue as observed after host restart (no log event yet).
  restarted.queued.set(WORKER, [{ rpcId: row.wakeRequestId, text: 'queued before crash' }])
  await restarted.service.scan()
  const recovered = restarted.service.ruleDeliveries()[0]
  assert.equal(recovered.wakeStatus, 'accepted')
  assert.equal(recovered.wakeEvidence, 'native-session-queue')
  assert.equal(restarted.prompted.length, 0, 'never re-sent after receipt recovery')
  assert.equal(restarted.startedTurns.length, 0, 'still only admission, not task completion')
  // queue-only normal response is also labelled as queue admission.
  const env2 = makeEnv(t)
  env2.promptMode = 'queue-only'
  wakeRule(env2.service)
  env2.setNow(T0 + MIN)
  await env2.service.scan()
  assert.equal(env2.service.ruleDeliveries()[0].wakeEvidence, 'native-session-queue')
  assert.equal(env2.startedTurns.length, 0)
})
