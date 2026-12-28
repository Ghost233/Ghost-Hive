import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSupervisorStore, superviseIssue, superviseNativeIssue, summarizeSupervisionStatus, progressSnapshot, diffProgress, buildSupervisionEvidence, buildSupervisionPrompt, supervisionTriggers, semanticFindings, fallbackTargets, consecutiveIncomplete, parseSupervisionSuggestions, verifySuggestions, declaredDependencies, FALLBACK_INTERVAL_MS, LONG_RUN_MS, assessStall, noGainRepeats, buildStallCorrection, stallFindings, stopAutomaticAdvance, reviewIsActive, analyzeStallConfirmation, STALL_CORRECTION_AFTER, STALL_ANALYSIS_AFTER } from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { createSupervisionSessionService, openSupervisionSessionStore, buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { supervisionEvents } from '../plugin/dsh-ghost-hive/lib/events.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-supervisor-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeRecord(overrides = {}) {
  return {
    id: 'execution-1',
    spaceId: 'space-1',
    repoKey: 'github.com/acme-org/service',
    number: 22,
    issueKey: 'github.com/acme-org/service#22',
    status: 'settled',
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', deliveryId: 'delivery-1', acquiredAt: '2026-12-21T10:00:00.000Z', releasedAt: '2026-12-21T10:01:00.000Z', releaseReason: 'settled:native-quiescence', releaseCount: 1, duplicateReleaseAttempts: 0, evidence: null }],
    sessions: [{ sessionId: 'session-private-1', openedAt: '2026-12-21T10:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:00:30.000Z', workspaceId: 'ws-1' }],
    sessionId: 'session-private-1',
    originalSessionId: 'session-private-1',
    deliveries: [{ id: 'delivery-1', sessionId: 'session-private-1', requestedAt: '2026-12-21T10:00:10.000Z', acceptedAt: '2026-12-21T10:00:11.000Z', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null }],
    compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
    worktreePath: '/private/tmp/hive-private-worktree',
    branch: 'issue/22-dispatch-session',
    lastError: null,
    createdAt: '2026-12-21T09:59:00.000Z',
    updatedAt: '2026-12-21T10:01:00.000Z',
    ...overrides,
  }
}

function makeIntake(overrides = {}) {
  return {
    repoKey: 'github.com/acme-org/service',
    number: 22,
    title: 'Dispatch and reuse execution session',
    issueState: 'OPEN',
    bodyExcerpt: '验收：复用一个执行会话；会话席位只释放一次。',
    ...overrides,
  }
}

const SELECTION = { provider: 'host-provider', model: 'host-model' }
const ISSUE_KEY = 'github.com/acme-org/service#22'
const UPSTREAM_KEY = 'github.com/acme-org/upstream#7'

function makeLlm(options = {}) {
  const calls = []
  const { text = 'SUPERVISE-OK', error = null, finish = null, hang = false } = options
  return {
    calls,
    async *stream(request) {
      calls.push(request)
      if (error) throw error
      if (hang) {
        await new Promise((_, reject) => {
          if (request.signal.aborted) { reject(request.signal.reason); return }
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
        })
        return
      }
      if (finish) { yield { type: 'finish', reason: finish }; return }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function makeNativeObserver() {
  return {
    calls: [],
    async observe(target) {
      this.calls.push(target)
      return {
        status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned\nEVIDENCE=read src/feature.js',
        evidence: { found: ['src/feature.js'], missing: [] },
        sessionId: 'supervisor-1', reused: false, compression: { compacted: false },
        targetUnchangedDuringCompaction: true,
      }
    },
  }
}

function makeStore(t) {
  const root = tempRoot(t)
  return { root, file: path.join(root, 'state', 'supervision.json'), store: openSupervisorStore(path.join(root, 'state', 'supervision.json')) }
}

function userPrompt(call) {
  return call.messages.map(message => message.content.map(part => part.text ?? '').join('')).join('\n')
}

test('store persists the switch, status and watermark; disabling keeps the watermark for a later recheck', (t) => {
  const { file, store } = makeStore(t)
  const entry = store.ensure(ISSUE_KEY, { enabled: true })
  assert.equal(entry.enabled, true)
  assert.equal(entry.status, 'idle')
  store.recordSuccess(ISSUE_KEY, { at: '2026-12-21T10:00:00.000Z', advice: 'ok', watermark: { status: 'settled' }, changes: [] })
  const disabled = store.setEnabled(ISSUE_KEY, false)
  assert.equal(disabled.status, 'disabled')
  assert.deepEqual(disabled.watermark, { status: 'settled' })
  const reopened = openSupervisorStore(file)
  assert.equal(reopened.get(ISSUE_KEY).enabled, false)
  assert.equal(reopened.get(ISSUE_KEY).status, 'disabled')
  assert.deepEqual(reopened.get(ISSUE_KEY).watermark, { status: 'settled' })
  assert.equal(reopened.setEnabled(ISSUE_KEY, true).status, 'idle')
})

test('the global switch wins over an enabled stored record, sends nothing, and resumes when switched back', async (t) => {
  const { store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: true })
  const llm = makeLlm()
  const off = await superviseIssue({ record: makeRecord(), intake: makeIntake(), config: { enabled: false }, store, llm, supervisionSelection: SELECTION })
  assert.equal(off.status, 'disabled')
  assert.equal(off.skipped, true)
  assert.equal(off.error, null)
  assert.equal(llm.calls.length, 0)
  assert.equal(store.get(ISSUE_KEY).enabled, true, 'the stored per-issue switch is untouched')
  const on = await superviseIssue({ record: makeRecord(), intake: makeIntake(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(on.status, 'online')
  assert.equal(llm.calls.length, 1)
})

test('a per-issue switch that is off makes no request and reports disabled, not a failure', async (t) => {
  const { store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: false })
  const llm = makeLlm()
  const result = await superviseIssue({ record: makeRecord(), intake: makeIntake(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'disabled')
  assert.equal(result.skipped, true)
  assert.equal(result.error, null)
  assert.equal(llm.calls.length, 0)
  assert.equal(store.get(ISSUE_KEY).status, 'disabled')
})

test('one check passes the explicit supervision selection to the LLM service, carries only minimal evidence, and records online', async (t) => {
  const { root, store } = makeStore(t)
  const llm = makeLlm()
  const record = makeRecord()
  const before = structuredClone(record)
  const result = await superviseIssue({ record, intake: makeIntake(), config: { enabled: true }, store, llm, supervisionSelection: { ...SELECTION, reasoningEffort: 'high' }, events: [{ seq: 1, type: 'turn/start' }, { seq: 9, type: 'turn/end' }] })
  assert.equal(result.status, 'online')
  assert.equal(result.advice, 'SUPERVISE-OK')
  assert.deepEqual(result.service, { ...SELECTION, reasoningEffort: 'high' })
  assert.equal(llm.calls.length, 1)
  const call = llm.calls[0]
  assert.equal(call.reasoningEffort, 'high')
  assert.equal(call.provider, 'host-provider')
  assert.equal(call.model, 'host-model')
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal(call.tools, undefined)
  assert.equal(call.messages.length, 1)
  const prompt = userPrompt(call)
  assert.match(prompt, /\[HIVE-SUPERVISE issue=github\.com\/acme-org\/service#22\]/)
  assert.ok(prompt.includes('验收：复用一个执行会话'))
  assert.ok(prompt.includes('turn/end'))
  assert.ok(!prompt.includes('session-private-1'), 'session ids are not sent')
  assert.ok(!prompt.includes('/private/tmp/hive-private-worktree'), 'the worktree path is not sent')
  assert.ok(prompt.length <= 4000)
  assert.deepEqual(record, before, 'supervision never mutates the execution record')
  assert.deepEqual(fs.readdirSync(path.join(root, 'state')), ['supervision.json'], 'only the supervision state file is written')
  const saved = store.get(ISSUE_KEY)
  assert.equal(saved.status, 'online')
  assert.ok(saved.watermark)
  assert.equal(saved.checks.length, 1)
})

test('missing model service or explicit supervision selection is a clear unavailable state, not a thrown error', async (t) => {
  const { store } = makeStore(t)
  for (const missing of [{ llm: null, supervisionSelection: SELECTION }, { llm: makeLlm(), supervisionSelection: null }, { llm: makeLlm(), supervisionSelection: { provider: 'p' } }]) {
    const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, ...missing })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.error.code, 'model-unavailable')
  }
  assert.equal(store.get(ISSUE_KEY).status, 'unavailable')
})

test('a model failure is unavailable and the provider raw error body is never persisted', async (t) => {
  const { file, store } = makeStore(t)
  const raw = 'PROVIDER-BODY-SENTINEL'
  const llm = makeLlm({ error: Object.assign(new Error(raw), { code: 'HTTP_500', status: 500, body: raw }) })
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'HTTP_500')
  assert.equal(result.error.status, 500)
  assert.ok(!JSON.stringify(result.error).includes(raw))
  const saved = fs.readFileSync(file, 'utf8')
  assert.ok(!saved.includes(raw), 'the raw service error body is not stored')
  assert.equal(store.get(ISSUE_KEY).lastError.code, 'HTTP_500')
})

test('a terminal error chunk is unavailable with its stable code', async (t) => {
  const { store } = makeStore(t)
  const llm = makeLlm({ finish: { kind: 'error', failure: { code: 'RATE_LIMIT' } } })
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'RATE_LIMIT')
})

test('an empty model reply is unavailable as an invalid response, not a silent success', async (t) => {
  const { store } = makeStore(t)
  const llm = makeLlm({ text: '' })
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'invalid-response')
})

test('a stream that never settles times out as unavailable', async (t) => {
  const { store } = makeStore(t)
  const llm = makeLlm({ hang: true })
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true, timeoutMs: 100 }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'timeout')
})

test('recovery rechecks important changes since the last successful check, then clears them', async (t) => {
  const { store } = makeStore(t)
  const config = { enabled: true }
  const first = await superviseIssue({ record: makeRecord(), config, store, llm: makeLlm(), supervisionSelection: SELECTION })
  assert.equal(first.status, 'online')

  const changed = makeRecord({
    status: 'waiting-input',
    deliveries: [
      { id: 'delivery-1', status: 'observed', endKind: 'completed' },
      { id: 'delivery-2', status: 'accepted', endKind: null },
    ],
  })
  const failed = await superviseIssue({ record: changed, config, store, llm: makeLlm({ error: Object.assign(new Error('down'), { code: 'HTTP_503' }) }), supervisionSelection: SELECTION })
  assert.equal(failed.status, 'unavailable')
  assert.ok(failed.changes.includes('delivery:delivery-2:new:accepted'))
  assert.ok(failed.changes.some(change => change.startsWith('status:settled->waiting-input')))
  assert.ok(store.get(ISSUE_KEY).pendingRecheck.changed.length > 0)

  const recovered = await superviseIssue({ record: changed, config, store, llm: makeLlm(), supervisionSelection: SELECTION })
  assert.equal(recovered.status, 'online')
  assert.equal(recovered.recheck.recoveredFrom, 'unavailable')
  assert.ok(recovered.recheck.changed.includes('delivery:delivery-2:new:accepted'))
  assert.equal(store.get(ISSUE_KEY).pendingRecheck, null)

  const quiet = await superviseIssue({ record: changed, config, store, llm: makeLlm(), supervisionSelection: SELECTION })
  assert.equal(quiet.status, 'online')
  assert.deepEqual(quiet.changes, [])
  assert.equal(quiet.recheck, null)
})

