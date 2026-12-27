// Unit tests for Ghost-Hive T52b: optional periodic space reports (Q80).
// Default OFF; explicit enable only by an authorized native caller; a report
// runs only when the interval is due AND the space has new derived activity;
// zero activity sends nothing; disabling stops every proactive trigger; the
// report facts and model degradation come from the exact T52a functions; the
// sealed-send pattern never re-sends an unverified run after a restart.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPeriodicReportService, normalizeIntervalMinutes, PERIODIC_LEDGER_VERSION, PERIODIC_PREFIX, PERIODIC_SOURCE_KIND } from '../plugin/dsh-ghost-hive/lib/periodic-report.js'
import { REPORT_NOTICE } from '../plugin/dsh-ghost-hive/lib/report.js'

const ALPHA_KEY = 'github.com/acme-org/service-alpha'
const BETA_KEY = 'github.com/acme-org/service-beta'
const T0 = Date.parse('2026-12-22T00:00:00.000Z')
const SELECTION = { provider: 'hive-periodic-mock', model: 'mock-qwen4' }
const MIN = 60_000
const HOUR = 60 * MIN

const SPACES = [
  { id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha', workspacePath: '/repo/alpha' } },
  { id: 'space-beta', name: 'Beta 空间', multiRepoMode: false, repo: { workspaceId: 'ws-beta', workspacePath: '/repo/beta' } },
]
const REGISTRY = {
  get: id => (id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/alpha', sessionIds: ['session-main-alpha'] } : undefined),
  list: () => [{ id: 'ws-alpha', path: '/repo/alpha', sessionIds: ['session-main-alpha'] }],
}

function intake({ repoKey = ALPHA_KEY, number = 40, spaceId = 'space-alpha', activity = [], mainSessionId = 'session-main-alpha' } = {}) {
  return {
    id: 'intake-' + spaceId + '-' + number,
    spaceId,
    spaceName: spaceId === 'space-alpha' ? 'Alpha 空间' : 'Beta 空间',
    mainSessionId,
    repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(), number,
    url: 'https://github.com/acme-org/x/issues/' + number,
    title: '工单 ' + number + ' @ ' + spaceId,
    issueState: 'OPEN', issueUpdatedAt: null, issueClosedAt: null, parentKey: null, bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T23:00:00.000Z', sessionId: mainSessionId, model: null },
    startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    activity,
    createdAt: '2026-12-21T23:00:00.000Z',
    updatedAt: '2026-12-21T23:00:00.000Z',
  }
}
function execution({ repoKey = ALPHA_KEY, number = 40, spaceId = 'space-alpha', seats = [], deliveries = [] } = {}) {
  return {
    id: 'execution-' + spaceId + '-' + number,
    spaceId, repoKey, number, issueKey: repoKey + '#' + number,
    sessionId: 'session-exec', status: 'settled', sessions: [], compaction: { count: 0 }, seats, deliveries,
  }
}
const SEAT = { id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'delivery-1', acquiredAt: '2026-12-22T00:30:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }
const OBSERVED = { id: 'delivery-1', sessionId: 'session-exec', requestedAt: '2026-12-22T00:30:10.000Z', acceptedAt: '2026-12-22T00:40:00.000Z', status: 'observed', endKind: 'completed', error: null }

function makeLlm({ text = 'PERIODIC-OK：本周期变化已总结。', error = null } = {}) {
  const calls = []
  return {
    calls,
    async *stream(request) {
      calls.push(request)
      if (error) throw error
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function makeNative({ agentStatus = 'idle', events = [] } = {}) {
  const agent = { status: agentStatus, injected: [], inject(message) { this.injected.push(message) } }
  const sessionController = {
    events: async () => ({ records: events }),
    resolveAgent: async id => ({ agent: id === 'session-main-alpha' ? agent : undefined }),
  }
  return {
    agent,
    sessionController,
    nativeServices: () => ({ agents: { get: id => (id === 'session-main-alpha' ? agent : undefined) }, sessionController }),
  }
}

function makeService({ stateDir, intakes = [], executions = [], llm = null, native = makeNative(), nowMs = T0 } = {}) {
  return createPeriodicReportService({
    stateDir,
    store: { listSpaces: () => SPACES, getSpace: id => SPACES.find(space => space.id === id) ?? null },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => executions },
    workspaceRegistry: REGISTRY,
    llm,
    selection: () => SELECTION,
    timeoutMs: 5000,
    now: () => nowMs,
    nativeServices: native.nativeServices,
  })
}

const agentFixture = (sessionId, { cwd = '/repo/alpha', parentSession = null, origin = 'user', delegationDepth = 0 } = {}) => ({
  session: { id: sessionId, header: { cwd, parentSession, origin, delegationDepth } },
})

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-periodic-unit-')) }
function enable(svc, spaceId = 'space-alpha', enabled = true, intervalMinutes = 60, agent = agentFixture('session-main-alpha')) {
  return svc.configure({ spaceId, enabled, intervalMinutes, agent })
}

test('intervalMinutes normalize: default daily, minimum one, junk falls back', () => {
  assert.equal(normalizeIntervalMinutes(undefined), 1440)
  assert.equal(normalizeIntervalMinutes(null), 1440)
  assert.equal(normalizeIntervalMinutes('junk'), 1440)
  assert.equal(normalizeIntervalMinutes(0), 1)
  assert.equal(normalizeIntervalMinutes(-5), 1)
  assert.equal(normalizeIntervalMinutes(30.9), 30)
  assert.equal(normalizeIntervalMinutes(60), 60)
})

test('nothing runs by default: a tick with no enabled space calls no model and delivers nothing', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const svc = makeService({ stateDir: tempDir(), llm, native })
  const results = await svc.tick(T0 + HOUR)
  assert.deepEqual(results, [])
  assert.equal(llm.calls.length, 0)
  assert.equal(native.agent.injected.length, 0)
  assert.deepEqual(svc.status().spaces, {})
})

test('configure requires the #69 caller authorization before persisting anything', () => {
  const svc = makeService({ stateDir: tempDir() })
  assert.throws(() => svc.configure({ spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, agent: agentFixture('session-main-alpha', { parentSession: 'session-parent' }) }), /主会话|子代理/)
  assert.throws(() => svc.configure({ spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, agent: agentFixture('session-main-alpha', { origin: 'subagent' }) }), /主会话|子代理/)
  assert.throws(() => svc.configure({ spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, agent: agentFixture('session-main-alpha', { cwd: '/repo/elsewhere' }) }), /不属于空间/)
  assert.throws(() => svc.configure({ spaceId: 'space-missing', enabled: true, intervalMinutes: 60, agent: agentFixture('session-main-alpha') }), /空间不存在/)
  assert.throws(() => svc.configure({ spaceId: 'space-alpha', enabled: 'yes', intervalMinutes: 60, agent: agentFixture('session-main-alpha') }), /enabled/)
  assert.throws(() => svc.configure({ spaceId: 'space-alpha', enabled: false, agent: agentFixture('session-main-alpha') }), /尚未配置过周期报告/)
  assert.deepEqual(svc.status().spaces, {})
})

test('an authorized main session enables explicitly: cursor starts at the enable instant', () => {
  const svc = makeService({ stateDir: tempDir() })
  const config = enable(svc)
  assert.equal(config.enabled, true)
  assert.equal(config.intervalMinutes, 60)
  assert.equal(config.cursor, new Date(T0).toISOString())
  assert.equal(config.configuredBy, 'workspace:session-main-alpha')
})

test('a due tick WITH new activity generates one report and delivers it to the manager session', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  const notDue = await svc.tick(T0 + 30 * MIN)
  assert.deepEqual(notDue, [{ spaceId: 'space-alpha', outcome: 'not-due' }])
  assert.equal(llm.calls.length, 0)
  const results = await svc.tick(T0 + HOUR)
  assert.equal(results[0].outcome, 'delivered')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, SELECTION.provider)
  assert.equal(llm.calls[0].model, SELECTION.model)
  assert.equal(native.agent.injected.length, 1)
  const message = native.agent.injected[0]
  assert.equal(message.source.kind, PERIODIC_SOURCE_KIND)
  const text = message.content[0].text
  assert.ok(text.startsWith(PERIODIC_PREFIX))
  const envelope = JSON.parse(text.slice(PERIODIC_PREFIX.length))
  assert.equal(envelope.runId, results[0].runId)
  assert.equal(envelope.spaceId, 'space-alpha')
  assert.equal(envelope.newEvents, 2)
  assert.equal(envelope.summary.status, 'online')
  assert.ok(envelope.text.includes(`模型总结（${SELECTION.provider}/${SELECTION.model}）`))
  assert.equal(envelope.totals.issuesInRange, 1)
  assert.ok(!text.includes('space-beta'))
  const status = svc.status()
  assert.equal(status.version, PERIODIC_LEDGER_VERSION)
  assert.equal(status.spaces['space-alpha'].cursor, new Date(T0 + HOUR).toISOString())
  assert.equal(status.spaces['space-alpha'].lastOutcome, 'delivered')
  const run = status.runs.at(-1)
  assert.equal(run.status, 'delivered')
  assert.equal(run.summaryStatus, 'online')
  assert.deepEqual(run.model, SELECTION)
})

test('activity recorded BEFORE enabling is never re-digested', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }, { type: 'progress-query', at: '2026-12-21T23:30:00.000Z' }] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions: [], llm, native })
  enable(svc)
  const results = await svc.tick(T0 + HOUR)
  assert.equal(results[0].outcome, 'skipped-no-activity')
  assert.equal(llm.calls.length, 0)
  assert.equal(native.agent.injected.length, 0)
})

