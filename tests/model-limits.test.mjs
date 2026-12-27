// T54b (issue #74, Q95 amendments): model-service limit & auth handling.
// Unit coverage for classification, Retry-After (numeric + HTTP-date, never
// truncated), latest-class ordering (A/B/A), structured redacted evidence,
// cross-task shared-source gating, the aggregate events/reminders, the
// scheduler gates and the hard boundaries (no capacity change, no provider
// switch, no extra payment, no override of a human stop, no raw error leak).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyModelServiceError, structuredFailureOf,
  modelLimitSignalsOf, modelLimitEvidenceOf, planModelLimitWait, modelLimitGateOf,
  modelLimitSourceKeyOf, sharedModelLimitSignalsOf, sharedModelLimitGate,
  TRANSIENT_BASE_MS, TRANSIENT_MAX_MS, QUOTA_DEFER_MS,
} from '../plugin/dsh-ghost-hive/lib/model-limits.js'
import { redactSensitiveText } from '../plugin/dsh-ghost-hive/lib/redact.js'
import { deriveIssueEvents, majorFactsOf, REMINDER_LANES } from '../plugin/dsh-ghost-hive/lib/events.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { classifyResume } from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'

const REPO = 'github.com/acme-org/service-alpha'
const NOW = Date.parse('2026-12-22T03:00:00.000Z')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-model-limits-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('classify: auth/config errors are recognised first', () => {
  for (const text of [
    '401 Unauthorized',
    'HTTP 403: forbidden',
    'invalid api key provided',
    'Incorrect API key provided',
    'authentication failed for provider route',
    '认证失败：凭据无效',
  ]) {
    assert.deepEqual(classifyModelServiceError(text), { class: 'auth-config' }, text)
  }
})

test('classify: quota exhaustion (shared quota, balance) is distinct from rate limit', () => {
  for (const text of [
    'insufficient_quota: shared quota exhausted',
    'Quota exceeded for current plan',
    'insufficient balance',
    '共享额度已耗尽',
    'shared usage limit reached',
    '403: {"message":"insufficient_quota: shared quota exhausted"}',
    '403 Forbidden: quota exceeded for current plan',
  ]) {
    assert.equal(classifyModelServiceError(text)?.class, 'quota-exhausted', text)
  }
})

test('classify: rate limiting honours numeric Retry-After hints', () => {
  assert.deepEqual(classifyModelServiceError('429 Too Many Requests, retry after 7'), { class: 'rate-limited', retryAfterSeconds: 7 })
  assert.deepEqual(classifyModelServiceError('Error 429: rate_limit_exceeded, retry-after: 12s'), { class: 'rate-limited', retryAfterSeconds: 12 })
  assert.deepEqual(classifyModelServiceError('429 {"message":"rate_limit_exceeded, retry after 5"}'), { class: 'rate-limited', retryAfterSeconds: 5 })
  assert.equal(classifyModelServiceError('触发限流，请稍后重试')?.class, 'rate-limited')
  const withoutHint = classifyModelServiceError('429 too many requests')
  assert.equal(withoutHint.class, 'rate-limited')
  assert.equal(withoutHint.retryAfterSeconds, undefined)
})

test('classify: readable HTTP-date Retry-After is parsed', () => {
  const date = 'Wed, 23 Dec 2026 03:10:00 GMT'
  const quoted = classifyModelServiceError('429 {"message":"rate limit, retry after ' + date + '"}')
  assert.equal(quoted.class, 'rate-limited')
  assert.equal(quoted.retryAfterAt, new Date(Date.parse(date)).toISOString())
  const bare = classifyModelServiceError('429 Too Many Requests, Retry-After: ' + date)
  assert.equal(bare.retryAfterAt, new Date(Date.parse(date)).toISOString())
})

test('classify: short-lived faults map to transient', () => {
  for (const text of [
    '500 Internal Server Error', '502 Bad Gateway', '503 Service Unavailable', '504 Gateway Timeout',
    'request timed out', 'ETIMEDOUT connecting', 'ECONNRESET', 'socket hang up', 'connection reset by peer',
    'provider temporarily unavailable, try again later', 'model overloaded',
  ]) {
    assert.equal(classifyModelServiceError(text)?.class, 'transient', text)
  }
})