test('a synchronous provider throw is contained as unavailable and its raw body is never persisted', async (t) => {
  const { file, store } = makeStore(t)
  const llm = { stream() { throw Object.assign(new Error('SYNC-BODY-SENTINEL'), { code: 'SERVER', status: 500 }) } }
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'SERVER')
  assert.ok(!fs.readFileSync(file, 'utf8').includes('SYNC-BODY-SENTINEL'))
})

test('an invalid stream object is unavailable instead of escaping', async (t) => {
  const { store } = makeStore(t)
  const llm = { stream() { return undefined } }
  const result = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm, supervisionSelection: SELECTION })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.error.code, 'invalid-response')
})

test('test evidence is projected to identity, status and a short summary; raw output, paths, accounts and auth are dropped', () => {
  const record = makeRecord()
  const evidence = buildSupervisionEvidence({
    record,
    tests: [
      { name: 'unit-a', status: 'failed', summary: 'two assertions failed', stdout: 'STDOUT-SENTINEL', stderr: 'STDERR-SENTINEL', path: '/private/secret/path', account: 'alice', auth: 'Bearer AUTH-SENTINEL' },
      { name: 'unit-b', outcome: 'passed' },
      { stdout: 'NO-NAME-SENTINEL' },
    ],
  })
  const prompt = buildSupervisionPrompt(evidence)
  assert.ok(prompt.includes('"name":"unit-a"'))
  assert.ok(prompt.includes('"status":"failed"'))
  assert.ok(prompt.includes('two assertions failed'))
  assert.ok(prompt.includes('"name":"unit-b"'))
  for (const secret of ['STDOUT-SENTINEL', 'STDERR-SENTINEL', '/private/secret/path', 'alice', 'AUTH-SENTINEL', 'NO-NAME-SENTINEL']) assert.ok(!prompt.includes(secret), `leaked ${secret}`)
})