test('a due tick with NO new activity sends nothing: no model call, no delivery, cursor stays', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  await svc.tick(T0 + HOUR)
  const before = llm.calls.length
  const results = await svc.tick(T0 + 2 * HOUR)
  assert.equal(results[0].outcome, 'skipped-no-activity')
  assert.equal(llm.calls.length, before)
  assert.equal(native.agent.injected.length, 1)
  const status = svc.status()
  assert.equal(status.spaces['space-alpha'].cursor, new Date(T0 + HOUR).toISOString())
  assert.equal(status.runs.at(-1).status, 'skipped-no-activity')
})

test('the same tick instant is reentrant: a repeated tick does not duplicate the delivery', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  await svc.tick(T0 + HOUR)
  const again = await svc.tick(T0 + HOUR)
  assert.equal(again[0].outcome, 'not-due')
  assert.equal(llm.calls.length, 1)
  assert.equal(native.agent.injected.length, 1)
})

test('a model failure still delivers the statistics with the exact T52a notice, on the same selection only', async () => {
  const llm = makeLlm({ error: Object.assign(new Error('raw provider body sentinel'), { code: 'HTTP_500', status: 500 }) })
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  const results = await svc.tick(T0 + HOUR)
  assert.equal(results[0].outcome, 'delivered')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].model, SELECTION.model)
  const text = native.agent.injected[0].content[0].text
  const envelope = JSON.parse(text.slice(PERIODIC_PREFIX.length))
  assert.equal(envelope.summary.status, 'unavailable')
  assert.equal(envelope.summary.notice, REPORT_NOTICE)
  assert.ok(envelope.text.includes(REPORT_NOTICE))
  assert.equal(envelope.totals.events, 2)
  assert.ok(!text.includes('raw provider body sentinel'))
  assert.equal(svc.status().runs.at(-1).summaryStatus, 'unavailable')
})