test('classify: unrelated errors and empty text are not model-service failures', () => {
  assert.equal(classifyModelServiceError('file not found'), null)
  assert.equal(classifyModelServiceError('git exit code 128'), null)
  assert.equal(classifyModelServiceError(''), null)
  assert.equal(classifyModelServiceError(null), null)
  assert.equal(classifyModelServiceError(undefined), null)
})

test('structuredFailureOf keeps only the trusted type, never raw text', () => {
  assert.deepEqual(structuredFailureOf('429, retry after 9'), { class: 'rate-limited', retryAfterSeconds: 9 })
  assert.deepEqual(structuredFailureOf('401 invalid key'), { class: 'auth-config' })
  assert.equal(structuredFailureOf('boom unrelated'), null)
})

test('plan: transient backs off exponentially by occurrence and is capped', () => {
  const first = planModelLimitWait({ class: 'transient', occurrences: 1 }, { now: NOW })
  assert.equal(first.action, 'backoff')
  assert.equal(first.waitMs, TRANSIENT_BASE_MS)
  const third = planModelLimitWait({ class: 'transient', occurrences: 3 }, { now: NOW })
  assert.equal(third.waitMs, TRANSIENT_BASE_MS * 4)
  const huge = planModelLimitWait({ class: 'transient', occurrences: 40 }, { now: NOW })
  assert.equal(huge.waitMs, TRANSIENT_MAX_MS)
  assert.equal(Date.parse(first.waitUntil), NOW + TRANSIENT_BASE_MS)
})

test('plan: explicit Retry-After is honored verbatim, never truncated', () => {
  const far = planModelLimitWait({ class: 'rate-limited', retryAfterSeconds: 3 * 24 * 3600, occurrences: 1 }, { now: NOW })
  assert.equal(far.action, 'respect-retry-after')
  assert.equal(far.waitMs, 3 * 24 * 3600 * 1000)
  assert.equal(Date.parse(far.waitUntil), NOW + 3 * 24 * 3600 * 1000)
  const at = NOW + 90_000
  const dated = planModelLimitWait({ class: 'rate-limited', retryAfterAt: new Date(at).toISOString(), occurrences: 1 }, { now: NOW })
  assert.equal(dated.waitMs, 90_000)
  assert.equal(Date.parse(dated.waitUntil), at)
  const past = planModelLimitWait({ class: 'rate-limited', retryAfterAt: new Date(NOW - 5_000).toISOString(), occurrences: 1 }, { now: NOW })
  assert.equal(past.waitMs, 0)
  const plain = planModelLimitWait({ class: 'rate-limited', occurrences: 1 }, { now: NOW })
  assert.equal(plain.waitMs, 30_000)
})

test('Retry-After starts when the failed turn ends even if dispatch was much earlier', () => {
  const endedAt = new Date(NOW - 5_000).toISOString()
  const startedAt = new Date(NOW - 2 * 60_000).toISOString()
  const record = { deliveries: [{ id: 'delayed-failure', endKind: 'error', status: 'observed',
    acceptedAt: startedAt, requestedAt: startedAt, endedAt,
    modelFailure: { class: 'rate-limited', retryAfterSeconds: 30, at: endedAt },
  }] }
  const gate = modelLimitGateOf(record, { now: NOW })
  assert.equal(Date.parse(gate.waitUntil), NOW + 25_000)
  assert.equal(modelLimitGateOf(record, { now: NOW + 25_000 }), null)
})

test('plan: quota exhaustion defers with a fixed window and names the boundaries', () => {
  const plan = planModelLimitWait({ class: 'quota-exhausted', occurrences: 5 }, { now: NOW })
  assert.equal(plan.action, 'defer')
  assert.equal(plan.waitMs, QUOTA_DEFER_MS)
  assert.match(plan.reason, /不会自动扩容、更换供应商或额外付费/)
})

test('plan: auth/config prompts the user and never auto-recovers', () => {
  const plan = planModelLimitWait({ class: 'auth-config', occurrences: 9 }, { now: NOW })
  assert.equal(plan.action, 'prompt-user')
  assert.equal(plan.waitUntil, null)
  assert.match(plan.reason, /自动重试已停止/)
  assert.match(plan.reason, /不会自动更换供应商、模型或产生额外付费/)
})