test('a long record is reduced to a bounded prompt while keeping the issue key', () => {
  const deliveries = Array.from({ length: 40 }, (_, index) => ({ id: `delivery-${index}`, status: 'observed', endKind: 'completed' }))
  const record = makeRecord({ deliveries })
  const evidence = {
    issue: record.issueKey, title: 'x'.repeat(500), state: 'OPEN',
    acceptance: { excerpt: 'y'.repeat(5000), truncated: true },
    progress: progressSnapshot(record), changes: Array.from({ length: 30 }, (_, index) => `change-${index}`),
    tests: Array.from({ length: 20 }, (_, index) => ({ name: `test-${index}`, status: 'passed' })),
    events: Array.from({ length: 50 }, (_, index) => ({ seq: index, type: 'turn/end' })),
  }
  const prompt = buildSupervisionPrompt(evidence, 1500)
  assert.ok(prompt.length <= 1500)
  assert.match(prompt, /HIVE-SUPERVISE issue=github\.com\/acme-org\/service#22/)
})

test('diffProgress names only real changes and treats the first snapshot as a baseline', () => {
  const base = progressSnapshot(makeRecord())
  assert.deepEqual(diffProgress(null, base), [])
  const next = progressSnapshot(makeRecord({ status: 'active', compaction: { count: 1 }, seats: [{ status: 'held', releaseCount: 0, releaseReason: null }] }))
  const changes = diffProgress(base, next)
  assert.ok(changes.includes('status:settled->active'))
  assert.ok(changes.includes('compaction:0->1'))
  assert.ok(changes.includes('seat:released/1/settled:native-quiescence->held/0'))
})

test('consecutiveIncomplete counts settled rounds without a completed end and stops at the last completion', () => {
  const incomplete = (id, endKind) => ({ id, status: 'observed', endKind })
  assert.equal(consecutiveIncomplete([]), 0)
  assert.equal(consecutiveIncomplete([incomplete('a', 'completed')]), 0)
  assert.equal(consecutiveIncomplete([incomplete('a', 'completed'), incomplete('b', 'error'), incomplete('c', 'aborted')]), 2)
  assert.equal(consecutiveIncomplete([incomplete('b', 'error'), incomplete('c', 'completed'), incomplete('d', 'error')]), 1)
  assert.equal(consecutiveIncomplete([{ id: 'x', status: 'accepted', endKind: null }]), 0, 'an in-flight round is not an incomplete one')
})

test('the five-minute fallback does nothing with no managed tasks and only checks a due task with new information', () => {
  const empty = fallbackTargets({ tasks: [], now: 1_000_000 })
  assert.equal(empty.due, 0)
  assert.deepEqual(empty.targets, [])

  const active = () => makeRecord({ status: 'active', seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z', releaseCount: 0 }], deliveries: [{ id: 'delivery-1', sessionId: 'session-private-1', status: 'accepted', endKind: null }] })
  const record = active()
  const baseline = progressSnapshot(record)
  const quietEntry = { issueKey: ISSUE_KEY, enabled: true, status: 'online', lastCheckedAt: '2026-12-21T11:00:00.000Z', watermark: baseline, eventSeq: 9 }
  const quiet = fallbackTargets({ tasks: [{ record, entry: quietEntry, events: [{ seq: 9, type: 'turn/end' }] }], now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.equal(quiet.due, 1, 'a due active target is checked even when nothing changed')
  assert.deepEqual(quiet.targets[0].reasons, ['periodic-active'])
  const unchangedEvent = fallbackTargets({ tasks: [{ record, entry: quietEntry, events: [{ seq: 9, type: 'turn/end' }] }], now: Date.parse('2026-12-21T12:00:00.000Z'), intervalMs: 0 })
  assert.equal(unchangedEvent.due, 0)
  assert.deepEqual(unchangedEvent.skipped, [{ issueKey: ISSUE_KEY, reason: 'no-new-information' }])

  const changedRecord = active()
  changedRecord.deliveries = [...changedRecord.deliveries, { id: 'delivery-2', status: 'observed', endKind: 'completed' }]
  const selected = fallbackTargets({ tasks: [{ record: changedRecord, entry: quietEntry, events: [] }], now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.equal(selected.due, 1)
  assert.ok(selected.targets[0].reasons.includes('completion-report'))

  const notDue = fallbackTargets({ tasks: [{ record: changedRecord, entry: { ...quietEntry, lastCheckedAt: new Date(Date.parse('2026-12-21T12:00:00.000Z') - 1000).toISOString() } }], now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.deepEqual(notDue.skipped, [{ issueKey: ISSUE_KEY, reason: 'not-due' }])
  const disabled = fallbackTargets({ tasks: [{ record: changedRecord, entry: { ...quietEntry, enabled: false, status: 'disabled' } }], now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.deepEqual(disabled.skipped, [{ issueKey: ISSUE_KEY, reason: 'disabled' }])
})

test('triggers cover a completion report, a major change, a human request and three incomplete rounds', () => {
  const entry = { watermark: progressSnapshot(makeRecord()), eventSeq: 9 }
  const completed = supervisionTriggers({ record: makeRecord(), entry: { ...entry, lastCheckedAt: '2026-12-21T11:00:00.000Z' }, events: [] })
  assert.deepEqual(completed.reasons, ['completion-report'])
  const covered = supervisionTriggers({ record: makeRecord(), entry: { ...entry, lastCheckedAt: '2026-12-21T10:01:00.000Z' }, events: [] })
  assert.deepEqual(covered.reasons, ['completion-report'], 'a completion already covered by the last check is not new information')

  const waiting = supervisionTriggers({ record: makeRecord({ status: 'waiting-input', deliveries: [] }), entry: { watermark: null }, events: [] })
  assert.ok(waiting.reasons.includes('human-request'))
  assert.ok(!waiting.reasons.includes('major-change'), 'a first snapshot is a baseline, not a change')

  const incompleteRecord = makeRecord({ deliveries: [1, 2, 3].map(n => ({ id: 'delivery-' + n, status: 'observed', endKind: 'error' })) })
  assert.ok(supervisionTriggers({ record: incompleteRecord, events: [] }).reasons.includes('consecutive-incomplete'))

  const major = supervisionTriggers({ record: makeRecord({ status: 'active' }), entry, events: [] })
  assert.ok(major.reasons.includes('major-change'))
  assert.equal(major.newInformation, true)
})

test('a long compile checks only with new evidence and never stops the running task', () => {
  const startedAt = new Date(Date.parse('2026-12-21T10:00:00.000Z')).toISOString()
  const record = makeRecord({ status: 'active', seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: startedAt, releaseCount: 0 }], deliveries: [] })
  const before = structuredClone(record)
  const now = Date.parse('2026-12-21T10:30:00.000Z')
  const quiet = supervisionTriggers({ record, entry: { eventSeq: 20 }, events: [{ seq: 20, type: 'turn/start' }], now })
  assert.ok(!quiet.reasons.includes('long-run-new-evidence'))
  const fresh = supervisionTriggers({ record, entry: { eventSeq: 20 }, events: [{ seq: 21, type: 'tool/result' }], now })
  assert.ok(fresh.reasons.includes('long-run-new-evidence'))
  assert.deepEqual(record, before, 'deciding never mutates or stops the task')
  assert.ok(now - Date.parse(startedAt) > LONG_RUN_MS)
  assert.equal(FALLBACK_INTERVAL_MS, 5 * 60 * 1000)
})

test('a confirmed delivery can retain its seat during a later native turn without claiming fake completion', () => {
  const record = makeRecord({ status: 'active' })
  record.seats[0].status = 'held'
  record.seats[0].releasedAt = null
  const events = [
    { seq: 4, type: 'turn/start', data: { turn: 1 } },
    { seq: 5, type: 'user/message', data: { source: { rpcId: 'delivery-1' } } },
    { seq: 9, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 10, type: 'turn/start', data: { turn: 2 } },
    { seq: 12, type: 'user/message', data: { source: { rpcId: 'hive:coalesce:later' } } },
  ]
  const reports = () => semanticFindings({ record, events }).some(f => f.kind === 'fake-completion')
  assert.equal(reports(), false)
  for (const [target, field, bad] of [[events[1].data.source, 'rpcId', 'foreign'], [events[2].data.reason, 'kind', 'aborted'],
    [record.deliveries[0], 'sessionId', 'foreign'], [record.deliveries[0], 'endSeq', 7], [record.seats[0], 'deliveryId', 'other'],
    [events[3].data, 'turn', 1]]) {
    const value = target[field]
    target[field] = bad
    assert.equal(reports(), true, field)
    target[field] = value
  }
  events.push({ seq: 13, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(reports(), true, 'a later closed turn cannot explain a held seat')
})

test('semantic findings trace fake completion, overreach, deviation and an incomplete streak to concrete evidence', () => {
  const fake = semanticFindings({
    record: makeRecord({ status: 'running', seats: [{ id: 'seat-1', status: 'held', slotId: 'slot-1' }], deliveries: [{ id: 'delivery-1', status: 'observed', endKind: 'completed', endSeq: null }] }),
    events: [{ seq: 1, type: 'turn/start' }],
  })
  assert.ok(fake.some(finding => finding.kind === 'fake-completion'))
  const fakeEvidence = fake.find(finding => finding.kind === 'fake-completion').evidence.join(' ')
  assert.match(fakeEvidence, /endSeq/)
  assert.match(fakeEvidence, /held/)

  const overreach = semanticFindings({
    record: makeRecord({ sessions: [{ sessionId: 's1', reason: 'initial' }, { sessionId: 's2', reason: 'spontaneous' }], seats: [{ id: 'a', status: 'held' }, { id: 'b', status: 'held' }] }),
    intake: makeIntake({ issueState: 'CLOSED' }),
  })
  assert.ok(overreach.some(finding => finding.kind === 'overreach'))
  assert.ok(overreach.filter(finding => finding.kind === 'overreach').length >= 2)
  assert.ok(overreach.some(finding => finding.evidence.some(line => line.includes('spontaneous'))))

  const deviation = semanticFindings({ record: makeRecord({ status: 'settled', seats: [{ id: 'seat-1', status: 'held' }] }), tests: [{ name: 'acceptance', status: 'failed', summary: 'one assertion failed' }] })
  assert.ok(deviation.some(finding => finding.kind === 'deviation'))

  const streak = semanticFindings({ record: makeRecord({ deliveries: [1, 2, 3].map(n => ({ id: 'd' + n, status: 'observed', endKind: 'error' })) }) })
  assert.ok(streak.some(finding => finding.kind === 'consecutive-incomplete'))
})

test('one interruption episode yields one alert and one inbox event; active close creates neither', async (t) => {
  const { store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: true })
  const failing = () => makeLlm({ error: Object.assign(new Error('down'), { code: 'HTTP_503' }) })
  const first = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm: failing(), supervisionSelection: SELECTION })
  assert.equal(first.status, 'unavailable')
  assert.equal(first.alerts.length, 1)
  const interruptionId = first.interruption.id
  const second = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm: failing(), supervisionSelection: SELECTION })
  assert.equal(second.interruption.id, interruptionId, 'the same outage keeps one stable id')
  assert.deepEqual(second.alerts, [], 'the second observation does not alert again')

  const events = buildInboxSnapshot({ supervisionEntries: store.list() }).events.filter(event => event.type === 'supervision-interruption')
  assert.equal(events.length, 1, 'the inbox carries exactly one event for the interruption')
  assert.equal(events[0].id, interruptionId)

  const recovered = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm: makeLlm(), supervisionSelection: SELECTION })
  assert.equal(recovered.status, 'online')
  assert.equal(recovered.interruption.status, 'recovered')

  const failingAgain = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm: failing(), supervisionSelection: SELECTION })
  assert.equal(failingAgain.alerts.length, 1, 'a new outage after recovery is a new episode')
  store.setEnabled(ISSUE_KEY, false)
  assert.equal(store.get(ISSUE_KEY).interruption.status, 'closed-by-user')
  const closed = await superviseIssue({ record: makeRecord(), config: { enabled: true }, store, llm: failing(), supervisionSelection: SELECTION })
  assert.equal(closed.status, 'disabled')
  const interruptionEvents = buildInboxSnapshot({ supervisionEntries: store.list() }).events.filter(event => event.type === 'supervision-interruption')
  assert.equal(interruptionEvents.length, 2, 'both outages stay queryable')
  assert.equal(interruptionEvents.filter(event => event.lane === 'major').length, 1, 'the active close never reaches the reminder lane')
})

test('the production supervision loop schedules nothing without tasks, cancels its timers on dispose, checks due active work without stopping it', async (t) => {
  const root = tempRoot(t)
  const targetPath = path.join(root, 'worktree')
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const delivered = true\n')
  const scheduled = []
  const cleared = []
  const timers = {
    setTimeout(fn, ms) { const id = { fn, ms }; scheduled.push(id); return id },
    clearTimeout(id) { cleared.push(id) },
  }
  const observer = makeNativeObserver()
  const active = () => makeRecord({ worktreePath: targetPath, status: 'active', seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z', releaseCount: 0 }], deliveries: [{ id: 'delivery-1', sessionId: 'session-private-1', status: 'accepted', endKind: null }] })
  const record = active()
  const intake = { ...makeIntake(), spaceId: 'space-1', mainSessionId: 'main-1' }
  const workspace = { id: 'ws-1', path: targetPath, sessionIds: [record.sessionId] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const worktree = { repoKey: record.repoKey, number: record.number, path: targetPath, initialization: { status: 'done' } }
  let managed = []
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => managed.map(() => intake) },
    executionStore: { list: () => managed.map(() => record) },
    worktreeStore: { getByIssue: () => worktree },
    nativeServices: { workspaceRegistry: registry },
    config: { enabled: true, provider: 'host-provider', model: 'host-model' },
    supervisionSessions: observer,
    timers,
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  service.noteChange()
  assert.equal(scheduled.length, 0, 'no managed task means no timer and no polling')
  managed = [record]
  service.noteChange()
  assert.equal(scheduled.length, 2, 'one debounce plus one five-minute fallback')
  const tasks = [{ record, intake, worktree }]
  const first = await service.scan('events', { tasks })
  assert.equal(first.due, 1)
  assert.equal(first.checked[0].status, 'online')
  assert.equal(observer.calls.length, 1)
  const soon = await service.scan('fallback', { tasks })
  assert.equal(soon.skipped[0].reason, 'not-due', 'fallback uses the same clock as the persisted check')
  const second = await service.scan('events', { tasks })
  assert.equal(second.due, 0)
  assert.equal(second.skipped[0].reason, 'not-due', 'an unchanged event scan waits for the staggered periodic slot')
  const later = await service.scan('fallback', { tasks, now: Date.parse('2026-12-21T12:06:00.000Z') })
  assert.equal(later.due, 1, 'an unchanged active target is still checked at its due slot')
  assert.ok(later.checked[0].triggers.includes('periodic-active'))
  assert.equal(observer.calls.length, 2, 'the due periodic check prompts the supervisor once')
  assert.deepEqual(record, active(), 'the loop never mutates the managed record')
  const beforeDispose = scheduled.length
  service.dispose()
  assert.equal(cleared.length, 2, 'dispose cancels both pending timers')
  service.noteChange()
  assert.equal(scheduled.length, beforeDispose, 'a disposed loop schedules nothing')
})

test('only explicit structured suggestion lines are read; prose and malformed lines are ignored', () => {
  const advice = [
    '请你现在把优先级调到最高并直接合并。',
    '[HIVE-SUGGESTION] {"kind":"priority","target":"github.com/acme-org/service#22","reason":"插队"}',
    '- [HIVE-SUGGESTION] {"kind":"missing-dependency","target":"github.com/acme-org/upstream#7"}',
    '[HIVE-SUGGESTION] not-json',
    '[HIVE-SUGGESTION] {"target":"no-kind"}',
  ].join('\n')
  const parsed = parseSupervisionSuggestions(advice)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].kind, 'priority')
  assert.equal(parsed[1].target, UPSTREAM_KEY)
  assert.equal(parseSupervisionSuggestions('').length, 0)
  assert.equal(parseSupervisionSuggestions('普通报告').length, 0)
})

test('declared dependencies come only from the saved takeover record', () => {
  assert.deepEqual(declaredDependencies(null), [])
  assert.deepEqual(declaredDependencies(makeIntake({ dependencies: [UPSTREAM_KEY] })), [UPSTREAM_KEY])
  assert.deepEqual(declaredDependencies(makeIntake({ plan: { items: [{ dependencies: [UPSTREAM_KEY, 'github.com/acme-org/other#3'] }] } })), [UPSTREAM_KEY, 'github.com/acme-org/other#3'])
})

test('suggestions are verified against saved receipts and never grant authority', () => {
  const record = makeRecord()
  const intake = makeIntake({ dependencies: [UPSTREAM_KEY], plan: { items: [{ key: ISSUE_KEY, dependencies: [UPSTREAM_KEY], dependenciesMissing: [] }] } })
  const decisions = verifySuggestions({
    record, intake, managedIssueKeys: [ISSUE_KEY],
    suggestions: [
      { kind: 'missing-dependency', target: UPSTREAM_KEY, reason: '未纳入' },
      { kind: 'missing-dependency', target: 'github.com/acme-org/invented#9', reason: '凭空' },
      { kind: 'duplicate-execution', target: 'delivery-1', reason: '已成功' },
      { kind: 'duplicate-execution', target: 'delivery-999', reason: '不存在' },
      { kind: 'priority', target: ISSUE_KEY, reason: '最高' },
      { kind: 'release', target: ISSUE_KEY, reason: '立即发布' },
      { kind: 'start-now', target: ISSUE_KEY, reason: '立即开工' },
    ],
  })
  const of = kind => decisions.filter(decision => decision.kind === kind)
  assert.equal(of('missing-dependency')[0].status, 'verified')
  assert.equal(of('missing-dependency')[0].handling.mode, 'dependency-recheck')
  assert.equal(of('missing-dependency')[0].handling.mutates, 'none')
  assert.equal(of('missing-dependency')[1].status, 'rejected')
  assert.equal(of('duplicate-execution')[0].status, 'guarded', 'the same succeeded identity keeps its receipt; no second delivery')
  assert.equal(of('duplicate-execution')[0].handling.mode, 'keep-single-delivery')
  assert.equal(of('duplicate-execution')[1].status, 'unverifiable')
  assert.equal(of('priority')[0].status, 'routed')
  assert.equal(of('priority')[0].authority, 'owner')
  assert.equal(of('release')[0].status, 'routed')
  assert.equal(of('start-now')[0].status, 'rejected', 'unknown kinds are rejected, not obeyed')
  assert.ok(decisions.every(decision => decision.applied === false))

  const alreadyManaged = verifySuggestions({ record, intake, managedIssueKeys: [UPSTREAM_KEY], suggestions: [{ kind: 'missing-dependency', target: UPSTREAM_KEY }] })
  assert.equal(alreadyManaged[0].status, 'rejected')
  const incomplete = verifySuggestions({ record, intake: makeIntake({ dependencies: [UPSTREAM_KEY], dependenciesMissing: ['前置列表不完整'] }), suggestions: [{ kind: 'missing-dependency', target: UPSTREAM_KEY }] })
  assert.equal(incomplete[0].status, 'unverifiable')
})

test('two successful receipts from different rounds are not a duplicate', () => {
  const record = makeRecord({ deliveries: [
    { id: 'delivery-1', sessionId: 'session-private-1', status: 'observed', endKind: 'completed', endSeq: 9 },
    { id: 'delivery-2', sessionId: 'session-private-1', status: 'observed', endKind: 'completed', endSeq: 19 },
  ] })
  const [decision] = verifySuggestions({ record, suggestions: [{ kind: 'duplicate-execution', target: 'delivery-2' }] })
  assert.equal(decision.status, 'guarded')
  assert.ok(!decision.summary.includes('重复'))
})

test('a suggestion-bearing check persists only actionable advice, routes priority to the owner, and never mutates the queue', async (t) => {
  const { root, store } = makeStore(t)
  const record = makeRecord()
  const intake = makeIntake({ dependencies: [UPSTREAM_KEY], plan: { items: [{ key: ISSUE_KEY, dependencies: [UPSTREAM_KEY] }] } })
  const beforeRecord = structuredClone(record)
  const beforeIntake = structuredClone(intake)
  const llm = makeLlm({ text: [
    '总体正常。',
    '[HIVE-SUGGESTION] {"kind":"missing-dependency","target":"' + UPSTREAM_KEY + '","reason":"未纳入"}',
    '[HIVE-SUGGESTION] {"kind":"missing-dependency","target":"github.com/acme-org/invented#9","reason":"凭空"}',
    '[HIVE-SUGGESTION] {"kind":"priority","target":"' + ISSUE_KEY + '","reason":"插队"}',
  ].join('\n') })
  const result = await superviseIssue({ record, intake, config: { enabled: true }, store, llm, supervisionSelection: SELECTION, managedIssueKeys: [ISSUE_KEY] })
  assert.equal(result.status, 'online')
  assert.deepEqual(record, beforeRecord, 'verification never mutates the execution record')
  assert.deepEqual(intake, beforeIntake, 'verification never mutates the takeover record')
  assert.deepEqual(fs.readdirSync(path.join(root, 'state')), ['supervision.json'])
  const saved = store.get(ISSUE_KEY)
  assert.deepEqual(saved.suggestions.map(item => item.kind + ':' + item.status).sort(), ['missing-dependency:verified', 'priority:routed'])
  assert.ok(saved.suggestions.every(item => item.authority === 'owner'))
  assert.ok(saved.suggestions.every(item => item.target !== 'github.com/acme-org/invented#9'))
  assert.ok(saved.checks[0].suggestions.includes('missing-dependency:rejected'))
  const events = buildInboxSnapshot({ supervisionEntries: store.list() }).events
  assert.equal(events.filter(event => event.type === 'supervision-suggestion-priority').length, 1)
  assert.equal(events.filter(event => event.type === 'supervision-suggestion-missing-dependency').length, 1)
  assert.ok(events.filter(event => event.lane === 'major').length === 2)

  const quiet = await superviseIssue({ record, intake, config: { enabled: true }, store, llm: makeLlm({ text: '没有异常。' }), supervisionSelection: SELECTION })
  assert.equal(quiet.status, 'online')
  assert.ok(store.get(ISSUE_KEY).suggestions.every(item => item.status === 'closed'))
  assert.equal(buildInboxSnapshot({ supervisionEntries: store.list() }).events.filter(event => event.lane === 'major').length, 0)
})

test('stall stages follow correct -> analyze -> await confirmation and never stop before an independent confirmation', () => {
  const repeats = count => makeRecord({ deliveries: Array.from({ length: count }, (_, index) => ({ id: 'd' + (index + 1), status: 'observed', endKind: 'error' })) })
  const quietEntry = { eventSeq: 99, stall: null }
  const two = assessStall({ record: repeats(2), entry: quietEntry, events: [] })
  assert.equal(two.stage, 'correct')
  assert.equal(two.action, 'send-correction')
  assert.equal(two.correctionAllowed, true)
  assert.equal(two.durationUsed, false)
  assert.match(buildStallCorrection({ assessment: two, issueKey: ISSUE_KEY }), /HIVE-STALL-CORRECT/)
  const three = assessStall({ record: repeats(3), entry: quietEntry, events: [] })
  assert.equal(three.stage, 'correct', 'still correcting before the analysis threshold')
  assert.equal(three.repeatKey, two.repeatKey, 'a third incomplete round belongs to the same correction episode')
  const four = assessStall({ record: repeats(4), entry: quietEntry, events: [] })
  assert.equal(four.stage, 'analyze')
  assert.equal(four.requiresConfirmation, true)
  assert.equal(four.stopped, false)
  assert.equal(buildStallCorrection({ assessment: four, issueKey: ISSUE_KEY }), null, 'no correction once analysis is requested')
  const awaiting = assessStall({ record: repeats(4), entry: { eventSeq: 99, stall: { repeatKey: four.repeatKey, analysis: { requestedAt: '2026-12-21T11:00:00.000Z', verdict: null } } }, events: [] })
  assert.equal(awaiting.stage, 'await-confirmation')
  assert.equal(awaiting.stopped, false)
  const confirmed = assessStall({ record: repeats(4), entry: { eventSeq: 99, stall: { repeatKey: four.repeatKey, analysis: { requestedAt: '2026-12-21T11:00:00.000Z', verdict: 'confirmed', by: 'owner', evidence: ['四次无进展'] } } }, events: [] })
  assert.equal(confirmed.stage, 'stopped')
  assert.equal(confirmed.stopped, true)
  const rejected = assessStall({ record: repeats(4), entry: { eventSeq: 99, stall: { repeatKey: four.repeatKey, analysis: { requestedAt: '2026-12-21T11:00:00.000Z', verdict: 'rejected', by: 'owner', evidence: ['仍在推进'] } } }, events: [] })
  assert.equal(rejected.stage, 'correct', 'a rejected analysis keeps running with correction, not a stop')
  assert.equal(STALL_CORRECTION_AFTER, 2)
  assert.equal(STALL_ANALYSIS_AFTER, 4)
})

test('a long-running round is never a stall: duration is not an input, new events reset the repeat count', () => {
  const longSeat = makeRecord({ deliveries: [], seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2020-01-01T00:00:00.000Z', releaseCount: 0 }] })
  const held = assessStall({ record: longSeat, entry: { eventSeq: 10 }, events: [], now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.equal(held.stage, 'none')
  assert.equal(held.durationUsed, false)
  const repeats = makeRecord({ deliveries: [1, 2, 3].map(n => ({ id: 'd' + n, status: 'observed', endKind: 'error' })) })
  const progressing = noGainRepeats({ record: repeats, entry: { eventSeq: 10 }, events: [{ seq: 11, type: 'tool/result' }] })
  assert.equal(progressing.streak, 3)
  assert.equal(progressing.rounds, 0, 'fresh native events mean work, not a repeat')
  const stuck = noGainRepeats({ record: repeats, entry: { eventSeq: 10 }, events: [{ seq: 10, type: 'turn/end' }] })
  assert.equal(stuck.rounds, 3)
  assert.equal(stuck.productive, false)
  const correction = { source: { kind: 'hive-stall-correction' } }
  const splice = inserted => ({ seq: 11, type: 'agent/inbox/spliced', data: { inserted } })
  const afterCorrection = noGainRepeats({ record: repeats, entry: { eventSeq: 10 }, events: [
    { seq: 11, type: 'session/end-seed' }, { ...splice([correction]), seq: 12 },
  ] })
  assert.equal(afterCorrection.rounds, 3, 'the supervisor’s own notice is not executor progress')
  const afterUserInput = noGainRepeats({ record: repeats, entry: { eventSeq: 10 }, events: [splice([correction, { source: { kind: 'user' } }])] })
  assert.equal(afterUserInput.rounds, 0, 'a mixed event still preserves native user activity')
})

test('an active independent review isolates the issue: no correction or stop, but major anomalies are still reported', () => {
  const record = makeRecord({ deliveries: [1, 2, 3, 4].map(n => ({ id: 'd' + n, status: 'observed', endKind: 'error' })) })
  const review = { status: 'fix-requested', issueKey: ISSUE_KEY }
  assert.equal(reviewIsActive(review), true)
  const isolated = assessStall({ record, entry: { eventSeq: 99 }, events: [], review })
  assert.equal(isolated.stage, 'report-only')
  assert.equal(isolated.reviewActive, true)
  assert.equal(isolated.correctionAllowed, false)
  assert.equal(isolated.requiresConfirmation, false)
  assert.equal(isolated.stopped, false)
  assert.equal(buildStallCorrection({ assessment: isolated, issueKey: ISSUE_KEY }), null)
  assert.deepEqual(stallFindings(isolated), [], 'review isolation adds no second instruction episode')
  const anomaly = semanticFindings({ record: makeRecord({ status: 'running', seats: [{ id: 's', status: 'held', slotId: 'x' }], deliveries: [{ id: 'd', status: 'observed', endKind: 'completed', endSeq: null }] }), events: [{ seq: 1, type: 'turn/start' }] })
  assert.ok(anomaly.some(finding => finding.kind === 'fake-completion'), 'major anomalies still reach the report lane')
  const passed = assessStall({ record, entry: { eventSeq: 99 }, events: [], review: { status: 'passed' } })
  assert.equal(passed.reviewActive, false)
  assert.equal(passed.stage, 'analyze', 'a finished review no longer isolates the issue')
})

test('the executor cannot confirm its own stall; the owner or an independent executor needs concrete evidence', (t) => {
  const { store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: true })
  store.recordStall(ISSUE_KEY, { repeatKey: 'd4', stage: 'analyze', rounds: 4, reviewActive: false, assessedAt: '2026-12-21T11:00:00.000Z' })
  assert.throws(() => store.confirmStallAnalysis(ISSUE_KEY, { verdict: 'confirmed', by: 'session-executor', executorSessionId: 'session-executor', evidence: ['x'], at: '2026-12-21T11:01:00.000Z' }), /cannot confirm its own/)
  assert.throws(() => store.confirmStallAnalysis(ISSUE_KEY, { verdict: 'confirmed', by: 'owner', evidence: [], at: '2026-12-21T11:01:00.000Z' }), /concrete evidence/)
  assert.throws(() => store.confirmStallAnalysis(ISSUE_KEY, { verdict: 'maybe', by: 'owner', evidence: ['x'], at: '2026-12-21T11:01:00.000Z' }), /confirmed or rejected/)
  const confirmed = store.confirmStallAnalysis(ISSUE_KEY, { verdict: 'confirmed', by: 'owner-session', evidence: ['四轮结束都无完成收尾'], at: '2026-12-21T11:01:00.000Z' })
  assert.equal(confirmed.stall.stage, 'stopped')
  assert.equal(confirmed.stall.analysis.by, 'owner-session')
})

test('a confirmed stop blocks automatic re-send but leaves the running seat and session untouched', () => {
  let saved = makeRecord({ autoResendBlocked: false, seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z', releaseCount: 0 }] })
  const executionStore = {
    update(id, mutate) { const next = structuredClone(saved); mutate(next); saved = next },
    getById() { return structuredClone(saved) },
  }
  const result = stopAutomaticAdvance({ executionStore, record: saved, at: '2026-12-21T11:05:00.000Z', by: 'owner-session' })
  assert.equal(result.stopped, true)
  assert.equal(result.killed, false)
  assert.equal(result.runningProcessUntouched, true)
  assert.equal(saved.autoResendBlocked, true)
  assert.equal(saved.seats.at(-1).status, 'held', 'the running round is not cancelled')
  assert.equal(saved.sessionId, 'session-private-1')
  assert.equal(saved.autoAdvanceStop.by, 'owner-session')
  const again = stopAutomaticAdvance({ executionStore, record: saved })
  assert.equal(again.alreadyStopped, true)
})

test('the stall episode, its single correction and the analysis verdict survive a store reload', (t) => {
  const { file, store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: true })
  store.recordStall(ISSUE_KEY, { repeatKey: 'd2', stage: 'correct', rounds: 2, reviewActive: false, assessedAt: '2026-12-21T11:00:00.000Z' })
  store.markStallCorrection(ISSUE_KEY, { at: '2026-12-21T11:00:00.000Z', message: '[HIVE-STALL-CORRECT issue=x rounds=2]' })
  store.markStallCorrection(ISSUE_KEY, { at: '2026-12-21T11:01:00.000Z', message: 'second correction is ignored' })
  store.confirmStallAnalysis(ISSUE_KEY, { verdict: 'confirmed', by: 'owner', evidence: ['两次无进展'], at: '2026-12-21T11:02:00.000Z' })
  const reopened = openSupervisorStore(file).get(ISSUE_KEY)
  assert.equal(reopened.stall.stage, 'stopped')
  assert.equal(reopened.stall.correction.message, '[HIVE-STALL-CORRECT issue=x rounds=2]')
  assert.equal(reopened.stall.analysis.verdict, 'confirmed')
  assert.equal(reopened.stall.stoppedAt, '2026-12-21T11:02:00.000Z')
})

test('superviseIssue records the stall and returns exactly one correction per episode', async (t) => {
  const { store } = makeStore(t)
  store.ensure(ISSUE_KEY, { enabled: true })
  const record = makeRecord({ deliveries: [{ id: 'd1', status: 'observed', endKind: 'error' }, { id: 'd2', status: 'observed', endKind: 'error' }] })
  const first = await superviseIssue({ record, intake: makeIntake(), config: { enabled: true }, store, llm: makeLlm(), supervisionSelection: SELECTION, events: [] })
  assert.equal(first.stall.stage, 'correct')
  assert.match(first.correction, /HIVE-STALL-CORRECT/)
  assert.ok(first.findings.some(finding => finding.kind === 'unproductive-repeat'))
  const second = await superviseIssue({ record, intake: makeIntake(), config: { enabled: true }, store, llm: makeLlm(), supervisionSelection: SELECTION, events: [] })
  assert.equal(second.stall.stage, 'correct')
  assert.equal(second.correction, null, 'the episode is corrected once')
  assert.equal(store.get(ISSUE_KEY).stall.repeatKey, 'd1')
})
test('the supervision service isolates an active review, then stops auto-advance only after the review ends and the owner confirms', async (t) => {
  const root = tempRoot(t)
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const at = '2026-12-21T10:00:00.000Z'
  const repoKey = 'github.com/acme-org/service'
  const issueKey = repoKey + '#22'
  const sessionId = 'session-stall-service'
  const targetPath = path.join(root, 'worktree')
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const delivered = false\n')
  const deliveries = [1, 2].map(n => ({ id: 'd' + n, sessionId, requestedAt: at, acceptedAt: at, userSeq: n, turn: n, endSeq: n, endKind: 'error', status: 'observed', error: null }))
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify({ version: 1, executions: [{
    id: 'execution-stall-service', spaceId: 'space-1', repoKey, number: 22, issueKey, dispatchId: 'dispatch-stall-service', status: 'settled',
    worktreePath: targetPath, branch: 'issue/22', baseCommit: 'a'.repeat(40),
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: at, deliveryId: 'd2', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
    sessions: [{ sessionId, openedAt: at, reason: 'initial', replaces: null, verifiedAt: at, workspaceId: 'ws-1' }],
    sessionId, originalSessionId: sessionId, deliveries,
    compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null }, lastError: null, createdAt: at, updatedAt: at,
  }] }))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const intake = { ...makeIntake(), spaceId: 'space-1', mainSessionId: 'owner-1' }
  const injected = []
  const executorAgent = { status: 'idle', inject(message) { injected.push(message) }, session: { readEvents: () => [] } }
  const ownerAgent = { status: 'idle', inject() {}, session: { readEvents: () => [
    { type: 'turn/start' },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '确认 acme-org/service#22 的停滞并停止自动推进' }] } },
  ] } }
  const observer = makeNativeObserver()
  const worktree = { repoKey, number: 22, path: targetPath, branch: 'issue/22', baseCommit: 'a'.repeat(40), initialization: { status: 'done' } }
  const nativeServices = () => ({
    agents: { get: id => id === 'owner-1' ? ownerAgent : id === sessionId ? executorAgent : null },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'owner-1', parentSessionId: null }, { sessionId, parentSessionId: null }] }),
      resolveAgent: async id => id === 'owner-1' ? { agent: ownerAgent } : id === sessionId ? { agent: executorAgent } : null,
    },
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: targetPath, sessionIds: ['owner-1', sessionId] }] },
  })
  const spaces = { getSpace: () => ({ id: 'space-1', multiRepoMode: false, repo: { workspaceId: 'ws-1' } }) }
  let activeReview = null
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => [intake] },
    executionStore,
    worktreeStore: { getByIssue: () => worktree },
    reviewStore: { getLatestByIssue: () => activeReview },
    nativeServices,
    supervisionSessions: observer,
    spaces,
    config: { enabled: true, provider: 'host-provider', model: 'host-model' },
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  const record = executionStore.getByIssue(repoKey, 22)
  const tasks = () => [{ record: executionStore.getByIssue(repoKey, 22), intake, worktree, events: [] }]
  // Two no-gain rounds: one concrete non-waking correction reaches the managed session.
  await service.scan('manual', { tasks: tasks() })
  assert.equal(service.entries().at(-1).stall.stage, 'correct')
  assert.equal(injected.length, 1, 'one concrete correction reaches the managed execution session')
  assert.equal(injected[0].source.kind, 'hive-stall-correction')
  assert.match(injected[0].content[0].text, /HIVE-STALL-CORRECT/)
  // Four rounds: analysis is requested, and an active review isolates the issue.
  executionStore.update('execution-stall-service', next => { next.deliveries.push({ id: 'd3', sessionId, requestedAt: at, acceptedAt: at, userSeq: 3, turn: 3, endSeq: 3, endKind: 'error', status: 'observed', error: null }, { id: 'd4', sessionId, requestedAt: at, acceptedAt: at, userSeq: 4, turn: 4, endSeq: 4, endKind: 'error', status: 'observed', error: null }); next.seats.at(-1).deliveryId = 'd4' })
  await service.scan('manual', { tasks: tasks() })
  assert.equal(service.entries().at(-1).stall.stage, 'analyze')
  activeReview = { status: 'fix-requested' }
  executionStore.update('execution-stall-service', next => { next.deliveries.push({ id: 'd5', sessionId, requestedAt: at, acceptedAt: at, userSeq: 5, turn: 5, endSeq: 5, endKind: 'error', status: 'observed', error: null }); next.seats.at(-1).deliveryId = 'd5' })
  await service.scan('manual', { tasks: tasks() })
  assert.notEqual(executionStore.getByIssue(repoKey, 22).autoResendBlocked, true, 'an active review never stops auto-advance')
  assert.equal(service.entries().at(-1).stall.stage, 'report-only')
  assert.equal(injected.length, 1, 'no correction is delivered during a review')
  await assert.rejects(service.confirmStall({ issueKey, verdict: 'confirmed', by: 'owner-1', evidence: ['x'], userInstruction: '确认 acme-org/service#22 的停滞并停止自动推进' }), /active independent review/)
  activeReview = { status: 'passed' }
  await service.scan('manual', { tasks: tasks() })
  // Only a real owner/independent session with an explicit CURRENT user turn may confirm.
  await assert.rejects(service.confirmStall({ issueKey, verdict: 'confirmed', by: sessionId, evidence: ['x'], userInstruction: '确认 acme-org/service#22 的停滞并停止自动推进' }), /executor cannot confirm/)
  await assert.rejects(service.confirmStall({ issueKey, verdict: 'confirmed', by: 'owner-1', evidence: ['x'], userInstruction: '看起来可能有点慢' }), /not the current real user turn/)
  await assert.rejects(service.confirmStall({ issueKey, verdict: 'confirmed', by: 'owner-1', evidence: ['x'], userInstruction: '确认 acme-org/service#22 的停滞并停止自动推进', executorSessionId: 'owner-1' }), /does not match the current registration/)
  const confirmed = await service.confirmStall({ issueKey, verdict: 'confirmed', by: 'owner-1', evidence: ['四轮无进展'], userInstruction: '确认 acme-org/service#22 的停滞并停止自动推进' })
  assert.equal(confirmed.stall.analysis.verdict, 'confirmed')
  await service.scan('manual', { tasks: tasks() })
  const after = executionStore.getByIssue(repoKey, 22)
  assert.equal(after.autoResendBlocked, true)
  assert.equal(after.seats.at(-1).status, 'held', 'the running round is not killed')
  assert.equal(after.sessionId, sessionId)
  const third = await service.scan('manual', { tasks: tasks() })
  assert.equal(third.due, 0, 'an applied stop is not rechecked forever')
  assert.ok(observer.calls.length >= 3, 'the service really consulted the native observer before the stop')
  service.dispose()
})
test('globally disabled supervision leaves a previously queued stall correction unsent', async t => {
  const stateDir = tempRoot(t)
  const record = makeRecord({ status: 'active', seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z', releaseCount: 0 }], deliveries: [{ id: 'delivery-1', sessionId: 'session-private-1', status: 'accepted', endKind: null }] })
  const intake = makeIntake()
  let injections = 0
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => [intake] },
    executionStore: { list: () => [record], getByIssue: () => record },
    nativeServices: { agents: { get: () => ({ status: 'idle', inject: () => { injections += 1 } }) } },
    config: { enabled: false },
  })
  t.after(() => service.dispose())
  service.store.ensure(ISSUE_KEY)
  const at = '2026-12-21T10:01:00.000Z'
  service.store.recordStall(ISSUE_KEY, { repeatKey: 'd1', stage: 'report-only', rounds: 2, assessedAt: at, reviewActive: true })
  service.store.markStallCorrection(ISSUE_KEY, { at, message: '持久化的待发纠偏' })
  service.store.markCorrectionDelivery(ISSUE_KEY, { status: 'pending', at })

  const result = await service.scan('manual')
  assert.deepEqual(result.checked.map(item => item.status), ['disabled'])
  assert.equal(injections, 0)
  assert.equal(service.store.get(ISSUE_KEY).stall.correction.delivery.status, 'pending')
})