test('disabling stops every proactive trigger immediately, even with pending new activity', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  await svc.tick(T0 + HOUR)
  const disabled = enable(svc, 'space-alpha', false)
  assert.equal(disabled.enabled, false)
  assert.ok(disabled.disabledAt)
  const results = await svc.tick(T0 + 10 * HOUR)
  assert.deepEqual(results, [])
  assert.equal(llm.calls.length, 1)
  assert.equal(native.agent.injected.length, 1)
})

test('a busy manager defers to pending and the next tick retries the SAME run without duplicating', async () => {
  const llm = makeLlm()
  const native = makeNative({ agentStatus: 'mid-turn' })
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  const first = await svc.tick(T0 + HOUR)
  assert.equal(first[0].outcome, 'pending')
  assert.equal(native.agent.injected.length, 0)
  const runId = first[0].runId
  native.agent.status = 'idle'
  const second = await svc.tick(T0 + HOUR + MIN)
  assert.equal(second[0].outcome, 'retry-delivered')
  assert.equal(second[0].runId, runId)
  assert.equal(llm.calls.length, 1)
  assert.equal(native.agent.injected.length, 1)
  const status = svc.status()
  const delivered = status.runs.filter(run => run.runId === runId)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].status, 'delivered')
})

test('restart keeps the versioned ledger: configs, cursors and delivered runs survive a new service instance', async () => {
  const stateDir = tempDir()
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const first = makeService({ stateDir, intakes, executions, llm, native })
  enable(first)
  await first.tick(T0 + HOUR)
  const freshLlm = makeLlm()
  const freshNative = makeNative()
  const second = makeService({ stateDir, intakes, executions, llm: freshLlm, native: freshNative })
  const status = second.status()
  assert.equal(status.version, PERIODIC_LEDGER_VERSION)
  assert.equal(status.spaces['space-alpha'].enabled, true)
  assert.equal(status.spaces['space-alpha'].cursor, new Date(T0 + HOUR).toISOString())
  assert.equal(status.runs.at(-1).status, 'delivered')
  const results = await second.tick(T0 + 2 * HOUR)
  assert.equal(results[0].outcome, 'skipped-no-activity')
  assert.equal(freshLlm.calls.length, 0)
  assert.equal(freshNative.agent.injected.length, 0)
})