test('plan/evidence: unknown or missing evidence plans nothing', () => {
  assert.equal(planModelLimitWait(null), null)
  assert.equal(planModelLimitWait({ class: 'bogus' }), null)
  assert.equal(modelLimitGateOf({ deliveries: [] }), null)
})
function delivery({ id, endKind = 'error', endError = null, modelFailure = null, provider = null, model = null, requestedAt = '2026-12-22T02:59:00.000Z', acceptedAt = '2026-12-22T02:59:01.000Z' }) {
  return { id, sessionId: 'session-7', requestedAt, acceptedAt, userSeq: null, turn: null, endSeq: null, endKind, endError, modelFailure, provider, model, status: 'observed', error: null }
}

function settledRecord(t, { number = 7, spaceId = 'space-a', deliveries, released = true } = {}) {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const space = { id: spaceId, name: '工作' }
  const intake = { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, url: 'https://' + REPO + '/issues/' + number }
  const slot = { status: 'granted', slotId: 'slot-' + number, issueKey: REPO + '#' + number, spaceId, resources: [] }
  const { record } = store.acquireSeat({ space, intake, slot })
  store.update(record.id, next => {
    for (const d of deliveries) next.deliveries.push(d)
    next.seats.at(-1).deliveryId = deliveries[0]?.id ?? null
  })
  if (released) store.releaseSeat(record.id, { reason: 'settled:round-ended' })
  return store
}

const QUOTA_ERROR = '403: {"message":"insufficient_quota: shared quota exhausted"}'
const AUTH_ERROR = '401: {"message":"invalid api key provided"}'
const RATE_ERROR = '429: {"message":"rate_limit_exceeded, retry after 3"}'

test('evidence: structured modelFailure receipts are authoritative and carry source identity', (t) => {
  const store = settledRecord(t, { deliveries: [delivery({
    id: 'd1',
    endError: RATE_ERROR,
    modelFailure: { class: 'rate-limited', retryAfterSeconds: 3, at: '2026-12-22T02:59:02.000Z', provider: 'provider-a', model: 'sol' },
    provider: 'provider-a', model: 'sol',
  })] })
  const evidence = modelLimitEvidenceOf(store.getByIssue(REPO, 7))
  assert.equal(evidence.class, 'rate-limited')
  assert.equal(evidence.retryAfterSeconds, 3)
  assert.equal(evidence.provider, 'provider-a')
  assert.equal(evidence.model, 'sol')
  assert.equal(evidence.occurrences, 1)
  assert.equal(evidence.origin, 'delivery:d1')
})

test('evidence: latest class follows last OCCURRENCE (A/B/A counterexample)', (t) => {
  const store = settledRecord(t, { deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:50:00.000Z' }),
    delivery({ id: 'd2', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
    delivery({ id: 'd3', endError: QUOTA_ERROR, provider: 'provider-a', model: 'terra', acceptedAt: '2026-12-22T03:00:00.000Z' }),
  ] })
  const record = store.getByIssue(REPO, 7)
  assert.equal(modelLimitEvidenceOf(record).class, 'quota-exhausted')
  const classes = modelLimitSignalsOf(record).map(signal => signal.class)
  assert.deepEqual(classes, ['auth-config', 'quota-exhausted'])
  assert.equal(modelLimitSignalsOf(record).at(-1).occurrences, 2)
})

test('evidence: prompt-time unknown receipts, compaction errors and recovery window', (t) => {
  const store = settledRecord(t, { deliveries: [delivery({ id: 'd1', endKind: 'completed', endError: null })] })
  const record = store.getByIssue(REPO, 7)
  store.update(record.id, next => {
    next.compaction = { count: 1, lastSummarySeq: 2, lastEndSeq: 5, lastAt: '2026-12-22T03:01:00.000Z', lastError: 'model route 401 invalid key for provider' }
  })
  const evidence = modelLimitEvidenceOf(store.getByIssue(REPO, 7))
  assert.equal(evidence.class, 'auth-config')
  assert.equal(evidence.origin, 'compaction')
  store.update(record.id, next => {
    next.deliveries.push(delivery({ id: 'd2', endKind: 'completed', acceptedAt: '2026-12-22T03:02:00.000Z' }))
  })
  assert.equal(modelLimitEvidenceOf(store.getByIssue(REPO, 7)), null)
  assert.equal(modelLimitGateOf(store.getByIssue(REPO, 7), { now: NOW }), null)
})

test('evidence: a clean record and a non-model error record yield nothing', (t) => {
  const clean = settledRecord(t, { deliveries: [delivery({ id: 'd1', endKind: 'completed' })] })
  assert.equal(modelLimitEvidenceOf(clean.getByIssue(REPO, 7)), null)
  const plain = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: 'segmentation fault in helper' })] })
  assert.equal(modelLimitEvidenceOf(plain.getByIssue(REPO, 7)), null)
})