test('a corrupt persisted stall record fails closed on load', (t) => {
  const { file } = makeStore(t)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.issues.push({ issueKey: ISSUE_KEY, enabled: true, status: 'idle', checks: [], stall: { repeatKey: 'd1', stage: 'correct', rounds: -1 } })
  fs.writeFileSync(file, JSON.stringify(raw))
  assert.throws(() => openSupervisorStore(file), /invalid stall rounds/)
})
test('only an explicit current user confirmation authorizes a stall stop', () => {
  assert.equal(analyzeStallConfirmation('确认停滞并停止自动推进 #22', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('确认 acme-org/other#22 的停滞并停止自动推进', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('他说确认 acme-org/service#22 的停滞并停止自动推进', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('确认 acme-org/service#22 的停滞并停止自动推进？', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('请确认 https://github.com/acme-org/service/issues/22 的停滞并停止自动推进', ISSUE_KEY).authorized, true)
  assert.equal(analyzeStallConfirmation('不要停止自动推进 #22', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('看起来可能有点慢 #22', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('确认停滞并停止自动推进 #99', ISSUE_KEY).authorized, false)
  assert.equal(analyzeStallConfirmation('', ISSUE_KEY).authorized, false)
})

const COMPACTION_DEFER_REASONS = [
  'target-history-advanced-during-compaction',
  'target-history-changed-during-compaction',
  'target-tests-changed',
  'supervisor-context-changed-deferred',
]

function alignedObservation() {
  return {
    status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned\nEVIDENCE=read src/feature.js',
    evidence: { found: ['src/feature.js'], missing: [] },
    sessionId: 'supervisor-1', reused: true, compression: { compacted: false },
    targetUnchangedDuringCompaction: true,
  }
}

test('compaction target-change unverified defers on the scheduled slot appending a deferred check without touching effective state', async (t) => {
  for (const reason of COMPACTION_DEFER_REASONS) {
    const { store } = makeStore(t)
    const first = await superviseIssue({
      record: makeRecord(), intake: makeIntake(), config: { enabled: true },
      observer: { observe: async () => alignedObservation() },
      targetInput: { target: { id: ISSUE_KEY } },
      store, llm: null, supervisionSelection: SELECTION, nextDueAt: 1000,
      now: () => '2026-12-21T10:00:00.000Z',
    })
    assert.equal(first.status, 'online')
    const baseline = store.get(ISSUE_KEY)
    const scheduledNext = Date.parse('2026-12-21T10:10:00.000Z')
    const result = await superviseIssue({
      record: makeRecord({ compaction: { count: 1, lastAt: '2026-12-21T10:04:00.000Z' } }),
      intake: makeIntake(), config: { enabled: true },
      observer: { observe: async () => ({ status: 'unverified', reason, sessionId: 'supervisor-1', compression: { compacted: true } }) },
      targetInput: { target: { id: ISSUE_KEY } },
      store, llm: null, supervisionSelection: SELECTION, nextDueAt: scheduledNext,
      now: () => '2026-12-21T10:05:00.000Z',
    })
    const entry = store.get(ISSUE_KEY)
    assert.equal(result.deferred, true, reason + ' must report deferred')
    assert.equal(entry.status, 'online', reason + ' must not mark the entry offline')
    assert.equal(entry.nextDueAt, scheduledNext, reason + ' must keep the original scheduled nextDueAt')
    assert.equal(entry.checks.length, baseline.checks.length + 1, reason + ' appends one check per patrol')
    assert.deepEqual(entry.checks.at(-1), {
      at: '2026-12-21T10:05:00.000Z', status: 'deferred', reason, selection: SELECTION,
    })
    assert.deepEqual(entry.checks.slice(0, -1), baseline.checks, reason + ' keeps prior effective checks unchanged')
    assert.equal(entry.lastCheckedAt, baseline.lastCheckedAt)
    assert.deepEqual(entry.watermark, baseline.watermark, reason + ' must not advance watermark')
    assert.equal(entry.lastError, null)
    assert.deepEqual(entry.interruptions ?? [], [], reason + ' must not open an interruption')
    assert.deepEqual(
      supervisionEvents(entry).filter(item => item.type === 'supervision-interruption'),
      [],
      reason + ' must not emit offline or recovery events',
    )
    assert.deepEqual(result.alerts, [])
  }
})

test('deferring a compaction target change keeps an existing offline failure and still recovers on a later real check', async (t) => {
  const { store } = makeStore(t)
  await superviseIssue({
    record: makeRecord(), intake: makeIntake(), config: { enabled: true },
    observer: { observe: async () => ({ status: 'unavailable', reason: 'supervisor-turn-timeout' }) },
    targetInput: { target: { id: ISSUE_KEY } },
    store, llm: null, supervisionSelection: SELECTION, nextDueAt: 1000,
    now: () => '2026-12-21T10:00:00.000Z',
  })
  const before = store.get(ISSUE_KEY)
  assert.equal(before.status, 'unavailable')
  const beforeEvents = supervisionEvents(before)
  const scheduledNext = Date.parse('2026-12-21T10:10:00.000Z')
  for (const [index, reason] of COMPACTION_DEFER_REASONS.entries()) {
    await superviseIssue({
      record: makeRecord(), intake: makeIntake(), config: { enabled: true },
      observer: { observe: async () => ({ status: 'unverified', reason }) },
      targetInput: { target: { id: ISSUE_KEY } },
      store, llm: null, supervisionSelection: SELECTION, nextDueAt: scheduledNext + index * 1000,
      now: () => '2026-12-21T10:0' + (5 + index) + ':00.000Z',
    })
  }
  const deferred = store.get(ISSUE_KEY)
  assert.equal(deferred.status, 'unavailable')
  assert.equal(deferred.lastError?.code, 'timeout')
  assert.deepEqual(deferred.lastError, before.lastError)
  assert.equal(deferred.checks.length, before.checks.length + COMPACTION_DEFER_REASONS.length)
  assert.deepEqual(deferred.checks.slice(0, before.checks.length), before.checks)
  assert.deepEqual(deferred.checks.slice(before.checks.length).map(c => [c.status, c.reason]),
    COMPACTION_DEFER_REASONS.map(reason => ['deferred', reason]))
  assert.equal(deferred.lastCheckedAt, before.lastCheckedAt)
  assert.deepEqual(deferred.interruptions, before.interruptions, 'open interruption is neither closed nor duplicated')
  assert.deepEqual(deferred.interruption, before.interruption)
  assert.deepEqual(supervisionEvents(deferred), beforeEvents, 'no recovery event and no duplicate offline event')
  assert.equal(deferred.nextDueAt, scheduledNext + (COMPACTION_DEFER_REASONS.length - 1) * 1000)

  // Deferring after a real recovery must not mask the recovered conclusion either.
  await superviseIssue({
    record: makeRecord(), intake: makeIntake(), config: { enabled: true },
    observer: { observe: async () => alignedObservation() },
    targetInput: { target: { id: ISSUE_KEY } },
    store, llm: null, supervisionSelection: SELECTION, nextDueAt: 2000,
    now: () => '2026-12-21T10:10:00.000Z',
  })
  const recovered = store.get(ISSUE_KEY)
  assert.equal(recovered.status, 'online')
  assert.equal(recovered.interruptions.filter(item => item.status === 'open').length, 0)
  assert.equal(recovered.checks.at(-1).status, 'online')
  assert.equal(recovered.checks.at(-1).recoveredFrom, 'unavailable')
  await superviseIssue({
    record: makeRecord(), intake: makeIntake(), config: { enabled: true },
    observer: { observe: async () => ({ status: 'unverified', reason: 'target-tests-changed' }) },
    targetInput: { target: { id: ISSUE_KEY } },
    store, llm: null, supervisionSelection: SELECTION, nextDueAt: 3000,
    now: () => '2026-12-21T10:11:00.000Z',
  })
  const after = store.get(ISSUE_KEY)
  assert.equal(after.status, 'online')
  assert.equal(after.checks.at(-1).status, 'deferred')
  assert.equal(after.checks.at(-1).reason, 'target-tests-changed')
  assert.equal(after.checks.findLast(c => c.status !== 'deferred')?.recoveredFrom, 'unavailable')
  assert.equal(after.interruptions.filter(item => item.status === 'open').length, 0)
})

test('continuous deferrals beyond MAX_CHECKS stay capped and retain the latest effective check', async (t) => {
  for (const seed of ['online', 'unavailable']) {
    const { store } = makeStore(t)
    await superviseIssue({
      record: makeRecord(), intake: makeIntake(), config: { enabled: true },
      observer: { observe: async () => seed === 'online' ? alignedObservation() : ({ status: 'unavailable', reason: 'supervisor-turn-timeout' }) },
      targetInput: { target: { id: ISSUE_KEY } },
      store, llm: null, supervisionSelection: SELECTION, nextDueAt: 1000,
      now: () => '2026-12-21T10:00:00.000Z',
    })
    const baseline = store.get(ISSUE_KEY)
    const baselineEvents = supervisionEvents(baseline)
    for (let i = 0; i < 26; i += 1) {
      const reason = COMPACTION_DEFER_REASONS[i % COMPACTION_DEFER_REASONS.length]
      await superviseIssue({
        record: makeRecord(), intake: makeIntake(), config: { enabled: true },
        observer: { observe: async () => ({ status: 'unverified', reason }) },
        targetInput: { target: { id: ISSUE_KEY } },
        store, llm: null, supervisionSelection: SELECTION, nextDueAt: 10000 + i,
        now: () => new Date(Date.parse('2026-12-21T10:01:00.000Z') + i * 1000).toISOString(),
      })
      const entry = store.get(ISSUE_KEY)
      assert.ok(entry.checks.length <= 20, seed + ' round ' + i + ' must respect MAX_CHECKS')
      assert.equal(entry.status, seed)
    }
    const entry = store.get(ISSUE_KEY)
    assert.equal(entry.checks.length, 20)
    const effective = entry.checks.filter(c => c.status !== 'deferred')
    assert.equal(effective.length, 1, seed + ' must retain exactly the latest effective check')
    assert.equal(effective[0].status, seed)
    assert.equal(effective[0].at, baseline.checks.at(-1).at)
    assert.equal(entry.lastCheckedAt, baseline.lastCheckedAt)
    assert.equal(entry.checks.at(-1).status, 'deferred')
    assert.deepEqual(supervisionEvents(entry), baselineEvents, '26 deferrals must not add offline or recovery events')
    assert.equal(entry.nextDueAt, 10025)
  }
})

test('other unverified reasons and other statuses with a listed reason still record offline and are not widened', async (t) => {
  const cases = [
    { status: 'unverified', reason: 'target-changed' },
    { status: 'unverified', reason: 'supervisor-compaction-unverified' },
    { status: 'unverified', reason: 'target-history-advanced-during-compaction-later' },
    { status: 'unverified', reason: 'target-history-other' },
    { status: 'unverified', reason: '' },
    { status: 'unavailable', reason: 'target-tests-changed' },
    { status: 'unreadable', reason: 'target-tests-changed' },
    { status: 'unavailable', reason: 'supervisor-context-changed-deferred' },
    { status: 'unreadable', reason: 'supervisor-context-changed-deferred' },
    { status: 'unverified', reason: 'supervisor-context-changed-deferred-later' },
  ]
  for (const observed of cases) {
    const { store } = makeStore(t)
    const result = await superviseIssue({
      record: makeRecord(), intake: makeIntake(), config: { enabled: true },
      observer: { observe: async () => ({ ...observed, sessionId: 'supervisor-1' }) },
      targetInput: { target: { id: ISSUE_KEY } },
      store, llm: null, supervisionSelection: SELECTION, nextDueAt: 5000,
      now: () => '2026-12-21T10:05:00.000Z',
    })
    const entry = store.get(ISSUE_KEY)
    assert.equal(result.status, 'unavailable', JSON.stringify(observed))
    assert.equal(entry.status, 'unavailable', JSON.stringify(observed))
    assert.equal(entry.checks.at(-1).status, 'unavailable')
    assert.equal(entry.interruptions.filter(item => item.status === 'open').length, 1, JSON.stringify(observed))
  }
})

function makeRealNativeHarness(t, options = {}) {
  const root = tempRoot(t)
  const targetPath = fs.realpathSync(root) + '/worktree'
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
  const targetSessionId = 'exec-session'
  const workspace = { id: 'ws-exec', path: targetPath, sessionIds: [targetSessionId] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const sessions = new Map([[targetSessionId, { id: targetSessionId, events: [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'target work' }] } } },
    { seq: 3, type: 'turn/end', data: {} },
  ] }]])
  const agents = new Map([[targetSessionId, { id: targetSessionId, status: 'idle', session: { id: targetSessionId } }]])
  const calls = { create: 0, prompt: 0, compact: 0 }
  let clock = Date.now()
  const append = (session, type, data = {}) => { session.events.push({ seq: (session.events.at(-1)?.seq ?? 0) + 1, type, data }) }
  const finishTurnEvents = (session, request) => {
    const src = fs.readFileSync(path.join(targetPath, 'src/feature.js'), 'utf8')
    append(session, 'tool/call', { callId: 'read-' + request.requestId, name: 'read', arguments: { file_path: 'src/feature.js' } })
    append(session, 'tool/result', { callId: 'read-' + request.requestId, message: { content: [{ type: 'text', text: src }] } })
    append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=已读 src/feature.js\nFINDING=REQ-001 缺少测试输出。' }] } })
    append(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  const controller = {
    async create() {
      calls.create += 1
      const id = 'supervisor-' + calls.create
      workspace.sessionIds.push(id)
      sessions.set(id, { id, events: [] })
      agents.set(id, { id, status: 'idle', session: { id } })
      return { sessionId: id }
    },
    async selectModel(request) { return { selected: { provider: request.provider, model: request.model } } },
    async events({ address }) {
      return { records: sessions.get(address.sessionId).events.map(event => ({ type: 'event', event: JSON.parse(JSON.stringify(event)) })), hasMore: false }
    },
    async prompt(request, signal) {
      calls.prompt += 1
      const session = sessions.get(request.sessionId)
      const agent = agents.get(request.sessionId)
      append(session, 'turn/start', { turn: 1 })
      append(session, 'user/message', { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      if (options.behavior === 'hang') { agent.status = 'running'; return { accepted: true } }
      if (options.behavior === 'caller-wait') {
        agent.status = 'running'
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        })
      }
      finishTurnEvents(session, request)
      return { accepted: true }
    },
  }
  const compaction = {
    async compactNow(agent, signal) {
      calls.compact += 1
      if (options.compactHang) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ compactionId: 'late' }), 2000)
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('compaction aborted')) }, { once: true })
        })
      }
      const session = sessions.get(agent.session.id)
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: {} }, { seq: startSeq + 1, type: 'compaction/summary', data: { text: 'supervisor summary' } }, { seq: startSeq + 2, type: 'compaction/end', data: {} })
      return { compactionId: 'c' + calls.compact, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, summary: [], shadowedSeqs: [], shadowedTokenCount: 0 }
    },
  }
  const services = { sessionController: controller, agents, permissionPresets: { set() {} }, compaction, workspaceRegistry: registry, sessions: { get: id => agents.get(id) ?? null } }
  const stateDir = path.join(root, 'session-state')
  const sessionService = createSupervisionSessionService({
    stateDir, services, store: openSupervisionSessionStore(path.join(stateDir, 'sessions.json')),
    selection: { provider: 'local-qwen4', model: 'qwen4-supervision' }, timeoutMs: 500, pollMs: 2, now: () => clock,
  })
  const record = {
    id: 'execution-1', spaceId: 'space-1', repoKey: 'github.com/acme-org/service', number: 22, issueKey: ISSUE_KEY, status: 'running',
    seats: [{ id: 'seat-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }],
    sessions: [{ sessionId: targetSessionId, reason: 'initial', workspaceId: workspace.id }],
    sessionId: targetSessionId, originalSessionId: targetSessionId, worktreePath: targetPath,
    branch: 'issue/22', baseCommit: 'a'.repeat(40),
    deliveries: [{ id: 'delivery-1', sessionId: targetSessionId, status: 'accepted', endKind: null, endSeq: null }],
    compaction: { count: 0 }, tests: [], lastError: null,
  }
  const intake = { id: 'intake-1', spaceId: 'space-1', repoKey: record.repoKey, number: 22, url: 'https://github.com/acme-org/service/issues/22', title: 'Deliver the feature', issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false }
  const worktree = { repoKey: record.repoKey, number: 22, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const target = buildManagedSupervisionTarget({ record, intake, worktree, workspaceRegistry: registry }).target
  const supervisorStore = openSupervisorStore(path.join(root, 'supervisor-state', 'supervision.json'))
  const selection = { provider: 'local-qwen4', model: 'qwen4-supervision' }
  const runIssue = (overrides = {}) => superviseNativeIssue({
    record, intake, config: { enabled: true, ...selection, timeoutMs: overrides.timeoutMs ?? 80 },
    store: supervisorStore, observer: overrides.observer ?? sessionService, targetInput: { target: overrides.target ?? target },
    supervisionSelection: selection, nextDueAt: Date.now() + 60_000, now: () => new Date().toISOString(),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  })
  const relationKey = 'executor:' + target.id + '@' + target.path
  const finishHangingTurn = () => {
    const supAgent = [...agents.values()].find(item => item.id.startsWith('supervisor-'))
    const session = sessions.get(supAgent.id)
    const base = session.events.at(-1)?.seq ?? 0
    session.events.push(
      { seq: base + 1, type: 'tool/call', data: { callId: 'late-read', name: 'read', arguments: { file_path: 'src/feature.js' } } },
      { seq: base + 2, type: 'tool/result', data: { callId: 'late-read', message: { content: [{ type: 'text', text: fs.readFileSync(path.join(targetPath, 'src/feature.js'), 'utf8') }] } } },
      { seq: base + 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=src/feature.js\nFINDING=REQ-001 仍缺测试输出。' }] } } },
      { seq: base + 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    )
    supAgent.status = 'idle'
  }
  return {
    root, targetPath, record, intake, worktree, target, workspace, registry, controller, services, sessionService,
    supervisorStore, runIssue, calls, agents, sessions, relationKey, finishHangingTurn,
    advanceClock: ms => { clock += ms },
    status: () => summarizeSupervisionStatus({ hasService: true, enabled: true, ...selection, entries: supervisorStore.list(), managedIssueKeys: [ISSUE_KEY] }),
  }
}

test('superviseNativeIssue distinguishes outer budget timeout from caller cancellation with the real native session', async t => {
  const timeoutCase = makeRealNativeHarness(t, { behavior: 'hang' })
  const timedOut = await timeoutCase.runIssue({ timeoutMs: 60 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.native.reason, 'supervisor-turn-timeout')
  assert.equal(timedOut.error.code, 'timeout')
  assert.equal(timedOut.error.reason, 'supervisor-turn-timeout')
  const savedEntry = timeoutCase.supervisorStore.get(ISSUE_KEY)
  assert.equal(savedEntry.lastError.code, 'timeout')
  assert.equal(savedEntry.checks.at(-1).error.code, 'timeout')
  assert.equal(savedEntry.interruptions.filter(item => item.status === 'open').length, 1)
  const relation = timeoutCase.sessionService.relation(timeoutCase.relationKey)
  assert.equal(relation.turns.at(-1).reason, 'supervisor-turn-timeout')
  assert.equal(relation.turns.at(-1).status, 'timeout')

  const cancelCase = makeRealNativeHarness(t, { behavior: 'caller-wait' })
  const caller = new AbortController()
  const abortTimer = setTimeout(() => caller.abort(new Error('caller cancelled')), 25)
  t.after(() => clearTimeout(abortTimer))
  const cancelled = await cancelCase.runIssue({ timeoutMs: 2000, signal: caller.signal })
  assert.equal(cancelled.native.reason, 'supervisor-aborted')
  assert.equal(cancelled.error.code, 'aborted', 'caller cancellation must not be reported as model timeout: ' + JSON.stringify(cancelled.error))
  assert.equal(cancelCase.calls.prompt, 1)

  const preAbort = new AbortController()
  preAbort.abort(new Error('already cancelled'))
  const preCancelled = await cancelCase.runIssue({ timeoutMs: 2000, signal: preAbort.signal })
  assert.equal(preCancelled.native.reason, 'supervisor-aborted')
  assert.equal(preCancelled.error.code, 'aborted')
  assert.equal(cancelCase.calls.prompt, 1, 'already-aborted caller signal never prompts')
})

test('superviseNativeIssue keeps supervisor-busy deferred without repeat prompts, overwritten errors or false offline, then recovers the old window', async t => {
  const onlineBusy = makeRealNativeHarness(t)
  const first = await onlineBusy.runIssue({ timeoutMs: 200 })
  assert.equal(first.status, 'online')
  const supAgentId = [...onlineBusy.agents.keys()].find(id => id.startsWith('supervisor-'))
  onlineBusy.agents.get(supAgentId).status = 'running'
  const createAfterFirst = onlineBusy.calls.create
  const promptAfterFirst = onlineBusy.calls.prompt
  const busy = await onlineBusy.runIssue({ timeoutMs: 200 })
  assert.equal(busy.deferred, true, JSON.stringify(busy))
  assert.equal(busy.native.reason, 'supervisor-busy')
  assert.equal(onlineBusy.calls.create, createAfterFirst)
  assert.equal(onlineBusy.calls.prompt, promptAfterFirst)
  const onlineEntry = onlineBusy.supervisorStore.get(ISSUE_KEY)
  assert.equal(onlineEntry.status, 'online')
  assert.equal(onlineEntry.checks.at(-1).status, 'deferred')
  assert.equal(onlineEntry.checks.at(-1).reason, 'supervisor-busy')
  assert.equal(onlineEntry.interruptions.filter(item => item.status === 'open').length, 0)
  assert.equal(onlineBusy.status().status, 'online', 'a busy supervisor must never be projected as offline service')

  const ce2 = makeRealNativeHarness(t, { behavior: 'hang' })
  const r1 = await ce2.runIssue({ timeoutMs: 60 })
  assert.equal(r1.native.reason, 'supervisor-turn-timeout')
  const beforeChecks = ce2.supervisorStore.get(ISSUE_KEY).checks.length
  const r2 = await ce2.runIssue({ timeoutMs: 200 })
  assert.equal(r2.native.reason, 'supervisor-busy')
  assert.equal(r2.deferred, true)
  assert.equal(ce2.calls.create, 1, 'busy never creates another supervisor session')
  assert.equal(ce2.calls.prompt, 1, 'busy never resends the prompt')
  const ce2Entry = ce2.supervisorStore.get(ISSUE_KEY)
  assert.equal(ce2Entry.lastError.code, 'timeout', 'busy must not overwrite the previous timeout error')
  assert.equal(ce2Entry.checks.length, beforeChecks + 1)
  assert.equal(ce2Entry.checks.at(-1).status, 'deferred')
  assert.equal(ce2Entry.interruptions.filter(item => item.status === 'open').length, 1)

  ce2.finishHangingTurn()
  const recovered = await ce2.runIssue({ timeoutMs: 500 })
  assert.equal(recovered.status, 'online', JSON.stringify(recovered))
  assert.equal(ce2.calls.prompt, 1, 'checking the completed old window reuses its result without a new prompt')
  assert.equal(ce2.supervisorStore.get(ISSUE_KEY).interruptions.filter(item => item.status === 'open').length, 0)
})

test('superviseNativeIssue records supervision-turn-in-flight as deferred rather than offline failure', async t => {
  const f = makeRealNativeHarness(t)
  await f.runIssue({ timeoutMs: 200 })
  const r = await f.runIssue({ timeoutMs: 200, observer: { observe: async () => ({ status: 'unavailable', reason: 'supervision-turn-in-flight', prompted: false }) } })
  assert.equal(r.deferred, true, JSON.stringify(r))
  const entry = f.supervisorStore.get(ISSUE_KEY)
  assert.equal(entry.status, 'online')
  assert.equal(entry.checks.at(-1).status, 'deferred')
  assert.equal(entry.checks.at(-1).reason, 'supervision-turn-in-flight')
  assert.equal(f.status().status, 'online')
})

test('superviseNativeIssue reports compaction budget expiry as timeout rather than generic unverified failure', async t => {
  const f = makeRealNativeHarness(t, { compactHang: true })
  const result = await f.runIssue({ timeoutMs: 250 })
  assert.equal(f.calls.compact, 1)
  assert.equal(result.native.reason, 'supervisor-turn-timeout')
  assert.equal(result.error.code, 'timeout')
  const entry = f.supervisorStore.get(ISSUE_KEY)
  assert.equal(entry.status, 'unavailable')
  assert.equal(entry.checks.at(-1).error.code, 'timeout')
  assert.equal(entry.interruptions.filter(item => item.status === 'open').length, 1)
  const turn = f.sessionService.relation(f.relationKey).turns.at(-1)
  assert.equal(turn.status, 'timeout')
  assert.equal(turn.reason, 'supervisor-turn-timeout')
  assert.equal(f.calls.prompt, 1)
})

test('native context-change deferral of an endlessly unfinished window ends in explicit timeout without clearing prior failures', async t => {
  const f = makeRealNativeHarness(t, { behavior: 'hang' })
  await f.runIssue({ timeoutMs: 20 })
  assert.equal(f.calls.prompt, 1)
  assert.equal(f.supervisorStore.get(ISSUE_KEY).lastError.code, 'timeout')
  const priorFailureChecks = f.supervisorStore.get(ISSUE_KEY).checks.filter(check => check.status === 'unavailable').length
  for (const [id, agent] of f.agents) if (id.startsWith('supervisor-')) agent.status = 'idle'
  const changedTarget = { ...f.target, requirement: { ...f.target.requirement, text: f.target.requirement.text + ' 变更后的需求。' } }

  f.advanceClock(5)
  const deferred1 = await f.runIssue({ timeoutMs: 40, target: changedTarget })
  assert.equal(deferred1.deferred, true, JSON.stringify(deferred1))
  assert.equal(deferred1.reason, 'supervisor-context-changed-deferred')
  assert.equal(f.supervisorStore.get(ISSUE_KEY).lastError.code, 'timeout', 'deferral keeps the prior timeout error')
  assert.equal(f.supervisorStore.get(ISSUE_KEY).checks.filter(check => check.status === 'unavailable').length, priorFailureChecks, 'deferral never clears or duplicates prior failure checks')
  f.advanceClock(20)
  const deferred2 = await f.runIssue({ timeoutMs: 40, target: changedTarget })
  assert.equal(deferred2.deferred, true)

  f.advanceClock(25)
  const expired = await f.runIssue({ timeoutMs: 40, target: changedTarget })
  assert.notEqual(expired.deferred, true, 'unbounded deferral must terminate in an explicit result')
  assert.equal(expired.native?.reason ?? expired.error?.reason, 'supervisor-turn-timeout')
  assert.equal(expired.error?.code, 'timeout')
  const entry = f.supervisorStore.get(ISSUE_KEY)
  assert.equal(entry.status, 'unavailable')
  assert.ok(entry.checks.filter(check => check.status === 'unavailable').length >= priorFailureChecks + 1, 'prior timeout failure check remains in history')
  assert.ok(entry.checks.some(check => check.status === 'deferred'), 'earlier deferral checks remain recorded')
  assert.equal(f.calls.prompt, 1, 'no fresh prompt while old window is unfinished')
  const supAgent = [...f.agents.values()].find(item => item.id.startsWith('supervisor-'))
  assert.ok(!f.sessions.get(supAgent.id).events.some(event => event.type === 'turn/end'), 'old native turn is not force-terminated')
})

test('native scan entry through createSupervisionService distinguishes timeout, busy deferral and post-completion old-window verification', async t => {
  const f = makeRealNativeHarness(t, { behavior: 'hang' })
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} }
  const service = createSupervisionService({
    stateDir: path.join(f.root, 'scan-state'),
    intakeStore: { listTakeovers: () => [f.intake] },
    executionStore: { list: () => [f.record], getById: () => f.record, getByIssue: () => f.record, update() {} },
    worktreeStore: { getByIssue: () => f.worktree },
    nativeServices: { workspaceRegistry: f.registry },
    supervisionSessions: f.sessionService,
    config: { enabled: true, provider: 'local-qwen4', model: 'qwen4-supervision', timeoutMs: 80 },
    timers,
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  t.after(() => service.dispose())
  const scan = () => service.scan('manual', { issueKeys: [ISSUE_KEY], force: true, immediate: true })

  const s1 = await scan()
  assert.equal(s1.checked.length, 1, JSON.stringify(s1))
  assert.equal(s1.checked[0].native.reason, 'supervisor-turn-timeout')
  assert.equal(service.store.get(ISSUE_KEY).checks.at(-1).error.code, 'timeout')
  assert.equal(f.sessionService.relation(f.relationKey).turns.at(-1).reason, 'supervisor-turn-timeout')
  assert.equal(service.store.get(ISSUE_KEY).interruptions.filter(item => item.status === 'open').length, 1)

  const s2 = await scan()
  assert.equal(s2.checked[0].reason, 'supervisor-busy', JSON.stringify(s2.checked[0]))
  assert.equal(s2.checked[0].native.reason, 'supervisor-busy')
  assert.equal(f.calls.create, 1)
  assert.equal(f.calls.prompt, 1)
  assert.equal(service.store.get(ISSUE_KEY).lastError.code, 'timeout')
  assert.equal(service.store.get(ISSUE_KEY).checks.at(-1).status, 'deferred')

  f.finishHangingTurn()
  const s3 = await scan()
  assert.equal(s3.checked[0].status, 'online', JSON.stringify(s3.checked[0]))
  assert.equal(f.calls.prompt, 1, 'scan 3 verifies the ended old window without prompting again')
  assert.equal(service.store.get(ISSUE_KEY).interruptions.filter(item => item.status === 'open').length, 0)
})