test('a sealed-sending run is verified after restart, never re-sent when unproven', async () => {
  const stateDir = tempDir()
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const first = makeService({ stateDir, intakes, executions, llm, native })
  enable(first)
  await first.tick(T0 + HOUR)
  assert.equal(native.agent.injected.length, 1)
  const file = path.join(stateDir, 'periodic-reports.json')
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'))
  ledger.runs.at(-1).status = 'sending'
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2))
  const freshNative = makeNative()
  const second = makeService({ stateDir, intakes, executions, llm: makeLlm(), native: freshNative })
  await second.tick(T0 + 2 * HOUR)
  const run = second.status().runs.find(row => row.summaryStatus === 'online')
  assert.equal(run.status, 'unverified')
  assert.match(run.error, /not re-sent/)
  assert.equal(freshNative.agent.injected.length, 0)
})

test('a proven sealed-sending run is marked delivered after restart, without a new delivery', async () => {
  const stateDir = tempDir()
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const first = makeService({ stateDir, intakes, executions, llm, native })
  enable(first)
  const results = await first.tick(T0 + HOUR)
  const runId = results[0].runId
  const file = path.join(stateDir, 'periodic-reports.json')
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'))
  ledger.runs.at(-1).status = 'sending'
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2))
  const envelopeText = native.agent.injected[0].content[0].text
  const spliced = [{ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: PERIODIC_SOURCE_KIND }, content: [{ type: 'text', text: envelopeText }] }] } }]
  const freshNative = makeNative({ events: spliced })
  const second = makeService({ stateDir, intakes, executions, llm: makeLlm(), native: freshNative })
  await second.tick(T0 + 2 * HOUR)
  const run = second.status().runs.find(row => row.runId === runId)
  assert.equal(run.status, 'delivered')
  assert.equal(freshNative.agent.injected.length, 0)
})