test('gate: blocks the automatic path per class until the wait expires', (t) => {
  const rateLimited = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: RATE_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:59:58.000Z' })] })
  const gate = modelLimitGateOf(rateLimited.getByIssue(REPO, 7), { now: NOW })
  assert.equal(gate.reason, 'model-limit-backoff')
  const evidenceAt = Date.parse('2026-12-22T02:59:58.000Z')
  assert.equal(Date.parse(gate.waitUntil), evidenceAt + 3_000)
  assert.equal(modelLimitGateOf(rateLimited.getByIssue(REPO, 7), { now: evidenceAt + 3_000 + 1 }), null)
  const quota = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol' })] })
  assert.equal(modelLimitGateOf(quota.getByIssue(REPO, 7), { now: NOW }).reason, 'model-limit-defer')
  const auth = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol' })] })
  const authGate = modelLimitGateOf(auth.getByIssue(REPO, 7), { now: NOW + 10 * 24 * 3600 * 1000 })
  assert.equal(authGate.reason, 'model-limit-user')
  assert.equal(authGate.waitUntil, null)
})

test('gate/policy are pure: records are never mutated', (t) => {
  const store = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: RATE_ERROR, provider: 'provider-a', model: 'sol' })] })
  const before = JSON.stringify(store.list())
  modelLimitEvidenceOf(store.getByIssue(REPO, 7))
  planModelLimitWait(modelLimitEvidenceOf(store.getByIssue(REPO, 7)))
  modelLimitGateOf(store.getByIssue(REPO, 7), { now: NOW })
  assert.equal(JSON.stringify(store.list()), before)
})
// ---- Cross-task shared-source gating (Q95) --------------------------------

function sharedFixture(t) {
  const seven = settledRecord(t, { number: 7, deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
  ] })
  const eight = settledRecord(t, { number: 8, deliveries: [
    delivery({ id: 'd1', endKind: 'completed', provider: 'provider-a', model: 'terra', acceptedAt: '2026-12-22T02:50:00.000Z' }),
  ] })
  const nine = settledRecord(t, { number: 9, deliveries: [
    delivery({ id: 'd1', endKind: 'completed', provider: 'provider-b', model: 'luna', acceptedAt: '2026-12-22T02:50:00.000Z' }),
  ] })
  const ten = settledRecord(t, { number: 10, spaceId: 'space-b', deliveries: [
    delivery({ id: 'd1', endKind: 'completed', provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:50:00.000Z' }),
  ] })
  return [seven.getByIssue(REPO, 7), eight.getByIssue(REPO, 8), nine.getByIssue(REPO, 9), ten.getByIssue(REPO, 10)]
}

test('shared source: same space + verified provider aggregates; other source/space do not', (t) => {
  const records = sharedFixture(t)
  const verify = provider => ['provider-a', 'provider-b'].includes(provider)
  const gateA = sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: NOW, verifiedProviders: verify })
  assert.equal(gateA.reason, 'model-limit-shared-defer')
  assert.match(gateA.detail, /来源 provider-a/)
  assert.doesNotMatch(gateA.detail, /#7|#8|工单/)
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-b', now: NOW, verifiedProviders: verify }), null)
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-b', provider: 'provider-a', now: NOW, verifiedProviders: verify }), null)
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: NOW, verifiedProviders: () => false }), null)
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: NOW, verifiedProviders: null }).reason, 'model-limit-shared-defer')
})

test('shared source: recovery is source-level; auth blocks the source until then', (t) => {
  const records = sharedFixture(t)
  const verify = () => true
  const blocked = sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: NOW, verifiedProviders: verify })
  assert.equal(blocked.reason, 'model-limit-shared-defer')
  const recovered = records.map(record => record.number === 8
    ? { ...record, deliveries: [...record.deliveries, delivery({ id: 'd2', endKind: 'completed', provider: 'provider-a', model: 'terra', acceptedAt: '2026-12-22T03:05:00.000Z' })] }
    : record)
  assert.equal(sharedModelLimitGate({ records: recovered, spaceId: 'space-a', provider: 'provider-a', now: NOW, verifiedProviders: verify }), null)
  const authRecords = recovered.map(record => record.number === 8
    ? { ...record, deliveries: [...record.deliveries, delivery({ id: 'd3', endError: AUTH_ERROR, provider: 'provider-a', model: 'terra', acceptedAt: '2026-12-22T03:06:00.000Z' })] }
    : record)
  const authGate = sharedModelLimitGate({ records: authRecords, spaceId: 'space-a', provider: 'provider-a', now: NOW + 9 * 24 * 3600 * 1000, verifiedProviders: verify })
  assert.equal(authGate.reason, 'model-limit-shared-user')
  assert.equal(authGate.waitUntil, null)
})

test('shared source: model names never imply a shared subscription', (t) => {
  assert.equal(modelLimitSourceKeyOf('space-a', 'provider-a'), 'space-a:provider-a')
  assert.equal(modelLimitSourceKeyOf('space-a', ''), null)
  assert.equal(modelLimitSourceKeyOf('', 'provider-a'), null)
  assert.equal(modelLimitSourceKeyOf('space-a', null), null)
  const signals = sharedModelLimitSignalsOf([{ spaceId: 'space-a', deliveries: [{ id: 'x', endKind: 'error', endError: RATE_ERROR, provider: null, acceptedAt: '2026-12-22T02:00:00.000Z' }] }])
  assert.equal(signals.size, 0)
})

function intakeRecordOf(number, overrides = {}) {
  return {
    repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '工单 ' + number, createdAt: '2026-12-22T00:00:00.000Z', startIntent: { requested: true }, queue: { ready: true }, ...overrides,
  }
}

function fakeIntake(records) { return { listTakeovers: () => records } }

function dispatchProbe() {
  const calls = []
  const dispatch = async ({ intake }) => { calls.push(intake.repoKey + '#' + intake.number); return { sessionId: 'session-' + intake.number } }
  return { calls, dispatch }
}

test('scheduler: shared-source gate holds back same-source tasks and lets an independent source run', async (t) => {
  const store = settledRecord(t, { number: 7, deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
  ] })
  const intakes = [
    intakeRecordOf(8, { startIntent: { requested: true, model: { provider: 'provider-a', model: 'terra' } } }),
    intakeRecordOf(9, { startIntent: { requested: true, model: { provider: 'provider-b', model: 'luna' } } }),
  ]
  const probe = dispatchProbe()
  const verify = provider => provider === 'provider-a' || provider === 'provider-b'
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake(intakes), executionStore: store, dispatch: probe.dispatch, capacity: 2, now: () => NOW, verifiedProviders: verify })
  const tick = await backfill.tick()
  const skip8 = tick.skipped.find(item => item.issueKey === REPO + '#8')
  const skip9 = tick.skipped.find(item => item.issueKey === REPO + '#9')
  assert.equal(skip8?.reason, 'model-limit-shared-defer')
  assert.doesNotMatch(skip8?.detail ?? '', /#7|#8|工单/)
  assert.equal(skip9, undefined)
  assert.deepEqual(tick.granted, [REPO + '#9'])
  assert.deepEqual(probe.calls, [REPO + '#9'])
  assert.equal(backfill.snapshot().capacity, 2)
})

test('scheduler: without a verifiable provider binding no cross-task aggregation happens', async (t) => {
  const store = settledRecord(t, { number: 7, deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
  ] })
  const intakes = [intakeRecordOf(8, { startIntent: { requested: true, model: { provider: 'provider-a', model: 'terra' } } })]
  const probe = dispatchProbe()
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake(intakes), executionStore: store, dispatch: probe.dispatch, capacity: 1, now: () => NOW, verifiedProviders: () => false })
  const tick = await backfill.tick()
  assert.deepEqual(tick.granted, [REPO + '#8'])
  assert.equal(tick.skipped.find(item => item.issueKey === REPO + '#8')?.reason, undefined)
})