test('another space activity never enters the selected space report or its envelope', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [
    intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] }),
    intake({ repoKey: BETA_KEY, number: 40, spaceId: 'space-beta', mainSessionId: 'session-main-beta', activity: [{ type: 'progress-query', at: '2026-12-22T00:45:00.000Z' }] }),
  ]
  const executions = [
    execution({ seats: [SEAT], deliveries: [OBSERVED] }),
    execution({ repoKey: BETA_KEY, number: 40, spaceId: 'space-beta' }),
  ]
  const svc = makeService({ stateDir: tempDir(), intakes, executions, llm, native })
  enable(svc)
  const results = await svc.tick(T0 + HOUR)
  assert.equal(results[0].outcome, 'delivered')
  const text = native.agent.injected[0].content[0].text
  assert.ok(!text.includes('space-beta'))
  assert.ok(!text.includes(BETA_KEY))
  assert.equal(svc.status().runs.at(-1).events, 2)
})

test('enabling again re-arms the cursor at the new enable instant', async () => {
  const llm = makeLlm()
  const native = makeNative()
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  const stateDir = tempDir()
  const svc = makeService({ stateDir, intakes, executions, llm, native })
  enable(svc)
  await svc.tick(T0 + HOUR)
  enable(svc, 'space-alpha', false)
  let nowMs = T0 + 12 * HOUR
  const rearmed = createPeriodicReportService({
    stateDir,
    store: { listSpaces: () => SPACES, getSpace: id => SPACES.find(space => space.id === id) ?? null },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => executions },
    workspaceRegistry: REGISTRY,
    llm, selection: () => SELECTION, timeoutMs: 5000, now: () => nowMs, nativeServices: native.nativeServices,
  })
  const config = enable(rearmed, 'space-alpha', true, 60)
  assert.equal(config.cursor, new Date(nowMs).toISOString())
  const results = await rearmed.tick(nowMs + HOUR)
  assert.equal(results[0].outcome, 'skipped-no-activity')
})

// ---- T52b hardening: current-user instruction matching + status read isolation ----

import { analyzePeriodicInstruction, matchPeriodicInstruction, filterStatusForCaller } from '../plugin/dsh-ghost-hive/lib/periodic-report.js'
import { authorizeReportCaller } from '../plugin/dsh-ghost-hive/lib/report.js'

test('analyzePeriodicInstruction parses direct enable/disable directives with optional intervals', () => {
  const enable = analyzePeriodicInstruction('为空间 space-alpha 启用周期报告，每 60 分钟。')
  assert.deepEqual(enable, { kind: 'command', enabled: true, token: 'space-alpha', intervalMinutes: 60 })
  const byName = analyzePeriodicInstruction('开启「Alpha 空间」的周期报告')
  assert.deepEqual(byName, { kind: 'command', enabled: true, token: 'Alpha 空间', intervalMinutes: null })
  const suffix = analyzePeriodicInstruction('启用周期报告 for space-beta，每日')
  assert.equal(suffix.kind, 'command')
  assert.equal(suffix.enabled, true)
  assert.equal(suffix.token, 'space-beta')
  assert.equal(suffix.intervalMinutes, 1440)
  const disable = analyzePeriodicInstruction('关闭 space-alpha 的周期报告。')
  assert.deepEqual(disable, { kind: 'command', enabled: false, token: 'space-alpha', intervalMinutes: null })
  const disable2 = analyzePeriodicInstruction('为空间 space-alpha 停用周期报告')
  assert.equal(disable2.kind, 'command')
  assert.equal(disable2.enabled, false)
  // English directives parse, but an English interval clause is not accepted: refusing is safe.
  const english = analyzePeriodicInstruction('enable periodic work report for space-alpha, every 30 minutes')
  assert.equal(english.kind, 'conflict')
  const englishShort = analyzePeriodicInstruction('Enable periodic report for space-alpha')
  assert.equal(englishShort.kind, 'command')
  assert.equal(englishShort.enabled, true)
})

test('analyzePeriodicInstruction refuses questions, discussion, reported speech and negation', () => {
  assert.equal(analyzePeriodicInstruction('要不要启用周期报告？').kind, 'discussion')
  assert.equal(analyzePeriodicInstruction('我们讨论一下周期报告有没有必要。').kind, 'discussion')
  assert.equal(analyzePeriodicInstruction('他说可以为空间 space-alpha 启用周期报告。').kind, 'discussion')
  assert.equal(analyzePeriodicInstruction('先不要启用空间 space-alpha 的周期报告。').kind, 'negated')
  assert.equal(analyzePeriodicInstruction('建议以后再开启周期报告。').kind, 'discussion')
  assert.equal(analyzePeriodicInstruction('帮我看看看板进度。').kind, 'not-direct')
})

test('analyzePeriodicInstruction rejects conflicts and trailing non-interval clauses', () => {
  assert.equal(analyzePeriodicInstruction('为空间 space-alpha 启用周期报告，随便再看看。').kind, 'conflict')
  assert.equal(analyzePeriodicInstruction('为空间 space-alpha 启用周期报告，每 30 分钟，每 60 分钟。').kind, 'conflict')
  assert.equal(analyzePeriodicInstruction('为空间 space-alpha 启用周期报告。关闭它的周期报告。').kind, 'conflict')
  assert.equal(analyzePeriodicInstruction('为空间 space-alpha 启用周期报告，每 0 分钟。').kind, 'conflict')
})