test('scheduler: Q91 stop gate and unknown receipts still win over every model-limit gate', async (t) => {
  const store = settledRecord(t, { number: 7, deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
  ] })
  const record = store.getByIssue(REPO, 7)
  store.update(record.id, next => { next.autoResendBlocked = true })
  const probe = dispatchProbe()
  const verify = () => true
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecordOf(7)]), executionStore: store, dispatch: probe.dispatch, capacity: 1, now: () => NOW, verifiedProviders: verify })
  const tick = await backfill.tick()
  assert.equal(tick.skipped.find(item => item.issueKey === REPO + '#7')?.reason, 'blocked')
  assert.equal(probe.calls.length, 0)
  const store2 = settledRecord(t, { number: 7, deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:55:00.000Z' }),
    { ...delivery({ id: 'd2', provider: 'provider-a', model: 'sol' }), status: 'unknown', error: 'prompt transport dropped' },
  ] })
  const probe2 = dispatchProbe()
  const backfill2 = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecordOf(7)]), executionStore: store2, dispatch: probe2.dispatch, capacity: 1, now: () => NOW, verifiedProviders: verify })
  const tick2 = await backfill2.tick()
  assert.equal(tick2.skipped.find(item => item.issueKey === REPO + '#7')?.reason, 'blocked')
  assert.equal(probe2.calls.length, 0)
})
test('resume screen: auth/quota become waiting-decision; rate/transient stay stopped with a wait', (t) => {
  const intake = { repoKey: REPO, number: 7, plan: { items: [] }, bodyExcerpt: '## 验收标准\n\n- [ ] 核心实现' }
  const auth = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(auth.state, 'waiting-decision')
  assert.equal(auth.modelLimit.action, 'prompt-user')
  assert.match(auth.reason, /认证\/配置错误/)

  const quota = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(quota.state, 'waiting-decision')
  assert.equal(quota.modelLimit.action, 'defer')
  assert.match(quota.reason, /不会自动扩容/)

  const rate = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: RATE_ERROR, provider: 'provider-a', model: 'sol' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(rate.state, 'stopped')
  assert.equal(rate.modelLimit.action, 'respect-retry-after')
  assert.match(rate.reason, /遵守 Retry-After/)

  const transient = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: '500 Internal Server Error' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(transient.state, 'stopped')
  assert.equal(transient.modelLimit.action, 'backoff')

  const plain = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: 'boom, unrelated' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(plain.state, 'stopped')
  assert.equal(plain.modelLimit, undefined)
  assert.match(plain.reason, /结束原因为 error/)
  const aborted = classifyResume({ record: settledRecord(t, { deliveries: [delivery({ id: 'd1', endKind: 'aborted' })] }).getByIssue(REPO, 7), intake, evidence: {} })
  assert.equal(aborted.state, 'stopped')
  assert.equal(aborted.modelLimit, undefined)
})

test('events: source-keyed aggregate events, structured evidence only', (t) => {
  const store = settledRecord(t, { deliveries: [
    delivery({ id: 'd1', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:59:01.000Z' }),
  ] })
  const record = store.getByIssue(REPO, 7)
  const intake = { repoKey: REPO, number: 7, spaceId: 'space-a', spaceName: '工作', title: 'T54b' }
  const first = deriveIssueEvents(intake, record).filter(event => event.type === 'model-limit')
  assert.equal(first.length, 1)
  assert.equal(first[0].id, 'model-limit/space-a:provider-a/auth-config')
  assert.equal(first[0].lane, 'action')
  assert.equal(REMINDER_LANES.has(first[0].lane), true)
  assert.equal(first[0].evidence.limitClass, 'auth-config')
  assert.equal(first[0].evidence.provider, 'provider-a')
  assert.equal(first[0].evidence.model, 'sol')
  assert.equal(first[0].evidence.detail, undefined)
  assert.equal(first[0].evidence.at, '2026-12-22T02:59:01.000Z')
  store.update(record.id, next => {
    next.deliveries.push(delivery({ id: 'd2', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T03:01:00.000Z' }))
  })
  const second = deriveIssueEvents(intake, store.getByIssue(REPO, 7)).filter(event => event.type === 'model-limit')
  assert.equal(second.length, 1)
  assert.equal(second[0].evidence.occurrences, 2)
  assert.equal(second[0].id, first[0].id)
  const anonStore = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: RATE_ERROR })] })
  const anon = deriveIssueEvents(intake, anonStore.getByIssue(REPO, 7)).filter(event => event.type === 'model-limit')
  assert.equal(anon[0].id, REPO + '#7/model-limit/rate-limited')
  assert.equal(anon[0].lane, 'system')
  assert.equal(REMINDER_LANES.has(anon[0].lane), false)
})

test('events: major facts carry the four elements, the boundaries and NO raw text', (t) => {
  const store = settledRecord(t, { deliveries: [
    delivery({ id: 'd1', endError: QUOTA_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:59:01.000Z' }),
  ] })
  const intake = { repoKey: REPO, number: 7, spaceId: 'space-a', spaceName: '工作', title: 'T54b' }
  const event = deriveIssueEvents(intake, store.getByIssue(REPO, 7)).find(item => item.type === 'model-limit')
  const facts = majorFactsOf(event)
  assert.equal(typeof facts.expectation, 'string')
  assert.match(facts.change, /共享模型额度耗尽/)
  assert.match(facts.action, /不自动扩容、不换供应商、不额外付费/)
  assert.ok(facts.evidence.some(line => line.startsWith('类别 quota-exhausted')))
  assert.ok(facts.evidence.some(line => line.includes('同源累计 1 次')))
  assert.ok(facts.evidence.some(line => line.startsWith('来源供应商 provider-a')))
  assert.ok(!facts.evidence.some(line => /insufficient_quota|403/.test(line)))

  const authStore = settledRecord(t, { deliveries: [delivery({ id: 'd1', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol' })] })
  const authEvent = deriveIssueEvents(intake, authStore.getByIssue(REPO, 7)).find(item => item.type === 'model-limit')
  const authFacts = majorFactsOf(authEvent)
  assert.match(authFacts.action, /请人工检查凭据与配置/)
  assert.match(authFacts.action, /绝不自动更换供应商或代付费用/)
})

test('reminders: same-source aggregation lands exactly one ledger row per source+class', async (t) => {
  const dir = tempDir(t)
  const store = settledRecord(t, { deliveries: [
    delivery({ id: 'd1', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:59:01.000Z' }),
  ] })
  const record = store.getByIssue(REPO, 7)
  store.update(record.id, next => {
    next.deliveries.push(delivery({ id: 'd2', endError: AUTH_ERROR, provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T03:01:00.000Z' }))
    next.deliveries.push(delivery({ id: 'd3', endError: QUOTA_ERROR, provider: 'provider-a', model: 'terra', acceptedAt: '2026-12-22T03:02:00.000Z' }))
  })
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  intakeStore.takeOver({
    space: { id: 'space-a', name: '工作', multiRepoMode: false },
    ref: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 7, repoKey: REPO, key: REPO + '#7', url: 'https://' + REPO + '/issues/7' },
    issue: { url: 'https://' + REPO + '/issues/7', title: 'T54b', state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n\n- [ ] 核心实现', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
    sessionId: 'session-manager', startRequested: true, queue: { ready: true, blockers: [] },
  })
  const reminders = createReminderService({
    ctx: { get: () => undefined },
    stateDir: dir,
    intakeStore,
    executionStore: store,
  })
  await reminders.scan()
  const afterFirst = [...reminders.ledger().keys()].filter(id => id.includes('model-limit/'))
  await reminders.scan()
  const afterSecond = [...reminders.ledger().keys()].filter(id => id.includes('model-limit/'))
  assert.deepEqual(afterFirst.sort(), ['model-limit/space-a:provider-a/auth-config', 'model-limit/space-a:provider-a/quota-exhausted'].sort())
  assert.deepEqual(afterSecond.sort(), afterFirst.sort())
  reminders.dispose()
})

test('shared source: a newer short Retry-After never shortens an older long wait', (t) => {
  const base = '2026-12-22T02:00:00.000Z'
  const records = [
    { id: 'exec-1', spaceId: 'space-a', deliveries: [
      // Older failure: explicit long Retry-After (1 hour).
      delivery({ id: 'd1', endError: '429 rate_limit_exceeded, retry after 3600', provider: 'provider-a', model: 'sol', acceptedAt: base }),
      // Newer failure: short Retry-After (10s) on the SAME source.
      delivery({ id: 'd2', endError: '429 rate_limit_exceeded, retry after 10', provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:05:00.000Z' }),
    ] },
  ]
  const verify = () => true
  // 30s after the short failure: the short one alone would already be over, but
  // the older 1h lower bound still applies -> still waiting.
  const stillWaiting = sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: Date.parse('2026-12-22T02:05:30.000Z'), verifiedProviders: verify })
  assert.equal(stillWaiting?.reason, 'model-limit-shared-backoff')
  assert.equal(Date.parse(stillWaiting.waitUntil), Date.parse(base) + 3600_000)
  // After the LONG wait expires, the gate clears.
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-a', now: Date.parse(base) + 3600_000 + 1, verifiedProviders: verify }), null)
  // An independently verified source stays normal throughout.
  assert.equal(sharedModelLimitGate({ records, spaceId: 'space-a', provider: 'provider-b', now: Date.parse('2026-12-22T02:05:30.000Z'), verifiedProviders: verify }), null)
})

test('inbox: same-source aggregate events merge to ONE row with summed occurrences; another source stays separate', (t) => {
  const dir = tempDir(t)
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const space = { id: 'space-a', name: '工作', multiRepoMode: false }
  for (const number of [7, 8, 9]) {
    intakeStore.takeOver({
      space,
      ref: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, repoKey: REPO, key: REPO + '#' + number, url: 'https://' + REPO + '/issues/' + number },
      issue: { url: 'https://' + REPO + '/issues/' + number, title: 'T' + number, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' },
      sessionId: 'session-manager', startRequested: true, queue: { ready: true, blockers: [] },
    })
  }
  const seatFor = (number) => {
    const { record } = executionStore.acquireSeat({ space, intake: { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, url: 'https://' + REPO + '/issues/' + number }, slot: { status: 'granted', slotId: 'slot-' + number, issueKey: REPO + '#' + number, spaceId: 'space-a', resources: [] } })
    executionStore.update(record.id, next => {
      next.deliveries.push(delivery({ id: 'd-' + number, endError: QUOTA_ERROR, provider: number === 9 ? 'provider-b' : 'provider-a', model: 'm' + number, acceptedAt: '2026-12-22T02:0' + (number - 7) + ':00.000Z' }))
      next.seats.at(-1).deliveryId = 'd-' + number
    })
    executionStore.releaseSeat(record.id, { reason: 'settled' })
  }
  seatFor(7)
  seatFor(8)
  seatFor(9)
  const snapshot = buildInboxSnapshot({ intakes: intakeStore.listTakeovers(), executions: executionStore.list(), reminderLedger: null, nowMs: NOW })
  const limitEvents = snapshot.events.filter(event => event.type === 'model-limit')
  assert.equal(limitEvents.length, 2) // one merged row for source A, one for source B
  const sourceA = limitEvents.find(event => event.id.includes('provider-a'))
  assert.deepEqual([...sourceA.evidence.issueKeys].sort(), [REPO + '#7', REPO + '#8'])
  assert.equal(sourceA.evidence.occurrences, 2)
  assert.equal(sourceA.at, '2026-12-22T02:01:00.000Z') // newest contributing time
  assert.equal(limitEvents.find(event => event.id.includes('provider-b'))?.evidence?.occurrences, 1)
  assert.equal(snapshot.filters.action, 2)
})
// ---- Redaction (#80 discipline) --------------------------------------------

const BAIT = {
  key: 'sk-test-LEAK-9f8e7d6c5b4a',
  bearer: 'hive-leak-bearer-1234567890abcdef',
  url: 'https://leakuser:leakpass@api.example.com/v1/chat',
}
const RAW_PROVIDER_ERROR = '401 Unauthorized: invalid api key provided key=' + BAIT.key + ' Authorization: Bearer ' + BAIT.bearer + ' docs ' + BAIT.url

test('redact: provider echoes of keys, bearer tokens and credentialed URLs never survive', () => {
  const redacted = redactSensitiveText(RAW_PROVIDER_ERROR)
  assert.ok(!redacted.includes(BAIT.key))
  assert.ok(!redacted.includes(BAIT.bearer))
  assert.ok(!redacted.includes('leakuser:leakpass'))
  assert.match(redacted, /\[redacted/)
  assert.equal(structuredFailureOf(RAW_PROVIDER_ERROR).class, 'auth-config')
})

test('redact: model-limit events and reminder facts carry no raw provider text', (t) => {
  const store = settledRecord(t, { deliveries: [
    delivery({ id: 'd1', endError: redactSensitiveText(RAW_PROVIDER_ERROR), provider: 'provider-a', model: 'sol', acceptedAt: '2026-12-22T02:59:01.000Z' }),
  ] })
  const intake = { repoKey: REPO, number: 7, spaceId: 'space-a', spaceName: '工作', title: 'T54b' }
  const events = deriveIssueEvents(intake, store.getByIssue(REPO, 7))
  const serialized = JSON.stringify(events.map(event => ({ ...event, major: majorFactsOf(event) })))
  assert.ok(!serialized.includes(BAIT.key))
  assert.ok(!serialized.includes(BAIT.bearer))
  assert.ok(!serialized.includes('leakuser:leakpass'))
})