test('matchPeriodicInstruction requires the args to be exactly what the user ordered', () => {
  const spaces = SPACES.map(space => ({ ...space }))
  const ok = matchPeriodicInstruction({ userText: '为空间 space-alpha 启用周期报告，每 60 分钟。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, spaces })
  assert.equal(ok.ok, true)
  const nameOk = matchPeriodicInstruction({ userText: '开启「Alpha 空间」的周期报告', spaceId: 'space-alpha', enabled: true, intervalMinutes: undefined, spaces })
  assert.equal(nameOk.ok, true)
  for (const [label, input] of [
    ['discussion', { userText: '我们讨论一下要不要开启周期报告。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['negation', { userText: '先不要启用空间 space-alpha 的周期报告。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['space mismatch', { userText: '为空间 space-beta 启用周期报告。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['switch mismatch', { userText: '关闭 space-alpha 的周期报告。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['interval mismatch', { userText: '为空间 space-alpha 启用周期报告，每 30 分钟。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['invented interval', { userText: '为空间 space-alpha 启用周期报告。', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
    ['unresolved space', { userText: '为空间 space-gamma 启用周期报告。', spaceId: 'space-gamma', enabled: true, intervalMinutes: 60 }],
    ['empty text', { userText: '', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60 }],
  ]) {
    const result = matchPeriodicInstruction({ ...input, spaces })
    assert.equal(result.ok, false, label)
  }
  const fabricated = matchPeriodicInstruction({ userText: '', spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, spaces })
  assert.equal(fabricated.code, 'EXPLICIT_INTENT_REQUIRED')
  assert.match(fabricated.reason, /未做任何写入|不做任何写入/)
})

test('filterStatusForCaller denies an explicit unauthorized space with zero leak and filters omitted listings', () => {
  const status = {
    version: 1,
    spaces: {
      'space-alpha': { enabled: true, intervalMinutes: 60, cursor: '2026-12-22T00:00:00.000Z', lastOutcome: 'delivered' },
      'space-beta': { enabled: true, intervalMinutes: 30, cursor: '2026-12-22T01:00:00.000Z', lastOutcome: 'delivered' },
    },
    runs: [
      { runId: 'a1', spaceId: 'space-alpha', status: 'delivered', envelope: '[HIVE-PERIODIC-REPORT] {"spaceId":"space-alpha"}' },
      { runId: 'b1', spaceId: 'space-beta', status: 'delivered', envelope: '[HIVE-PERIODIC-REPORT] {"spaceId":"space-beta"}' },
    ],
  }
  const deps = { spaces: SPACES, workspaceRegistry: REGISTRY, intakes: [], executions: [] }
  // The alpha workspace member asks for the OTHER space: denied, nothing returned.
  assert.throws(() => filterStatusForCaller({ status, agent: agentFixture('session-main-alpha'), spaceId: 'space-beta', ...deps }),
    error => error?.name === 'ReportAccessError' && error?.code === 'SPACE_ACCESS_DENIED')
  // Omitted spaceId: only the authorized space and its runs are listed.
  const filtered = filterStatusForCaller({ status, agent: agentFixture('session-main-alpha'), ...deps })
  assert.deepEqual(Object.keys(filtered.spaces), ['space-alpha'])
  assert.equal(filtered.runs.length, 1)
  assert.equal(filtered.runs[0].spaceId, 'space-alpha')
  assert.ok(!JSON.stringify(filtered).includes('space-beta'))
  // An unaffiliated session gets an empty listing instead of any data.
  const outsider = filterStatusForCaller({ status, agent: agentFixture('session-main-alpha', { cwd: '/nowhere' }), ...deps })
  assert.deepEqual(outsider.spaces, {})
  assert.deepEqual(outsider.runs, [])
})

// ---- T52b shutdown race: a disable/re-enable during an awaited model call must cancel the old run ----

function makeGatedLlm() {
  const calls = []
  let gate = null
  return {
    calls,
    started: () => gate,
    release() { gate?.resolve(); gate = null },
    llm: {
      async *stream(request) {
        calls.push(request)
        await new Promise(resolve => { gate = { resolve } })
        yield { type: 'text-delta', index: 0, text: 'LATE' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
}
function raceFixture() {
  const intakes = [intake({ activity: [{ type: 'takeover', at: '2026-12-21T23:00:00.000Z' }] })]
  const executions = [execution({ seats: [SEAT], deliveries: [OBSERVED] })]
  return { intakes, executions }
}
async function waitForCalls(calls, count) {
  for (let i = 0; i < 200 && calls.length < count; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  if (calls.length < count) throw new Error('model did not start')
}

test('disabling mid-summary cancels the run: zero inject and nothing registered as sent', async () => {
  const stateDir = tempDir()
  const gated = makeGatedLlm()
  const native = makeNative()
  const { intakes, executions } = raceFixture()
  const svc = makeService({ stateDir, intakes, executions, llm: gated.llm, native })
  enable(svc)
  const tickPromise = svc.tick(T0 + HOUR)
  await waitForCalls(gated.calls, 1)
  const disabled = enable(svc, 'space-alpha', false)
  assert.equal(disabled.enabled, false)
  gated.release()
  const results = await tickPromise
  assert.equal(results[0].outcome, 'cancelled-disabled')
  assert.equal(gated.calls.length, 1)
  assert.equal(native.agent.injected.length, 0)
  const status = svc.status()
  assert.equal(status.runs.length, 0)
  assert.equal(status.spaces['space-alpha'].enabled, false)
  assert.equal(status.spaces['space-alpha'].cursor, new Date(T0).toISOString())
})

test('disabling while resolving the native target suppresses injection', async t => {
  const stateDir = tempDir()
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const native = makeNative()
  const lookingUpTarget = Promise.withResolvers()
  const allowTarget = Promise.withResolvers()
  native.nativeServices = () => ({ sessionController: {
    async resolveAgent() {
      lookingUpTarget.resolve()
      await allowTarget.promise
      return { agent: native.agent }
    },
  } })
  const svc = makeService({ stateDir, ...raceFixture(), llm: makeLlm(), native })
  enable(svc)
  const tick = svc.tick(T0 + HOUR)
  await lookingUpTarget.promise
  enable(svc, 'space-alpha', false)
  allowTarget.resolve()
  assert.equal((await tick)[0].outcome, 'cancelled-disabled')
  assert.equal(native.agent.injected.length, 0)
  assert.equal(svc.status().runs[0].status, 'cancelled-disabled')
})

test('disable then re-enable mid-summary: the old report never falls under the new config', async () => {
  const stateDir = tempDir()
  const gated = makeGatedLlm()
  const native = makeNative()
  const { intakes, executions } = raceFixture()
  const clock = { ms: T0 }
  const svc = createPeriodicReportService({
    stateDir,
    store: { listSpaces: () => SPACES, getSpace: id => SPACES.find(space => space.id === id) ?? null },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => executions },
    workspaceRegistry: REGISTRY,
    llm: gated.llm,
    selection: () => SELECTION,
    timeoutMs: 5000,
    now: () => clock.ms,
    nativeServices: native.nativeServices,
  })
  enable(svc)
  const tickPromise = svc.tick(T0 + HOUR)
  await waitForCalls(gated.calls, 1)
  enable(svc, 'space-alpha', false)
  clock.ms = T0 + 31 * MIN
  const rearmed = svc.configure({ spaceId: 'space-alpha', enabled: true, intervalMinutes: 60, agent: agentFixture('session-main-alpha') })
  assert.equal(rearmed.cursor, new Date(T0 + 31 * MIN).toISOString())
  gated.release()
  const results = await tickPromise
  assert.equal(results[0].outcome, 'cancelled-disabled')
  assert.equal(native.agent.injected.length, 0)
  let status = svc.status()
  assert.equal(status.runs.length, 0)
  assert.equal(status.spaces['space-alpha'].cursor, new Date(T0 + 31 * MIN).toISOString())
  // The re-armed config ticks on its own cursor: the pre-disable window is not re-digested.
  const after = await svc.tick(T0 + 31 * MIN + HOUR)
  assert.equal(after[0].outcome, 'skipped-no-activity')
  status = svc.status()
  assert.equal(status.runs.length, 1)
  assert.equal(status.runs[0].status, 'skipped-no-activity')
  assert.equal(status.runs[0].startedAt, new Date(T0 + 31 * MIN + HOUR).toISOString())
  assert.ok(!JSON.stringify(status.runs).includes('LATE'))
  assert.equal(native.agent.injected.length, 0)
})

test('a re-enable alone (no disable) also cancels the in-flight old run', async () => {
  const stateDir = tempDir()
  const gated = makeGatedLlm()
  const native = makeNative()
  const { intakes, executions } = raceFixture()
  const clock = { ms: T0 }
  const svc = createPeriodicReportService({
    stateDir,
    store: { listSpaces: () => SPACES, getSpace: id => SPACES.find(space => space.id === id) ?? null },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => executions },
    workspaceRegistry: REGISTRY,
    llm: gated.llm,
    selection: () => SELECTION,
    timeoutMs: 5000,
    now: () => clock.ms,
    nativeServices: native.nativeServices,
  })
  enable(svc)
  const tickPromise = svc.tick(T0 + HOUR)
  await waitForCalls(gated.calls, 1)
  clock.ms = T0 + 10 * MIN
  svc.configure({ spaceId: 'space-alpha', enabled: true, intervalMinutes: 30, agent: agentFixture('session-main-alpha') })
  gated.release()
  const results = await tickPromise
  assert.equal(results[0].outcome, 'cancelled-disabled')
  assert.equal(svc.status().runs.length, 0)
  assert.equal(native.agent.injected.length, 0)
})
